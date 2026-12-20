#Requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Shared helpers for Lumex Web Share Windows hosting scripts.
# Compatible with Windows PowerShell 5.1 and PowerShell 7+.

function Get-LumexServiceLayout {
    param(
        [Parameter()]
        [string]$LayoutPath = (Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'config\service-layout.json')
    )
    if (-not (Test-Path -LiteralPath $LayoutPath)) {
        throw "Service layout manifest not found: $LayoutPath"
    }
    return (Get-Content -LiteralPath $LayoutPath -Raw -Encoding UTF8 | ConvertFrom-Json)
}

function Assert-LumexWindows {
    if ($env:OS -ne 'Windows_NT') {
        throw "This script must run on Windows (detected OS: '$($env:OS)')."
    }
}

function Assert-LumexAdministrator {
    Assert-LumexWindows
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw "Administrator privileges are required. Re-run from an elevated PowerShell prompt."
    }
}

function Test-LumexHostname {
    param(
        [Parameter(Mandatory)]
        [string]$Hostname
    )
    $cleaned = $Hostname.Trim().ToLowerInvariant().TrimEnd('.')
    if ([string]::IsNullOrWhiteSpace($cleaned) -or $cleaned.Length -gt 253) {
        return $false
    }
    return $cleaned -match '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
}

function New-LumexHexSecret {
    param(
        [Parameter()]
        [ValidateRange(32, 128)]
        [int]$Bytes = 32
    )
    $buffer = New-Object byte[] $Bytes
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $rng.GetBytes($buffer)
    } finally {
        $rng.Dispose()
    }
    return ([System.BitConverter]::ToString($buffer).Replace('-', '').ToLowerInvariant())
}

function Write-LumexUtf8NoBom {
    param(
        [Parameter(Mandatory)]
        [string]$Path,
        [Parameter(Mandatory)]
        [string]$Content
    )
    $parent = Split-Path -Path $Path -Parent
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Ensure-LumexDirectory {
    param(
        [Parameter(Mandatory)]
        [string]$Path
    )
    if (-not (Test-Path -LiteralPath $Path)) {
        New-Item -ItemType Directory -Path $Path -Force | Out-Null
    }
}

function Set-LumexRestrictedAcl {
    <#
    .SYNOPSIS
        Replaces inheritance on a file or directory with an explicit minimal NTFS DACL.
        Always grants SYSTEM:(F) and Administrators:(F), plus only the explicit grants supplied.
    #>
    [CmdletBinding(SupportsShouldProcess = $true)]
    param(
        [Parameter(Mandatory)]
        [string]$Path,

        [Parameter()]
        [string[]]$Grants = @(),

        [Parameter()]
        [switch]$IsDirectory
    )

    Assert-LumexAdministrator
    if ($WhatIfPreference) { return }
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "Cannot set ACL on missing path: $Path"
    }

    $inheritSuffix = if ($IsDirectory) { '(OI)(CI)' } else { '' }
    $icaclsArgs = @(
        $Path,
        '/inheritance:r',
        '/grant:r', "*S-1-5-18:${inheritSuffix}(F)",
        '/grant:r', "*S-1-5-32-544:${inheritSuffix}(F)"
    )

    foreach ($grant in $Grants) {
        if ([string]::IsNullOrWhiteSpace($grant)) { continue }
        # Expected format: "Principal:Right" e.g. "NT SERVICE\LumexWebShareCaddy:R" or "DOMAIN\User:M"
        $idx = $grant.LastIndexOf(':')
        if ($idx -le 0 -or $idx -ge ($grant.Length - 1)) {
            throw "Invalid ACL grant specification '$grant'. Expected '<Principal>:<Right>'."
        }
        $principal = $grant.Substring(0, $idx)
        $right = $grant.Substring($idx + 1)
        $icaclsArgs += '/grant:r'
        $icaclsArgs += "${principal}:${inheritSuffix}(${right})"
    }

    if ($PSCmdlet.ShouldProcess($Path, "Apply restricted NTFS ACL (grants: $($Grants -join ', '))")) {
        $output = & icacls.exe @icaclsArgs 2>&1
        if ($LASTEXITCODE -ne 0) {
            throw "icacls failed for '$Path' (exit $LASTEXITCODE): $($output -join ' ')"
        }
    }
}

