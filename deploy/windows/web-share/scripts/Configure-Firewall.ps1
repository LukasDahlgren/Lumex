#Requires -Version 5.1
<#
.SYNOPSIS
    Manages the scoped Windows Defender Firewall rules for Lumex Web Share.

.DESCRIPTION
    Prepares two tightly scoped rules in group "Lumex Web Share":
      1. Allow rule (DISABLED by default on Prepare):
         - Inbound TCP 443 ONLY
         - Scoped to the exact caddy.exe binary path
         - IPv4 only (-RemoteAddress 0.0.0.0-255.255.255.255; Windows Firewall rejects /0 prefixes)
         - Scoped to the intended network profile (default: Private)
      2. Block rule (ENABLED on Prepare):
         - Inbound TCP 443 IPv6 (-RemoteAddress ::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff) explicitly blocked across all profiles

    Safety invariants:
      - NEVER opens port 80, 47100, 47101, or 47102.
      - NEVER leaves inbound IPv6 open.
      - NEVER modifies unrelated Windows Firewall rules or router port forwards.

.EXAMPLE
    .\Configure-Firewall.ps1 -Action Prepare -CaddyExePath 'C:\Program Files\Caddy\caddy.exe' -WhatIf
    .\Configure-Firewall.ps1 -Action Status
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Prepare', 'Enable', 'Disable', 'Remove', 'Status')]
    [string]$Action,

    [Parameter()]
    [string]$CaddyExePath,

    [Parameter()]
    [ValidateSet('Private', 'Domain', 'Public')]
    [string]$Profile = 'Private'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\Common.ps1')

$layout = Get-LumexServiceLayout
$ruleGroup = $layout.firewall.group
$allowRuleName = $layout.firewall.ipv4AllowRuleName
$blockIpv6RuleName = $layout.firewall.ipv6BlockRuleName
$localPort = [int]$layout.firewall.localPort

if ($Action -eq 'Status') {
    Assert-LumexWindows
    $rules = Get-NetFirewallRule -DisplayName $allowRuleName, $blockIpv6RuleName -ErrorAction SilentlyContinue
    if (-not $rules) {
        Write-Output "No Lumex Web Share firewall rules are installed."
        return
    }
    foreach ($rule in $rules) {
        $appFilter = Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $rule
        $portFilter = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $rule
        $addrFilter = Get-NetFirewallAddressFilter -AssociatedNetFirewallRule $rule
        [PSCustomObject]@{
            DisplayName   = $rule.DisplayName
            Enabled       = [string]$rule.Enabled
            Action        = [string]$rule.Action
            Direction     = [string]$rule.Direction
            Profile       = [string]$rule.Profile
            Protocol      = [string]$portFilter.Protocol
            LocalPort     = [string]$portFilter.LocalPort
            RemoteAddress = ($addrFilter.RemoteAddress -join ',')
            Program       = [string]$appFilter.Program
        }
    }
    return
}

Assert-LumexAdministrator

