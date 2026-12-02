# gplay - Stream and play a movie directly in mpv (0 GB local disk space)

. "$PSScriptRoot\_gcommon.ps1"

$mpvSafetyArgs = @(
    "--config=no",
    "--load-scripts=no",
    "--ytdl=no",
    "--access-references=no",
    "--load-unsafe-playlists=no",
    "--sub-auto=no",
    "--audio-file-auto=no",
    "--cover-art-auto=no"
)

if ($args.Count -ge 1 -and ($args[0] -in '-h', '--help')) {
    @"
Usage: gplay [URL | SEARCH_TERM] [--refresh]

Play a movie from $($script:REMOTE) in mpv with 0 GB local disk space.
  - Uses local library-cache.json to pick without scanning Google Drive.
  - Verifies the selected file on Drive right before streaming.
  - Pass --refresh to force a fresh library sync from Google Drive first.
  - Pass an https:// or loopback http:// URL to play it directly in mpv.

Examples:
  gplay
  gplay dune
  gplay --refresh dune
  gplay "http://127.0.0.1:8080/Movie.mkv"
"@
    exit 0
}

$mpvPath = Resolve-Mpv

if ($args.Count -ge 1 -and ([string]$args[0] -match '^https?://')) {
    $directUrl = [string]$args[0]
    if ($directUrl -match '^http://' -and $directUrl -notmatch '^http://(127\.0\.0\.1|localhost)(:[0-9]+)?(/|$)') {
        Write-Host "Error: Refusing plaintext non-loopback HTTP URL. Use https:// instead." -ForegroundColor Red
        exit 1
    }
    $extraArgs = if ($args.Count -gt 1) { $args[1..($args.Count - 1)] } else { @() }
    & $mpvPath @mpvSafetyArgs -- $directUrl @extraArgs
    exit $LASTEXITCODE
}

Require-Rclone

$refresh = $false
$queryParts = [System.Collections.Generic.List[string]]::new()
foreach ($a in $args) {
    $s = [string]$a
    if ($s -in '-r', '--refresh') {
        $refresh = $true
    } else {
        $queryParts.Add($s)
    }
}

$query = ($queryParts -join ' ').Trim()
$movie = Pick-Movie -Query $query -Refresh:$refresh
if (-not $movie) { exit 1 }

Write-Host "Checking Google Drive for: $movie" -ForegroundColor DarkGray
$check = Test-RemoteFileExists -RelativePath $movie
if (-not $check.Exists) {
    if ($check.Missing) {
        Write-Host "Error: '$movie' was not found on Google Drive (moved or deleted?)." -ForegroundColor Red
        Write-Host "Run 'gplay --refresh' (or click Sync Drive in gwatch) to update your local cache." -ForegroundColor Yellow
    } else {
        Write-Host "Error: Could not verify file on Google Drive: $($check.Error)" -ForegroundColor Red
    }
    exit 1
}

$encoded = Encode-RemotePath -RelativePath $movie
$port = Get-Random -Minimum 18080 -Maximum 28080

$diagnosticArgs = @()
if ($env:GWATCH_TRACE_DRIVE -eq '1') {
    $diagnosticDir = Join-Path $env:TEMP 'gwatch-diagnostics'
    New-Item -ItemType Directory -Force -Path $diagnosticDir | Out-Null
    $diagnosticLog = Join-Path $diagnosticDir ('gplay-rclone-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.log')
    $diagnosticArgs = @('--use-json-log', '--log-level', 'INFO', '--log-file', ('"' + $diagnosticLog + '"'))
    Write-Host "Streaming diagnostics: $diagnosticLog" -ForegroundColor DarkGray
}

Write-Host "Starting local decrypt stream for: $movie" -ForegroundColor Cyan
$serveArgs = @(
    "serve", "http", $script:REMOTE, "--addr", "127.0.0.1:$port",
    "--buffer-size", "16M", "--vfs-cache-mode", "off",
    "--vfs-read-chunk-size", "128M", "--vfs-read-chunk-size-limit", "2G", "--vfs-read-chunk-streams", "0",
    "--dir-cache-time", "1h", "--poll-interval", "0", "--read-only"
)
$rcloneProc = Start-Process -FilePath "rclone" `
    -ArgumentList ($serveArgs + $diagnosticArgs) `
    -PassThru -WindowStyle Hidden

try {
    # Wait up to 10s for local HTTP server to listen
    $ready = $false
    for ($i = 0; $i -lt 50; $i++) {
        if ($rcloneProc.HasExited) {
            Write-Host "Error: rclone serve failed to start." -ForegroundColor Red
            exit 1
        }
        try {
            $client = New-Object System.Net.Sockets.TcpClient
            $client.Connect("127.0.0.1", $port)
            $client.Close()
            $ready = $true
            break
        } catch {
            Start-Sleep -Milliseconds 200
        }
    }

    if (-not $ready) {
        Write-Host "Error: Timed out waiting for rclone serve." -ForegroundColor Red
        exit 1
    }

    $streamUrl = "http://127.0.0.1:$port/$encoded"
    Write-Host "Launching mpv..." -ForegroundColor Green
    # A pipeline makes PowerShell wait for GUI executables such as mpv.exe.
    # Keep rclone alive until the player exits, then run the cleanup below.
    & $mpvPath @mpvSafetyArgs -- $streamUrl | Out-Host
} finally {
    if ($rcloneProc -and -not $rcloneProc.HasExited) {
        Stop-Process -Id $rcloneProc.Id -Force -ErrorAction SilentlyContinue
    }
}
