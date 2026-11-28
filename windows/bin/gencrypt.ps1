# gencrypt - Stream-encrypt existing unencrypted Google Drive files into movies-crypt: (0 GB disk)

. "$PSScriptRoot\_gcommon.ps1"

function Show-Usage {
    @"
Usage: gencrypt [GDRIVE_PATH] [OPTIONS]

Encrypt files or folders already sitting unencrypted on $($script:DRIVE_REMOTE) into $($script:REMOTE).
Streams through RAM (0 GB local disk space).
Run with no path to list top-level items on $($script:DRIVE_REMOTE).

Options:
  --copy                Keep original unencrypted copy (default: move/remove original)
  -d, --dest <dir>      Subfolder inside $($script:REMOTE)
  --exclude <pattern>   Exclude matching files (repeatable, e.g. "*Trailer*")
  -h, --help            Show this help

Examples:
  gencrypt                                    # List top-level folders on $($script:DRIVE_REMOTE)
  gencrypt "Movies/Dune.mkv"
  gencrypt "UnencryptedFolder" --exclude "*Trailer*"
"@
}

Require-Rclone

$action = "move"
$destDir = ""
$excludes = [System.Collections.Generic.List[string]]::new()
$positional = [System.Collections.Generic.List[string]]::new()

for ($i = 0; $i -lt $args.Count; $i++) {
    $a = [string]$args[$i]
    switch ($a) {
        { $_ -in '-h', '--help' } { Show-Usage; exit 0 }
        '--copy'                  { $action = "copy" }
        { $_ -in '-d', '--dest' } {
            if ($i + 1 -ge $args.Count) { Write-Host "Error: Missing --dest value" -ForegroundColor Red; exit 1 }
            $destDir = [string]$args[++$i]
        }
        '--exclude' {
            if ($i + 1 -ge $args.Count) { Write-Host "Error: Missing --exclude value" -ForegroundColor Red; exit 1 }
            $excludes.Add("--exclude")
            $excludes.Add([string]$args[++$i])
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

if ($positional.Count -eq 0) {
    Write-Host "Top-level items on $($script:DRIVE_REMOTE):" -ForegroundColor Cyan
    & rclone lsf $script:DRIVE_REMOTE
    Write-Host ""
    Write-Host "Run: gencrypt `"<path>`" to stream-encrypt into $($script:REMOTE)" -ForegroundColor DarkGray
    exit 0
}

$srcPath = $positional[0].TrimStart('/', '\')
$target = $script:REMOTE
if (-not [string]::IsNullOrWhiteSpace($destDir)) {
    $cleanDir = $destDir.Trim('/', '\')
    $target = "$($script:REMOTE)$cleanDir/"
}

Write-Host "Stream-encrypting ($action): $($script:DRIVE_REMOTE)$srcPath -> $target" -ForegroundColor Cyan
$rcloneArgs = [System.Collections.Generic.List[string]]::new()
$rcloneArgs.Add($action)
$rcloneArgs.Add("$($script:DRIVE_REMOTE)$srcPath")
$rcloneArgs.Add($target)
$rcloneArgs.Add("-P")
$rcloneArgs.Add("--drive-chunk-size"); $rcloneArgs.Add("128M")
$rcloneArgs.Add("--buffer-size");      $rcloneArgs.Add("128M")
$rcloneArgs.Add("--transfers");        $rcloneArgs.Add("2")
foreach ($rc in (Get-RcloneRcArgs)) { $rcloneArgs.Add($rc) }
foreach ($ex in $excludes) { $rcloneArgs.Add($ex) }

& rclone @rcloneArgs
if ($LASTEXITCODE -eq 0) {
    Write-Host "Encryption transfer complete!" -ForegroundColor Green
    if ($action -eq "move") {
        Write-Host "Tip: Run 'grm --cleanup' to empty Google Drive Trash and reclaim space." -ForegroundColor DarkGray
    }
}
exit $LASTEXITCODE
