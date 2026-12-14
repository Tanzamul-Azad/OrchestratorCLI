# Generates desktop/build/icon.png and icon.ico for electron-builder.
$ErrorActionPreference = "Stop"
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path

Add-Type -AssemblyName System.Drawing

$size = 256
$bmp = New-Object System.Drawing.Bitmap $size, $size
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
$g.Clear([System.Drawing.Color]::FromArgb(255, 9, 9, 11))
$g.TranslateTransform(128,128)
$g.RotateTransform(-27)
$g.ScaleTransform(5.3,5.3)
foreach ($ring in @(@(6,-3,"#9672ff"),@(0,0,"#bd9aff"),@(-6,3,"#eee5ff"))) {
  $pen = New-Object System.Drawing.Pen ([System.Drawing.ColorTranslator]::FromHtml($ring[2])),3.5
  $g.DrawEllipse($pen,[single]($ring[0]-11),[single]($ring[1]-14.5),[single]22,[single]29)
  $pen.Dispose()
}
$g.Dispose()

$pngPath = Join-Path $dir "icon.png"
$bmp.Save($pngPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host "Wrote $pngPath"

$icoPath = Join-Path $dir "icon.ico"
# Embed the generated mark in the Windows icon
$icon = [System.Drawing.Icon]::FromHandle(([System.Drawing.Bitmap]::FromFile($pngPath)).GetHicon())
$fs = [System.IO.File]::Create($icoPath)
$icon.Save($fs)
$fs.Close()
Write-Host "Wrote $icoPath"