switch ($Action) {
    'Prepare' {
        if ([string]::IsNullOrWhiteSpace($CaddyExePath)) {
            throw "CaddyExePath is required for -Action Prepare."
        }
        if (-not (Test-Path -LiteralPath $CaddyExePath)) {
            throw "Caddy executable not found: $CaddyExePath"
        }
        $resolvedCaddyExe = (Resolve-Path -LiteralPath $CaddyExePath).Path

        # Remove any stale Lumex Web Share rules first so properties match cleanly.
        $existing = Get-NetFirewallRule -DisplayName $allowRuleName, $blockIpv6RuleName -ErrorAction SilentlyContinue
        if ($existing) {
            if ($PSCmdlet.ShouldProcess($ruleGroup, 'Replace existing Lumex Web Share firewall rules')) {
                $existing | Remove-NetFirewallRule
            }
        }

        # 1. Scoped IPv4 inbound TCP 443 allow rule — CREATED DISABLED BY DEFAULT.
        if ($PSCmdlet.ShouldProcess($allowRuleName, "Create DISABLED IPv4 TCP $localPort inbound rule for '$resolvedCaddyExe' ($Profile profile)")) {
            New-NetFirewallRule `
                -DisplayName $allowRuleName `
                -Group $ruleGroup `
                -Description "Lumex Web Share HTTPS edge (IPv4 TCP $localPort only). Keep disabled until controlled external trial." `
                -Direction Inbound `
                -Action Allow `
                -Protocol TCP `
                -LocalPort $localPort `
                -RemoteAddress '0.0.0.0-255.255.255.255' `
                -Program $resolvedCaddyExe `
                -Profile $Profile `
                -Enabled False | Out-Null
        }

        # 2. Explicit IPv6 inbound TCP 443 block rule — ALWAYS ENABLED (no AAAA / IPv6 ingress in v1).
        if ($PSCmdlet.ShouldProcess($blockIpv6RuleName, "Create ENABLED IPv6 TCP $localPort inbound block rule for '$resolvedCaddyExe'")) {
            New-NetFirewallRule `
                -DisplayName $blockIpv6RuleName `
                -Group $ruleGroup `
                -Description "Blocks inbound IPv6 TCP $localPort for Lumex Web Share (IPv6 ingress disabled in v1)." `
                -Direction Inbound `
                -Action Block `
                -Protocol TCP `
                -LocalPort $localPort `
                -RemoteAddress '::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff' `
                -Program $resolvedCaddyExe `
                -Profile Any `
                -Enabled True | Out-Null
        }

        Write-Output "Prepared scoped firewall rules: '$allowRuleName' (DISABLED) and '$blockIpv6RuleName' (ENABLED)."
    }

    'Enable' {
        $allowRule = Get-NetFirewallRule -DisplayName $allowRuleName -ErrorAction SilentlyContinue
        if (-not $allowRule) {
            throw "Firewall rule '$allowRuleName' not found. Run -Action Prepare first."
        }
        $blockRule = Get-NetFirewallRule -DisplayName $blockIpv6RuleName -ErrorAction SilentlyContinue
        if (-not $blockRule -or $blockRule.Enabled -ne 'True') {
            throw "Refusing to enable IPv4 allow rule while IPv6 block rule '$blockIpv6RuleName' is missing or disabled. Re-run -Action Prepare."
        }
        if ($PSCmdlet.ShouldProcess($allowRuleName, 'Enable inbound IPv4 TCP 443 rule for Caddy')) {
            Enable-NetFirewallRule -DisplayName $allowRuleName
        }
        Write-Output "Enabled '$allowRuleName' (IPv4 TCP $localPort only; IPv6 remains blocked)."
    }

    'Disable' {
        $allowRule = Get-NetFirewallRule -DisplayName $allowRuleName -ErrorAction SilentlyContinue
        if ($allowRule) {
            if ($PSCmdlet.ShouldProcess($allowRuleName, 'Disable inbound IPv4 TCP 443 rule for Caddy')) {
                Disable-NetFirewallRule -DisplayName $allowRuleName
            }
            Write-Output "Disabled '$allowRuleName'."
        } else {
            Write-Output "Rule '$allowRuleName' is not installed; nothing to disable."
        }
    }

    'Remove' {
        $rules = Get-NetFirewallRule -DisplayName $allowRuleName, $blockIpv6RuleName -ErrorAction SilentlyContinue
        if ($rules) {
            if ($PSCmdlet.ShouldProcess(($rules.DisplayName -join ', '), 'Remove ONLY Lumex Web Share firewall rules')) {
                $rules | Remove-NetFirewallRule
            }
            Write-Output "Removed Lumex Web Share firewall rules. Unrelated firewall rules were not modified."
        } else {
            Write-Output "No Lumex Web Share firewall rules found; nothing to remove."
        }
    }
}
