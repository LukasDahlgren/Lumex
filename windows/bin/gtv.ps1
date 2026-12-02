# gtv - Stream movies-crypt: to a Smart TV on your LAN via DLNA (0 GB disk space)

. "$PSScriptRoot\_gcommon.ps1"

if ($args.Count -ge 1 -and ($args[0] -in '-h', '--help')) {
    @"
Usage: gtv [SERVER_NAME]

Start a local DLNA media server for Smart TVs (e.g. Samsung TV) on the same Wi-Fi/LAN.
Default server name: "$($script:GMOVIE_DLNA_NAME)"

Examples:
  gtv
  gtv "Living Room Movies"
"@
    exit 0
}

Require-Rclone

$serverName = if ($args.Count -ge 1) { [string]$args[0] } else { $script:GMOVIE_DLNA_NAME }

Write-Host "=== Encrypted Google Drive -> Smart TV (DLNA) ===" -ForegroundColor Cyan
Write-Host "Server name : $serverName" -ForegroundColor Green
Write-Host "Remote      : $($script:REMOTE)" -ForegroundColor DarkGray
Write-Host ""
Write-Host "On your Smart TV:" -ForegroundColor Yellow
Write-Host "  1. Make sure the TV is on the same Wi-Fi/network as this PC."
Write-Host "  2. Open Home -> Connected Devices (or Sources) -> select '$serverName'."
Write-Host "  3. Allow rclone through Windows Firewall (Private network) if prompted."
Write-Host ""
Write-Host "Keep this window open while watching. Press Ctrl + C to stop.`n" -ForegroundColor DarkGray

& rclone serve dlna $script:REMOTE `
    --name $serverName `
    --read-only `
    --buffer-size 128M `
    --vfs-cache-mode off `
    --vfs-read-chunk-size 128M `
    --vfs-read-chunk-size-limit 2G `
    --vfs-read-chunk-streams 0 `
    --dir-cache-time 24h `
    --poll-interval 0 `
    -v
