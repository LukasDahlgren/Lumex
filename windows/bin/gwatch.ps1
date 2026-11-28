# gwatch - Launch the custom local Web UI to browse movies-crypt: and play in mpv with one click

. "$PSScriptRoot\_gcommon.ps1"

Require-Rclone

$pythonCmd = $null
foreach ($candidate in @('python', 'py', 'python3')) {
    $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
    if ($cmd) {
        # Skip the Microsoft Store stub if it isn't actually installed
        if ($cmd.Source -notlike '*\WindowsApps\python*.exe') {
            $pythonCmd = $cmd.Source
            break
        }
    }
}

if (-not $pythonCmd) {
    Write-Host "Error: Python 3 is required for 'gwatch'." -ForegroundColor Red
    Write-Host "Install it with: winget install Python.Python.3.13" -ForegroundColor Yellow
    Write-Host "Tip: You can also use 'gplay' right now without Python!" -ForegroundColor DarkGray
    exit 1
}

$uiScript = Join-Path $script:REPO_ROOT "ui\gwatch.py"
& $pythonCmd $uiScript @args
exit $LASTEXITCODE
