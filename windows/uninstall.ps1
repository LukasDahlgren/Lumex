# Remove windows\bin from User PATH on Windows

$ErrorActionPreference = "Stop"
$binDir = Join-Path $PSScriptRoot "bin"

$currentPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $currentPath) {
    Write-Host "User PATH is empty." -ForegroundColor DarkGray
    exit 0
}

$entries = $currentPath -split ';' | Where-Object { $_ -and $_.Trim() -ne '' }
$filtered = @($entries | Where-Object { $_.TrimEnd('\') -ine $binDir.TrimEnd('\') })

if ($filtered.Count -eq $entries.Count) {
    Write-Host "Not found in User PATH: $binDir" -ForegroundColor Yellow
} else {
    [Environment]::SetEnvironmentVariable("Path", ($filtered -join ';'), "User")
    Write-Host "Removed from User PATH: $binDir" -ForegroundColor Green
}

Write-Host "Done! (Your rclone config and repo files were not touched.)" -ForegroundColor DarkGray
