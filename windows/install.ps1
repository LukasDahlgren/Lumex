# Install gmovie streaming commands into User PATH on Windows

$ErrorActionPreference = "Stop"

$binDir = Join-Path $PSScriptRoot "bin"
$repoRoot = Split-Path -Parent $PSScriptRoot

$currentPath = [Environment]::GetEnvironmentVariable("Path", "User")
$entries = @()
if ($currentPath) {
    $entries = $currentPath -split ';' | Where-Object { $_ -and $_.Trim() -ne '' }
}

$alreadyInPath = $entries | Where-Object { $_.TrimEnd('\') -ieq $binDir.TrimEnd('\') }
if (-not $alreadyInPath) {
    $newPath = (($entries + $binDir) -join ';')
    [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
    Write-Host "Added to User PATH: $binDir" -ForegroundColor Green
    Write-Host "Open a new terminal window to use the commands anywhere." -ForegroundColor Yellow
} else {
    Write-Host "Already in User PATH: $binDir" -ForegroundColor Cyan
}

# Also add to current session
if (($env:Path -split ';') -notcontains $binDir) {
    $env:Path = "$binDir;$env:Path"
}

Write-Host "`nChecking dependencies..." -ForegroundColor Cyan

$rclone = Get-Command rclone -ErrorAction SilentlyContinue
if ($rclone) {
    $ver = (& rclone version | Select-Object -First 1)
    Write-Host "  [OK] rclone: $ver" -ForegroundColor Green
} else {
    Write-Host "  [MISSING] rclone -> install with: winget install Rclone.Rclone" -ForegroundColor Yellow
}

$localMpv = Join-Path $repoRoot "mpv.exe"
$mpv = Get-Command mpv.exe -ErrorAction SilentlyContinue
if (Test-Path $localMpv) {
    Write-Host "  [OK] mpv (portable): $localMpv" -ForegroundColor Green
} elseif ($mpv) {
    Write-Host "  [OK] mpv (in PATH): $($mpv.Source)" -ForegroundColor Green
} else {
    Write-Host "  [MISSING] mpv.exe -> install with: winget install mpv.net (or place mpv.exe in $repoRoot)" -ForegroundColor Yellow
}

$py = Get-Command python -ErrorAction SilentlyContinue
if ($py -and $py.Source -notlike '*\WindowsApps\python*.exe') {
    Write-Host "  [OK] python (for gwatch Web UI): $($py.Source)" -ForegroundColor Green
} else {
    Write-Host "  [OPTIONAL] python3 (only needed for gwatch Web UI) -> winget install Python.Python.3.13" -ForegroundColor DarkGray
}

# Install Start Menu app shortcut (GWatch)
$startMenuDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
$shortcutPath = Join-Path $startMenuDir "GWatch.lnk"
$vbsLauncher = Join-Path $PSScriptRoot "GWatch.vbs"
$iconPath = Join-Path $repoRoot "ui\icon.ico"

if (Test-Path $vbsLauncher) {
    try {
        $wsh = New-Object -ComObject WScript.Shell
        $sc = $wsh.CreateShortcut($shortcutPath)
        $sc.TargetPath = "$env:WINDIR\System32\wscript.exe"
        $sc.Arguments = "`"$vbsLauncher`""
        $sc.WorkingDirectory = $repoRoot
        $sc.Description = "GWatch - Encrypted Google Drive Movie Library"
        if (Test-Path $iconPath) {
            $sc.IconLocation = "$iconPath,0"
        }
        $sc.Save()
        Write-Host "`nInstalled Start Menu app: GWatch (searchable in Start, pinnable to Taskbar)" -ForegroundColor Green
    } catch {
        Write-Host "`n[WARN] Could not create Start Menu shortcut: $_" -ForegroundColor Yellow
    }
}

Write-Host "`nAll done! Available commands:" -ForegroundColor Green
Write-Host "  gmovie, gserve, gtv, gplay, gwatch, gupload, gdownload, gls, grm, gencrypt"
Write-Host "Run any command with --help for usage." -ForegroundColor DarkGray
