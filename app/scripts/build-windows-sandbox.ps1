param([switch]$WithTest, [switch]$PlayerPrototype)

$ErrorActionPreference = 'Stop'
$appRoot = Split-Path -Parent $PSScriptRoot
$resources = Join-Path $appRoot 'resources-bin'
$output = Join-Path $resources 'LumexMediaSandbox.exe'

$compiler = Get-Command g++.exe -CommandType Application -All -ErrorAction SilentlyContinue |
    Where-Object { $_.Source -match '\\ucrt64\\bin\\' } |
    Select-Object -First 1 -ExpandProperty Source
if (-not $compiler) {
    $defaultCompiler = Join-Path $env:SystemDrive 'msys64/ucrt64/bin/g++.exe'
    if (Test-Path -LiteralPath $defaultCompiler -PathType Leaf) { $compiler = $defaultCompiler }
}
$useGcc = [bool]$compiler
if (-not $useGcc) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    if (-not (Test-Path -LiteralPath $vswhere)) {
        throw 'Install Visual Studio Build Tools with Desktop development with C++ or put MSYS2 UCRT64 g++ on PATH.'
    }
    $vcvars = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -find 'VC/Auxiliary/Build/vcvars64.bat'
    if (-not $vcvars) { throw 'Visual Studio x64 C++ build tools were not found.' }
}

function Build-NativeExecutable($Source, $Destination, [string[]]$Libraries, [switch]$Dll, [string]$Manifest) {
    if ($useGcc) {
        [string[]]$linkArgs = @($Libraries | ForEach-Object { "-l$_" })
        $kind = if ($Dll) { '-shared' } else { '-municode' }
        $originalPath = $env:Path
        $resourceArgs = @()
        try {
            $env:Path = "$(Split-Path -Parent $compiler);$originalPath"
            if ($Manifest) {
                $resourceBase = Join-Path $env:TEMP ('lumex-manifest-' + [Guid]::NewGuid())
                "1 24 `"$($Manifest.Replace('\', '/'))`"" | Set-Content -LiteralPath "$resourceBase.rc" -Encoding ASCII
                & (Join-Path (Split-Path -Parent $compiler) 'windres.exe') "$resourceBase.rc" "$resourceBase.o"
                if ($LASTEXITCODE -ne 0) { throw 'Windows manifest compilation failed.' }
                $resourceArgs = @("$resourceBase.o")
            }
            & $compiler -std=c++17 -Wall -Wextra -Werror $kind -static $Source @resourceArgs -o $Destination @linkArgs
        } finally {
            $env:Path = $originalPath
            if ($resourceBase) {
                Remove-Item -LiteralPath "$resourceBase.rc", "$resourceBase.o" -ErrorAction SilentlyContinue
            }
        }
    } else {
        $obj = Join-Path $env:TEMP ('lumex-sandbox-' + [Guid]::NewGuid() + '.obj')
        try {
            $linkArgs = ($Libraries | ForEach-Object { "$_.lib" }) -join ' '
            $kind = if ($Dll) { '/LD' } else { '' }
            $command = 'call "{0}" && cl.exe /nologo /std:c++17 /EHsc /O2 /MT /W4 {5} /Fo"{1}" /Fe"{2}" "{3}" {4}' -f $vcvars, $obj, $Destination, $Source, $linkArgs, $kind
            if ($Dll) { $command += ' /link /IMPLIB:"' + $obj + '.lib"' }
            if ($Manifest) { $command += ' /link /MANIFEST:EMBED /MANIFESTINPUT:"' + $Manifest + '"' }
            & $env:ComSpec /d /c $command
        } finally {
            if (Test-Path -LiteralPath $obj) { Remove-Item -LiteralPath $obj }
            foreach ($extension in '.lib', '.exp') {
                if (Test-Path -LiteralPath ($obj + $extension)) { Remove-Item -LiteralPath ($obj + $extension) }
            }
        }
    }
    if ($LASTEXITCODE -ne 0) { throw "Windows native compilation failed ($LASTEXITCODE)." }
}

New-Item -ItemType Directory -Force -Path $resources | Out-Null
Build-NativeExecutable (Join-Path $appRoot 'native/windows/media-sandbox.cpp') $output @('userenv', 'advapi32', 'bcrypt')
Build-NativeExecutable (Join-Path $appRoot 'native/windows/mpv-stream.cpp') (Join-Path $resources 'LumexMpvStream.dll') @('shell32', 'user32') -Dll
if ((& $output --version) -ne 'Lumex media sandbox 1' -or $LASTEXITCODE -ne 0) {
    throw 'Windows media sandbox verification failed.'
}
if ($PlayerPrototype) {
    $runtime = Join-Path $appRoot 'resources-libmpv'
    if (-not (Test-Path -LiteralPath (Join-Path $runtime 'libmpv-2.dll')) -or
        -not (Test-Path -LiteralPath (Join-Path $runtime 'include/mpv/client.h'))) {
        throw 'Extract an x64 Windows mpv development archive to app/resources-libmpv (libmpv-2.dll and include/mpv/client.h).'
    }
    $prototypeDir = Join-Path $appRoot 'release-native'
    New-Item -ItemType Directory -Force -Path $prototypeDir | Out-Null
    Build-NativeExecutable (Join-Path $appRoot 'native/windows/player-prototype.cpp') (Join-Path $prototypeDir 'LumexPlayerPrototype.exe') @('user32', 'gdi32', 'comctl32', 'dwmapi', 'gdiplus', 'shell32') -Manifest (Join-Path $appRoot 'native/windows/player-prototype.manifest')
}
if ($WithTest) {
    $testDir = Join-Path $appRoot 'release-native'
    New-Item -ItemType Directory -Force -Path $testDir | Out-Null
    Build-NativeExecutable (Join-Path $appRoot 'native/windows/sandbox-check.cpp') (Join-Path $testDir 'LumexSandboxCheck.exe') @('ws2_32', 'advapi32', 'userenv')
}
