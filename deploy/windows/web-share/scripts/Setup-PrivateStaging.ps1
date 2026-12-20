#Requires -Version 5.1
<#
.SYNOPSIS
    Prepares a private, offline/LAN Windows staging layout for Lumex Web Share.

.DESCRIPTION
    Creates the isolated directory hierarchy under C:\ProgramData\Lumex\web-share (or -BaseDir),
    generates fresh local secrets (separate edge key and backend service key), creates a
    private self-signed staging TLS certificate (no ACME, no internet calls), renders the
    staging Caddyfile and env files, and optionally prepares the DISABLED firewall rule.

    Safety invariants:
      - NEVER opens port 80 or port 47100.
      - NEVER enables an inbound internet firewall rule.
      - NEVER modifies DNS records or home router settings.
      - NEVER starts Lumex Desktop or enables automatic Windows sign-in.

.EXAMPLE
    .\Setup-PrivateStaging.ps1 -Hostname 'lumex-staging.local' -BindAddress '127.0.0.1' -WhatIf
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [Parameter()]
    [string]$Hostname = 'lumex-staging.local',

    [Parameter()]
    [ValidatePattern('^(127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.\d{1,3}\.\d{1,3})$')]
    [string]$BindAddress = '127.0.0.1',

    [Parameter()]
    [ValidateRange(443, 65535)]
    [int]$HttpsPort = 443,

    [Parameter()]
    [string]$BaseDir,

    [Parameter()]
    [string]$CaddyExePath,

    [Parameter()]
    [string]$WinSWPath,

    [Parameter()]
    [string]$NodeExePath,

    [Parameter()]
    [switch]$ForceRotateSecrets,

    [Parameter()]
    [switch]$PrepareDisabledFirewallRule
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\Common.ps1')

Assert-LumexAdministrator
if (-not (Test-LumexHostname -Hostname $Hostname)) {
    throw "Invalid staging hostname: '$Hostname'"
}

$layout = Get-LumexServiceLayout
if (-not $BaseDir) {
    $BaseDir = $layout.baseDir
}

if ([bool]$WinSWPath -ne [bool]$NodeExePath) {
    throw 'Supply both WinSWPath and NodeExePath to stage the gateway service.'
}
if ($WinSWPath) {
    $WinSWPath = (Resolve-Path -LiteralPath $WinSWPath).Path
    $NodeExePath = (Resolve-Path -LiteralPath $NodeExePath).Path
}

$deployRoot = Split-Path $PSScriptRoot -Parent
$stagingTemplate = Join-Path $deployRoot 'caddy\Caddyfile.staging.template'
$boundarySnippet = Join-Path $deployRoot 'caddy\lumex-boundary.caddy'

if (-not (Test-Path -LiteralPath $stagingTemplate) -or -not (Test-Path -LiteralPath $boundarySnippet)) {
    throw "Missing Caddy templates under '$deployRoot\caddy'."
}

$caddyConfigDir   = Join-Path $BaseDir 'caddy\config'
$caddyDataDir     = Join-Path $BaseDir 'caddy\data'
$caddyLogDir      = Join-Path $BaseDir 'caddy\logs'
$gatewayConfigDir = Join-Path $BaseDir 'gateway\config'
$gatewayStateDir  = Join-Path $BaseDir 'gateway\state'
$gatewayLogDir    = Join-Path $BaseDir 'gateway\logs'
$sharedAuthDir    = Join-Path $BaseDir 'shared-auth'
$dnsUpdaterDir    = Join-Path $BaseDir 'dns-updater'

foreach ($dir in @($BaseDir, $caddyConfigDir, $caddyDataDir, $caddyLogDir, $gatewayConfigDir, $gatewayStateDir, $gatewayLogDir, $sharedAuthDir, $dnsUpdaterDir)) {
    if ($PSCmdlet.ShouldProcess($dir, 'Create staging directory')) {
        Ensure-LumexDirectory -Path $dir
        Set-LumexRestrictedAcl -Path $dir -IsDirectory -Grants @()
    }
}

# Copy staging Caddyfile and shared boundary snippet verbatim (env vars supply runtime values).
$targetCaddyfile = Join-Path $caddyConfigDir 'Caddyfile'
$targetSnippet   = Join-Path $caddyConfigDir 'lumex-boundary.caddy'
if ($PSCmdlet.ShouldProcess($targetCaddyfile, 'Install staging Caddyfile and shared boundary snippet')) {
    Copy-Item -LiteralPath $stagingTemplate -Destination $targetCaddyfile -Force
    Copy-Item -LiteralPath $boundarySnippet -Destination $targetSnippet -Force
}

