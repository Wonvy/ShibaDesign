// .shiba 文件在 Windows 资源管理器里的缩略图。
//
// 资源管理器要显示一个文件的缩略图时，按扩展名在注册表里找"缩略图处理程序"（一个实现了 IThumbnailProvider 的 COM 组件），
// 把文件的内容当成一个流交给它，要一张不超过 cx 见方的位图。没登记处理程序的扩展名只显示图标。
// .shiba 文件（ZIP 包）里本来就存着封面的缩略图 thumbnail.png（长边 480 像素，见 packages/io/src/shiba-file.ts），
// 这里只是把它取出来、缩到要的大小交回去，不解析文档。
//
// 用 C# 写、编译成 .NET Framework 4 的程序集：Windows 10、11 都自带 .NET Framework 4.8 和它的编译器（csc.exe），
// 不用另装工具，编出来的一个文件 x64、arm64 都能用。资源管理器在单独的进程（COM Surrogate，dllhost.exe）里加载
// 缩略图处理程序，这个进程里只有我们一个托管组件，不会和别的程序抢 CLR 的版本。
// 编译在 scripts/build.mjs 里（只在 Windows 上编），登记在 src/thumbnail-handler.ts 里（程序启动时登记到当前用户名下）。
//
// 文件按不可信输入处理：缩略图不是 PNG、超过 4 MB、宽高太大时不画（返回失败，资源管理器显示图标）；
// 只认 PNG 也是为了不让 GDI+ 去解析 EMF 这类复杂的格式。C# 写成 5.0 的语法：系统自带的 csc.exe 只认到这一版。

using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

[assembly: AssemblyTitle("ShibaDesign Thumbnail Provider")]
[assembly: AssemblyProduct("ShibaDesign")]
[assembly: AssemblyVersion("1.0.0.0")]
[assembly: ComVisible(false)]

