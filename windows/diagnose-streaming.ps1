param(
    [ValidateSet('App', 'Play')][string]$Mode = 'App',
    [string]$Movie,
    [switch]$TraceDriveRequests
)
$ErrorActionPreference = 'Stop'
if ($Mode -eq 'Play' -and [string]::IsNullOrWhiteSpace($Movie)) {
    throw 'Pass a movie title with -Movie when using -Mode Play.'
}
if ($Mode -eq 'Play' -and $TraceDriveRequests) {
    throw 'Use -Mode App with -TraceDriveRequests.'
}
$repoDir = Split-Path -Parent $PSScriptRoot
$env:GWATCH_TRACE_DRIVE = '1'
$env:GWATCH_TRACE_PLAYBACK = '1'
if ($Mode -eq 'Play') {
    & (Join-Path $PSScriptRoot 'bin\gplay.ps1') $Movie
} else {
    if (Get-Process GWatch -ErrorAction SilentlyContinue) {
        throw 'Close GWatch first so the diagnostic build can start. Let any transfers finish before closing it.'
    }
    Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
    $appDir = Join-Path $repoDir 'app'
    $electron = Join-Path $appDir 'node_modules\electron\dist\electron.exe'
    $electronArgs = @(('"' + $appDir + '"'), '--dev-playback', '--trace-drive', '--trace-playback')
    if ($TraceDriveRequests) {
        $electronArgs += '--trace-drive-requests'
    }
    Write-Host ("Logs: " + (Join-Path $repoDir 'diagnostics'))
    Start-Process -FilePath $electron -ArgumentList $electronArgs -WorkingDirectory $appDir -WindowStyle Normal
}
