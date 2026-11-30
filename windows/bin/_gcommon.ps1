# Shared helpers for gmovie streaming scripts (Windows PowerShell)

$script:GMOVIE_REMOTE       = if ($env:GMOVIE_REMOTE)       { $env:GMOVIE_REMOTE.TrimEnd(':') }       else { 'movies-crypt' }
$script:GMOVIE_DRIVE_REMOTE = if ($env:GMOVIE_DRIVE_REMOTE) { $env:GMOVIE_DRIVE_REMOTE.TrimEnd(':') } else { 'gdrive' }
$script:GMOVIE_PORT         = if ($env:GMOVIE_PORT)         { [int]$env:GMOVIE_PORT }                 else { 8080 }
$script:GMOVIE_DLNA_NAME    = if ($env:GMOVIE_DLNA_NAME)    { $env:GMOVIE_DLNA_NAME }                 else { 'My Movies' }

$script:REMOTE       = "$($script:GMOVIE_REMOTE):"
$script:DRIVE_REMOTE = "$($script:GMOVIE_DRIVE_REMOTE):"
$script:REPO_ROOT    = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

function Require-Rclone {
    if (-not (Get-Command rclone -ErrorAction SilentlyContinue)) {
        Write-Host "Error: 'rclone' was not found in PATH." -ForegroundColor Red
        Write-Host "Install it on Windows with: winget install Rclone.Rclone" -ForegroundColor Yellow
        exit 1
    }
}

function Get-RcloneRcArgs {
    # Bind a localhost-only ephemeral RC port so gwatch can display live speed, % and ETA
    try {
        $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
        $listener.Start()
        $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
        $listener.Stop()
        return @("--rc", "--rc-no-auth", "--rc-addr", "127.0.0.1:$port")
    } catch {
        return @()
    }
}

function Resolve-Mpv {
    # Prefer portable mpv.exe in repo root, then explicit mpv.exe in PATH
    # (Avoids broken WinGet mpv.COM shims that shadow mpv.exe via PATHEXT)
    $localMpv = Join-Path $script:REPO_ROOT "mpv.exe"
    if (Test-Path $localMpv) { return $localMpv }

    $inPath = Get-Command mpv.exe -ErrorAction SilentlyContinue
    if ($inPath) { return $inPath.Source }

    Write-Host "Error: 'mpv.exe' was not found in PATH or at $localMpv." -ForegroundColor Red
    Write-Host "Install it with: winget install mpv.net   (or place mpv.exe in $script:REPO_ROOT)" -ForegroundColor Yellow
    exit 1
}

function Format-HumanSize {
    param([long]$Bytes)
    $units = @('B', 'KB', 'MB', 'GB', 'TB')
    $size = [double]$Bytes
    $i = 0
    while ($size -ge 1024 -and $i -lt ($units.Length - 1)) {
        $size /= 1024
        $i++
    }
    if ($i -eq 0) { return "{0} {1}" -f [long]$size, $units[$i] }
    return "{0:N2} {1}" -f $size, $units[$i]
}

function Encode-RemotePath {
    param([string]$RelativePath)
    $segments = $RelativePath -split '/'
    $encoded = $segments | ForEach-Object { [System.Uri]::EscapeDataString($_) }
    return ($encoded -join '/')
}

function Get-LibraryCachePath {
    return (Join-Path $script:REPO_ROOT "library-cache.json")
}

function Read-CachedMovieList {
    $cachePath = Get-LibraryCachePath
    if (-not (Test-Path $cachePath)) { return @() }
    try {
        $raw = Get-Content -Path $cachePath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($raw -and $raw.files) {
            return @($raw.files | ForEach-Object { $_.Path } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Sort-Object)
        }
    } catch {}
    return @()
}

