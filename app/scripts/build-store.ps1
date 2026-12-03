$ErrorActionPreference = 'Stop'

$identity = $env:LUMEX_STORE_IDENTITY_NAME
$publisher = $env:LUMEX_STORE_PUBLISHER
$publisherDisplayName = $env:LUMEX_STORE_PUBLISHER_DISPLAY_NAME
if (!$identity -or !$publisher -or !$publisherDisplayName) {
    throw 'Set LUMEX_STORE_IDENTITY_NAME, LUMEX_STORE_PUBLISHER, and LUMEX_STORE_PUBLISHER_DISPLAY_NAME from Partner Center > Product identity.'
}

$appRoot = Split-Path -Parent $PSScriptRoot
$tempRoot = (Resolve-Path -LiteralPath ([IO.Path]::GetTempPath())).ProviderPath
$stage = Join-Path $tempRoot "lumex-store-$([guid]::NewGuid())"
New-Item -ItemType Directory -Path $stage | Out-Null
Push-Location $appRoot
try {
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw "Lumex build failed with exit code $LASTEXITCODE." }

    $archive = Join-Path $stage 'mpv.zip'
    $mpvUrl = 'https://github.com/mpv-player/mpv/releases/download/v0.42.0/mpv-v0.42.0-x86_64-w64-mingw32-full.zip'
    & curl.exe --fail --location --silent --show-error --retry 2 --max-time 120 --output $archive $mpvUrl
    if ($LASTEXITCODE -ne 0) { throw "Windows mpv download failed with exit code $LASTEXITCODE." }
    $expected = 'c7d4ff6a67dd33659f71d81efa56335fea2213c7522fd67235f3abf0d9ea1dbd'
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) {
        throw 'Windows mpv archive failed SHA-256 verification.'
    }
    $mpv = Join-Path $stage 'mpv'
    Expand-Archive -LiteralPath $archive -DestinationPath $mpv

    $config = @{
        extends = Join-Path $appRoot 'electron-builder.yml'
        directories = @{ output = 'release/store' }
        publish = $null
        win = @{
            extraResources = @(
                @{ from = 'resources-bin'; to = 'bin'; filter = @('LumexMediaSandbox.exe', 'LumexMpvStream.dll') }
                @{ from = 'release-native'; to = 'bin'; filter = @('LumexPlayerPrototype.exe') }
                @{ from = 'resources-libmpv'; to = 'bin'; filter = @('libmpv-2.dll') }
            )
        }
        appx = @{
            applicationId = 'Lumex'
            identityName = $identity
            publisher = $publisher
            publisherDisplayName = $publisherDisplayName
            artifactName = '${productName}-${version}-store-${arch}.msix'
        }
    }
    $configPath = Join-Path $stage 'electron-builder.json'
    [IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 8))
    $env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
    & node (Join-Path $appRoot 'node_modules/electron-builder/out/cli/cli.js') --config $configPath --win appx --x64 --publish never
    if ($LASTEXITCODE -ne 0) { throw "Store packaging failed with exit code $LASTEXITCODE." }
} finally {
    Pop-Location
    $resolvedStage = (Resolve-Path -LiteralPath $stage).ProviderPath
    if ((Split-Path -Parent $resolvedStage) -eq $tempRoot -and (Split-Path -Leaf $resolvedStage) -like 'lumex-store-*') {
        Remove-Item -LiteralPath $resolvedStage -Recurse -Force
    }
}
