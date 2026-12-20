#Requires -Version 5.1
<#
.SYNOPSIS
    Syncs the local Web Share gateway + login bundle (and Caddy boundary snippet)
    into C:\ProgramData\Lumex\web-share and restarts LumexWebShareGateway.
    Auto-elevates via UAC when run from a standard terminal.
#>
[CmdletBinding()]
param(
    [string]$DataRoot = 'C:\ProgramData\Lumex\web-share',
    [switch]$RestartOnly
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

if (-not $RestartOnly) {
    # 1. Sync gateway JS sources
    $gatewaySrc = Join-Path $repoRoot 'gateway\src'
    if (-not (Test-Path -LiteralPath $gatewaySrcTarget)) {
        New-Item -ItemType Directory -Path $gatewaySrcTarget -Force | Out-Null
    }
    $mjsFiles = Get-ChildItem -LiteralPath $gatewaySrc -Filter '*.mjs' -File
    foreach ($file in $mjsFiles) {
        Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $gatewaySrcTarget $file.Name) -Force
    }
    Write-Host "[update:gateway] Synced $($mjsFiles.Count) gateway modules -> $gatewaySrcTarget"

    # 2. Sync anonymous login bundle
    $webShareSrc = Join-Path $appRoot 'src\web-share'
    $loginAssets = @('login.html', 'assets\login.css', 'assets\login.js', 'assets\tokens.css', 'assets\fonts\Inter.ttf')
    foreach ($asset in $loginAssets) {
        $srcFile = Join-Path $webShareSrc $asset
        $dstFile = Join-Path $loginTarget $asset
        if (Test-Path -LiteralPath $srcFile) {
            $dstParent = Split-Path -Parent $dstFile
            if (-not (Test-Path -LiteralPath $dstParent)) {
                New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
            }
            Copy-Item -LiteralPath $srcFile -Destination $dstFile -Force
        }
    }
    Write-Host "[update:gateway] Synced login bundle -> $loginTarget"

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
            Write-Host "[update:gateway] Migrated WinSW log mode to roll-by-size -> $gwXmlPath"
        }
    }

    # 3. Sync Caddy boundary snippet if Caddy is installed
    $boundarySrc = Join-Path $repoRoot 'deploy\windows\web-share\caddy\lumex-boundary.caddy'
    $boundaryDst = Join-Path $caddyConfigDir 'lumex-boundary.caddy'
    if ((Test-Path -LiteralPath $boundarySrc) -and (Test-Path -LiteralPath $caddyConfigDir)) {
        $srcHash = (Get-FileHash -LiteralPath $boundarySrc -Algorithm SHA256).Hash
        $dstHash = if (Test-Path -LiteralPath $boundaryDst) { (Get-FileHash -LiteralPath $boundaryDst -Algorithm SHA256).Hash } else { '' }
        if ($srcHash -ne $dstHash) {
            Copy-Item -LiteralPath $boundarySrc -Destination $boundaryDst -Force
            $caddyChanged = $true
            Write-Host "[update:gateway] Updated lumex-boundary.caddy -> $boundaryDst"
        }
    }
}

# 4. Restart gateway service (and Caddy if its boundary snippet changed)
$gwService = Get-Service -Name 'LumexWebShareGateway' -ErrorAction SilentlyContinue
if (-not $gwService) {
    Write-Error "Windows service 'LumexWebShareGateway' is not installed."
    exit 1
}

Write-Host '[update:gateway] Restarting LumexWebShareGateway...'
Restart-Service -Name 'LumexWebShareGateway' -Force
$gwService.Refresh()
Write-Host "[update:gateway] LumexWebShareGateway is $($gwService.Status)"

if ($caddyChanged) {
    $caddyService = Get-Service -Name 'LumexWebShareCaddy' -ErrorAction SilentlyContinue
    if ($caddyService -and $caddyService.Status -eq 'Running') {
        Write-Host '[update:gateway] Restarting LumexWebShareCaddy (boundary snippet updated)...'
        Restart-Service -Name 'LumexWebShareCaddy' -Force
        $caddyService.Refresh()
        Write-Host "[update:gateway] LumexWebShareCaddy is $($caddyService.Status)"
    }
}
