param(
    [string]$OutDir = '',
    [string]$WorkDir = '',
    [string]$CacheDir = ''
)

$ErrorActionPreference = 'Stop'
$appRoot = Split-Path -Parent $PSScriptRoot
$msysRoots = @()
if ($env:MSYS2_ROOT) { $msysRoots += $env:MSYS2_ROOT }
if ($env:RUNNER_TEMP) { $msysRoots += (Join-Path $env:RUNNER_TEMP 'msys64') }
$pathClang = Get-Command clang.exe -CommandType Application -All -ErrorAction SilentlyContinue |
    Where-Object { $_.Source -match '\\clang64\\bin\\clang\.exe$' } |
    Select-Object -First 1 -ExpandProperty Source
if ($pathClang) { $msysRoots += (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $pathClang))) }
$pathBash = Get-Command bash.exe -CommandType Application -All -ErrorAction SilentlyContinue |
    Where-Object { $_.Source -match 'msys64\\usr\\bin\\bash\.exe$' } |
    Select-Object -First 1 -ExpandProperty Source
if ($pathBash) { $msysRoots += (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $pathBash))) }
$msysRoots += (Join-Path $env:SystemDrive 'msys64')

$msysBash = $null
foreach ($root in ($msysRoots | Where-Object { $_ } | Select-Object -Unique)) {
    $bashCandidate = Join-Path $root 'usr/bin/bash.exe'
    $clangCandidate = Join-Path $root 'clang64/bin/clang.exe'
    if ((Test-Path -LiteralPath $bashCandidate -PathType Leaf) -and (Test-Path -LiteralPath $clangCandidate -PathType Leaf)) {
        $msysBash = $bashCandidate
        break
    }
}
if (-not $msysBash) {
    throw 'MSYS2 CLANG64 with clang is required to build the pinned minimal Windows FFmpeg binaries (expected <MSYS2_ROOT>\clang64\bin\clang.exe).'
}

function Convert-ToMsysPath([string]$WinPath) {
    if (-not $WinPath) { return '' }
    # Resolve relative to the PowerShell location, which can differ from the process directory.
    $full = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($WinPath)
    if ($full -match '^([A-Za-z]):\\(.*)$') {
        return '/' + $Matches[1].ToLowerInvariant() + '/' + ($Matches[2] -replace '\\', '/')
    }
    return $full -replace '\\', '/'
}

$scriptPath = Convert-ToMsysPath (Join-Path $PSScriptRoot 'build-windows-ffmpeg.sh')
$env:MSYSTEM = 'CLANG64'
if ($OutDir) { $env:LUMEX_FFMPEG_OUT_DIR = Convert-ToMsysPath $OutDir }
if ($WorkDir) { $env:LUMEX_FFMPEG_WORK_DIR = Convert-ToMsysPath $WorkDir }
if ($CacheDir) { $env:LUMEX_FFMPEG_CACHE_DIR = Convert-ToMsysPath $CacheDir }

& $msysBash --login -c "bash '$scriptPath'"
if ($LASTEXITCODE -ne 0) {
    throw "Windows minimal FFmpeg build failed ($LASTEXITCODE)."
}

$targetDir = if ($OutDir) { $OutDir } else { Join-Path $appRoot 'resources-bin' }
foreach ($tool in 'ffmpeg.exe', 'ffprobe.exe') {
    $bin = Join-Path $targetDir $tool
    if (-not (Test-Path -LiteralPath $bin -PathType Leaf)) {
        throw "Expected FFmpeg output is missing: $bin"
    }
    $versionOut = @(& $bin -version 2>&1)
    if ($LASTEXITCODE -ne 0) { throw "$tool -version failed ($LASTEXITCODE)." }
    Write-Host "$tool -> $($versionOut[0])"
}