# Generate private self-signed staging TLS cert via OpenSSL or PowerShell New-SelfSignedCertificate.
$certPath = Join-Path $caddyDataDir 'staging-cert.pem'
$keyPath  = Join-Path $caddyDataDir 'staging-key.pem'
if (-not (Test-Path -LiteralPath $certPath) -or -not (Test-Path -LiteralPath $keyPath) -or $ForceRotateSecrets) {
    if ($PSCmdlet.ShouldProcess($certPath, "Generate private self-signed staging TLS certificate for $Hostname (30 days)")) {
        $openssl = Get-Command openssl.exe -ErrorAction SilentlyContinue
        if ($openssl) {
            & $openssl.Source req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes `
                -days 30 `
                -subj "/CN=$Hostname" `
                -addext "subjectAltName=DNS:$Hostname,IP:$BindAddress" `
                -keyout $keyPath `
                -out $certPath 2>&1 | Out-Null
            if ($LASTEXITCODE -ne 0) {
                throw "openssl failed to generate staging certificate (exit $LASTEXITCODE)."
            }
        } else {
            # Native Windows fallback using PKI module + .NET PEM export (no external tool required on Windows PowerShell 5.1+/.NET).
            $cert = New-SelfSignedCertificate `
                -DnsName $Hostname `
                -CertStoreLocation 'Cert:\LocalMachine\My' `
                -KeyAlgorithm RSA `
                -KeyLength 2048 `
                -HashAlgorithm SHA256 `
                -NotAfter (Get-Date).AddDays(30) `
                -KeyExportPolicy Exportable `
                -FriendlyName "Lumex Web Share Private Staging ($Hostname)"
            try {
                $certBase64 = [System.Convert]::ToBase64String($cert.RawData, [System.Base64FormattingOptions]::InsertLineBreaks)
                $certPem = "-----BEGIN CERTIFICATE-----`n$certBase64`n-----END CERTIFICATE-----`n"
                $rsa = [System.Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($cert)
                if ($null -eq $rsa -or -not ($rsa.PSObject.Methods.Name -contains 'ExportPkcs8PrivateKey')) {
                    throw "Install OpenSSL or run under PowerShell 7+ (.NET 6+) to export the private staging key as PEM."
                }
                $keyBytes = $rsa.ExportPkcs8PrivateKey()
                $keyBase64 = [System.Convert]::ToBase64String($keyBytes, [System.Base64FormattingOptions]::InsertLineBreaks)
                $keyPem = "-----BEGIN PRIVATE KEY-----`n$keyBase64`n-----END PRIVATE KEY-----`n"
                Write-LumexUtf8NoBom -Path $certPath -Content $certPem
                Write-LumexUtf8NoBom -Path $keyPath -Content $keyPem
            } finally {
                # Keep the private key only in the ACL-protected Caddy data directory, not left in LocalMachine\My.
                Remove-Item -LiteralPath "Cert:\LocalMachine\My\$($cert.Thumbprint)" -ErrorAction SilentlyContinue
            }
        }
    }
}

# Generate three distinct high-entropy secrets:
#   1. LUMEX_EDGE_KEY            (shared between Caddy and Gateway only)
#   2. backend-service-key.txt   (shared between Gateway and Lumex Desktop only — never readable by Caddy)
#   3. management-key.txt        (desktop management only, never on the browser path)
$caddyEnvPath   = Join-Path $caddyConfigDir 'caddy.env'
$gatewayEnvPath = Join-Path $gatewayConfigDir 'gateway.env'
$backendKeyPath = Join-Path $sharedAuthDir 'backend-service-key.txt'

$edgeKey = $null
if ((Test-Path -LiteralPath $caddyEnvPath) -and -not $ForceRotateSecrets) {
    $existingCaddyEnv = Read-LumexEnvFile -Path $caddyEnvPath
    if ($existingCaddyEnv.ContainsKey('LUMEX_EDGE_KEY') -and $existingCaddyEnv['LUMEX_EDGE_KEY'].Length -ge 32) {
        $edgeKey = $existingCaddyEnv['LUMEX_EDGE_KEY']
    }
}
if (-not $edgeKey) {
    $edgeKey = New-LumexHexSecret -Bytes 32
}

if (-not (Test-Path -LiteralPath $backendKeyPath) -or $ForceRotateSecrets) {
    $backendKey = New-LumexHexSecret -Bytes 32
    if ($PSCmdlet.ShouldProcess($backendKeyPath, 'Write new Gateway -> Lumex backend service key')) {
        Write-LumexUtf8NoBom -Path $backendKeyPath -Content "$backendKey`n"
    }
}

$caddyEnvContent = @"
# Generated by Setup-PrivateStaging.ps1 — keep ACL-restricted; never commit.
LUMEX_WEB_SHARE_HOST=$Hostname
LUMEX_EDGE_KEY=$edgeKey
LUMEX_GATEWAY_UPSTREAM=127.0.0.1:47101
LUMEX_LOG_DIR=$caddyLogDir
LUMEX_ENABLE_HSTS=false
LUMEX_BIND_ADDRESS=$BindAddress
LUMEX_HTTPS_PORT=$HttpsPort
LUMEX_TLS_CERT_FILE=$certPath
LUMEX_TLS_KEY_FILE=$keyPath
"@

