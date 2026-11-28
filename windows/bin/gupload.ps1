# gupload - Upload local files or folders to encrypted Google Drive (movies-crypt:)

. "$PSScriptRoot\_gcommon.ps1"

function Show-Usage {
    @"
Usage: gupload <PATH>... [OPTIONS]

Encrypt and upload local file(s) or folder(s) to $($script:REMOTE).

Options:
  -m, --move            Delete local file(s) after verified upload (rclone move)
  -d, --dest <dir>      Subfolder inside $($script:REMOTE) (e.g. "Shows/Severance")
  --include <pattern>   Only upload files matching glob (e.g. "*.mkv")
  -h, --help            Show this help

Examples:
  gupload .\Movie.2026.2160p.mkv
  gupload .\Movie.2026.2160p.mkv --move
  gupload C:\Users\lukas\streaming --include "*.mkv"
  gupload .\Episode01.mkv --dest "Shows/Severance"
"@
}

Require-Rclone

$action = "copy"
$destDir = ""
$includes = [System.Collections.Generic.List[string]]::new()
$paths = [System.Collections.Generic.List[string]]::new()

for ($i = 0; $i -lt $args.Count; $i++) {
    $a = [string]$args[$i]
    switch ($a) {
        { $_ -in '-h', '--help' } { Show-Usage; exit 0 }
        { $_ -in '-m', '--move' } { $action = "move" }
        { $_ -in '-d', '--dest' } {
            if ($i + 1 -ge $args.Count) { Write-Host "Error: Missing --dest value" -ForegroundColor Red; exit 1 }
            $destDir = [string]$args[++$i]
        }
        '--include' {
            if ($i + 1 -ge $args.Count) { Write-Host "Error: Missing --include value" -ForegroundColor Red; exit 1 }
            $includes.Add("--include")
            $includes.Add([string]$args[++$i])
        }
        default {
            if ($a.StartsWith('-')) {
                Write-Host "Error: Unknown option: $a" -ForegroundColor Red
                Show-Usage
                exit 1
            }
            $paths.Add($a)
        }
    }
}

if ($paths.Count -eq 0) {
    Show-Usage
    exit 1
}

$target = $script:REMOTE
if (-not [string]::IsNullOrWhiteSpace($destDir)) {
    $cleanDir = $destDir.Trim('/', '\')
    $target = "$($script:REMOTE)$cleanDir/"
}

foreach ($p in $paths) {
    if (-not (Test-Path $p)) {
        Write-Host "Error: Path not found: $p" -ForegroundColor Red
        exit 1
    }

    Write-Host "Uploading ($action): $p -> $target" -ForegroundColor Cyan
    $rcloneArgs = [System.Collections.Generic.List[string]]::new()
    $rcloneArgs.Add($action)
    $rcloneArgs.Add($p)
    $rcloneArgs.Add($target)
    $rcloneArgs.Add("-P")
    $rcloneArgs.Add("--drive-chunk-size"); $rcloneArgs.Add("256M")
    $rcloneArgs.Add("--transfers");        $rcloneArgs.Add("2")
    foreach ($rc in (Get-RcloneRcArgs)) { $rcloneArgs.Add($rc) }
    foreach ($inc in $includes) { $rcloneArgs.Add($inc) }

    & rclone @rcloneArgs
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

Write-Host "Upload complete!" -ForegroundColor Green
