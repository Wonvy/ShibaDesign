import decompress from 'brotli/decompress.js';
import { bbox, writeSimpleGlyph } from './glyph-write';
import { FontFormatError, buildCollection, buildSfnt, isWoff2 } from './sfnt';

/**
 * WOFF2 解开成普通的字体文件（TrueType / OpenType）。网页字体大多是这种格式，随应用带的字体分片也是。
 *
 * WOFF2 把所有表连在一起用 Brotli 压缩，glyf、loca 还先做了变换（点坐标拆成几个流、用"三元组"编码，loca 省掉，
 * 从 glyf 推回来），hmtx 可以省掉等于字形左边的左边距。这里按 W3C 的 WOFF2 规范一项项还原：
 * 解压（Brotli 用 brotli 包里 Google 参考实现的 JS 移植），还原 glyf、loca、hmtx，再拼回一个字体文件。
 * 字形编号、字形的点、字宽都和压缩前一样（loca 一律写成 4 字节的格式）。
 *
 * 字体集合（.ttc 压成的 WOFF2，flavor 是 ttcf）：目录后面多一段集合头，写着每个字体用目录里的哪几张表（可以几个字体共用一张），
 * 解开成一个 .ttc（加字体文件时按集合拆开，见 info.ts 的 extractFace）。
 *
 * Brotli 解码器带着一份 120 KB 的静态字典，只在加字体文件、导出时用到：调用方用到时才加载这个模块。
 * 字体文件来自用户，按不可信输入处理：越界、数据不对时抛 FontFormatError。
 */

const TTC = 0x74746366; // 'ttcf'
/** 解压后最大多少字节（中文字体几十兆，留足余量） */
const MAX_SIZE = 256 * 1024 * 1024;

/** 规范里编号的表名（目录里用 0～62 代替四个字母），63 表示后面跟着四个字母 */
const KNOWN_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ',
  'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS',
  'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc',
  'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop',
  'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill',
]; // prettier-ignore

/** 按顺序读的小工具，越界时抛错 */
class Reader {
  at: number;
  private readonly view: DataView;
  constructor(
    readonly bytes: Uint8Array,
    start = 0,
    readonly end = bytes.length,
  ) {
    this.at = start;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  private need(n: number): void {
    if (this.at + n > this.end) throw new FontFormatError('WOFF2 data out of range');
  }
  u8(): number {
    this.need(1);
    return this.bytes[this.at++]!;
  }
  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.at);
    this.at += 2;
    return v;
  }
  i16(): number {
    this.need(2);
    const v = this.view.getInt16(this.at);
    this.at += 2;
    return v;
  }
  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.at);
    this.at += 4;
    return v;
  }
  take(n: number): Uint8Array {
    this.need(n);
    const out = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
  /** 规范里的 UIntBase128：每个字节 7 位，最高位表示后面还有，最多 5 个字节 */
  base128(): number {
    let value = 0;
    for (let i = 0; i < 5; i++) {
      const byte = this.u8();
      if (i === 0 && byte === 0x80) throw new FontFormatError('bad UIntBase128');
      if (value & 0xfe000000) throw new FontFormatError('bad UIntBase128');
      value = value * 128 + (byte & 0x7f);
      if (!(byte & 0x80)) return value;
    }
    throw new FontFormatError('bad UIntBase128');
  }
  /** 规范里的 255UInt16：一个字节，253 后面跟两个字节，254、255 后面跟一个字节再加 506、253 */
  u255(): number {
    const code = this.u8();
    if (code === 253) return this.u16();
    if (code === 255) return this.u8() + 253;
    if (code === 254) return this.u8() + 506;
    return code;
  }
}

interface Entry {
  tag: string;
  origLength: number;
  /** 解压后这个表占多少字节（变换过的是变换后的长度） */
  length: number;
  transformed: boolean;
}

/** 集合里最多几个字体 */
const MAX_FONTS = 256;

/**
 * WOFF2 → TrueType / OpenType；字体集合解开成 .ttc。不是 WOFF2、数据不对时抛 FontFormatError
 */
