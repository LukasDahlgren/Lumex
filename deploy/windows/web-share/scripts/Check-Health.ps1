#Requires -Version 5.1
<#
.SYNOPSIS
    Host-only loopback health, boundary, and TLS certificate expiry check for Lumex Web Share.

.DESCRIPTION
    Runs locally on the Windows host only. Verifies:
      1. Restricted Windows service states and SID types (LumexWebShareCaddy, LumexWebShareGateway).
      2. Loopback-only listener bindings for 47101 (gateway) and 47102 (Lumex backend).
      3. Caddy admin endpoint (127.0.0.1:2019) is disabled / unreachable.
      4. Loopback gateway health endpoint (http://127.0.0.1:47103/health).
      5. Optional Lumex Desktop playback listener availability on 127.0.0.1:47102
         (reports gracefully when Lumex is closed; NEVER launches Lumex).
      6. Local HTTPS TLS certificate validity and remaining days until expiry.
      7. Scoped Windows Firewall rule status (IPv4 allow state + IPv6 block active).

.EXAMPLE
    .\Check-Health.ps1 -Hostname 'lumex.example.com' -HttpsPort 443 -CertWarnDays 21
#>
[CmdletBinding()]
param(
    # Required, so a check never silently tests another address than the one you host.
    [Parameter(Mandatory)]
    [ValidateNotNullOrEmpty()]
    [string]$Hostname,

    [Parameter()]
    [string]$HttpsTargetAddress = '127.0.0.1',

    [Parameter()]
    [ValidateRange(1, 65535)]
    [int]$HttpsPort = 443,

    [Parameter()]
    [ValidateRange(1, 365)]
    [int]$CertWarnDays = 21,

    [Parameter()]
    [switch]$AllowSelfSignedCert,

    [Parameter()]
    [switch]$Json
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\Common.ps1')

Assert-LumexWindows
$layout = Get-LumexServiceLayout
$gatewayPort = [int]$layout.ports.gatewayLoopback
$backendPort = [int]$layout.ports.hostBackendLoopback
$adminPort   = [int]$layout.ports.caddyAdminDisabled

$checks = [System.Collections.Generic.List[object]]::new()
$hasFailure = $false

function Add-CheckResult {
    param(
        [string]$Name,
        [ValidateSet('PASS', 'WARN', 'FAIL', 'INFO')][string]$Status,
        [string]$Detail
    )
    if ($Status -eq 'FAIL') { $script:hasFailure = $true }
    $checks.Add([PSCustomObject]@{
        Check  = $Name
        Status = $Status
        Detail = $Detail
    })
}

# 1. Service state and restricted SID check
foreach ($svcKey in @('caddy', 'gateway')) {
    $svcCfg = $layout.services.$svcKey
    $svc = Get-Service -Name $svcCfg.name -ErrorAction SilentlyContinue
    if (-not $svc) {
        Add-CheckResult -Name "Service:$($svcCfg.name)" -Status 'WARN' -Detail 'Service not installed yet.'
        continue
    }
    $sidOut = (& sc.exe qsidtype $svcCfg.name 2>&1) -join ' '
    $isRestricted = $sidOut -match 'RESTRICTED'
    $status = if ($svc.Status -eq 'Running' -and $isRestricted) { 'PASS' } elseif (-not $isRestricted) { 'FAIL' } else { 'WARN' }
    Add-CheckResult -Name "Service:$($svcCfg.name)" -Status $status -Detail "State=$($svc.Status); RestrictedSID=$isRestricted"
}

# 2. Loopback-only binding checks (47101 gateway, 47102 Lumex backend, 2019 Caddy admin off)
$tcpListeners = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue)
foreach ($entry in @(
    @{ Name = 'Listener:Gateway'; Port = $gatewayPort; RequireLoopback = $true },
    @{ Name = 'Listener:Management'; Port = $layout.ports.managementLoopback; RequireLoopback = $true },
    @{ Name = 'Listener:HostBackend'; Port = $backendPort; RequireLoopback = $true }
)) {
    $matches = @($tcpListeners | Where-Object { $_.LocalPort -eq $entry.Port })
    if ($matches.Count -eq 0) {
        $st = if ($entry.Port -eq $backendPort) { 'INFO' } else { 'WARN' }
        $msg = if ($entry.Port -eq $backendPort) {
            "Not listening on 127.0.0.1:$($entry.Port) (Lumex Desktop is closed; manual launch required)."
        } else {
            "Not listening on 127.0.0.1:$($entry.Port)."
        }
        Add-CheckResult -Name $entry.Name -Status $st -Detail $msg
    } else {
        $nonLoopback = @($matches | Where-Object { $_.LocalAddress -notin @('127.0.0.1', '::1') })
        if ($nonLoopback.Count -gt 0) {
            $addrs = ($nonLoopback.LocalAddress | Select-Object -Unique) -join ', '
            Add-CheckResult -Name $entry.Name -Status 'FAIL' -Detail "Exposed on non-loopback address(es): $addrs (port $($entry.Port) MUST be loopback-only)."
        } else {
            Add-CheckResult -Name $entry.Name -Status 'PASS' -Detail "Bound strictly to loopback on port $($entry.Port)."
        }
    }
}

$adminListeners = @($tcpListeners | Where-Object { $_.LocalPort -eq $adminPort })
if ($adminListeners.Count -gt 0) {
    Add-CheckResult -Name 'CaddyAdminDisabled' -Status 'FAIL' -Detail "Port $adminPort is listening; Caddy admin endpoint must be disabled ('admin off')."
} else {
    Add-CheckResult -Name 'CaddyAdminDisabled' -Status 'PASS' -Detail "Port $adminPort is closed."
}

# 3. Loopback gateway health endpoint
try {
    $resp = Invoke-WebRequest -Uri "http://127.0.0.1:47103/health" -Headers (Get-LumexManagementHeaders -BaseDir $layout.baseDir) -MaximumRedirection 0 -Method Get -TimeoutSec 5 -UseBasicParsing
    if ($resp.StatusCode -eq 200) {
        $mode = ($resp.Content | ConvertFrom-Json).PSObject.Properties['accessMode']
        Add-CheckResult -Name 'AccessMode' -Status 'INFO' -Detail $(if ($mode) { $mode.Value } else { 'Not supported by this gateway (open to the internet).' })
        Add-CheckResult -Name 'GatewayHealthz' -Status 'PASS' -Detail "http://127.0.0.1:47103/health returned 200."
    } else {
        Add-CheckResult -Name 'GatewayHealthz' -Status 'FAIL' -Detail "Unexpected HTTP $($resp.StatusCode) from gateway /health."
    }
} catch {
    Add-CheckResult -Name 'GatewayHealthz' -Status 'FAIL' -Detail "Gateway health check unreachable on 127.0.0.1:47103: $($_.Exception.Message)"
}

# 4. Local TLS certificate expiry check via SNI
$tcpClient = $null
$sslStream = $null
try {
    $tcpClient = New-Object System.Net.Sockets.TcpClient
    $async = $tcpClient.BeginConnect($HttpsTargetAddress, $HttpsPort, $null, $null)
    if (-not $async.AsyncWaitHandle.WaitOne(5000, $false)) {
        throw "Timed out connecting to ${HttpsTargetAddress}:${HttpsPort}"
    }
    $tcpClient.EndConnect($async)

    $allowSelfSigned = [bool]$AllowSelfSignedCert
    $callback = [System.Net.Security.RemoteCertificateValidationCallback]{
        param($sender, $certificate, $chain, $sslPolicyErrors)
        if ($allowSelfSigned) { return $true }
        return ($sslPolicyErrors -eq [System.Net.Security.SslPolicyErrors]::None)
    }.GetNewClosure()
    $sslStream = New-Object System.Net.Security.SslStream($tcpClient.GetStream(), $false, $callback)
    $sslStream.AuthenticateAsClient($Hostname)

    $remoteCert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($sslStream.RemoteCertificate)
    $daysLeft = [math]::Floor(($remoteCert.NotAfter.ToUniversalTime() - (Get-Date).ToUniversalTime()).TotalDays)
    if ($daysLeft -lt 0) {
        Add-CheckResult -Name 'TlsCertificate' -Status 'FAIL' -Detail "Certificate for $Hostname EXPIRED on $($remoteCert.NotAfter.ToString('u'))."
    } elseif ($daysLeft -le $CertWarnDays) {
        Add-CheckResult -Name 'TlsCertificate' -Status 'WARN' -Detail "Certificate for $Hostname expires in $daysLeft day(s) ($($remoteCert.NotAfter.ToString('u')))."
    } else {
        Add-CheckResult -Name 'TlsCertificate' -Status 'PASS' -Detail "TLS $($sslStream.SslProtocol) valid for $daysLeft more day(s) (expires $($remoteCert.NotAfter.ToString('u')))."
    }
} catch {
    Add-CheckResult -Name 'TlsCertificate' -Status 'WARN' -Detail "TLS probe to ${HttpsTargetAddress}:${HttpsPort} (SNI=$Hostname) failed: $($_.Exception.Message)"
} finally {
    if ($sslStream) { $sslStream.Dispose() }
    if ($tcpClient) { $tcpClient.Dispose() }
}

# 5. Scoped firewall rule check
$allowRule = Get-NetFirewallRule -DisplayName $layout.firewall.ipv4AllowRuleName -ErrorAction SilentlyContinue
$blockRule = Get-NetFirewallRule -DisplayName $layout.firewall.ipv6BlockRuleName -ErrorAction SilentlyContinue
if (-not $allowRule -and -not $blockRule) {
    Add-CheckResult -Name 'FirewallRules' -Status 'INFO' -Detail 'No Lumex Web Share firewall rules installed (inbound TCP 443 closed).'
} elseif ($allowRule -and $allowRule.Enabled -eq 'True' -and (-not $blockRule -or $blockRule.Enabled -ne 'True')) {
    Add-CheckResult -Name 'FirewallRules' -Status 'FAIL' -Detail 'IPv4 allow rule is enabled while IPv6 block rule is missing or disabled.'
} elseif (-not $blockRule -or $blockRule.Enabled -ne 'True') {
    Add-CheckResult -Name 'FirewallRules' -Status 'WARN' -Detail 'IPv6 block rule is missing or disabled; rerun Configure-Firewall.ps1 -Action Prepare before enabling ingress.'
} else {
    $allowState = if ($allowRule) { [string]$allowRule.Enabled } else { 'Missing' }
    $blockState = if ($blockRule) { [string]$blockRule.Enabled } else { 'Missing' }
    Add-CheckResult -Name 'FirewallRules' -Status 'PASS' -Detail "IPv4Allow=$allowState; IPv6Block=$blockState"
}

if ($Json) {
    $checks | ConvertTo-Json -Depth 4
} else {
    $checks | Format-Table -AutoSize
}

if ($hasFailure) {
    exit 1
}
