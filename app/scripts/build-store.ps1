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

    $config = @{
        extends = Join-Path $appRoot 'electron-builder.yml'
        directories = @{ output = 'release/store' }
        publish = $null
        win = @{
            extraResources = @(
                @{ from = 'resources-bin'; to = 'bin'; filter = @('LumexMediaSandbox.exe', 'LumexMpvStream.dll') }
                @{ from = 'release-native'; to = 'bin'; filter = @('LumexPlayer.exe') }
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