namespace ShibaDesign
{
    /// <summary>资源管理器先用它把文件的内容（流）交过来</summary>
    [ComImport]
    [ComVisible(true)]
    [Guid("b824b49d-22ac-4161-ac8a-9916e8fa3f7f")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IInitializeWithStream
    {
        void Initialize(IStream stream, uint mode);
    }

    /// <summary>再用它要缩略图：返回一张位图（HBITMAP）和它带不带透明</summary>
    [ComImport]
    [ComVisible(true)]
    [Guid("e357fccd-a995-4576-b01f-234630154e96")]
    [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IThumbnailProvider
    {
        void GetThumbnail(uint cx, out IntPtr bitmap, out uint alphaType);
    }

    /// <summary>
    /// .shiba 的缩略图处理程序。CLSID 和 src/thumbnail-handler.ts、build/installer.nsh 里写的是同一个，改的话三处一起改
    /// </summary>
    [ComVisible(true)]
    [Guid("D3D616F0-361F-4577-82B7-0048680ABE6D")]
    [ClassInterface(ClassInterfaceType.None)]
    [ProgId("ShibaDesign.ThumbnailProvider")]
    public sealed class ThumbnailProvider : IInitializeWithStream, IThumbnailProvider
    {
        private const int E_FAIL = unchecked((int)0x80004005);
        private const int E_UNEXPECTED = unchecked((int)0x8000FFFF);
        /// <summary>HRESULT_FROM_WIN32(ERROR_ALREADY_INITIALIZED)：文档要求第二次 Initialize 时返回它</summary>
        private const int AlreadyInitialized = unchecked((int)0x800704DF);

        private IStream stream;
        private byte[] png;

        public void Initialize(IStream stream, uint mode)
        {
            if (this.stream != null || png != null) throw new COMException("already initialized", AlreadyInitialized);
            if (stream == null) throw new COMException("no stream", E_UNEXPECTED);
            this.stream = stream;
        }

        public void GetThumbnail(uint cx, out IntPtr bitmap, out uint alphaType)
        {
            bitmap = IntPtr.Zero;
            alphaType = Thumbnail.AlphaUnknown;
            if (png == null)
            {
                IStream source = stream;
                if (source == null) throw new COMException("not initialized", E_UNEXPECTED);
                stream = null;
                try
                {
                    png = Thumbnail.Read(new ComStream(source));
                }
                finally
                {
                    // 读完马上放掉文件：不放的话要等垃圾回收，这段时间里用户改不了名、删不掉这个文件
                    Marshal.ReleaseComObject(source);
                }
            }
            if (png.Length == 0) throw new COMException("no thumbnail", E_FAIL);
            int size = (int)Math.Min(cx, (uint)Thumbnail.MaxSide);
            if (size <= 0) throw new COMException("bad size", E_FAIL);
            bitmap = Thumbnail.ToBitmap(png, size, out alphaType);
        }
    }

    /// <summary>取缩略图、缩放、转成资源管理器要的位图。和 COM 无关，单独测（scripts/check-thumbnail.ps1）</summary>
    public static class Thumbnail
    {
        public const uint AlphaUnknown = 0;
        /// <summary>WTSAT_RGB：没有透明的地方</summary>
        public const uint AlphaNone = 1;
        /// <summary>WTSAT_ARGB：有透明的地方，像素不预乘</summary>
        public const uint AlphaStraight = 2;

        /// <summary>和 packages/io/src/shiba-file.ts 一致：缩略图的条目名，最多多少字节</summary>
        public const string EntryName = "thumbnail.png";
        public const int MaxBytes = 4 * 1024 * 1024;
        /// <summary>缩略图的宽高最多多少：我们存的是长边 480，留足余量；再大的当成坏文件（几 MB 的 PNG 能解出几 GB 的像素）</summary>
        public const int MaxSide = 4096;

        private static readonly byte[] PngSignature = { 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a };

        /// <summary>
        /// 从 .shiba 文件（ZIP 包）里取出 thumbnail.png 的字节。只读 ZIP 末尾的目录和这一个条目，文件再大也很快。
        /// 没有这个条目（旧文件）、太大、不是 PNG 时返回空数组
        /// </summary>
        public static byte[] Read(Stream file)
        {
            try
            {
                using (var zip = new ZipArchive(file, ZipArchiveMode.Read, true))
                {
                    ZipArchiveEntry entry = zip.GetEntry(EntryName);
                    if (entry == null || entry.Length <= PngSignature.Length || entry.Length > MaxBytes) return new byte[0];
                    var bytes = new byte[entry.Length];
                    using (Stream data = entry.Open())
                    {
                        int read = 0;
                        while (read < bytes.Length)
                        {
                            int n = data.Read(bytes, read, bytes.Length - read);
                            if (n <= 0) break;
                            read += n;
                        }
                        if (read != bytes.Length) return new byte[0];
                    }
                    return IsPng(bytes) ? bytes : new byte[0];
                }
            }
            catch (InvalidDataException)
            {
                // 不是 ZIP，或者包坏了
                return new byte[0];
            }
        }

        public static bool IsPng(byte[] bytes)
        {
            if (bytes.Length < 24) return false;
            for (int i = 0; i < PngSignature.Length; i++)
            {
                if (bytes[i] != PngSignature[i]) return false;
            }
            return true;
        }

        /// <summary>
        /// 告诉资源管理器文件类型的登记变了（SHCNE_ASSOCCHANGED），它才会去用刚登记的处理程序。
        /// 程序登记完以后用 PowerShell 加载这个程序集调它（src/thumbnail-handler.ts），这样不用另外编一个小程序
        /// </summary>
        public static void NotifyAssociationsChanged()
        {
            // SHCNF_IDLIST | SHCNF_FLUSH：等资源管理器收到再返回，调完马上退出的进程不会把通知丢掉
            SHChangeNotify(0x08000000, 0x1000, IntPtr.Zero, IntPtr.Zero);
        }

        /// <summary>PNG 文件头（IHDR）里写的宽高：解码之前先看一眼，太大的不解</summary>
        public static bool PngSize(byte[] bytes, out int width, out int height)
        {
            width = 0;
            height = 0;
            if (!IsPng(bytes)) return false;
            if (bytes[12] != 'I' || bytes[13] != 'H' || bytes[14] != 'D' || bytes[15] != 'R') return false;
            long w = ((long)bytes[16] << 24) | ((long)bytes[17] << 16) | ((long)bytes[18] << 8) | bytes[19];
            long h = ((long)bytes[20] << 24) | ((long)bytes[21] << 16) | ((long)bytes[22] << 8) | bytes[23];
            if (w <= 0 || h <= 0 || w > MaxSide || h > MaxSide) return false;
            width = (int)w;
            height = (int)h;
            return true;
        }

        /// <summary>
        /// 把 PNG 缩到长边不超过 maxSize（比它小的不放大，资源管理器自己会放），
        /// 交回一张从上往下排的 32 位 DIB（BGRA，不预乘），用完由资源管理器释放
        /// </summary>
        public static IntPtr ToBitmap(byte[] png, int maxSize, out uint alphaType)
        {
            alphaType = AlphaUnknown;
            int width, height;
            if (!PngSize(png, out width, out height)) throw new COMException("not a png", unchecked((int)0x80004005));
            using (var memory = new MemoryStream(png, false))
            using (Image image = Image.FromStream(memory, false, true))
            {
                if (image.RawFormat.Guid != ImageFormat.Png.Guid) throw new COMException("not a png", unchecked((int)0x80004005));
                double scale = Math.Min(1.0, (double)maxSize / Math.Max(image.Width, image.Height));
                int w = Math.Max(1, (int)Math.Round(image.Width * scale));
                int h = Math.Max(1, (int)Math.Round(image.Height * scale));
                bool same = w == image.Width && h == image.Height;
                using (var scaled = new Bitmap(w, h, PixelFormat.Format32bppArgb))
                {
                    using (Graphics g = Graphics.FromImage(scaled))
                    using (var attributes = new ImageAttributes())
                    {
                        g.CompositingMode = CompositingMode.SourceCopy;
                        g.CompositingQuality = CompositingQuality.HighQuality;
                        // 不用缩放时原样拷过去，一个像素都不变
                        g.InterpolationMode = same ? InterpolationMode.NearestNeighbor : InterpolationMode.HighQualityBicubic;
                        g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                        // 边上的像素按镜像取样，不然缩小后四条边会混进透明、发灰
                        attributes.SetWrapMode(WrapMode.TileFlipXY);
                        g.DrawImage(image, new Rectangle(0, 0, w, h), 0, 0, image.Width, image.Height, GraphicsUnit.Pixel, attributes);
                    }
                    return ToDib(scaled, out alphaType);
                }
            }
        }

        private static IntPtr ToDib(Bitmap bitmap, out uint alphaType)
        {
            int w = bitmap.Width;
            int h = bitmap.Height;
            var header = new BitmapInfoHeader();
            header.Size = (uint)Marshal.SizeOf(typeof(BitmapInfoHeader));
            header.Width = w;
            // 高度写成负的：第一行在最上面
            header.Height = -h;
            header.Planes = 1;
            header.BitCount = 32;
            IntPtr bits;
            IntPtr dib = CreateDIBSection(IntPtr.Zero, ref header, 0, out bits, IntPtr.Zero, 0);
            if (dib == IntPtr.Zero || bits == IntPtr.Zero) throw new COMException("CreateDIBSection failed", unchecked((int)0x8007000E));
            BitmapData data = null;
            try
            {
                data = bitmap.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
                var row = new byte[w * 4];
                bool opaque = true;
                for (int y = 0; y < h; y++)
                {
                    Marshal.Copy(new IntPtr(data.Scan0.ToInt64() + (long)y * data.Stride), row, 0, row.Length);
                    if (opaque)
                    {
                        for (int i = 3; i < row.Length; i += 4)
                        {
                            if (row[i] != 255)
                            {
                                opaque = false;
                                break;
                            }
                        }
                    }
                    Marshal.Copy(row, 0, new IntPtr(bits.ToInt64() + (long)y * row.Length), row.Length);
                }
                alphaType = opaque ? AlphaNone : AlphaStraight;
                return dib;
            }
            catch
            {
                DeleteObject(dib);
                throw;
            }
            finally
            {
                if (data != null) bitmap.UnlockBits(data);
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct BitmapInfoHeader
        {
            public uint Size;
            public int Width;
            public int Height;
            public ushort Planes;
            public ushort BitCount;
            public uint Compression;
            public uint SizeImage;
            public int XPelsPerMeter;
            public int YPelsPerMeter;
            public uint ClrUsed;
            public uint ClrImportant;
        }

        [DllImport("gdi32.dll")]
        private static extern IntPtr CreateDIBSection(IntPtr hdc, ref BitmapInfoHeader info, uint usage, out IntPtr bits, IntPtr section, uint offset);

        [DllImport("gdi32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool DeleteObject(IntPtr handle);

        [DllImport("shell32.dll")]
        private static extern void SHChangeNotify(int eventId, uint flags, IntPtr item1, IntPtr item2);
    }

    /// <summary>把资源管理器给的 COM 流（IStream）包成 .NET 的 Stream，给 ZipArchive 用。只读、能跳着读</summary>
    internal sealed class ComStream : Stream
    {
        private const int SeekSet = 0;
        private const int SeekEnd = 2;
        private const int StatNoName = 1;

        private readonly IStream source;
        private readonly long length;
        private long position;

        public ComStream(IStream source)
        {
            this.source = source;
            length = MeasureLength();
            SeekTo(0);
        }

        public override bool CanRead { get { return true; } }
        public override bool CanSeek { get { return true; } }
        public override bool CanWrite { get { return false; } }
        public override long Length { get { return length; } }

        public override long Position
        {
            get { return position; }
            set { Seek(value, SeekOrigin.Begin); }
        }

        public override int Read(byte[] buffer, int offset, int count)
        {
            if (buffer == null) throw new ArgumentNullException("buffer");
            if (offset < 0 || count < 0 || offset + count > buffer.Length) throw new ArgumentOutOfRangeException("count");
            if (count == 0) return 0;
            byte[] target = offset == 0 ? buffer : new byte[count];
            IntPtr readCount = Marshal.AllocCoTaskMem(4);
            try
            {
                Marshal.WriteInt32(readCount, 0);
                source.Read(target, count, readCount);
                int read = Math.Max(0, Math.Min(count, Marshal.ReadInt32(readCount)));
                if (offset != 0) Buffer.BlockCopy(target, 0, buffer, offset, read);
                position += read;
                return read;
            }
            finally
            {
                Marshal.FreeCoTaskMem(readCount);
            }
        }

        public override long Seek(long offset, SeekOrigin origin)
        {
            long target;
            if (origin == SeekOrigin.Begin) target = offset;
            else if (origin == SeekOrigin.Current) target = position + offset;
            else target = length + offset;
            if (target < 0) throw new IOException("seek before the start");
            SeekTo(target);
            return target;
        }

        public override void Flush() { }
        public override void SetLength(long value) { throw new NotSupportedException(); }
        public override void Write(byte[] buffer, int offset, int count) { throw new NotSupportedException(); }

        private void SeekTo(long target)
        {
            source.Seek(target, SeekSet, IntPtr.Zero);
            position = target;
        }

        /// <summary>流有多长：先问 Stat，有的流不给大小，就跳到末尾看位置</summary>
        private long MeasureLength()
        {
            try
            {
                System.Runtime.InteropServices.ComTypes.STATSTG stat;
                source.Stat(out stat, StatNoName);
                if (stat.cbSize > 0) return stat.cbSize;
            }
            catch (COMException)
            {
            }
            IntPtr end = Marshal.AllocCoTaskMem(8);
            try
            {
                Marshal.WriteInt64(end, 0);
                source.Seek(0, SeekEnd, end);
                return Marshal.ReadInt64(end);
            }
            finally
            {
                Marshal.FreeCoTaskMem(end);
            }
        }
    }
}
