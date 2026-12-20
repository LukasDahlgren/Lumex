#Requires -Version 5.1
<#
.SYNOPSIS
    Least-privilege Cloudflare DNS-only A-record updater for Lumex Web Share.

.DESCRIPTION
    Manages ONLY the dedicated subdomain A record (e.g. lumex.lukasdahlgren.com) with
    proxied = false (DNS-only). Designed to run separately from Caddy and the gateway using
    an ACL-restricted API token file (Zone:DNS:Edit scoped to the zone).

    Safety invariants:
      - NEVER modifies the apex domain or any other record (main website stays untouched).
      - NEVER creates or modifies AAAA records (v1 is IPv4-only; warns if an AAAA exists).
      - ALWAYS enforces proxied = false (DNS-only; keeps video off Cloudflare proxy/tunnel).
      - Refuses non-public IPv4 addresses (RFC1918, CGNAT 100.64.0.0/10, loopback, IPv6)
        unless -AllowNonPublicIp is explicitly set for offline mock testing.
      - Never prints the Cloudflare API token.

.EXAMPLE
    .\Update-CloudflareDns.ps1 -Action Check -EnvFile 'C:\ProgramData\Lumex\web-share\dns-updater\dns-updater.env'
    .\Update-CloudflareDns.ps1 -Action Update -EnvFile '...\dns-updater.env' -IpAddress '198.51.100.10' -DryRun
    .\Update-CloudflareDns.ps1 -Action Rollback -EnvFile '...\dns-updater.env' -WhatIf
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Check', 'Update', 'Rollback')]
    [string]$Action,

    [Parameter()]
    [string]$EnvFile = 'C:\ProgramData\Lumex\web-share\dns-updater\dns-updater.env',

    [Parameter()]
    [string]$RecordName,

    [Parameter()]
    [string]$ZoneName,

    [Parameter()]
    [string]$TokenFile,

    [Parameter()]
    [string]$IpAddress,

    [Parameter()]
    [ValidateRange(1, 86400)]
    [int]$Ttl = 120,

    [Parameter()]
    [switch]$CreateIfMissing,

    [Parameter()]
    [switch]$DryRun,

    [Parameter()]
    [switch]$AllowNonPublicIp,

    [Parameter()]
    [string]$ApiBaseUrl = 'https://api.cloudflare.com/client/v4',

    [Parameter()]
    [string]$ExternalIpCheckUrl = 'https://api.ipify.org?format=json'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\Common.ps1')

if (Test-Path -LiteralPath $EnvFile) {
    $cfg = Read-LumexEnvFile -Path $EnvFile
    if (-not $RecordName -and $cfg.ContainsKey('LUMEX_DNS_RECORD_NAME')) { $RecordName = $cfg['LUMEX_DNS_RECORD_NAME'] }
    if (-not $ZoneName   -and $cfg.ContainsKey('LUMEX_DNS_ZONE_NAME'))   { $ZoneName   = $cfg['LUMEX_DNS_ZONE_NAME'] }
    if (-not $TokenFile  -and $cfg.ContainsKey('LUMEX_CF_TOKEN_FILE'))   { $TokenFile  = $cfg['LUMEX_CF_TOKEN_FILE'] }
    if (-not $PSBoundParameters.ContainsKey('Ttl') -and $cfg.ContainsKey('LUMEX_DNS_TTL')) {
        $Ttl = [int]$cfg['LUMEX_DNS_TTL']
    }
}

if ([string]::IsNullOrWhiteSpace($RecordName) -or [string]::IsNullOrWhiteSpace($ZoneName)) {
    throw "Both RecordName and ZoneName are required (via parameters or $EnvFile)."
}

$RecordName = $RecordName.Trim().ToLowerInvariant().TrimEnd('.')
$ZoneName   = $ZoneName.Trim().ToLowerInvariant().TrimEnd('.')

if (-not (Test-LumexHostname -Hostname $RecordName) -or -not (Test-LumexHostname -Hostname $ZoneName)) {
    throw "Invalid DNS hostname or zone name."
}

