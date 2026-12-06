param([switch]$WithTest, [switch]$PlayerPrototype)

$ErrorActionPreference = 'Stop'
$appRoot = Split-Path -Parent $PSScriptRoot
$resources = Join-Path $appRoot 'resources-bin'
$output = Join-Path $resources 'LumexMediaSandbox.exe'

$clangCandidates = @()
if ($env:MSYS2_ROOT) { $clangCandidates += (Join-Path $env:MSYS2_ROOT 'clang64/bin/clang++.exe') }
if ($env:RUNNER_TEMP) { $clangCandidates += (Join-Path $env:RUNNER_TEMP 'msys64/clang64/bin/clang++.exe') }
$pathClang = Get-Command clang++.exe -CommandType Application -All -ErrorAction SilentlyContinue |
    Where-Object { $_.Source -match '\\clang64\\bin\\' } |
    Select-Object -First 1 -ExpandProperty Source
if ($pathClang) { $clangCandidates += $pathClang }
$clangCandidates += (Join-Path $env:SystemDrive 'msys64/clang64/bin/clang++.exe')
$clang = $clangCandidates | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
$useClang = [bool]$clang
$vcvars = $null
if (-not $useClang) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    if (Test-Path -LiteralPath $vswhere) {
        $vcvars = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -find 'VC/Auxiliary/Build/vcvars64.bat'
    }
}
$useMsvc = (-not $useClang) -and [bool]$vcvars
$compiler = $null
if (-not $useClang -and -not $useMsvc) {
    $compiler = Get-Command g++.exe -CommandType Application -All -ErrorAction SilentlyContinue |
        Where-Object { $_.Source -match '\\ucrt64\\bin\\' } |
        Select-Object -First 1 -ExpandProperty Source
    if (-not $compiler) {
        $defaultCompiler = Join-Path $env:SystemDrive 'msys64/ucrt64/bin/g++.exe'
        if (Test-Path -LiteralPath $defaultCompiler -PathType Leaf) { $compiler = $defaultCompiler }
    }
    if (-not $compiler) {
        throw 'Install MSYS2 CLANG64 (clang++ + lld) or Visual Studio Build Tools with Desktop development with C++.'
    }
    Write-Warning 'MSYS2 CLANG64 and MSVC were not found; falling back to UCRT64 g++ (binaries will lack CFG and CETCOMPAT).'
}

function Install-BuiltBinary($Staged, $Destination) {
    try {
        Move-Item -LiteralPath $Staged -Destination $Destination -Force
    } catch {
        # If a running dev instance holds LumexMediaSandbox.exe open, move the locked
        # image out of resources-bin (into TEMP on the same volume) so the new binary
        # can take its place without disturbing the running process or polluting resources-bin.
        if (Test-Path -LiteralPath $Destination -PathType Leaf) {
            $displaced = Join-Path $env:TEMP ('lumex-replaced-' + [Guid]::NewGuid() + '-' + (Split-Path -Leaf $Destination))
            Move-Item -LiteralPath $Destination -Destination $displaced -Force
            Move-Item -LiteralPath $Staged -Destination $Destination -Force
        } else {
            throw
        }
    }
}

function Build-NativeExecutable($Source, $Destination, [string[]]$Libraries, [switch]$Dll, [string]$Manifest) {
    $extension = [System.IO.Path]::GetExtension($Destination)
    $staged = Join-Path $env:TEMP ('lumex-build-' + [Guid]::NewGuid() + $extension)
    try {
    if ($useClang) {
        [string[]]$linkArgs = @($Libraries | ForEach-Object { "-l$_" })
        $kind = if ($Dll) { '-shared' } else { '-municode' }
        $originalPath = $env:Path
        $resourceBase = $null
        $resourceArgs = @()
        try {
            $env:Path = "$(Split-Path -Parent $clang);$originalPath"
            if ($Manifest) {
                $resourceBase = Join-Path $env:TEMP ('lumex-manifest-' + [Guid]::NewGuid())
                "1 24 `"$($Manifest.Replace('\', '/'))`"" | Set-Content -LiteralPath "$resourceBase.rc" -Encoding ASCII
                & (Join-Path (Split-Path -Parent $clang) 'llvm-windres.exe') "$resourceBase.rc" "$resourceBase.o"
                if ($LASTEXITCODE -ne 0) { throw 'Windows manifest compilation failed.' }
                $resourceArgs = @("$resourceBase.o")
            }
            & $clang -std=c++17 -O2 -Wall -Wextra -Werror `
                -mguard=cf -fcf-protection=full `
                $kind -static $Source @resourceArgs -o $staged `
                "-Wl,--dynamicbase" "-Wl,--high-entropy-va" "-Wl,--nxcompat" `
                "-Wl,--guard-cf" "-Wl,-Xlink=-cetcompat" `
                @linkArgs
        } finally {
            $env:Path = $originalPath
            if ($resourceBase) {
                Remove-Item -LiteralPath "$resourceBase.rc", "$resourceBase.o" -ErrorAction SilentlyContinue
            }
        }
    } elseif ($useMsvc) {
        $obj = Join-Path $env:TEMP ('lumex-sandbox-' + [Guid]::NewGuid() + '.obj')
        try {
            $linkArgs = ($Libraries | ForEach-Object { "$_.lib" }) -join ' '
            $kind = if ($Dll) { '/LD' } else { '' }
            $linkerFlags = '/DYNAMICBASE /HIGHENTROPYVA /NXCOMPAT /GUARD:CF /CETCOMPAT'
            if ($Dll) { $linkerFlags += ' /IMPLIB:"' + $obj + '.lib"' }
            if ($Manifest) { $linkerFlags += ' /MANIFEST:EMBED /MANIFESTINPUT:"' + $Manifest + '"' }
            $command = 'call "{0}" && cl.exe /nologo /std:c++17 /EHsc /O2 /MT /W4 /guard:cf {5} /Fo"{1}" /Fe"{2}" "{3}" {4} /link {6}' -f $vcvars, $obj, $staged, $Source, $linkArgs, $kind, $linkerFlags
            & $env:ComSpec /d /c $command
        } finally {
            if (Test-Path -LiteralPath $obj) { Remove-Item -LiteralPath $obj }
            foreach ($ext in '.lib', '.exp') {
                if (Test-Path -LiteralPath ($obj + $ext)) { Remove-Item -LiteralPath ($obj + $ext) }
            }
        }
    } else {
        [string[]]$linkArgs = @($Libraries | ForEach-Object { "-l$_" })
        $kind = if ($Dll) { '-shared' } else { '-municode' }
        $originalPath = $env:Path
        $resourceBase = $null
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
            & $compiler -std=c++17 -O2 -Wall -Wextra -Werror $kind -static $Source @resourceArgs -o $staged @linkArgs
        } finally {
            $env:Path = $originalPath
            if ($resourceBase) {
                Remove-Item -LiteralPath "$resourceBase.rc", "$resourceBase.o" -ErrorAction SilentlyContinue
            }
        }
    }
    if ($LASTEXITCODE -ne 0) { throw "Windows native compilation failed ($LASTEXITCODE)." }
    Install-BuiltBinary $staged $Destination
    } finally {
        if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged -ErrorAction SilentlyContinue }
    }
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
