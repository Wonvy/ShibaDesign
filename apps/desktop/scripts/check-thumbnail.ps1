# 检查 Windows 上 .shiba 的缩略图处理程序（thumbnail/ShibaThumbnail.cs 编出来的 dist/thumbnail/ShibaThumbnail.dll）。
# 由 check-thumbnail.mjs 调用（npm run check-thumbnail -w @shiba/desktop），发布流程在 Windows 上打包之前也跑一遍。
#
# 不登记到注册表，直接建出处理程序，按资源管理器的做法调它：先 Initialize 交一个文件流，再 GetThumbnail 要一张位图。
# 拿各种造出来的文件试（不透明的、带透明的、缩略图是压缩过的、没有缩略图的、不是 PNG 的、不是 ZIP 的、宽高写得很大的、
# 带着几十 MB 图片的），再拿 -Files 给的真文件（冒烟测试里桌面版存出来的 .shiba）试；-FilesOnly 时只试真文件。
# -Shell 时另外把处理程序登记到当前用户名下（只用一个测试用的扩展名 .shibathumbtest，测完删掉），
# 走一遍资源管理器取缩略图的那条路（IShellItemImageFactory，在单独的 dllhost 进程里加载），看拿到的是不是这张图。
# 有一项不对就以非零的状态退出。-Out 是一个文件夹时，把拿到的位图存成 PNG 放进去，方便用眼睛看。

param(
  [Parameter(Mandatory = $true)][string]$Dll,
  # 几个真文件，用 | 隔开（Windows 的文件名里不会有 |；-File 方式下传不了数组）
  [string]$Files = '',
  [string]$Out = '',
  # 只试 -Files 给的真文件（冒烟测试用），不试造出来的那些
  [switch]$FilesOnly,
  [switch]$Shell
)

$ErrorActionPreference = 'Stop'
# 输出写成 UTF-8：从 npm、Git Bash 里跑时中文不乱码
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.IO.Compression
$assembly = [Reflection.Assembly]::LoadFrom((Resolve-Path $Dll).Path)

