# gserve - Start local HTTP streaming server for movies-crypt: (0 GB disk space)

. "$PSScriptRoot\_gcommon.ps1"

function Show-Usage {
    @"
Usage: gserve [PORT] [OPTIONS]

Start a local HTTP server that decrypts $($script:REMOTE) on the fly (0 GB local disk).

Options:
  -o, --open      Open the server URL in your default browser
  --lan           Listen on 0.0.0.0 so other devices on your Wi-Fi/LAN can stream
  -h, --help      Show this help

Examples:
  gserve
  gserve 9090 --open
  gserve --lan
"@
}

Require-Rclone

$port = $script:GMOVIE_PORT
$bindHost = "127.0.0.1"
$openBrowser = $false

foreach ($a in $args) {
    $s = [string]$a
    switch -Regex ($s) {
        '^(-h|--help)$' { Show-Usage; exit 0 }
        '^(-o|--open)$' { $openBrowser = $true }
        '^--lan$'       { $bindHost = "0.0.0.0" }
        '^\d+$'         { $port = [int]$s }
        default {
            Write-Host "Error: Unknown option: $s" -ForegroundColor Red
            Show-Usage
            exit 1
        }
    }
}

$url = "http://127.0.0.1:$port"

Write-Host "=== Encrypted Google Drive -> HTTP Stream ===" -ForegroundColor Cyan
Write-Host "URL    : $url" -ForegroundColor Green
if ($bindHost -eq "0.0.0.0") {
    $lanIp = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } |
        Select-Object -First 1 -ExpandProperty IPAddress)
    if ($lanIp) {
        Write-Host "LAN    : http://${lanIp}:$port" -ForegroundColor Green
    }
}
Write-Host "Remote : $($script:REMOTE)" -ForegroundColor DarkGray
Write-Host "Press Ctrl + C to stop.`n" -ForegroundColor DarkGray

if ($openBrowser) {
    Start-Job -ScriptBlock { param($u) Start-Sleep -Seconds 1; Start-Process $u } -ArgumentList $url | Out-Null
}

& rclone serve http $script:REMOTE `
    --addr "${bindHost}:$port" `
    --buffer-size 128M `
    --vfs-cache-mode off `
    --vfs-read-chunk-size 128M `
    --vfs-read-chunk-size-limit 2G `
    --vfs-read-chunk-streams 0 `
    --dir-cache-time 1h `
    --poll-interval 0 `
    --read-only