# Copy only the anonymous login bundle into the gateway service's read-only config.
$loginDir = Join-Path $gatewayConfigDir 'login'
$bundle = Join-Path $deployRoot '..\..\..\app\src\web-share'
foreach ($asset in @('login.html','assets\login.css','assets\login.js','assets\tokens.css','assets\fonts\Inter.ttf')) {
    $destination = Join-Path $loginDir $asset
    if ($PSCmdlet.ShouldProcess($destination, 'Install Web Share login asset')) {
        Ensure-LumexDirectory -Path (Split-Path $destination -Parent)
        Copy-Item -LiteralPath (Join-Path $bundle $asset) -Destination $destination -Force
    }
}
$managementKeyPath = Join-Path $sharedAuthDir 'management-key.txt'
if (-not (Test-Path -LiteralPath $managementKeyPath) -or $ForceRotateSecrets) {
    if ($PSCmdlet.ShouldProcess($managementKeyPath, 'Write new Gateway management key')) {
        Write-LumexUtf8NoBom -Path $managementKeyPath -Content (New-LumexHexSecret -Bytes 32)
    }
}

$gatewayEnvContent = @"
LUMEX_GATEWAY_HOSTS=$Hostname
LUMEX_GATEWAY_LOGIN_DIR=$loginDir
LUMEX_GATEWAY_PORT=47101
LUMEX_GATEWAY_BACKEND_PORT=47102
LUMEX_GATEWAY_MANAGEMENT_PORT=47103
LUMEX_GATEWAY_EDGE_KEY=$edgeKey
LUMEX_GATEWAY_SERVICE_KEY_FILE=$backendKeyPath
LUMEX_GATEWAY_MANAGEMENT_KEY_FILE=$managementKeyPath
LUMEX_GATEWAY_STATE_DIR=$gatewayStateDir
"@

if ($PSCmdlet.ShouldProcess($caddyEnvPath, 'Write private staging caddy.env')) {
    Write-LumexUtf8NoBom -Path $caddyEnvPath -Content $caddyEnvContent
}
if ($PSCmdlet.ShouldProcess($gatewayEnvPath, 'Write private staging gateway.env')) {
    Write-LumexUtf8NoBom -Path $gatewayEnvPath -Content $gatewayEnvContent
}

# WinSW bundled mode reads the adjacent XML with the same basename. The service
# receives RX on this tree and writes only to the separate state and log trees.
if ($WinSWPath) {
    $wrapper = Join-Path $gatewayConfigDir 'LumexWebShareGateway.exe'
    $src = Join-Path $deployRoot '..\..\..\gateway\src'
    $target = Join-Path $gatewayConfigDir 'src'
    $settings = @{
        '__NODE_EXE_PATH__' = $NodeExePath
        '__GATEWAY_ENV_PATH__' = $gatewayEnvPath
        '__GATEWAY_ENTRYPOINT_PATH__' = (Join-Path $target 'main.mjs')
        '__GATEWAY_WORKDIR__' = $gatewayConfigDir
        '__GATEWAY_LOG_DIR__' = $gatewayLogDir
    }
    $xml = Get-Content -LiteralPath (Join-Path $deployRoot 'config\winsw-gateway.xml.template') -Raw
    foreach ($name in $settings.Keys) {
        $xml = $xml.Replace($name, [System.Security.SecurityElement]::Escape($settings[$name]))
    }
    if ($PSCmdlet.ShouldProcess($wrapper, 'Stage manual gateway service files without installing or starting services')) {
        Ensure-LumexDirectory -Path $target
        Get-ChildItem -LiteralPath $src -Filter '*.mjs' -File | Copy-Item -Destination $target -Force
        Copy-Item -LiteralPath $WinSWPath -Destination $wrapper -Force
        Write-LumexUtf8NoBom -Path ([IO.Path]::ChangeExtension($wrapper, 'xml')) -Content $xml
    }
}

# Validate rendered Caddyfile offline if caddy.exe was supplied.
if ($CaddyExePath) {
    if (-not (Test-Path -LiteralPath $CaddyExePath)) {
        throw "Caddy executable not found: $CaddyExePath"
    }
    if ($PSCmdlet.ShouldProcess($targetCaddyfile, 'Validate staging Caddyfile with caddy.exe')) {
        & $CaddyExePath validate --config $targetCaddyfile --adapter caddyfile --envfile $caddyEnvPath
        if ($LASTEXITCODE -ne 0) {
            throw "Caddy validation failed (exit $LASTEXITCODE)."
        }
    }
    if ($PrepareDisabledFirewallRule) {
        & (Join-Path $PSScriptRoot 'Configure-Firewall.ps1') -Action Prepare -CaddyExePath $CaddyExePath -WhatIf:$WhatIfPreference
    }
}

Write-Output "Private staging prepared under '$BaseDir' for https://${Hostname}:${HttpsPort} (bound to ${BindAddress})."
Write-Output "Next steps: run Install-Services.ps1 to bind restricted service SIDs, then test privately before any external trial."
