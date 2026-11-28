# gls - List decrypted movies in movies-crypt: and optionally show Drive storage

. "$PSScriptRoot\_gcommon.ps1"

function Show-Usage {
    @"
Usage: gls [SUBPATH] [OPTIONS]

List decrypted filenames and human-readable sizes in $($script:REMOTE).

Options:
  -s, --space     Also show Google Drive storage quota ($($script:DRIVE_REMOTE))
  -h, --help      Show this help

Examples:
  gls
  gls --space
  gls Shows
"@
}

Require-Rclone

$showSpace = $false
$subpath = ""

foreach ($a in $args) {
    $s = [string]$a
    switch ($s) {
        { $_ -in '-h', '--help' }  { Show-Usage; exit 0 }
        { $_ -in '-s', '--space' } { $showSpace = $true }
        default {
            if ($s.StartsWith('-')) {
                Write-Host "Error: Unknown option: $s" -ForegroundColor Red
                Show-Usage
                exit 1
            }
            $subpath = $s
        }
    }
}

$target = "$($script:REMOTE)$($subpath.TrimStart('/', '\'))"
Write-Host "=== $target ===" -ForegroundColor Cyan

$lines = @(& rclone ls $target 2>$null | Where-Object { $_ -and $_.Trim() -ne "" })
$items = foreach ($line in $lines) {
    if ($line -match '^\s*(\d+)\s+(.+)$') {
        [PSCustomObject]@{
            Bytes = [long]$Matches[1]
            Name  = $Matches[2]
        }
    }
}

$sorted = @($items | Sort-Object Name)
$totalBytes = [long]0

foreach ($item in $sorted) {
    $h = Format-HumanSize -Bytes $item.Bytes
    Write-Host ("  {0,10}  {1}" -f $h, $item.Name)
    $totalBytes += $item.Bytes
}

Write-Host ""
if ($sorted.Count -eq 0) {
    Write-Host "(empty)" -ForegroundColor DarkGray
} else {
    Write-Host ("{0} file(s), {1} total" -f $sorted.Count, (Format-HumanSize -Bytes $totalBytes)) -ForegroundColor Green
}

if ($showSpace) {
    Write-Host ""
    Write-Host "=== Google Drive Storage ($($script:DRIVE_REMOTE)) ===" -ForegroundColor Cyan
    & rclone about $script:DRIVE_REMOTE
}
