# gmovie - Stream a direct download URL straight into encrypted Google Drive (0 GB disk space)

. "$PSScriptRoot\_gcommon.ps1"

function Show-Usage {
    @"
Usage: gmovie [URL] [FILENAME] [OPTIONS]

Stream a direct HTTP/HTTPS file link straight into $($script:REMOTE) through RAM (0 GB local disk).
Run with no URL to enter interactive mode.

Options:
  -d, --dest <dir>       Subfolder inside $($script:REMOTE) (e.g. "Shows/Severance")
  -c, --cookie <cookie>  Send a Cookie header (for authenticated direct links)
  -H, --header <hdr>     Send a custom HTTP header (repeatable, e.g. "Referer: https://...")
  -h, --help             Show this help

Examples:
  gmovie "https://example.com/movie.mkv"
  gmovie "https://example.com/dl?id=123" "Dune.2021.2160p.mkv"
  gmovie "https://example.com/dl?id=123" --cookie "session=abc123"
  gmovie                 # Interactive paste loop
"@
}

Require-Rclone

$destDir = ""
$headers = [System.Collections.Generic.List[string]]::new()
$positional = [System.Collections.Generic.List[string]]::new()

for ($i = 0; $i -lt $args.Count; $i++) {
    $a = [string]$args[$i]
    switch ($a) {
        { $_ -in '-h', '--help' } { Show-Usage; exit 0 }
        { $_ -in '-d', '--dest' } {
            if ($i + 1 -ge $args.Count) { Write-Host "Error: Missing --dest value" -ForegroundColor Red; exit 1 }
            $destDir = [string]$args[++$i]
        }
        { $_ -in '-c', '--cookie' } {
            if ($i + 1 -ge $args.Count) { Write-Host "Error: Missing --cookie value" -ForegroundColor Red; exit 1 }
            $headers.Add("--header")
            $headers.Add("Cookie: $($args[++$i])")
        }
        { $_ -in '-H', '--header' } {
            if ($i + 1 -ge $args.Count) { Write-Host "Error: Missing --header value" -ForegroundColor Red; exit 1 }
            $headers.Add("--header")
            $headers.Add([string]$args[++$i])
        }
        default {
            if ($a.StartsWith('-')) {
                Write-Host "Error: Unknown option: $a" -ForegroundColor Red
                Show-Usage
                exit 1
            }
            $positional.Add($a)
        }
    }
}

function Invoke-TransferUrl {
    param([string]$Url, [string]$Filename = "")

    $cleanUrl = $Url.Trim().Trim('"', "'")
    if ($cleanUrl -notmatch '^https?://') {
        Write-Host "That doesn't look like an http:// or https:// URL." -ForegroundColor Yellow
        return $false
    }

    $baseRemote = $script:REMOTE
    if (-not [string]::IsNullOrWhiteSpace($destDir)) {
        $cleanDir = $destDir.Trim('/', '\')
        $baseRemote = "$($script:REMOTE)$cleanDir/"
    }

    $rcloneArgs = [System.Collections.Generic.List[string]]::new()
    $rcloneArgs.Add("copyurl")
    $rcloneArgs.Add($cleanUrl)

    $cleanName = if ($null -ne $Filename) { $Filename.Trim().Trim('"', "'") } else { "" }
    if ([string]::IsNullOrWhiteSpace($cleanName)) {
        $rcloneArgs.Add($baseRemote)
        $rcloneArgs.Add("-a")
    } else {
        $rcloneArgs.Add("$baseRemote$cleanName")
    }

    $rcloneArgs.Add("-P")
    $rcloneArgs.Add("--drive-chunk-size"); $rcloneArgs.Add("128M")
    $rcloneArgs.Add("--buffer-size");      $rcloneArgs.Add("128M")
    foreach ($rc in (Get-RcloneRcArgs)) { $rcloneArgs.Add($rc) }
    foreach ($h in $headers) { $rcloneArgs.Add($h) }

    $label = if ([string]::IsNullOrWhiteSpace($cleanName)) { "<auto-detect>" } else { $cleanName }
    Write-Host "Streaming URL -> $baseRemote$label (0 GB local disk)..." -ForegroundColor Cyan

    & rclone @rcloneArgs
    if ($LASTEXITCODE -eq 0) {
        Write-Host "`nDone! Uploaded to $baseRemote" -ForegroundColor Green
        if (-not [string]::IsNullOrWhiteSpace($cleanName)) {
            & rclone ls "$baseRemote$cleanName"
        }
        return $true
    } else {
        Write-Host "`nTransfer failed (exit code $LASTEXITCODE). Make sure the URL is a direct file link." -ForegroundColor Red
        return $false
    }
}

if ($positional.Count -ge 1) {
    $fname = if ($positional.Count -ge 2) { $positional[1] } else { "" }
    $ok = Invoke-TransferUrl -Url $positional[0] -Filename $fname
    if ($ok) { exit 0 } else { exit 1 }
}

Write-Host "=== Direct Link -> Encrypted Google Drive ($($script:REMOTE)) ===" -ForegroundColor Cyan
Write-Host "Paste a direct file URL to stream it straight to Drive. Type 'q' to quit.`n" -ForegroundColor DarkGray

while ($true) {
    $rawUrl = Read-Host "Download URL"
    if ([string]::IsNullOrWhiteSpace($rawUrl)) { continue }
    $trimmed = $rawUrl.Trim().Trim('"', "'")
    if ($trimmed -in 'q', 'quit', 'exit') { break }

    $rawName = Read-Host "Filename (Enter to auto-detect)"
    Write-Host ""
    [void](Invoke-TransferUrl -Url $trimmed -Filename $rawName)
    Write-Host ""
}
