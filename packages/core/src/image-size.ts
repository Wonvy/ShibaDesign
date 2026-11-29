/**
 * 只读文件头就知道一张图片多大，不用解码：导入大图时先看尺寸再决定怎么办（解码一张一亿像素的图要好几百 MB）。
 * 认 PNG、JPEG、GIF、WebP，别的格式返回 null（调用方再解码试试）。文件按不可信输入处理：越界、读不懂时返回 null。
 * JPEG 带的拍摄方向是 5 到 8（转了 90 度）时宽高对调：解码出来的图片是转正以后的。
 */
export function encodedImageSize(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ok = (width: number, height: number) => (width > 0 && height > 0 ? { width, height } : null);
  // PNG：签名 8 个字节，然后是 IHDR 块（长度 4、类型 4、宽 4、高 4）
  if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47 && view.getUint32(12) === 0x49484452) {
    return ok(view.getUint32(16), view.getUint32(20));
  }
  // GIF：GIF87a / GIF89a，后面是小端的宽高
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return ok(view.getUint16(6, true), view.getUint16(8, true));
  }
  // WebP：RIFF....WEBP，再看是 VP8（有损）、VP8L（无损）还是 VP8X（扩展）
  if (bytes.length >= 30 && view.getUint32(0) === 0x52494646 && view.getUint32(8) === 0x57454250) {
    const chunk = view.getUint32(12);
    if (chunk === 0x56503820) return ok(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
    if (chunk === 0x5650384c) {
      const bits = view.getUint32(21, true);
      return ok((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
    }
    if (chunk === 0x56503858) {
      const w = (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16)) + 1;
      const h = (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16)) + 1;
      return ok(w, h);
    }
    return null;
  }
  return jpegSize(bytes, view);
}

function jpegSize(bytes: Uint8Array, view: DataView): { width: number; height: number } | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let orientation = 1;
  let at = 2;
  while (at + 4 <= bytes.length) {
    if (bytes[at] !== 0xff) return null;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) {
      at++;
      continue;
    }
    const length = view.getUint16(at + 2);
    if (length < 2) return null;
    const body = at + 4;
    if (marker === 0xe1)
      orientation = exifOrientation(view, body, Math.min(bytes.length, body + length - 2)) ?? orientation;
    // 帧头：SOF0–SOF15，除了 DHT（C4）、JPG（C8）、DAC（CC）
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (body + 5 > bytes.length) return null;
      const height = view.getUint16(body + 1);
      const width = view.getUint16(body + 3);
      if (!(width > 0 && height > 0)) return null;
      return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height };
    }
    at += 2 + length;
  }
  return null;
}

function exifOrientation(view: DataView, start: number, end: number): number | null {
  // "Exif\0\0" 后面是一个 TIFF 文件头
  if (end - start < 14 || view.getUint32(start) !== 0x45786966) return null;
  const tiff = start + 6;
  const little = view.getUint16(tiff) === 0x4949;
  const ifd = tiff + view.getUint32(tiff + 4, little);
  if (ifd + 2 > end) return null;
  const count = view.getUint16(ifd, little);
  for (let i = 0; i < count; i++) {
    const entry = ifd + 2 + i * 12;
    if (entry + 12 > end) return null;
    if (view.getUint16(entry, little) === 0x0112) return view.getUint16(entry + 8, little);
  }
  return null;
}