function Sync-LibraryCache {
    $jsonText = (& rclone lsjson -R --files-only --fast-list $script:REMOTE 2>$null) -join "`n"
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($jsonText)) { return @() }
    try {
        $items = @($jsonText | ConvertFrom-Json)
        $cleanFiles = @($items | Where-Object { $_.Path } | ForEach-Object {
            [ordered]@{
                Path     = [string]$_.Path
                Name     = if ($_.Name) { [string]$_.Name } else { ([string]$_.Path -split '/')[-1] }
                Size     = if ($null -ne $_.Size) { [long]$_.Size } else { 0 }
                ModTime  = if ($_.ModTime) { [string]$_.ModTime } else { "" }
                MimeType = if ($_.MimeType) { [string]$_.MimeType } else { "" }
            }
        })
        $cachePath = Get-LibraryCachePath
        $existingSpace = $null
        if (Test-Path $cachePath) {
            try {
                $prev = Get-Content -Path $cachePath -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($prev -and $prev.space) { $existingSpace = $prev.space }
            } catch {}
        }
        $payload = [ordered]@{
            version        = 1
            remote         = $script:REMOTE
            syncedAt       = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
            seededFromMeta = $false
            space          = $existingSpace
            files          = $cleanFiles
        }
        $payload | ConvertTo-Json -Depth 5 | Set-Content -Path $cachePath -Encoding UTF8
        return @($cleanFiles | ForEach-Object { $_.Path } | Sort-Object)
    } catch {
        return @()
    }
}

function Remove-LibraryCacheItem {
    param([string]$RelativePath)
    $cachePath = Get-LibraryCachePath
    if (-not (Test-Path $cachePath) -or [string]::IsNullOrWhiteSpace($RelativePath)) { return }
    try {
        $raw = Get-Content -Path $cachePath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($raw -and $raw.files) {
            $cleanTarget = $RelativePath.TrimStart('/')
            $raw.files = @($raw.files | Where-Object { $_.Path -ne $cleanTarget })
            $raw | ConvertTo-Json -Depth 5 | Set-Content -Path $cachePath -Encoding UTF8
        }
    } catch {}
}

function Test-RemoteFileExists {
    param([string]$RelativePath)
    $cleanPath = $RelativePath.TrimStart('/')
    $out = (& rclone lsjson --stat "$($script:REMOTE)$cleanPath" 2>&1)
    if ($LASTEXITCODE -eq 0) {
        return @{ Exists = $true; Missing = $false; Error = "" }
    }
    $errText = ($out | Out-String).Trim()
    $low = $errText.ToLowerInvariant()
    $isAuthOrNet = ($low -match 'token|oauth|invalid_grant|unauthorized|401|403|429|rate limit|timeout|no such host|connection refused')
    $isMissing = (-not $isAuthOrNet) -and (($LASTEXITCODE -in 3, 4) -or ($low -match 'object not found|file not found|directory not found|not found|doesn''t exist|does not exist'))
    return @{ Exists = $false; Missing = $isMissing; Error = $errText }
}

function Pick-Movie {
    param(
        [string]$Query = "",
        [switch]$Refresh
    )

    $files = @()
    if ($Refresh) {
        $files = @(Sync-LibraryCache)
    } else {
        $files = @(Read-CachedMovieList)
    }
    if ($files.Count -eq 0) {
        Write-Host "No cached movies. Click Sync Drive in GWatch or run 'gls --refresh' to scan Drive explicitly." -ForegroundColor Yellow
        return $null
    }

    $matches = @()
    if (-not [string]::IsNullOrWhiteSpace($Query)) {
        foreach ($f in $files) {
            if ($f -eq $Query) { return $f }
        }
        $matches = @($files | Where-Object { $_ -ilike "*$Query*" })
        if ($matches.Count -eq 0) {
            Write-Host "Error: No movie matching '$Query' found in $($script:REMOTE)" -ForegroundColor Red
            return $null
        }
        if ($matches.Count -eq 1) {
            return $matches[0]
        }
    } else {
        $matches = $files
    }

    # Use fzf if available
    if (Get-Command fzf -ErrorAction SilentlyContinue) {
        $chosen = $matches | & fzf --height=40% --reverse --prompt="Movie > "
        if ([string]::IsNullOrWhiteSpace($chosen)) { return $null }
        return $chosen.Trim()
    }

    Write-Host "Select a movie:" -ForegroundColor Cyan
    for ($i = 0; $i -lt $matches.Count; $i++) {
        Write-Host ("  [{0}] " -f ($i + 1)) -ForegroundColor Yellow -NoNewline
        Write-Host $matches[$i]
    }

    while ($true) {
        $choice = Read-Host "Enter number (1-$($matches.Count), or q to cancel)"
        if ($choice -match '^[qQ]$' -or [string]::IsNullOrWhiteSpace($choice)) { return $null }
        $num = 0
        if ([int]::TryParse($choice, [ref]$num) -and $num -ge 1 -and $num -le $matches.Count) {
            return $matches[$num - 1]
        }
        Write-Host "Invalid selection." -ForegroundColor Yellow
    }
}
