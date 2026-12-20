#Requires -Version 5.1
<#
.SYNOPSIS
    Installs and hardens the restricted Windows services for Lumex Web Share:
      1. LumexWebShareCaddy   (NT SERVICE\LumexWebShareCaddy,   sidtype = restricted)
      2. LumexWebShareGateway (NT SERVICE\LumexWebShareGateway, sidtype = restricted)

.DESCRIPTION
    Configures both services with Windows Virtual Service Accounts and restricted SIDs so
    neither service can read the desktop owner's profile, Drive credentials, rclone config,
    or media libraries. Applies minimal NTFS ACLs per config\service-layout.json.

    Safety invariants:
      - Services default to Manual (`demand`) startup.
      - Neither service starts or depends on Lumex Desktop.
      - Secrets are never placed in service binPath arguments; they live in ACL-protected envfiles.
      - Does NOT touch Windows Firewall, DNS, or router settings.

.EXAMPLE
    .\Install-Services.ps1 -CaddyExePath 'C:\Program Files\Caddy\caddy.exe' -GatewayServiceExePath 'C:\Program Files\LumexGateway\lumex-gateway-service.exe' -DesktopOwnerAccount "$env:COMPUTERNAME\$env:USERNAME" -WhatIf
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory)]
    [ValidateNotNullOrEmpty()]
    [string]$CaddyExePath,

    [Parameter()]
    [string]$GatewayServiceExePath,

    [Parameter()]
    [string]$GatewayServiceArgs = '',

    [Parameter(Mandatory)]
    [ValidateNotNullOrEmpty()]
    [string]$DesktopOwnerAccount,

    [Parameter()]
    [ValidateSet('Manual', 'AutomaticDelayedStart')]
    [string]$StartType = 'Manual',

    [Parameter()]
    [ValidateSet('Staging', 'Production')]
    [string]$Mode = 'Staging',

    [Parameter()]
    [string]$BaseDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\Common.ps1')

Assert-LumexAdministrator
$layout = Get-LumexServiceLayout
if (-not $BaseDir) {
    $BaseDir = $layout.baseDir
}

if (-not (Test-Path -LiteralPath $CaddyExePath)) {
    throw "Caddy executable not found: $CaddyExePath"
}
$resolvedCaddyExe = (Resolve-Path -LiteralPath $CaddyExePath).Path

$caddyServiceName = $layout.services.caddy.name
$caddyAccount = $layout.services.caddy.account
$gatewayServiceName = $layout.services.gateway.name
$gatewayAccount = $layout.services.gateway.account

$caddyConfigDir = Join-Path $BaseDir 'caddy\config'
$caddyDataDir   = Join-Path $BaseDir 'caddy\data'
$caddyLogDir    = Join-Path $BaseDir 'caddy\logs'
$gatewayConfigDir = Join-Path $BaseDir 'gateway\config'
$gatewayStateDir  = Join-Path $BaseDir 'gateway\state'
$gatewayLogDir    = Join-Path $BaseDir 'gateway\logs'
$sharedAuthDir    = Join-Path $BaseDir 'shared-auth'
$dnsUpdaterDir    = Join-Path $BaseDir 'dns-updater'

$caddyfilePath = Join-Path $caddyConfigDir 'Caddyfile'
$caddyEnvPath  = Join-Path $caddyConfigDir 'caddy.env'

if (-not (Test-Path -LiteralPath $caddyfilePath)) {
    throw "Caddyfile not found at '$caddyfilePath'. Run Setup-PrivateStaging.ps1 or render Caddyfile first."
}
if (-not (Test-Path -LiteralPath $caddyEnvPath)) {
    throw "Caddy envfile not found at '$caddyEnvPath'. Populate it with a strong LUMEX_EDGE_KEY first."
}

$caddyEnv = Read-LumexEnvFile -Path $caddyEnvPath
if (-not $caddyEnv.ContainsKey('LUMEX_EDGE_KEY') -or $caddyEnv['LUMEX_EDGE_KEY'].Length -lt 32 -or $caddyEnv['LUMEX_EDGE_KEY'] -like 'REPLACE_WITH_*') {
    throw "Refusing to register Caddy service: LUMEX_EDGE_KEY in '$caddyEnvPath' is missing, placeholder, or shorter than 32 characters."
}

