#Requires -Version 5.1
<#
.SYNOPSIS
    Independent emergency shutdown for Lumex Web Share on Windows.

.DESCRIPTION
    Provides two emergency cutoff modes that work even if Lumex Desktop is unresponsive,
    and NEVER stop or interrupt local Lumex Desktop playback:

      -Mode InternetOnly (default):
          Disables the inbound TCP 443 Windows Firewall allow rule immediately so external
          traffic stops at the host, while keeping Caddy and the gateway available for
          LAN/Tailscale recovery if needed. Also reminds the operator to remove the router's
          TCP 443 forward.

      -Mode Full:
          Disables the inbound firewall rule, optionally calls the local loopback gateway
          revocation endpoint (if configured and reachable), and stops both
          LumexWebShareGateway and LumexWebShareCaddy Windows services.

.EXAMPLE
    .\Emergency-Shutdown.ps1 -Mode InternetOnly -WhatIf
    .\Emergency-Shutdown.ps1 -Mode Full -WhatIf
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter()]
    [ValidateSet('InternetOnly', 'Full')]
    [string]$Mode = 'InternetOnly',

    [Parameter()]
    [switch]$SkipLoopbackRevoke
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\Common.ps1')

Assert-LumexAdministrator
$layout = Get-LumexServiceLayout

# Step 1: Always disable inbound TCP 443 firewall allow rule first.
& (Join-Path $PSScriptRoot 'Configure-Firewall.ps1') -Action Disable -WhatIf:$WhatIfPreference

if ($Mode -eq 'InternetOnly') {
    Write-Output "Emergency InternetOnly cutoff complete: Windows Firewall inbound TCP 443 rule disabled."
    Write-Output "Next: remove the TCP 443 port forward on the home router. Local Lumex Desktop playback was not touched."
    return
}

# Step 2 (Full): Best-effort loopback session revocation before stopping the gateway.
if (-not $SkipLoopbackRevoke) {
    $RevokeEndpointUrl = 'http://127.0.0.1:47103/revoke-all'
    if ($PSCmdlet.ShouldProcess($RevokeEndpointUrl, 'Request loopback session revocation before service stop')) {
        try {
            Invoke-WebRequest -Uri $RevokeEndpointUrl -Method Post -MaximumRedirection 0 `
                -Headers (Get-LumexManagementHeaders -BaseDir $layout.baseDir) -ContentType 'application/json' -Body '{}' -TimeoutSec 3 -UseBasicParsing | Out-Null
            Write-Output "Loopback session revocation requested."
        } catch {
            Write-Warning "Loopback revocation endpoint unreachable or not implemented yet ($($_.Exception.Message)); proceeding directly to service stop."
        }
    }
}

# Step 3 (Full): Stop Caddy first (cut ingress), then stop Gateway (drop active proxied streams).
foreach ($serviceName in @($layout.services.caddy.name, $layout.services.gateway.name)) {
    $svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    if ($svc -and $svc.Status -ne 'Stopped') {
        if ($PSCmdlet.ShouldProcess($serviceName, 'Stop Windows service immediately')) {
            Stop-Service -Name $serviceName -Force
            $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(15))
            Write-Output "Stopped service '$serviceName'."
        }
    } else {
        Write-Output "Service '$serviceName' is already stopped or not installed."
    }
}

Write-Output "Emergency Full shutdown complete. Lumex Desktop and active local desktop playback were left untouched."