export function woff2ToSfnt(input: Uint8Array): Uint8Array {
  const r = new Reader(input);
  if (!isWoff2(input)) throw new FontFormatError('not WOFF2');
  r.u32();
  const flavor = r.u32();
  r.u32(); // length
  const numTables = r.u16();
  r.u16(); // reserved
  const totalSfntSize = r.u32();
  const totalCompressedSize = r.u32();
  r.at += 24; // 版本、扩展数据和私有数据的位置
  if (numTables === 0 || numTables > 1024 || totalSfntSize > MAX_SIZE) throw new FontFormatError('bad WOFF2 header');

  const entries: Entry[] = [];
  for (let i = 0; i < numTables; i++) {
    const flags = r.u8();
    const index = flags & 0x3f;
    let tag: string;
    if (index === 63) {
      const raw = r.take(4);
      tag = String.fromCharCode(raw[0]!, raw[1]!, raw[2]!, raw[3]!);
    } else {
      tag = KNOWN_TAGS[index] ?? '';
      if (!tag) throw new FontFormatError('bad WOFF2 table tag');
    }
    const version = (flags >> 6) & 3;
    const origLength = r.base128();
    // glyf、loca 的变换版本 0 是变换过的（3 是没变换）；别的表版本 0 是没变换
    const transformed = tag === 'glyf' || tag === 'loca' ? version === 0 : version !== 0;
    const length = transformed ? r.base128() : origLength;
    if (origLength > MAX_SIZE || length > MAX_SIZE) throw new FontFormatError('bad WOFF2 table size');
    entries.push({ tag, origLength, length, transformed });
  }
  const total = entries.reduce((n, e) => n + e.length, 0);
  if (total > MAX_SIZE) throw new FontFormatError('WOFF2 too large');
  // 集合头：每个字体用目录里的哪几张表
  let fonts: { flavor: number; indices: number[] }[] | null = null;
  if (flavor === TTC) {
    r.u32(); // 集合的版本
    const count = r.u255();
    if (count === 0 || count > MAX_FONTS) throw new FontFormatError('bad WOFF2 collection');
    fonts = [];
    for (let i = 0; i < count; i++) {
      const n = r.u255();
      const fontFlavor = r.u32();
      const indices: number[] = [];
      for (let k = 0; k < n; k++) {
        const index = r.u255();
        if (index >= entries.length) throw new FontFormatError('bad WOFF2 collection table index');
        indices.push(index);
      }
      fonts.push({ flavor: fontFlavor, indices });
    }
  }
  const compressed = r.take(totalCompressedSize);
  let data: Uint8Array;
  try {
    data = decompress(compressed, total);
  } catch {
    throw new FontFormatError('bad WOFF2 compressed data');
  }
  if (!data || data.length < total) throw new FontFormatError('bad WOFF2 compressed data');

  // 解压出来的表按目录的顺序紧挨着
  const raw: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    raw.push(data.subarray(offset, offset + entry.length));
    offset += entry.length;
  }
  if (fonts) return collection(entries, raw, fonts);
  const tables = new Map<string, Uint8Array>();
  const transformed = new Set<string>();
  entries.forEach((entry, i) => {
    tables.set(entry.tag, raw[i]!);
    if (entry.transformed) transformed.add(entry.tag);
  });
  restoreTransforms(tables, transformed);
  return buildSfnt(
    flavor,
    entries.map((e) => ({ tag: e.tag, data: tables.get(e.tag)! })),
  );
}

/** 还原变换过的 glyf、loca、hmtx（tables 原地换成还原后的），head 里的 loca 格式改成 4 字节 */
function restoreTransforms(tables: Map<string, Uint8Array>, transformed: ReadonlySet<string>): void {
  if (transformed.has('glyf')) {
    if (!transformed.has('loca')) throw new FontFormatError('WOFF2 glyf without loca');
    const { glyf, loca, xMins } = reconstructGlyf(tables.get('glyf')!);
    tables.set('glyf', glyf);
    tables.set('loca', loca);
    const head = tables.get('head');
    if (!head || head.length < 54) throw new FontFormatError('missing head');
    const patched = head.slice();
    new DataView(patched.buffer).setInt16(50, 1);
    tables.set('head', patched);
    if (transformed.has('hmtx')) tables.set('hmtx', reconstructHmtx(tables, xMins));
  } else if (transformed.has('hmtx') || transformed.has('loca')) {
    throw new FontFormatError('unsupported WOFF2 transform');
  }
}

/**
 * 字体集合：每个字体按自己用的那几张表还原（共用的表、还原出来的 glyf 只做一次），拼成 .ttc。
 * 规范里 glyf 后面紧跟着它的 loca；hmtx 的变换要这个字体自己的 hhea、maxp
 */