$scStart = if ($StartType -eq 'AutomaticDelayedStart') { 'delayed-auto' } else { 'demand' }

function Invoke-ScExe {
    param(
        [Parameter(Mandatory)][string]$ArgumentLine,
        [Parameter(Mandatory)][string]$ErrorContext
    )
    $proc = Start-Process -FilePath 'sc.exe' -ArgumentList $ArgumentLine -NoNewWindow -Wait -PassThru
    if ($proc.ExitCode -ne 0) {
        throw "sc.exe $ErrorContext failed (exit $($proc.ExitCode))."
    }
}

function ConvertTo-ScQuotedValue {
    param([Parameter(Mandatory)][string]$Value)
    return '"' + ($Value -replace '"', '\"') + '"'
}

function Register-LumexRestrictedService {
    param(
        [Parameter(Mandatory)][string]$ServiceName,
        [Parameter(Mandatory)][string]$DisplayName,
        [Parameter(Mandatory)][string]$Description,
        [Parameter(Mandatory)][string]$Account,
        [Parameter(Mandatory)][string]$BinPath,
        [Parameter(Mandatory)][string]$ScStartType
    )

    $qBinPath = ConvertTo-ScQuotedValue -Value $BinPath
    $qAccount = ConvertTo-ScQuotedValue -Value $Account
    $qDisplay = ConvertTo-ScQuotedValue -Value $DisplayName
    $qDesc    = ConvertTo-ScQuotedValue -Value $Description

    $existing = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($existing) {
        if ($existing.Status -ne 'Stopped') {
            if ($PSCmdlet.ShouldProcess($ServiceName, 'Stop existing service before reconfiguring')) {
                Stop-Service -Name $ServiceName -Force
                $existing.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(15))
            }
        }
        if ($PSCmdlet.ShouldProcess($ServiceName, 'Update Windows service binary, account and start type')) {
            Invoke-ScExe -ArgumentLine "config $ServiceName binPath= $qBinPath start= $ScStartType obj= $qAccount DisplayName= $qDisplay" -ErrorContext "config $ServiceName"
        }
    } else {
        if ($PSCmdlet.ShouldProcess($ServiceName, "Create Windows service under $Account")) {
            Invoke-ScExe -ArgumentLine "create $ServiceName binPath= $qBinPath start= $ScStartType obj= $qAccount DisplayName= $qDisplay" -ErrorContext "create $ServiceName"
        }
    }

    if ($PSCmdlet.ShouldProcess($ServiceName, 'Apply restricted service SID, description, and bounded failure recovery')) {
        Invoke-ScExe -ArgumentLine "description $ServiceName $qDesc" -ErrorContext "description $ServiceName"
        Invoke-ScExe -ArgumentLine "sidtype $ServiceName restricted" -ErrorContext "sidtype $ServiceName"
        # Bounded restart policy: restart after 5s, 15s, then take no further action (SC_ACTION_NONE).
        Invoke-ScExe -ArgumentLine "failure $ServiceName reset= 3600 actions= restart/5000/restart/15000/`"`"/0" -ErrorContext "failure $ServiceName"
    }
}

# 1. Register Caddy Windows service (Caddy natively implements Windows SCM).
$caddyBinPath = "`"$resolvedCaddyExe`" run --config `"$caddyfilePath`" --adapter caddyfile --envfile `"$caddyEnvPath`""
Register-LumexRestrictedService `
    -ServiceName $caddyServiceName `
    -DisplayName $layout.services.caddy.displayName `
    -Description "Lumex Web Share HTTPS edge ($Mode). Restricted service identity; does not launch Lumex Desktop." `
    -Account $caddyAccount `
    -BinPath $caddyBinPath `
    -ScStartType $scStart

# 2. Register Gateway Windows service when an SCM-capable executable or wrapper (e.g. WinSW) is supplied.
if ($GatewayServiceExePath) {
    if (-not (Test-Path -LiteralPath $GatewayServiceExePath)) {
        throw "Gateway service executable not found: $GatewayServiceExePath"
    }
    $resolvedGatewayExe = (Resolve-Path -LiteralPath $GatewayServiceExePath).Path
    $gatewayBinPath = if ($GatewayServiceArgs) {
        "`"$resolvedGatewayExe`" $GatewayServiceArgs"
    } else {
        "`"$resolvedGatewayExe`""
    }
    Register-LumexRestrictedService `
        -ServiceName $gatewayServiceName `
        -DisplayName $layout.services.gateway.displayName `
        -Description "Lumex Web Share loopback login gateway (127.0.0.1:47101 -> 127.0.0.1:47102). Does not launch Lumex Desktop." `
        -Account $gatewayAccount `
        -BinPath $gatewayBinPath `
        -ScStartType $scStart
} else {
    Write-Warning "GatewayServiceExePath not provided; skipped registering $gatewayServiceName. Provide the staged WinSW wrapper to install the gateway."
}

# 3. Apply strict NTFS ACL isolation after services exist so NT SERVICE\* SIDs resolve cleanly.
foreach ($dir in @($BaseDir, $caddyConfigDir, $caddyDataDir, $caddyLogDir, $gatewayConfigDir, $gatewayStateDir, $gatewayLogDir, $sharedAuthDir, $dnsUpdaterDir)) {
    if ($PSCmdlet.ShouldProcess($dir, 'Ensure directory exists')) {
        Ensure-LumexDirectory -Path $dir
    }
}

# Base directory: Administrators & SYSTEM only, plus traverse/read for service accounts only where explicitly granted below.
Set-LumexRestrictedAcl -Path $BaseDir -IsDirectory -Grants @()

# Service parent folders inherit the base DACL. Grant each service Read Attributes only on its
# own parent so path resolution works (Node's realpath stats every component and fails with
# EPERM otherwise). This allows neither listing nor reading the parent's contents.
Set-LumexRestrictedAcl -Path (Join-Path $BaseDir 'caddy') -IsDirectory -Grants @("${caddyAccount}:RA")
Set-LumexRestrictedAcl -Path (Join-Path $BaseDir 'gateway') -IsDirectory -Grants @("${gatewayAccount}:RA")

# Caddy directories: Caddy reads config (incl. caddy.env), writes TLS data & logs. NO access to gateway or shared-auth.
Set-LumexRestrictedAcl -Path $caddyConfigDir -IsDirectory -Grants @("${caddyAccount}:RX")
Set-LumexRestrictedAcl -Path $caddyDataDir   -IsDirectory -Grants @("${caddyAccount}:M")
Set-LumexRestrictedAcl -Path $caddyLogDir    -IsDirectory -Grants @("${caddyAccount}:M")

# Gateway directories: Gateway reads config, writes state & logs. NO access to Caddy TLS keys or DNS updater.
$gatewayServiceExists = [bool](Get-Service -Name $gatewayServiceName -ErrorAction SilentlyContinue)
if ($gatewayServiceExists) {
    Set-LumexRestrictedAcl -Path $gatewayConfigDir -IsDirectory -Grants @("${gatewayAccount}:RX")
    Set-LumexRestrictedAcl -Path $gatewayStateDir  -IsDirectory -Grants @("${gatewayAccount}:M")
    Set-LumexRestrictedAcl -Path $gatewayLogDir    -IsDirectory -Grants @("${gatewayAccount}:M")
    # Shared backend service key: readable ONLY by Gateway and the signed-in desktop owner running Lumex (NEVER Caddy).
    Set-LumexRestrictedAcl -Path $sharedAuthDir -IsDirectory -Grants @("${gatewayAccount}:RX", "${DesktopOwnerAccount}:RX")
} else {
    Set-LumexRestrictedAcl -Path $gatewayConfigDir -IsDirectory -Grants @()
    Set-LumexRestrictedAcl -Path $gatewayStateDir  -IsDirectory -Grants @()
    Set-LumexRestrictedAcl -Path $gatewayLogDir    -IsDirectory -Grants @()
    Set-LumexRestrictedAcl -Path $sharedAuthDir    -IsDirectory -Grants @("${DesktopOwnerAccount}:RX")
}

# DNS updater directory: Administrators and SYSTEM ONLY (neither Caddy nor Gateway may read the Cloudflare token).
Set-LumexRestrictedAcl -Path $dnsUpdaterDir -IsDirectory -Grants @()

Write-Output "Lumex Web Share service registration and NTFS ACL isolation complete (Mode=$Mode, StartType=$StartType)."
Write-Output "Note: Neither service starts Lumex Desktop. Firewall rules and DNS were not modified."