function Read-LumexEnvFile {
    param(
        [Parameter(Mandatory)]
        [string]$Path
    )
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "Environment file not found: $Path"
    }
    $map = @{}
    foreach ($rawLine in (Get-Content -LiteralPath $Path -Encoding UTF8)) {
        $line = $rawLine.Trim()
        if (-not $line -or $line.StartsWith('#')) { continue }
        $eq = $line.IndexOf('=')
        if ($eq -le 0) { continue }
        $key = $line.Substring(0, $eq).Trim()
        $val = $line.Substring($eq + 1).Trim()
        if ($val.Length -ge 2 -and (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'")))) {
            $val = $val.Substring(1, $val.Length - 2)
        }
        $map[$key] = $val
    }
    return $map
}

function Test-LumexPublicIpv4 {
    <#
    .SYNOPSIS
        Returns $true only if the supplied string is a valid public unicast IPv4 address.
        Rejects IPv6, RFC1918 private ranges, loopback, link-local, CGNAT (100.64.0.0/10),
        multicast, documentation, and unspecified/broadcast addresses.
    #>
    param(
        [Parameter(Mandatory)]
        [string]$IpAddress
    )
    $parsed = $null
    if (-not [System.Net.IPAddress]::TryParse($IpAddress.Trim(), [ref]$parsed)) {
        return $false
    }
    if ($parsed.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
        return $false
    }
    $b = $parsed.GetAddressBytes()
    # 0.0.0.0/8 (this network)
    if ($b[0] -eq 0) { return $false }
    # 10.0.0.0/8 (RFC1918)
    if ($b[0] -eq 10) { return $false }
    # 100.64.0.0/10 (CGNAT / Tailscale)
    if ($b[0] -eq 100 -and $b[1] -ge 64 -and $b[1] -le 127) { return $false }
    # 127.0.0.0/8 (loopback)
    if ($b[0] -eq 127) { return $false }
    # 169.254.0.0/16 (link-local)
    if ($b[0] -eq 169 -and $b[1] -eq 254) { return $false }
    # 172.16.0.0/12 (RFC1918)
    if ($b[0] -eq 172 -and $b[1] -ge 16 -and $b[1] -le 31) { return $false }
    # 192.0.0.0/24, 192.0.2.0/24 (TEST-NET-1), 192.168.0.0/16 (RFC1918)
    if ($b[0] -eq 192 -and $b[1] -eq 0 -and ($b[2] -eq 0 -or $b[2] -eq 2)) { return $false }
    if ($b[0] -eq 192 -and $b[1] -eq 168) { return $false }
    # 198.18.0.0/15 (benchmarking), 198.51.100.0/24 (TEST-NET-2)
    if ($b[0] -eq 198 -and ($b[1] -eq 18 -or $b[1] -eq 19)) { return $false }
    if ($b[0] -eq 198 -and $b[1] -eq 51 -and $b[2] -eq 100) { return $false }
    # 203.0.113.0/24 (TEST-NET-3)
    if ($b[0] -eq 203 -and $b[1] -eq 0 -and $b[2] -eq 113) { return $false }
    # 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
    if ($b[0] -ge 224) { return $false }

    return $true
}

function Get-LumexManagementHeaders {
    param([Parameter(Mandatory)][string]$BaseDir)
    $path = Join-Path $BaseDir 'shared-auth\management-key.txt'
    # Same rule as the gateway and Lumex: 32+ printable ASCII characters, any BOM stripped.
    $key = (Get-Content -LiteralPath $path -Raw -Encoding UTF8).TrimStart([char]0xFEFF).Trim()
    if ($key.Length -lt 32 -or $key -cnotmatch '^[\x21-\x7e]+$') { throw 'Invalid gateway management key.' }
    return @{ 'X-Lumex-Management-Key' = $key }
}