function collection(
  entries: readonly Entry[],
  raw: readonly Uint8Array[],
  fonts: readonly { flavor: number; indices: number[] }[],
): Uint8Array {
  const restored = new Map<string, Map<string, Uint8Array>>();
  const out = fonts.map((font) => {
    const tables = new Map<string, Uint8Array>();
    const transformed = new Set<string>();
    for (const index of font.indices) {
      const entry = entries[index]!;
      tables.set(entry.tag, raw[index]!);
      if (entry.transformed) transformed.add(entry.tag);
    }
    // 同一组变换过的表（几个字体共用 glyf 的情况）只还原一次，还原出来的也共用
    const key = ['glyf', 'loca', 'hmtx', 'head']
      .map((tag) => font.indices.find((i) => entries[i]!.tag === tag) ?? -1)
      .join(',');
    const done = restored.get(key);
    if (done) for (const [tag, data] of done) tables.set(tag, data);
    else if (transformed.size > 0) {
      const before = new Map(tables);
      restoreTransforms(tables, transformed);
      restored.set(key, new Map([...tables].filter(([tag, data]) => before.get(tag) !== data)));
    }
    return { flavor: font.flavor, tables: [...tables].map(([tag, data]) => ({ tag, data })) };
  });
  return buildCollection(out);
}

/** 三元组编码的一个点（相对上一个点的 dx、dy），见规范 5.2 */
function triplet(flag: number, r: Reader): [number, number] {
  const sign = (f: number, value: number): number => (f & 1 ? value : -value);
  if (flag < 10) return [0, sign(flag, ((flag & 14) << 7) + r.u8())];
  if (flag < 20) return [sign(flag, (((flag - 10) & 14) << 7) + r.u8()), 0];
  if (flag < 84) {
    const b0 = flag - 20;
    const b1 = r.u8();
    return [sign(flag, 1 + (b0 & 0x30) + (b1 >> 4)), sign(flag >> 1, 1 + ((b0 & 0x0c) << 2) + (b1 & 0x0f))];
  }
  if (flag < 120) {
    const b0 = flag - 84;
    const x = r.u8();
    const y = r.u8();
    return [sign(flag, 1 + (Math.floor(b0 / 12) << 8) + x), sign(flag >> 1, 1 + (((b0 % 12) >> 2) << 8) + y)];
  }
  if (flag < 124) {
    const a = r.u8();
    const b = r.u8();
    const c = r.u8();
    return [sign(flag, (a << 4) + (b >> 4)), sign(flag >> 1, ((b & 0x0f) << 8) + c)];
  }
  const a = r.u16();
  const b = r.u16();
  return [sign(flag, a), sign(flag >> 1, b)];
}

