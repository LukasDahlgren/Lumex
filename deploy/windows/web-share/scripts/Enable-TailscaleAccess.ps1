#Requires -Version 5.1
<#
.SYNOPSIS
    One-time setup so browser streaming can switch between Tailscale only and public.

.DESCRIPTION
    1. Tells Lumex which Cloudflare token to use, so it can move the web address when the mode changes.
    2. Switches Caddy to DNS-01 certificates. The current TLS-ALPN-01 renewal needs the web address to point
       at the public internet, so it would stop working in Tailscale-only mode.

    Caddy then holds a token that can edit DNS records in the zone. Use one limited to Zone:DNS:Edit.
    The old Caddyfile, caddy.env and caddy.exe are kept beside the new ones and restored if Caddy does not start.
    Run elevated, as the Windows user who runs Lumex. Never prints the token.

.EXAMPLE
    .\Enable-TailscaleAccess.ps1 -CaddyExePath "$env:LOCALAPPDATA\Caddy\caddy.exe" -TokenFile "$env:LOCALAPPDATA\Caddy\cf-token" -WhatIf
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    # A Caddy build that includes dns.providers.cloudflare.
    [Parameter(Mandatory)][string]$CaddyExePath,
    [Parameter(Mandatory)][string]$TokenFile,
    [string]$InstalledCaddyPath = 'C:\Program Files\Caddy\caddy.exe',
    [string]$LumexDataDir = (Join-Path $env:APPDATA 'lumex')
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\Common.ps1')
if (-not $WhatIfPreference) { Assert-LumexAdministrator }

$CaddyExePath = (Resolve-Path -LiteralPath $CaddyExePath).Path
$TokenFile = (Resolve-Path -LiteralPath $TokenFile).Path
$token = (Get-Content -LiteralPath $TokenFile -Raw -Encoding UTF8).TrimStart([char]0xFEFF).Trim()
if ($token -cnotmatch '^[A-Za-z0-9_-]{20,}$') { throw 'The Cloudflare token file is empty or not a token.' }
if (-not (@(& $CaddyExePath list-modules) -contains 'dns.providers.cloudflare')) {
    throw "'$CaddyExePath' was built without dns.providers.cloudflare."
}

# It would keep moving the address back to the public one, which locks out everyone in Tailscale-only mode.
$updaters = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object {
    @($_.Actions | Where-Object { $_.PSObject.Properties['Arguments'] -and $_.Arguments -match 'Update-CloudflareDns' }).Count -gt 0
})
if ($updaters.Count -gt 0) {
    throw "Disable the scheduled task '$($updaters.TaskName -join "', '")' first. Lumex now moves the web address itself."
}

$layout = Get-LumexServiceLayout
$service = $layout.services.caddy.name
$configDir = $layout.services.caddy.directories.config
$caddyfile = Join-Path $configDir 'Caddyfile'
$envFile = Join-Path $configDir 'caddy.env'
$template = Join-Path (Split-Path $PSScriptRoot -Parent) 'caddy\Caddyfile.production-dns.template'

# Windows reports a service as stopped a little before its program exits and lets go of caddy.exe.
function Copy-WhenFree([string]$Source, [string]$Destination, [int]$TimeoutSec = 45) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ($true) {
        try {
            Copy-Item -LiteralPath $Source -Destination $Destination -Force -ErrorAction Stop
            return
        } catch [System.IO.IOException] {
            if ((Get-Date) -ge $deadline) { throw }
            Start-Sleep -Milliseconds 500
        }
    }
}

function Test-CaddyUp([int]$TimeoutSec = 20) {
    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    do {
        Start-Sleep -Seconds 1
        if ((Get-Service -Name $service).Status -eq 'Running' -and
            (Get-NetTCPConnection -State Listen -LocalPort $layout.ports.publicHttps -ErrorAction SilentlyContinue)) { return $true }
    } while ((Get-Date) -lt $deadline)
    return $false
}

$settingsFile = Join-Path $LumexDataDir 'web-share-settings.json'
if ($PSCmdlet.ShouldProcess($settingsFile, 'Set cloudflareTokenFile')) {
    if (-not (Test-Path -LiteralPath $LumexDataDir)) { throw "Lumex data folder not found: $LumexDataDir" }
    $settings = if (Test-Path -LiteralPath $settingsFile) {
        Get-Content -LiteralPath $settingsFile -Raw -Encoding UTF8 | ConvertFrom-Json
    } else { New-Object PSObject }
    $settings | Add-Member -NotePropertyName 'cloudflareTokenFile' -NotePropertyValue $TokenFile -Force
    Write-LumexUtf8NoBom -Path $settingsFile -Content ($settings | ConvertTo-Json -Depth 5)
}

if ($PSCmdlet.ShouldProcess($service, 'Switch to DNS-01 certificates and restart (cuts open streams for a few seconds)')) {
    $stamp = Get-Date -Format 'yyyyMMddHHmmss'
    $targets = @($caddyfile, $envFile, $InstalledCaddyPath)
    foreach ($file in $targets) { Copy-Item -LiteralPath $file -Destination "$file.$stamp.bak" }
    try {
        $lines = @(Get-Content -LiteralPath $envFile -Encoding UTF8 | Where-Object { $_ -notmatch '^\s*LUMEX_CF_API_TOKEN\s*=' })
        Write-LumexUtf8NoBom -Path $envFile -Content ((@($lines) + "LUMEX_CF_API_TOKEN=$token") -join "`r`n")
        Write-LumexUtf8NoBom -Path $caddyfile -Content (Get-Content -LiteralPath $template -Raw -Encoding UTF8)
        Stop-Service -Name $service
        if ($CaddyExePath -ne $InstalledCaddyPath) { Copy-WhenFree $CaddyExePath $InstalledCaddyPath }
        Start-Service -Name $service
        if (-not (Test-CaddyUp)) { throw 'Caddy did not start with the new configuration.' }
    } catch {
        $reason = $_.Exception.Message
        $notRestored = @()
        Stop-Service -Name $service -ErrorAction SilentlyContinue
        foreach ($file in $targets) {
            try { Copy-WhenFree "$file.$stamp.bak" $file } catch { $notRestored += $file }
        }
        # Always bring Caddy back, even when a file could not be restored.
        Start-Service -Name $service -ErrorAction SilentlyContinue
        $state = if (Test-CaddyUp) { 'Caddy is running again.' } else { "Caddy is NOT running. Try: Start-Service $service" }
        if ($notRestored.Count -gt 0) { $state += " Not restored: $($notRestored -join ', ') (copies end in .$stamp.bak)." }
        throw "Setup failed: $reason $state"
    }
    Write-Host "Caddy now renews certificates through Cloudflare DNS. The previous files end in .$stamp.bak."
}