# Hard safety boundary: NEVER allow modifying the zone apex or an unrelated domain.
if ($RecordName -eq $ZoneName -or -not $RecordName.EndsWith(".$ZoneName")) {
    throw "Refusing DNS operation: RecordName '$RecordName' must be a strict subdomain under ZoneName '$ZoneName' (apex domain cannot be modified)."
}
if (($RecordName.Split('.')).Count -lt 3) {
    throw "Refusing DNS operation: RecordName '$RecordName' must have at least 3 labels."
}

if ([string]::IsNullOrWhiteSpace($TokenFile) -or -not (Test-Path -LiteralPath $TokenFile)) {
    throw "Cloudflare API token file not found: '$TokenFile'"
}
$apiToken = (Get-Content -LiteralPath $TokenFile -Raw -Encoding UTF8).Trim()
if ([string]::IsNullOrWhiteSpace($apiToken) -or $apiToken -like 'REPLACE_WITH_*') {
    throw "Cloudflare API token file is empty or contains a placeholder."
}

$base = $ApiBaseUrl.TrimEnd('/')
$isMock = $base -match '^http://127\.0\.0\.1:[0-9]{1,5}$'
if ($base -cne 'https://api.cloudflare.com/client/v4' -and -not $isMock) {
    throw 'Only the Cloudflare API or a loopback mock is allowed.'
}
if ($AllowNonPublicIp -and -not $isMock) { throw 'Test addresses require a loopback mock.' }
$headers = @{
    Authorization  = "Bearer $apiToken"
    'Content-Type' = 'application/json'
}

function Invoke-CloudflareApi {
    param(
        [Parameter(Mandatory)][string]$Method,
        [Parameter(Mandatory)][string]$Path,
        [Parameter()][hashtable]$Body
    )
    $uri = "$base$Path"
    $params = @{
        Method      = $Method
        Uri         = $uri
        Headers     = $headers
        MaximumRedirection = 0
        TimeoutSec  = 15
        ErrorAction = 'Stop'
    }
    if ($null -ne $Body) {
        $params['Body'] = ($Body | ConvertTo-Json -Compress -Depth 5)
    }
    $response = Invoke-RestMethod @params
    if (-not $response.success) {
        $errMsg = if ($response.errors) {
            ($response.errors | ForEach-Object { $_.message }) -join '; '
        } else {
            'unknown Cloudflare API error'
        }
        throw "Cloudflare API error on $Method ${Path}: $errMsg"
    }
    return $response.result
}

# 1. Resolve Zone ID for the configured zone only.
$zones = @(Invoke-CloudflareApi -Method 'GET' -Path "/zones?name=$([Uri]::EscapeDataString($ZoneName))")
if ($zones.Count -ne 1) {
    throw "Expected exactly 1 Cloudflare zone matching '$ZoneName', found $($zones.Count)."
}
$zoneId = [string]$zones[0].id

# 2. Inspect existing A and AAAA records for the dedicated subdomain.
$aRecords = @(Invoke-CloudflareApi -Method 'GET' -Path "/zones/$zoneId/dns_records?type=A&name=$([Uri]::EscapeDataString($RecordName))")
$aaaaRecords = @(Invoke-CloudflareApi -Method 'GET' -Path "/zones/$zoneId/dns_records?type=AAAA&name=$([Uri]::EscapeDataString($RecordName))")

if ($aaaaRecords.Count -gt 0) {
    Write-Warning "Found $($aaaaRecords.Count) AAAA record(s) for '$RecordName'. Lumex Web Share v1 requires IPv4-only (no AAAA). Remove AAAA before enabling public access."
}

if ($Action -eq 'Check') {
    [PSCustomObject]@{
        RecordName    = $RecordName
        ZoneName      = $ZoneName
        ARecordCount  = $aRecords.Count
        AAAACount     = $aaaaRecords.Count
        Proxied       = if ($aRecords.Count -eq 1) { [bool]$aRecords[0].proxied } else { $null }
        Ttl           = if ($aRecords.Count -eq 1) { [int]$aRecords[0].ttl } else { $null }
        HasRecord     = ($aRecords.Count -gt 0)
    }
    return
}