/** 变换过的 glyf → 普通的 glyf 和 loca（4 字节格式），以及每个字形的 xMin（还原 hmtx 用） */
function reconstructGlyf(source: Uint8Array): { glyf: Uint8Array; loca: Uint8Array; xMins: number[] } {
  const header = new Reader(source);
  header.u16(); // 保留
  const optionFlags = header.u16();
  const numGlyphs = header.u16();
  header.u16(); // 原来的 loca 格式：我们一律写 4 字节的
  const sizes = [header.u32(), header.u32(), header.u32(), header.u32(), header.u32(), header.u32(), header.u32()];
  let at = header.at;
  const stream = (size: number): Reader => {
    if (at + size > source.length) throw new FontFormatError('bad WOFF2 glyf stream');
    const reader = new Reader(source, at, at + size);
    at += size;
    return reader;
  };
  const contours = stream(sizes[0]!);
  const points = stream(sizes[1]!);
  const flags = stream(sizes[2]!);
  const glyphs = stream(sizes[3]!);
  const composites = stream(sizes[4]!);
  const bboxes = stream(sizes[5]!);
  const instructions = stream(sizes[6]!);
  let overlapBitmap: Uint8Array | null = null;
  if (optionFlags & 1) overlapBitmap = new Reader(source, at).take((numGlyphs + 7) >> 3);
  const bitmapSize = ((numGlyphs + 31) >> 5) * 4;
  const bboxBitmap = bboxes.take(bitmapSize);
  const hasBbox = (g: number): boolean => (bboxBitmap[g >> 3]! & (0x80 >> (g & 7))) !== 0;

  const encoded: Uint8Array[] = [];
  const xMins: number[] = [];
  for (let g = 0; g < numGlyphs; g++) {
    const nContours = contours.i16();
    if (nContours === 0) {
      if (hasBbox(g)) throw new FontFormatError('WOFF2 empty glyph with bbox');
      encoded.push(new Uint8Array(0));
      xMins.push(0);
      continue;
    }
    if (nContours === -1) {
      // 组合字形：部件原样照抄，外框一定写了
      const start = composites.at;
      let more = true;
      let haveInstructions = false;
      while (more) {
        const f = composites.u16();
        composites.u16(); // 部件的字形编号
        composites.take(f & 0x0001 ? 4 : 2);
        composites.take(f & 0x0008 ? 2 : f & 0x0040 ? 4 : f & 0x0080 ? 8 : 0);
        if (f & 0x0100) haveInstructions = true;
        more = (f & 0x0020) !== 0;
      }
      const parts = composites.bytes.subarray(start, composites.at);
      if (!hasBbox(g)) throw new FontFormatError('WOFF2 composite glyph without bbox');
      const box = [bboxes.i16(), bboxes.i16(), bboxes.i16(), bboxes.i16()];
      const code = haveInstructions ? instructions.take(glyphs.u255()) : new Uint8Array(0);
      const out = new Uint8Array(10 + parts.length + (haveInstructions ? 2 + code.length : 0));
      const view = new DataView(out.buffer);
      view.setInt16(0, -1);
      box.forEach((v, i) => view.setInt16(2 + i * 2, v));
      out.set(parts, 10);
      if (haveInstructions) {
        view.setUint16(10 + parts.length, code.length);
        out.set(code, 12 + parts.length);
      }
      encoded.push(out);
      xMins.push(box[0]!);
      continue;
    }
    if (nContours < 0) throw new FontFormatError('bad WOFF2 contour count');
    const endPts: number[] = [];
    let count = 0;
    for (let c = 0; c < nContours; c++) {
      count += points.u255();
      endPts.push(count - 1);
    }
    if (count > 65535) throw new FontFormatError('too many points');
    const onCurve: boolean[] = [];
    const xs: number[] = [];
    const ys: number[] = [];
    let x = 0;
    let y = 0;
    for (let p = 0; p < count; p++) {
      const flag = flags.u8();
      const [dx, dy] = triplet(flag & 0x7f, glyphs);
      x += dx;
      y += dy;
      onCurve.push(!(flag & 0x80));
      xs.push(x);
      ys.push(y);
    }
    const code = instructions.take(glyphs.u255());
    let box: [number, number, number, number] | undefined;
    if (hasBbox(g)) box = [bboxes.i16(), bboxes.i16(), bboxes.i16(), bboxes.i16()];
    const overlap = overlapBitmap ? (overlapBitmap[g >> 3]! & (0x80 >> (g & 7))) !== 0 : false;
    encoded.push(
      writeSimpleGlyph({ endPts, onCurve, xs, ys, instructions: code, ...(box ? { bbox: box } : {}), overlap }),
    );
    xMins.push((box ?? bbox(xs, ys))[0]);
  }

  let size = 0;
  for (const e of encoded) size += (e.length + 3) & ~3;
  const glyf = new Uint8Array(size);
  const loca = new Uint8Array((numGlyphs + 1) * 4);
  const locaView = new DataView(loca.buffer);
  let offset = 0;
  encoded.forEach((e, g) => {
    locaView.setUint32(g * 4, offset);
    glyf.set(e, offset);
    offset += (e.length + 3) & ~3;
  });
  locaView.setUint32(numGlyphs * 4, offset);
  return { glyf, loca, xMins };
}

/** 变换过的 hmtx：省掉的左边距等于字形的 xMin */
function reconstructHmtx(tables: Map<string, Uint8Array>, xMins: readonly number[]): Uint8Array {
  const hhea = tables.get('hhea');
  const maxp = tables.get('maxp');
  const source = tables.get('hmtx');
  if (!hhea || hhea.length < 36 || !maxp || maxp.length < 6 || !source) throw new FontFormatError('missing tables');
  const numberOfHMetrics = new DataView(hhea.buffer, hhea.byteOffset).getUint16(34);
  const numGlyphs = new DataView(maxp.buffer, maxp.byteOffset).getUint16(4);
  if (numberOfHMetrics === 0 || numberOfHMetrics > numGlyphs) throw new FontFormatError('bad hhea');
  const r = new Reader(source);
  const flags = r.u8();
  const advances: number[] = [];
  for (let i = 0; i < numberOfHMetrics; i++) advances.push(r.u16());
  const lsbs: number[] = [];
  for (let i = 0; i < numberOfHMetrics; i++) lsbs.push(flags & 1 ? (xMins[i] ?? 0) : r.i16());
  for (let i = numberOfHMetrics; i < numGlyphs; i++) lsbs.push(flags & 2 ? (xMins[i] ?? 0) : r.i16());
  const out = new Uint8Array(numberOfHMetrics * 4 + (numGlyphs - numberOfHMetrics) * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < numberOfHMetrics; i++) {
    view.setUint16(i * 4, advances[i]!);
    view.setInt16(i * 4 + 2, lsbs[i]!);
  }
  for (let i = numberOfHMetrics; i < numGlyphs; i++)
    view.setInt16(numberOfHMetrics * 4 + (i - numberOfHMetrics) * 2, lsbs[i]!);
  return out;
}
