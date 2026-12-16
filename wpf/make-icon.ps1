# BlockBuddy 图标生成: F 方块对话 (用户 2026-12-16 选定)
# 源图 1024x1024 PNG 以 base64 文本存 wpf/icon-source.b64 (仓库推送带不了二进制, 用文本源图保证克隆后也能生成新图标)
# 生成根目录 blockbuddy.png (256, 侧栏 Logo 资源) 与 blockbuddy.ico (16/24/32/48/64/128/256, exe/任务栏图标)
$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $dir
$b64 = (Get-Content "$dir\icon-source.b64" -Raw) -replace '\s', ''
$bytes = [Convert]::FromBase64String($b64)
Add-Type -AssemblyName System.Drawing
$ms = New-Object System.IO.MemoryStream(, $bytes)
$src = [System.Drawing.Image]::FromStream($ms)
$sizes = @(16, 24, 32, 48, 64, 128, 256)
$pngs = @{}
foreach ($s in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $g.DrawImage($src, 0, 0, $s, $s)
  $out = New-Object System.IO.MemoryStream
  $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngs[$s] = $out.ToArray()
  $g.Dispose(); $bmp.Dispose(); $out.Dispose()
}
$src.Dispose(); $ms.Dispose()
[System.IO.File]::WriteAllBytes("$root\blockbuddy.png", $pngs[256])
# 组装 ICO (PNG 压缩条目, Vista 以后系统与 csc /win32icon 均支持)
$ico = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($ico)
$bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
foreach ($s in $sizes) {
  $bw.Write([byte]($s % 256)); $bw.Write([byte]($s % 256))
  $bw.Write([byte]0); $bw.Write([byte]0)
  $bw.Write([uint16]1); $bw.Write([uint16]32)
  $bw.Write([uint32]$pngs[$s].Length); $bw.Write([uint32]$offset)
  $offset += $pngs[$s].Length
}
foreach ($s in $sizes) { $bw.Write($pngs[$s]) }
$bw.Flush()
[System.IO.File]::WriteAllBytes("$root\blockbuddy.ico", $ico.ToArray())
$bw.Dispose(); $ico.Dispose()
"图标已生成: blockbuddy.ico ($((Get-Item "$root\blockbuddy.ico").Length) bytes, $($sizes -join '/')) + blockbuddy.png (256)"