$recordMarker = 'Lumex Web Share DNS-only A record (IPv4 only)'
if ($Action -eq 'Update' -and $aaaaRecords.Count -gt 0) { throw 'Resolve the conflicting AAAA record before publishing.' }
foreach ($candidate in $aRecords) {
    if ($candidate.name -ne $RecordName -or $candidate.type -ne 'A' -or $candidate.proxied -or
        -not $candidate.PSObject.Properties['comment'] -or $candidate.comment -cne $recordMarker) {
        throw 'Refusing to modify a record without the Lumex ownership marker or with unexpected settings.'
    }
}

if ($Action -eq 'Rollback') {
    if ($aRecords.Count -eq 0) {
        Write-Output "Rollback no-op: no A record exists for '$RecordName'."
        return
    }
    if ($aRecords.Count -gt 1) {
        throw "Refusing automated rollback: expected 1 A record for '$RecordName', found $($aRecords.Count)."
    }
    $record = $aRecords[0]
    if ($DryRun) {
        Write-Output "[DryRun] Would DELETE DNS-only A record '$RecordName' (id=$($record.id)) in zone '$ZoneName'."
        return
    }
    if ($PSCmdlet.ShouldProcess($RecordName, "Delete ONLY trial A record (id=$($record.id)) in zone '$ZoneName'")) {
        Invoke-CloudflareApi -Method 'DELETE' -Path "/zones/$zoneId/dns_records/$($record.id)" | Out-Null
        Write-Output "Deleted A record for '$RecordName'. Apex '$ZoneName' and all other records were untouched."
    }
    return
}

# Action = Update
if ([string]::IsNullOrWhiteSpace($IpAddress)) {
    $ipResp = Invoke-RestMethod -Method 'GET' -Uri $ExternalIpCheckUrl -TimeoutSec 10
    $IpAddress = [string]$ipResp.ip
}

if (-not $AllowNonPublicIp) {
    if (-not (Test-LumexPublicIpv4 -IpAddress $IpAddress)) {
        throw "Refusing DNS update: detected address is not a public unicast IPv4 address (possible RFC1918, IPv6, or CGNAT). Recheck WAN IPv4 before publishing."
    }
} else {
    $parsed = $null
    if (-not [System.Net.IPAddress]::TryParse($IpAddress, [ref]$parsed) -or $parsed.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) {
        throw "Refusing DNS update: address must be IPv4 (no AAAA/IPv6 in v1)."
    }
}

$payload = @{
    type    = 'A'
    name    = $RecordName
    content = $IpAddress
    ttl     = $Ttl
    proxied = $false
    comment = $recordMarker
}

if ($aRecords.Count -eq 0) {
    if (-not $CreateIfMissing) {
        throw "No existing A record found for '$RecordName'. Pass -CreateIfMissing explicitly during controlled trial step 2."
    }
    if ($DryRun) {
        Write-Output "[DryRun] Would CREATE DNS-only (proxied=false) A record for '$RecordName' (ttl=$Ttl)."
        return
    }
    if ($PSCmdlet.ShouldProcess($RecordName, "Create DNS-only A record (proxied=false, ttl=$Ttl)")) {
        Invoke-CloudflareApi -Method 'POST' -Path "/zones/$zoneId/dns_records" -Body $payload | Out-Null
        Write-Output "Created DNS-only A record for '$RecordName' (proxied=false, ttl=$Ttl)."
    }
    return
}

if ($aRecords.Count -gt 1) {
    throw "Refusing update: expected 1 A record for '$RecordName', found $($aRecords.Count)."
}

$existing = $aRecords[0]
if ($existing.content -eq $IpAddress -and ($existing.proxied -eq $false) -and ([int]$existing.ttl -eq $Ttl)) {
    Write-Output "DNS-only A record for '$RecordName' is already up to date (proxied=false, ttl=$Ttl)."
    return
}

if ($DryRun) {
    Write-Output "[DryRun] Would PATCH DNS-only (proxied=false) A record for '$RecordName' (id=$($existing.id), ttl=$Ttl)."
    return
}

if ($PSCmdlet.ShouldProcess($RecordName, "Update DNS-only A record (id=$($existing.id), proxied=false, ttl=$Ttl)")) {
    Invoke-CloudflareApi -Method 'PATCH' -Path "/zones/$zoneId/dns_records/$($existing.id)" -Body $payload | Out-Null
    Write-Output "Updated DNS-only A record for '$RecordName' (proxied=false, ttl=$Ttl)."
}