Add-Type -ReferencedAssemblies System.Drawing, $assembly.Location -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public static class ShibaThumbCheck
{
    [DllImport("shlwapi.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    private static extern void SHCreateStreamOnFileEx(string file, uint mode, uint attributes, bool create, IntPtr template, out IStream stream);

    [DllImport("gdi32.dll")]
    private static extern int GetObject(IntPtr handle, int size, out DibSection section);

    [DllImport("gdi32.dll")]
    private static extern bool DeleteObject(IntPtr handle);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    private static extern void SHCreateItemFromParsingName(string path, IntPtr bindContext, [MarshalAs(UnmanagedType.LPStruct)] Guid iid, out IShellItemImageFactory item);

    [DllImport("shell32.dll")]
    public static extern void SHChangeNotify(int eventId, uint flags, IntPtr item1, IntPtr item2);

    [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItemImageFactory
    {
        void GetImage(Size size, int flags, out IntPtr bitmap);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BitmapHeader
    {
        public int Type, Width, Height, WidthBytes;
        public ushort Planes, BitsPixel;
        public IntPtr Bits;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct DibSection
    {
        public BitmapHeader Bitmap;
        public uint Size;
        public int Width, Height;
        public ushort Planes, BitCount;
        public uint Compression, SizeImage;
        public int XPelsPerMeter, YPelsPerMeter;
        public uint ClrUsed, ClrImportant;
        public uint Mask0, Mask1, Mask2;
        public IntPtr Section;
        public uint Offset;
    }

    /// <summary>处理程序的对象有没有把两个接口交给 COM（ComVisible 漏了的话资源管理器拿不到）</summary>
    public static bool ExposesInterfaces(object provider)
    {
        IntPtr unknown = Marshal.GetIUnknownForObject(provider);
        try
        {
            foreach (string iid in new[] { "b824b49d-22ac-4161-ac8a-9916e8fa3f7f", "e357fccd-a995-4576-b01f-234630154e96" })
            {
                Guid id = new Guid(iid);
                IntPtr found;
                if (Marshal.QueryInterface(unknown, ref id, out found) != 0) return false;
                Marshal.Release(found);
            }
            return true;
        }
        finally
        {
            Marshal.Release(unknown);
        }
    }

    /// <summary>像资源管理器那样：交一个只读的文件流，再要一张不超过 cx 的位图</summary>
    public static Bitmap Extract(object provider, string file, uint cx, out uint alpha)
    {
        IStream stream;
        // STGM_READ | STGM_SHARE_DENY_WRITE
        SHCreateStreamOnFileEx(file, 0x20, 0, false, IntPtr.Zero, out stream);
        // 流交给处理程序以后由它放掉（它读完就 ReleaseComObject），这里不再放
        ((ShibaDesign.IInitializeWithStream)provider).Initialize(stream, 0);
        IntPtr handle;
        ((ShibaDesign.IThumbnailProvider)provider).GetThumbnail(cx, out handle, out alpha);
        try
        {
            return FromDib(handle);
        }
        finally
        {
            DeleteObject(handle);
        }
    }

    /// <summary>走资源管理器的那条路：缩略图缓存在单独的进程里加载登记的处理程序。只要缩略图，没有时报错（不给图标）</summary>
    public static Bitmap FromShell(string file, int size)
    {
        IShellItemImageFactory item;
        SHCreateItemFromParsingName(file, IntPtr.Zero, new Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), out item);
        IntPtr handle;
        // SIIGBF_THUMBNAILONLY
        item.GetImage(new Size(size, size), 0x8, out handle);
        try
        {
            return FromDib(handle);
        }
        finally
        {
            DeleteObject(handle);
        }
    }

    /// <summary>把 32 位的 DIB 原样（BGRA，带透明）读成 Bitmap；Image.FromHbitmap 会把透明丢掉</summary>
    public static Bitmap FromDib(IntPtr handle)
    {
        DibSection dib;
        if (GetObject(handle, Marshal.SizeOf(typeof(DibSection)), out dib) == 0) throw new Exception("not a DIB");
        if (dib.Bitmap.BitsPixel != 32 || dib.Bitmap.Bits == IntPtr.Zero) throw new Exception("not a 32-bit DIB: " + dib.Bitmap.BitsPixel);
        int w = dib.Bitmap.Width, h = Math.Abs(dib.Bitmap.Height);
        bool topDown = dib.Height < 0;
        var result = new Bitmap(w, h, PixelFormat.Format32bppArgb);
        BitmapData data = result.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, PixelFormat.Format32bppArgb);
        var row = new byte[w * 4];
        for (int y = 0; y < h; y++)
        {
            int source = topDown ? y : h - 1 - y;
            Marshal.Copy(new IntPtr(dib.Bitmap.Bits.ToInt64() + (long)source * dib.Bitmap.WidthBytes), row, 0, row.Length);
            Marshal.Copy(row, 0, new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), row.Length);
        }
        result.UnlockBits(data);
        return result;
    }
}
'@

$failed = 0
function Check([string]$name, [bool]$ok, [string]$detail = '') {
  if ($ok) { Write-Host "  ok   $name" -ForegroundColor Green }
  else { Write-Host "  FAIL $name $detail" -ForegroundColor Red; $script:failed++ }
}

# 文件夹名里带中文和空格：用户名是中文时路径就是这样
$work = Join-Path ([IO.Path]::GetTempPath()) ("shiba-thumb-" + [Guid]::NewGuid().ToString('N').Substring(0, 8) + " 缩略图")
New-Item -ItemType Directory -Force $work | Out-Null
if ($Out) { New-Item -ItemType Directory -Force $Out | Out-Null }

function New-Png([int]$w, [int]$h, [scriptblock]$paint) {
  $bitmap = New-Object Drawing.Bitmap $w, $h, ([Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [Drawing.Graphics]::FromImage($bitmap)
  & $paint $g $w $h
  $g.Dispose()
  $memory = New-Object IO.MemoryStream
  $bitmap.Save($memory, [Drawing.Imaging.ImageFormat]::Png)
  $bitmap.Dispose()
  return , $memory.ToArray()
}

# 像 packShiba 那样打一个 .shiba：清单、文档、图片（只存不压）、缩略图
function New-Shiba([string]$name, [byte[]]$thumbnail, [Collections.IDictionary]$extra = @{}, [string]$level = 'NoCompression') {
  $path = Join-Path $work $name
  $file = [IO.File]::Open($path, [IO.FileMode]::Create)
  $zip = New-Object IO.Compression.ZipArchive $file, ([IO.Compression.ZipArchiveMode]::Create)
  $entries = [ordered]@{
    'manifest.json' = [Text.Encoding]::UTF8.GetBytes('{"format":"shibadesign","formatVersion":1,"assets":[]}')
    'document.json' = [Text.Encoding]::UTF8.GetBytes('{"version":1,"rootId":"root","nodes":{}}')
  }
  foreach ($key in $extra.Keys) { $entries[$key] = $extra[$key] }
  if ($thumbnail) { $entries['thumbnail.png'] = $thumbnail }
  foreach ($key in $entries.Keys) {
    # 和 packShiba 一样：图片、缩略图只存不压，JSON 压缩
    $compression = if ($key -eq 'thumbnail.png') { [IO.Compression.CompressionLevel]::$level }
    elseif ($key.StartsWith('assets/')) { [IO.Compression.CompressionLevel]::NoCompression }
    else { [IO.Compression.CompressionLevel]::Optimal }
    $stream = $zip.CreateEntry($key, $compression).Open()
    $bytes = [byte[]]$entries[$key]
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Dispose()
  }
  $zip.Dispose()
  $file.Dispose()
  return $path
}

function New-Provider { return New-Object ShibaDesign.ThumbnailProvider }

function Get-Thumb([string]$path, [uint32]$cx, [string]$save = '') {
  $alpha = [uint32]0
  $bitmap = [ShibaThumbCheck]::Extract((New-Provider), $path, $cx, [ref]$alpha)
  if ($Out -and $save) { $bitmap.Save((Join-Path $Out $save), [Drawing.Imaging.ImageFormat]::Png) }
  return @{ Bitmap = $bitmap; Alpha = $alpha }
}

function Test-Fails([string]$path) {
  try {
    $result = Get-Thumb $path 256
    $result.Bitmap.Dispose()
    return $false
  } catch {
    return $true
  }
}

function Near($a, $b, [int]$tolerance) {
  return [Math]::Abs($a.A - $b.A) -le $tolerance -and [Math]::Abs($a.R - $b.R) -le $tolerance -and
    [Math]::Abs($a.G - $b.G) -le $tolerance -and [Math]::Abs($a.B - $b.B) -le $tolerance
}

Write-Host "缩略图处理程序：$Dll"

Check '处理程序把 IInitializeWithStream、IThumbnailProvider 交给 COM' ([ShibaThumbCheck]::ExposesInterfaces((New-Provider)))

if (-not $FilesOnly) {
  # 1. 不透明的横图（像 400 × 200 的画板存出来的 960 × 480）：缩到 256 × 128，不带透明，颜色对得上
  $gradient = New-Png 960 480 {
    param($g, $w, $h)
    $brush = New-Object Drawing.Drawing2D.LinearGradientBrush (New-Object Drawing.Point 0, 0), (New-Object Drawing.Point $w, 0), ([Drawing.Color]::FromArgb(255, 20, 90, 200)), ([Drawing.Color]::FromArgb(255, 240, 160, 40))
    $g.FillRectangle($brush, 0, 0, $w, $h)
    $g.FillEllipse([Drawing.Brushes]::White, 380, 140, 200, 200)
  }
  $file = New-Shiba 'opaque.shiba' $gradient
  $thumb = Get-Thumb $file 256 'opaque-256.png'
  Check '不透明的图缩到长边 256' ($thumb.Bitmap.Width -eq 256 -and $thumb.Bitmap.Height -eq 128) "$($thumb.Bitmap.Width) x $($thumb.Bitmap.Height)"
  Check '不透明的图说是不带透明（WTSAT_RGB）' ($thumb.Alpha -eq 1) "alpha type $($thumb.Alpha)"
  $source = New-Object Drawing.Bitmap (New-Object IO.MemoryStream (, $gradient))
  $pairs = @(@(20, 20), @(128, 64), @(240, 110), @(60, 100))
  $worst = 0
  foreach ($p in $pairs) {
    $a = $thumb.Bitmap.GetPixel($p[0], $p[1])
    $b = $source.GetPixel([int](($p[0] + 0.5) * 960 / 256), [int](($p[1] + 0.5) * 480 / 128))
    $worst = [Math]::Max($worst, [Math]::Max([Math]::Abs($a.R - $b.R), [Math]::Max([Math]::Abs($a.G - $b.G), [Math]::Abs($a.B - $b.B))))
  }
  Check '缩小后颜色和原图对应的地方差不多（每个通道差不超过 4）' ($worst -le 4) "最多差 $worst"
  $thumb.Bitmap.Dispose()
  $thumb = Get-Thumb $file 1024 'opaque-1024.png'
  Check '要的比存的大时原样给，不放大' ($thumb.Bitmap.Width -eq 960 -and $thumb.Bitmap.Height -eq 480) "$($thumb.Bitmap.Width) x $($thumb.Bitmap.Height)"
  $exact = $true
  foreach ($p in $pairs) { if (-not (Near $thumb.Bitmap.GetPixel($p[0] * 3, $p[1] * 3) $source.GetPixel($p[0] * 3, $p[1] * 3) 0)) { $exact = $false } }
  Check '原样给时像素一点不差' $exact
  $thumb.Bitmap.Dispose()
  $thumb = Get-Thumb $file 32 'opaque-32.png'
  Check '最小的图标大小（32）' ($thumb.Bitmap.Width -eq 32 -and $thumb.Bitmap.Height -eq 16) "$($thumb.Bitmap.Width) x $($thumb.Bitmap.Height)"
  $thumb.Bitmap.Dispose()

  # 2. 竖图、左半边透明：带透明（WTSAT_ARGB），透明的地方还是透明，边上不发灰
  $transparent = New-Png 300 480 {
    param($g, $w, $h)
    $g.Clear([Drawing.Color]::Transparent)
    $g.FillRectangle((New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 230, 30, 60))), 150, 0, 150, 480)
  }
  $file = New-Shiba 'transparent.shiba' $transparent
  $thumb = Get-Thumb $file 96 'transparent-96.png'
  Check '竖图缩到长边 96' ($thumb.Bitmap.Width -eq 60 -and $thumb.Bitmap.Height -eq 96) "$($thumb.Bitmap.Width) x $($thumb.Bitmap.Height)"
  Check '带透明的图说是带透明（WTSAT_ARGB）' ($thumb.Alpha -eq 2) "alpha type $($thumb.Alpha)"
  Check '透明的地方还是透明' ($thumb.Bitmap.GetPixel(5, 48).A -eq 0) "$($thumb.Bitmap.GetPixel(5, 48))"
  $red = $thumb.Bitmap.GetPixel(55, 48)
  Check '不透明的地方颜色不变' (Near $red ([Drawing.Color]::FromArgb(255, 230, 30, 60)) 2) "$red"
  $edge = $thumb.Bitmap.GetPixel(59, 0)
  Check '右上角的边不发灰（取样不混进外面的透明）' (Near $edge ([Drawing.Color]::FromArgb(255, 230, 30, 60)) 2) "$edge"
  $thumb.Bitmap.Dispose()

  # 3. 缩略图是压缩过的（别的工具重新打包过）也认
  $file = New-Shiba 'deflated.shiba' $gradient @{} 'Optimal'
  $thumb = Get-Thumb $file 256
  Check '压缩过的缩略图也认' ($thumb.Bitmap.Width -eq 256) "$($thumb.Bitmap.Width)"
  $thumb.Bitmap.Dispose()

  # 4. 带着 64 MB 图片的文件：只读末尾的目录和缩略图那一段，很快
  $big = New-Object byte[] (64 * 1024 * 1024)
  (New-Object Random 7).NextBytes($big)
  $file = New-Shiba 'big.shiba' $gradient @{ 'assets/0123456789abcdef.png' = $big }
  $watch = [Diagnostics.Stopwatch]::StartNew()
  $thumb = Get-Thumb $file 256
  $watch.Stop()
  Check "带着 64 MB 图片的文件也很快（$($watch.ElapsedMilliseconds) 毫秒）" ($thumb.Bitmap.Width -eq 256 -and $watch.ElapsedMilliseconds -lt 1000)
  $thumb.Bitmap.Dispose()
  $big = $null

  # 5. 坏文件、旧文件：返回失败（资源管理器退回显示图标），不崩
  Check '没有缩略图的旧文件：失败' (Test-Fails (New-Shiba 'old.shiba' $null))
  $jpeg = & {
    $bitmap = New-Object Drawing.Bitmap 64, 64
    $memory = New-Object IO.MemoryStream
    $bitmap.Save($memory, [Drawing.Imaging.ImageFormat]::Jpeg)
    , $memory.ToArray()
  }
  Check '缩略图不是 PNG：失败' (Test-Fails (New-Shiba 'jpeg.shiba' $jpeg))
  $hugePng = [byte[]]$gradient.Clone()
  # IHDR 里的宽高改成 100000 × 100000（解出来要 40 GB）
  foreach ($i in 16, 20) { $hugePng[$i] = 0; $hugePng[$i + 1] = 1; $hugePng[$i + 2] = 0x86; $hugePng[$i + 3] = 0xA0 }
  Check '宽高写得很大的 PNG：不解，失败' (Test-Fails (New-Shiba 'huge.shiba' $hugePng))
  $tooBig = New-Object byte[] (5 * 1024 * 1024)
  [Array]::Copy($gradient, $tooBig, $gradient.Length)
  Check '超过 4 MB 的缩略图：失败' (Test-Fails (New-Shiba 'toobig.shiba' $tooBig))
  $garbage = Join-Path $work 'garbage.shiba'
  [IO.File]::WriteAllBytes($garbage, [Text.Encoding]::UTF8.GetBytes('this is not a zip file at all'))
  Check '不是 ZIP：失败' (Test-Fails $garbage)
  $empty = Join-Path $work 'empty.shiba'
  [IO.File]::WriteAllBytes($empty, (New-Object byte[] 0))
  Check '空文件：失败' (Test-Fails $empty)
  $truncated = Join-Path $work 'truncated.shiba'
  $whole = [IO.File]::ReadAllBytes((Join-Path $work 'opaque.shiba'))
  [IO.File]::WriteAllBytes($truncated, [byte[]]$whole[0..($whole.Length - 200)])
  Check '截断了的文件：失败' (Test-Fails $truncated)

  $provider = New-Provider
  $alpha = [uint32]0
  $bitmap = [ShibaThumbCheck]::Extract($provider, (Join-Path $work 'opaque.shiba'), 64, [ref]$alpha)
  $bitmap.Dispose()
  $again = $false
  try { [ShibaThumbCheck]::Extract($provider, (Join-Path $work 'opaque.shiba'), 64, [ref]$alpha).Dispose() } catch { $again = $true }
  Check '同一个对象第二次 Initialize：失败（文档要求）' $again
}

# 6. 交来的真文件（桌面版存出来的）
foreach ($real in ($Files -split '\|' | Where-Object { $_ })) {
  $name = Split-Path $real -Leaf
  try {
    $thumb = Get-Thumb $real 256 ("real-" + [IO.Path]::GetFileNameWithoutExtension($real) + '.png')
    $size = "$($thumb.Bitmap.Width) x $($thumb.Bitmap.Height)"
    Check "真文件 $name 有缩略图（$size）" ([Math]::Max($thumb.Bitmap.Width, $thumb.Bitmap.Height) -eq 256 -or ($thumb.Bitmap.Width -le 256 -and $thumb.Bitmap.Height -le 256))
    $thumb.Bitmap.Dispose()
  } catch {
    Check "真文件 $name 有缩略图" $false $_.Exception.Message
  }
}

# 7. 走资源管理器的那条路：登记到当前用户名下（测试用的扩展名和 CLSID），用 IShellItemImageFactory 取，测完删掉
if ($Shell -and -not $FilesOnly) {
  $clsid = '{' + [Guid]::NewGuid().ToString().ToUpper() + '}'
  $classes = 'HKCU:\Software\Classes'
  $server = "$classes\CLSID\$clsid\InprocServer32"
  # 和程序登记的一样：复制一份带哈希的副本（文件名和程序集名不一样），放在带中文和空格的文件夹里，登记这一份
  $copy = Join-Path $work 'ShibaThumbnail-0123456789abcdef.dll'
  Copy-Item $Dll $copy
  $codeBase = 'file:///' + ($copy -replace '\\', '/')
  try {
    New-Item -Force "$classes\CLSID\$clsid" -Value 'ShibaDesign Thumbnail Provider (test)' | Out-Null
    New-Item -Force $server -Value 'mscoree.dll' | Out-Null
    foreach ($pair in @(
        @('ThreadingModel', 'Both'), @('Class', 'ShibaDesign.ThumbnailProvider'), @('Assembly', $assembly.FullName),
        @('RuntimeVersion', 'v4.0.30319'), @('CodeBase', $codeBase))) {
      New-ItemProperty -Force $server -Name $pair[0] -Value $pair[1] | Out-Null
    }
    New-Item -Force "$classes\.shibathumbtest\ShellEx\{e357fccd-a995-4576-b01f-234630154e96}" -Value $clsid | Out-Null
    # SHCNE_ASSOCCHANGED：让外壳重新读文件类型的登记（和程序登记完以后一样，调处理程序自己的方法）
    [ShibaDesign.Thumbnail]::NotifyAssociationsChanged()
    $file = Join-Path $work 'shell.shibathumbtest'
    Copy-Item (Join-Path $work 'opaque.shiba') $file
    $bitmap = [ShibaThumbCheck]::FromShell($file, 256)
    if ($Out) { $bitmap.Save((Join-Path $Out 'shell-256.png'), [Drawing.Imaging.ImageFormat]::Png) }
    Check "资源管理器取到了缩略图（$($bitmap.Width) x $($bitmap.Height)）" ($bitmap.Width -eq 256 -and $bitmap.Height -eq 128)
    $pixel = $bitmap.GetPixel(128, 64)
    Check '资源管理器取到的就是这张图（中间是白的圆）' (Near $pixel ([Drawing.Color]::White) 6) "$pixel"
    $bitmap.Dispose()
    $old = Join-Path $work 'old.shibathumbtest'
    Copy-Item (Join-Path $work 'old.shiba') $old
    $none = $false
    try { [ShibaThumbCheck]::FromShell($old, 256).Dispose() } catch { $none = $true }
    Check '没有缩略图的旧文件：资源管理器拿不到缩略图（显示图标）' $none
  } catch {
    Check '资源管理器取缩略图' $false $_.Exception.Message
  } finally {
    Remove-Item -Recurse -Force "$classes\CLSID\$clsid" -ErrorAction SilentlyContinue
    Remove-Item -Recurse -Force "$classes\.shibathumbtest" -ErrorAction SilentlyContinue
    [ShibaThumbCheck]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
  }
}

Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
if ($failed -gt 0) {
  Write-Host "$failed 项不对" -ForegroundColor Red
  exit 1
}
Write-Host '缩略图处理程序都对' -ForegroundColor Green
