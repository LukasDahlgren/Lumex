# Silent desktop launcher for GWatch on Windows (no console window)

$ErrorActionPreference = "SilentlyContinue"

$repoRoot = Split-Path -Parent $PSScriptRoot
$appDir = Join-Path $repoRoot "app"
$packagedExe = Join-Path $appDir "release\win-unpacked\GWatch.exe"
$electronEntry = Join-Path $appDir "dist\main\index.js"
$electronExe = Join-Path $appDir "node_modules\electron\dist\electron.exe"
$electronCmd = Join-Path $appDir "node_modules\.bin\electron.cmd"

# Prefer the native Electron desktop app if packaged or built
if ((Test-Path $packagedExe) -or ((Test-Path $electronEntry) -and ((Test-Path $electronExe) -or (Test-Path $electronCmd)))) {
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

    $portableMpv = Join-Path $repoRoot "mpv.exe"
    if ((-not $env:GWATCH_MPV_BIN) -and (Test-Path $portableMpv)) {
        $env:GWATCH_MPV_BIN = $portableMpv
    }

    if (Test-Path $packagedExe) {
        Start-Process -FilePath $packagedExe -WorkingDirectory $repoRoot
        exit 0
    }

    if (Test-Path $electronExe) {
        Start-Process -FilePath $electronExe -ArgumentList @("`"$appDir`"") -WorkingDirectory $appDir
        exit 0
    }

    if (Test-Path $electronCmd) {
        Start-Process -FilePath $electronCmd -ArgumentList @("`"$appDir`"") -WorkingDirectory $appDir -WindowStyle Hidden
        exit 0
    }
}

$uiScript = Join-Path $repoRoot "ui\gwatch.py"
$port = if ($env:GWATCH_PORT) { $env:GWATCH_PORT } else { "8765" }
$url = "http://127.0.0.1:$port"

function Test-GWatchReady {
    try {
        $resp = Invoke-WebRequest -Uri "$url/" -UseBasicParsing -TimeoutSec 1
        return ($resp.StatusCode -ge 200 -and $resp.StatusCode -lt 500)
    } catch {
        return $false
    }
}

# Start gwatch.py silently in the background if not already running
if (-not (Test-GWatchReady)) {
    $pythonCmd = $null
    foreach ($candidate in @('pythonw', 'python', 'py', 'python3')) {
        $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source -notlike '*\WindowsApps\python*.exe') {
            $pythonCmd = $cmd.Source
            break
        }
    }

    if ($pythonCmd) {
        $logDir = Join-Path $env:LOCALAPPDATA "gwatch"
        New-Item -ItemType Directory -Force -Path $logDir | Out-Null
        $logFile = Join-Path $logDir "gwatch.log"

        Start-Process -FilePath $pythonCmd `
            -ArgumentList @("`"$uiScript`"", "--port", "$port", "--no-open") `
            -WindowStyle Hidden `
            -RedirectStandardOutput $logFile `
            -RedirectStandardError "$logDir\gwatch.err.log"

        for ($i = 0; $i -lt 40; $i++) {
            if (Test-GWatchReady) { break }
            Start-Sleep -Milliseconds 200
        }
    }
}

# Open in standalone frameless app window (Edge, Chrome, or Brave), or fallback to default browser
$browsers = @(
    "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles\BraveSoftware\Brave-Browser\Application\brave.exe",
    "$env:LOCALAPPDATA\BraveSoftware\Brave-Browser\Application\brave.exe"
)

# Dedicated browser profile so --window-size / --window-position take effect even when
# the main browser is already running, and so GWatch remembers its own window bounds.
$profileDir = Join-Path $env:LOCALAPPDATA "gwatch\browser-profile"
New-Item -ItemType Directory -Force -Path $profileDir | Out-Null

$prefsFile = Join-Path $profileDir "Default\Preferences"
$hasSavedPlacement = (Test-Path $prefsFile) -and (Select-String -Path $prefsFile -Pattern '"app_window_placement"' -Quiet -ErrorAction SilentlyContinue)

$customSize = ($env:GWATCH_WIDTH -match '^\d+$') -or ($env:GWATCH_HEIGHT -match '^\d+$')
$winW = if ($env:GWATCH_WIDTH -match '^\d+$') { [int]$env:GWATCH_WIDTH } else { 1280 }
$winH = if ($env:GWATCH_HEIGHT -match '^\d+$') { [int]$env:GWATCH_HEIGHT } else { 860 }
$winX = $null
$winY = $null

try {
    Add-Type -AssemblyName System.Windows.Forms
    $work = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    if ($work.Width -gt 0 -and $work.Height -gt 0) {
        $winW = [Math]::Min($winW, [int][Math]::Floor($work.Width * 0.90))
        $winH = [Math]::Min($winH, [int][Math]::Floor($work.Height * 0.88))
        $winX = $work.X + [int][Math]::Floor(($work.Width - $winW) / 2)
        $winY = $work.Y + [int][Math]::Floor(($work.Height - $winH) / 2)
    }
} catch {}

$appUrl = if ($customSize) { "$url/?app=1&w=$winW&h=$winH" } else { "$url/?app=1" }

foreach ($browser in $browsers) {
    if (Test-Path $browser) {
        $browserArgs = @(
            "--user-data-dir=`"$profileDir`""
            "--no-first-run"
            "--no-default-browser-check"
            "--app=$appUrl"
        )
        if ($customSize -or -not $hasSavedPlacement) {
            $browserArgs += "--window-size=$winW,$winH"
            if ($null -ne $winX -and $null -ne $winY) {
                $browserArgs += "--window-position=$winX,$winY"
            }
        }
        Start-Process -FilePath $browser -ArgumentList $browserArgs
        exit 0
    }
}

Start-Process $url
