$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'build-windows-sandbox.ps1') -PlayerPrototype
$env:LUMEX_NATIVE_WINDOWS_PLAYER = '1'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
npm run dev
exit $LASTEXITCODE
