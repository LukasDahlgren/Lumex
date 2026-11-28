# gdownload - Download & decrypt movies from movies-crypt: to your PC

. "$PSScriptRoot\_gcommon.ps1"

function Show-Usage {
    @"
Usage: gdownload [MOVIE | SEARCH] [DEST_DIR] [OPTIONS]

Download and decrypt movie(s) from $($script:REMOTE) to your computer.
Run with no movie name to pick interactively.

Options:
  -a, --all       Download the entire $($script:REMOTE) library
  -h, --help      Show this help

Examples:
  gdownload                         # Interactive picker -> current folder
  gdownload dune                    # Search & download to current folder
  gdownload dune C:\Downloads       # Download to C:\Downloads
  gdownload --all C:\Movies         # Download everything
"@
}

Require-Rclone

$all = $false
$positional = [System.Collections.Generic.List[string]]::new()

foreach ($a in $args) {
    $s = [string]$a
    switch ($s) {
        { $_ -in '-h', '--help' } { Show-Usage; exit 0 }
        { $_ -in '-a', '--all' }  { $all = $true }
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

if ($all) {
    $dest = if ($positional.Count -ge 1) { $positional[0] } else { "." }
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    Write-Host "Downloading all files from $($script:REMOTE) -> $dest" -ForegroundColor Cyan
    $rcArgs = Get-RcloneRcArgs
    & rclone copy $script:REMOTE $dest -P --multi-thread-streams 8 @rcArgs
    if ($LASTEXITCODE -eq 0) { Write-Host "Download complete!" -ForegroundColor Green }
    exit $LASTEXITCODE
}

$query = if ($positional.Count -ge 1) { $positional[0] } else { "" }
$dest  = if ($positional.Count -ge 2) { $positional[1] } else { "." }
New-Item -ItemType Directory -Force -Path $dest | Out-Null

$movie = Pick-Movie -Query $query
if (-not $movie) { exit 1 }

Write-Host "Downloading & decrypting: $movie -> $dest" -ForegroundColor Cyan
$rcArgs = Get-RcloneRcArgs
& rclone copy "$($script:REMOTE)$movie" $dest -P --multi-thread-streams 8 @rcArgs
if ($LASTEXITCODE -eq 0) { Write-Host "Done! Saved to $dest" -ForegroundColor Green }
exit $LASTEXITCODE
