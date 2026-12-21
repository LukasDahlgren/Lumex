#Requires -Version 5.1
<#
.SYNOPSIS
    Syncs the local Web Share gateway + login bundle (and Caddy boundary snippet)
    into C:\ProgramData\Lumex\web-share. Restarts LumexWebShareGateway only when a
    deployed file changed (a restart signs out every browser session), or with
    -RestartOnly / -Force. Auto-elevates via UAC when run from a standard terminal.
#>
[CmdletBinding()]
param(
    [string]$DataRoot = 'C:\ProgramData\Lumex\web-share',
    [switch]$RestartOnly,
    [switch]$Force
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Test-IsAdministrator {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-IsAdministrator)) {
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-DataRoot', "`"$DataRoot`"")
    if ($RestartOnly) { $argList += '-RestartOnly' }
    if ($Force) { $argList += '-Force' }
    Write-Host '[update:gateway] Elevating via UAC...'
    $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $argList -Verb RunAs -PassThru -Wait
    exit $proc.ExitCode
}

$appRoot = Split-Path -Parent $PSScriptRoot
$repoRoot = Split-Path -Parent $appRoot
$gatewayConfigDir = Join-Path $DataRoot 'gateway\config'
$gatewaySrcTarget = Join-Path $gatewayConfigDir 'src'
$loginTarget = Join-Path $gatewayConfigDir 'login'
$caddyConfigDir = Join-Path $DataRoot 'caddy\config'

if (-not (Test-Path -LiteralPath $gatewayConfigDir)) {
    Write-Error "Gateway config directory not found at '$gatewayConfigDir'. Run Setup-PrivateStaging.ps1 first."
    exit 1
}

$caddyChanged = $false
$gatewayChanged = $false

# .NET hashing instead of Get-FileHash, which needs a module that fails to load when
# PSModulePath is inherited from PowerShell 7.
function Get-Sha256Hex([string]$Path) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($Path)
    try { return [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
    finally { $stream.Dispose(); $sha.Dispose() }
}

# Copies $Source over $Destination only when the contents differ. Returns $true when it copied.
function Sync-FileIfChanged([string]$Source, [string]$Destination) {
    if ((Test-Path -LiteralPath $Destination) -and ((Get-Sha256Hex $Source) -eq (Get-Sha256Hex $Destination))) {
        return $false
    }
    $parent = Split-Path -Parent $Destination
    if (-not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    Copy-Item -LiteralPath $Source -Destination $Destination -Force
    return $true
}

if (-not $RestartOnly) {
    # 1. Sync gateway JS sources
    $gatewaySrc = Join-Path $repoRoot 'gateway\src'
    $mjsFiles = @(Get-ChildItem -LiteralPath $gatewaySrc -Filter '*.mjs' -File)
    $changedModules = 0
    foreach ($file in $mjsFiles) {
        if (Sync-FileIfChanged $file.FullName (Join-Path $gatewaySrcTarget $file.Name)) { $changedModules++ }
    }
    if ($changedModules -gt 0) { $gatewayChanged = $true }
    Write-Host "[update:gateway] Gateway modules: $changedModules of $($mjsFiles.Count) changed -> $gatewaySrcTarget"

    # 2. Sync anonymous login bundle
    $webShareSrc = Join-Path $appRoot 'src\web-share'
    $loginAssets = @('login.html', 'assets\login.css', 'assets\login.js', 'assets\tokens.css', 'assets\fonts\Inter.ttf')
    $changedAssets = 0
    foreach ($asset in $loginAssets) {
        $srcFile = Join-Path $webShareSrc $asset
        if ((Test-Path -LiteralPath $srcFile) -and (Sync-FileIfChanged $srcFile (Join-Path $loginTarget $asset))) {
            $changedAssets++
        }
    }
    if ($changedAssets -gt 0) { $gatewayChanged = $true }
    Write-Host "[update:gateway] Login bundle: $changedAssets of $($loginAssets.Count) changed -> $loginTarget"

    # 2b. Migrate WinSW log rotation off roll-by-size-time (WinSW 2.12 crashes with ObjectDisposedException at 00:00)
    $gwXmlPath = Join-Path $gatewayConfigDir 'LumexWebShareGateway.xml'
    if (Test-Path -LiteralPath $gwXmlPath) {
        $gwXml = Get-Content -LiteralPath $gwXmlPath -Raw -Encoding UTF8
        $fixedLogBlock = "<log mode=`"roll-by-size`">`r`n    <sizeThreshold>10240</sizeThreshold>`r`n    <keepFiles>7</keepFiles>`r`n  </log>"
        $updatedXml = [regex]::Replace(
            $gwXml,
            '<log\s+mode="roll-by-size-time">[\s\S]*?</log>',
            $fixedLogBlock
        )
        if ($updatedXml -ne $gwXml) {
            $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
            [System.IO.File]::WriteAllText($gwXmlPath, $updatedXml, $utf8NoBom)
            $gatewayChanged = $true
            Write-Host "[update:gateway] Migrated WinSW log mode to roll-by-size -> $gwXmlPath"
        }
    }

    # 3. Sync Caddy boundary snippet if Caddy is installed
    $boundarySrc = Join-Path $repoRoot 'deploy\windows\web-share\caddy\lumex-boundary.caddy'
    $boundaryDst = Join-Path $caddyConfigDir 'lumex-boundary.caddy'
    if ((Test-Path -LiteralPath $boundarySrc) -and (Test-Path -LiteralPath $caddyConfigDir)) {
        $srcHash = Get-Sha256Hex $boundarySrc
        $dstHash = if (Test-Path -LiteralPath $boundaryDst) { Get-Sha256Hex $boundaryDst } else { '' }
        if ($srcHash -ne $dstHash) {
            Copy-Item -LiteralPath $boundarySrc -Destination $boundaryDst -Force
            $caddyChanged = $true
            Write-Host "[update:gateway] Updated lumex-boundary.caddy -> $boundaryDst"
        }
    }
}

# 4. Restart the gateway only when it has something new to load (or when asked): a restart ends
#    every browser session and invalidates open login pages. Caddy restarts if its snippet changed.
$gwService = Get-Service -Name 'LumexWebShareGateway' -ErrorAction SilentlyContinue
if (-not $gwService) {
    Write-Error "Windows service 'LumexWebShareGateway' is not installed."
    exit 1
}

if ($RestartOnly -or $Force -or $gatewayChanged) {
    Write-Host '[update:gateway] Restarting LumexWebShareGateway...'
    Restart-Service -Name 'LumexWebShareGateway' -Force
    $gwService.Refresh()
    Write-Host "[update:gateway] LumexWebShareGateway is $($gwService.Status)"
} else {
    Write-Host "[update:gateway] Gateway unchanged; left LumexWebShareGateway running ($($gwService.Status)), sessions kept."
}

if ($caddyChanged) {
    $caddyService = Get-Service -Name 'LumexWebShareCaddy' -ErrorAction SilentlyContinue
    if ($caddyService -and $caddyService.Status -eq 'Running') {
        Write-Host '[update:gateway] Restarting LumexWebShareCaddy (boundary snippet updated)...'
        Restart-Service -Name 'LumexWebShareCaddy' -Force
        $caddyService.Refresh()
        Write-Host "[update:gateway] LumexWebShareCaddy is $($caddyService.Status)"
    }
}
