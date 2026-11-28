# Silent desktop launcher for GWatch on Windows (no console window)

$ErrorActionPreference = "SilentlyContinue"

$repoRoot = Split-Path -Parent $PSScriptRoot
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
    "$env:ProgramFiles (x86)\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles (x86)\Google\Chrome\Application\chrome.exe",
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
    "$env:ProgramFiles\BraveSoftware\Brave-Browser\Application\brave.exe",
    "$env:LOCALAPPDATA\BraveSoftware\Brave-Browser\Application\brave.exe"
)

foreach ($browser in $browsers) {
    if (Test-Path $browser) {
        Start-Process -FilePath $browser -ArgumentList "--app=$url"
        exit 0
    }
}

Start-Process $url
