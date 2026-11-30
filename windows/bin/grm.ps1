# grm - Delete a movie from movies-crypt: and/or empty Google Drive Trash

. "$PSScriptRoot\_gcommon.ps1"

function Show-Usage {
    @"
Usage: grm [MOVIE | SEARCH] [OPTIONS]

Delete a movie from $($script:REMOTE) and/or empty Google Drive Trash ($($script:DRIVE_REMOTE)).

Options:
  -y, --force     Skip confirmation prompt
  --cleanup       Permanently empty Google Drive Trash (frees storage immediately)
  -h, --help      Show this help

Examples:
  grm                       # Pick a movie to delete
  grm "Old.Movie.mkv"
  grm "Old.Movie.mkv" -y --cleanup
  grm --cleanup             # Only empty Google Drive Trash
"@
}

Require-Rclone

$force = $false
$cleanup = $false
$positional = [System.Collections.Generic.List[string]]::new()

foreach ($a in $args) {
    $s = [string]$a
    switch ($s) {
        { $_ -in '-h', '--help' }  { Show-Usage; exit 0 }
        { $_ -in '-y', '--force' } { $force = $true }
        '--cleanup'                { $cleanup = $true }
        default {
            if ($s.StartsWith('-')) {
                Write-Host "Error: Unknown option: $s" -ForegroundColor Red
                Show-Usage
                exit 1
            }
            $positional.Add($s)
        }
    }
}

if ($cleanup -and $positional.Count -eq 0) {
    Write-Host "Emptying Google Drive Trash ($($script:DRIVE_REMOTE))..." -ForegroundColor Cyan
    & rclone cleanup $script:DRIVE_REMOTE
    if ($LASTEXITCODE -eq 0) { Write-Host "Trash emptied!" -ForegroundColor Green }
    exit $LASTEXITCODE
}

$query = ($positional -join ' ').Trim()
$movie = Pick-Movie -Query $query
if (-not $movie) { exit 1 }

if (-not $force) {
    Write-Host "About to delete: $($script:REMOTE)$movie" -ForegroundColor Yellow
    $confirm = Read-Host "Are you sure? [y/N]"
    if ($confirm -notmatch '^[yY]$') {
        Write-Host "Cancelled." -ForegroundColor DarkGray
        exit 0
    }
}

& rclone deletefile "$($script:REMOTE)$movie"
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Remove-LibraryCacheItem -RelativePath $movie
Write-Host "Deleted: $movie" -ForegroundColor Green

if ($cleanup) {
    Write-Host "Emptying Google Drive Trash ($($script:DRIVE_REMOTE))..." -ForegroundColor Cyan
    & rclone cleanup $script:DRIVE_REMOTE
    if ($LASTEXITCODE -eq 0) { Write-Host "Trash emptied!" -ForegroundColor Green }
} else {
    Write-Host "Tip: Run 'grm --cleanup' to permanently empty Google Drive Trash and reclaim space." -ForegroundColor DarkGray
}
