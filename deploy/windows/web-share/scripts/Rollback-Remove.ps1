#Requires -Version 5.1
<#
.SYNOPSIS
    Staged rollback and removal procedure for Lumex Web Share Windows hosting.

.DESCRIPTION
    Supports two modes aligned with docs/plans/public-web-share.md:

      -Mode TrialRollback (default):
          Removes ONLY the trial inbound firewall rules and (when -RollbackDns is passed)
          removes the dedicated Cloudflare trial A record. Preserves Caddy and the local
          gateway for LAN/Tailscale access.

      -Mode FullRemove:
          Stops and deletes LumexWebShareCaddy and LumexWebShareGateway Windows services,
          removes Lumex Web Share firewall rules, optionally rolls back the subdomain DNS
          record (-RollbackDns), and optionally removes C:\ProgramData\Lumex\web-share
          (-PurgeData).

    Safety invariants:
      - NEVER modifies Lumex Desktop, user profiles, Drive credentials, or rclone.conf.
      - NEVER modifies the main website DNS records or unrelated firewall/router rules.

.EXAMPLE
    .\Rollback-Remove.ps1 -Mode TrialRollback -WhatIf
    .\Rollback-Remove.ps1 -Mode FullRemove -PurgeData -WhatIf
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter()]
    [ValidateSet('TrialRollback', 'FullRemove')]
    [string]$Mode = 'TrialRollback',

    [Parameter()]
    [string]$BaseDir,

    [Parameter()]
    [switch]$RollbackDns,

    [Parameter()]
    [string]$DnsEnvFile = 'C:\ProgramData\Lumex\web-share\dns-updater\dns-updater.env',

    [Parameter()]
    [switch]$PurgeData
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\Common.ps1')

Assert-LumexAdministrator
$layout = Get-LumexServiceLayout
if (-not $BaseDir) {
    $BaseDir = $layout.baseDir
}

if ($PurgeData) {
    $normalized = [System.IO.Path]::GetFullPath($BaseDir).TrimEnd('\')
    if ($Mode -ne 'FullRemove' -or $normalized -ne $layout.baseDir.TrimEnd('\')) {
        throw 'Purge requires FullRemove and the default hosting directory.'
    }
    if (Test-Path -LiteralPath $normalized) {
        $root = Get-Item -LiteralPath $normalized -Force
        if (($root.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            -not (Test-Path -LiteralPath (Join-Path $normalized 'caddy\config\lumex-boundary.caddy') -PathType Leaf)) {
            throw 'Unexpected hosting directory. Refusing data purge.'
        }
    }
}

# 1. Always remove only Lumex Web Share firewall rules (never unrelated rules).
& (Join-Path $PSScriptRoot 'Configure-Firewall.ps1') -Action Remove -WhatIf:$WhatIfPreference

# 2. Optional DNS rollback for the dedicated subdomain only.
if ($RollbackDns) {
    & (Join-Path $PSScriptRoot 'Update-CloudflareDns.ps1') `
        -Action Rollback `
        -EnvFile $DnsEnvFile `
        -WhatIf:$WhatIfPreference
}

if ($Mode -eq 'TrialRollback') {
    Write-Output "Trial rollback complete: Lumex Web Share firewall rules removed (and DNS rolled back if requested)."
    Write-Output "Local Caddy/gateway services were preserved for LAN/Tailscale. Remove the router TCP 443 forward manually and verify external access has ended."
    return
}

# 3. FullRemove: stop and delete Caddy & Gateway Windows services.
foreach ($serviceName in @($layout.services.caddy.name, $layout.services.gateway.name)) {
    $svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    if ($svc) {
        if ($svc.Status -ne 'Stopped') {
            if ($PSCmdlet.ShouldProcess($serviceName, 'Stop Windows service prior to deletion')) {
                Stop-Service -Name $serviceName -Force
                $svc.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(15))
            }
        }
        if ($PSCmdlet.ShouldProcess($serviceName, 'Delete Windows service registration')) {
            & sc.exe delete $serviceName | Out-Null
            if ($LASTEXITCODE -ne 0) {
                throw "sc.exe delete failed for '$serviceName' (exit $LASTEXITCODE)."
            }
            Write-Output "Deleted Windows service '$serviceName'."
        }
    } else {
        Write-Output "Windows service '$serviceName' is not installed."
    }
}

# 4. Optional data purge (explicit opt-in only; refuses unsafe root paths).
if ($PurgeData) {
    if (Test-Path -LiteralPath $normalized) {
        if ($PSCmdlet.ShouldProcess($normalized, 'Remove Lumex Web Share hosting config, certificates, logs, and state')) {
            Remove-Item -LiteralPath $normalized -Recurse -Force
            Write-Output "Purged hosting directory '$normalized'."
        }
    }
}

Write-Output "Full removal complete. Lumex Desktop, user profiles, Drive secrets, main website DNS, and router rules were untouched."
