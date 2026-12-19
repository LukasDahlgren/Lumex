# Regenerates the Web Sharing Home Screen icons in src/web-share/assets/icons/ from build/icons/icon.png.
# Manual, Windows-only (System.Drawing): run it after the app icon changes and commit the PNGs.
#   pwsh -File scripts/generate-web-share-icons.ps1
# icon-192/512: the icon as-is (transparent corners) for "any" purpose.
# apple-touch-icon-180 / icon-maskable-512: opaque, the rounded square cropped to full bleed, because iOS
# and Android apply their own mask (iOS paints transparency black; maskable keeps the play glyph in the safe zone).
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing

$appRoot = Split-Path -Parent $PSScriptRoot
$source = Join-Path $appRoot "build/icons/icon.png"
$outDir = Join-Path $appRoot "src/web-share/assets/icons"
New-Item -ItemType Directory -Force $outDir | Out-Null

$src = [System.Drawing.Bitmap]::new($source)
# The icon's rounded square starts 21px in on the 512px artwork; its fill is near-black.
$inset = [int][Math]::Round($src.Width * 21 / 512)
$fill = [System.Drawing.Color]::FromArgb(255, 17, 18, 21)

function Save-Icon([int]$size, [string]$name, [bool]$fullBleed) {
  $bmp = [System.Drawing.Bitmap]::new($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.CompositingQuality = [System.Drawing.Drawing2D.CompositingQuality]::HighQuality
  $dest = [System.Drawing.Rectangle]::new(0, 0, $size, $size)
  if ($fullBleed) {
    $g.Clear($fill)
    $crop = [System.Drawing.Rectangle]::new($inset, $inset, $src.Width - 2 * $inset, $src.Height - 2 * $inset)
    $g.DrawImage($src, $dest, $crop, [System.Drawing.GraphicsUnit]::Pixel)
  } else {
    $g.Clear([System.Drawing.Color]::Transparent)
    $g.DrawImage($src, $dest)
  }
  $g.Dispose()
  $bmp.Save((Join-Path $outDir $name), [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose()
}

Save-Icon 192 "icon-192.png" $false
Save-Icon 512 "icon-512.png" $false
Save-Icon 180 "apple-touch-icon-180.png" $true
Save-Icon 512 "icon-maskable-512.png" $true
$src.Dispose()
Write-Output "Wrote icons to $outDir"
