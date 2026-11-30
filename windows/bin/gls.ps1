# gls - List cached movies; scan Drive only with --refresh

. "$PSScriptRoot\_gcommon.ps1"

function Show-Usage {
    @"
Usage: gls [SUBPATH] [OPTIONS]

List cached filenames and human-readable sizes in $($script:REMOTE).

Options:
  -r, --refresh   Explicitly sync the library from Google Drive first
  -s, --space     Also show Google Drive storage quota ($($script:DRIVE_REMOTE))
  -h, --help      Show this help

Examples:
  gls
  gls --refresh
  gls --space
  gls Shows
"@
}

$showSpace = $false
$refresh = $false
$subpath = ""

foreach ($a in $args) {
    $s = [string]$a
    switch ($s) {
        { $_ -in '-h', '--help' }  { Show-Usage; exit 0 }
        { $_ -in '-s', '--space' } { $showSpace = $true }
        { $_ -in '-r', '--refresh' } { $refresh = $true }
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
Write-Host "=== $target (cached) ===" -ForegroundColor Cyan

if ($refresh -or $showSpace) { Require-Rclone }
if ($refresh) { $null = Sync-LibraryCache }

$items = @()
$cachePath = Get-LibraryCachePath
if (Test-Path -LiteralPath $cachePath) {
    try {
        $cache = Get-Content -LiteralPath $cachePath -Raw -Encoding UTF8 | ConvertFrom-Json
        $prefix = $subpath.Trim('/', '\').Replace('\', '/')
        $items = @($cache.files | Where-Object {
            $_.Path -and (-not $prefix -or $_.Path -eq $prefix -or $_.Path.StartsWith("$prefix/"))
        } | ForEach-Object {
            [PSCustomObject]@{
                Bytes = [long]$_.Size
                Name = [string]$_.Path
            }
        })
    } catch {
        Write-Host "Library cache is unreadable. Use 'gls --refresh' to rebuild it." -ForegroundColor Yellow
    }
} else {
    Write-Host "No library cache. Click Sync Drive in GWatch or run 'gls --refresh'." -ForegroundColor Yellow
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
