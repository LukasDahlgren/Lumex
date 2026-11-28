# gplay - Stream and play a movie directly in mpv (0 GB local disk space)

. "$PSScriptRoot\_gcommon.ps1"

if ($args.Count -ge 1 -and ($args[0] -in '-h', '--help')) {
    @"
Usage: gplay [URL | SEARCH_TERM]

Play a movie from $($script:REMOTE) in mpv with 0 GB local disk space.
  - Pass an http(s):// URL to play it directly in mpv.
  - Pass a movie name or partial search term to find and stream it automatically.
  - Pass nothing to pick from your library interactively.

Examples:
  gplay
  gplay dune
  gplay "http://127.0.0.1:8080/Movie.mkv"
"@
    exit 0
}

$mpvPath = Resolve-Mpv

if ($args.Count -ge 1 -and ([string]$args[0] -match '^https?://')) {
    & $mpvPath @args
    exit $LASTEXITCODE
}

Require-Rclone

$query = ($args -join ' ').Trim()
$movie = Pick-Movie -Query $query
if (-not $movie) { exit 1 }

$encoded = Encode-RemotePath -RelativePath $movie
$port = Get-Random -Minimum 18080 -Maximum 28080

Write-Host "Starting local decrypt stream for: $movie" -ForegroundColor Cyan
$rcloneProc = Start-Process -FilePath "rclone" `
    -ArgumentList @("serve", "http", $script:REMOTE, "--addr", "127.0.0.1:$port", "--buffer-size", "128M", "--read-only") `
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
    & $mpvPath $streamUrl
} finally {
    if ($rcloneProc -and -not $rcloneProc.HasExited) {
        Stop-Process -Id $rcloneProc.Id -Force -ErrorAction SilentlyContinue
    }
}
