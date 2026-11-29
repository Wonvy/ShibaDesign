import { FontFormatError, buildSfnt, parseSfnt } from './sfnt';

/**
 * 字符映射表（cmap）：读出"字符 → 字形编号"，按一张新的对照表重写。
 *
 * 用途：PDF 里内嵌的字体（解析库转换好的文件）常常把字符映射到私用区（U+E000 起），排版引擎拿 Unicode 文字找不到字形。
 * 打开 PDF 时我们知道每个字形代表哪个字（ToUnicode），所以给字体补上"这个字 → 这个字形"，改字之后还能用原来的字体
 * （见 pdf/build.ts）。字体文件来自不可信的 PDF：读不懂时抛 FontFormatError，由调用方放弃。
 */

/** 读出字符 → 字形编号。认 Windows 的 Unicode 表（3,10 的 12 型、3,1 的 4 型）和 Unicode 平台的表，先找全的 */
export function readCmap(bytes: Uint8Array): Map<number, number> {
  const font = parseSfnt(bytes);
  const table = font.tables.get('cmap');
  if (!table) throw new FontFormatError('no cmap');
  const view = new DataView(font.bytes.buffer, font.bytes.byteOffset + table.offset, table.length);
  const count = view.getUint16(2);
  const subtables: { platform: number; encoding: number; offset: number }[] = [];
  for (let i = 0; i < count; i++) {
    const at = 4 + i * 8;
    if (at + 8 > table.length) throw new FontFormatError('bad cmap');
    subtables.push({ platform: view.getUint16(at), encoding: view.getUint16(at + 2), offset: view.getUint32(at + 4) });
  }
  const rank = (s: { platform: number; encoding: number }): number =>
    s.platform === 3 && s.encoding === 10 ? 0 : s.platform === 0 ? 1 : s.platform === 3 && s.encoding === 1 ? 2 : 3;
  const usable = subtables.filter((s) => rank(s) < 3).sort((a, b) => rank(a) - rank(b));
  for (const subtable of usable) {
    if (subtable.offset + 4 > table.length) continue;
    const format = view.getUint16(subtable.offset);
    if (format === 4) return readFormat4(view, subtable.offset);
    if (format === 12) return readFormat12(view, subtable.offset);
  }
  // 符号字体常用 (3,0) 表：也按 4 型读
  const symbol = subtables.find((s) => s.platform === 3 && s.encoding === 0);
  if (symbol && symbol.offset + 4 <= table.length && view.getUint16(symbol.offset) === 4) {
    return readFormat4(view, symbol.offset);
  }
  throw new FontFormatError('no usable cmap');
}

function readFormat4(view: DataView, at: number): Map<number, number> {
  const out = new Map<number, number>();
  const segments = view.getUint16(at + 6) / 2;
  const ends = at + 14;
  const starts = ends + segments * 2 + 2;
  const deltas = starts + segments * 2;
  const offsets = deltas + segments * 2;
  if (offsets + segments * 2 > view.byteLength) throw new FontFormatError('bad cmap format 4');
  for (let s = 0; s < segments; s++) {
    const end = view.getUint16(ends + s * 2);
    const start = view.getUint16(starts + s * 2);
    const delta = view.getInt16(deltas + s * 2);
    const rangeOffset = view.getUint16(offsets + s * 2);
    if (start > end || start === 0xffff) continue;
    for (let c = start; c <= end; c++) {
      let glyph: number;
      if (rangeOffset === 0) glyph = (c + delta) & 0xffff;
      else {
        const address = offsets + s * 2 + rangeOffset + (c - start) * 2;
        if (address + 2 > view.byteLength) break;
        glyph = view.getUint16(address);
        if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
      }
      if (glyph !== 0) out.set(c, glyph);
    }
  }
  return out;
}

function readFormat12(view: DataView, at: number): Map<number, number> {
  const out = new Map<number, number>();
  const groups = view.getUint32(at + 12);
  if (at + 16 + groups * 12 > view.byteLength || groups > 100_000) throw new FontFormatError('bad cmap format 12');
  for (let g = 0; g < groups; g++) {
    const base = at + 16 + g * 12;
    const start = view.getUint32(base);
    const end = view.getUint32(base + 4);
    const glyph = view.getUint32(base + 8);
    if (end < start || end - start > 0x10ffff) continue;
    for (let c = start; c <= end && out.size < 200_000; c++) out.set(c, glyph + (c - start));
  }
  return out;
}

/** 按对照表写一张新的 cmap：(3,1) 的 4 型放基本平面的字，(3,10) 的 12 型放全部 */
export function buildCmap(map: ReadonlyMap<number, number>): Uint8Array {
  const entries = [...map]
    .filter(([c, g]) => c >= 0 && c <= 0x10ffff && g > 0 && g <= 0xffff)
    .sort((a, b) => a[0] - b[0]);
  // 4 型：连续的字、字形编号也连续的合成一段（delta 相同）
  const bmp = entries.filter(([c]) => c < 0xffff);
  const segments: { start: number; end: number; delta: number }[] = [];
  for (const [c, g] of bmp) {
    const last = segments[segments.length - 1];
    const delta = (g - c) & 0xffff;
    if (last && c === last.end + 1 && delta === last.delta) last.end = c;
    else segments.push({ start: c, end: c, delta });
  }
  segments.push({ start: 0xffff, end: 0xffff, delta: 1 });
  const segX2 = segments.length * 2;
  const length4 = 16 + segments.length * 8;
  const format4 = new DataView(new ArrayBuffer(length4));
  format4.setUint16(0, 4);
  format4.setUint16(2, length4);
  format4.setUint16(4, 0);
  format4.setUint16(6, segX2);
  let power = 1;
  let log = 0;
  while (power * 2 <= segments.length) {
    power *= 2;
    log++;
  }
  format4.setUint16(8, power * 2);
  format4.setUint16(10, log);
  format4.setUint16(12, segX2 - power * 2);
  segments.forEach((s, i) => {
    format4.setUint16(14 + i * 2, s.end);
    format4.setUint16(16 + segX2 + i * 2, s.start);
    format4.setUint16(16 + segX2 * 2 + i * 2, s.delta);
    format4.setUint16(16 + segX2 * 3 + i * 2, 0);
  });
  // 12 型：连续的字、字形编号也连续的合成一组
  const groups: { start: number; end: number; glyph: number }[] = [];
  for (const [c, g] of entries) {
    const last = groups[groups.length - 1];
    if (last && c === last.end + 1 && g === last.glyph + (c - last.start)) last.end = c;
    else groups.push({ start: c, end: c, glyph: g });
  }
  const length12 = 16 + groups.length * 12;
  const format12 = new DataView(new ArrayBuffer(length12));
  format12.setUint16(0, 12);
  format12.setUint32(4, length12);
  format12.setUint32(12, groups.length);
  groups.forEach((g, i) => {
    format12.setUint32(16 + i * 12, g.start);
    format12.setUint32(20 + i * 12, g.end);
    format12.setUint32(24 + i * 12, g.glyph);
  });

  const header = 4 + 2 * 8;
  const out = new Uint8Array(header + length4 + length12);
  const view = new DataView(out.buffer);
  view.setUint16(0, 0);
  view.setUint16(2, 2);
  view.setUint16(4, 3);
  view.setUint16(6, 1);
  view.setUint32(8, header);
  view.setUint16(12, 3);
  view.setUint16(14, 10);
  view.setUint32(16, header + length4);
  out.set(new Uint8Array(format4.buffer), header);
  out.set(new Uint8Array(format12.buffer), header + length4);
  return out;
}

/**
 * 给字体补上几个字的映射：added 是"Unicode 字符 → 字体里原来的字符码"，按原来的 cmap 找到字形，
 * 新的 cmap 里两种都有（原来的映射照留，Unicode 已经有映射的不改）。返回新的字体文件
 */
export function addUnicodeMappings(bytes: Uint8Array, added: ReadonlyMap<number, number>): Uint8Array {
  const font = parseSfnt(bytes);
  const original = readCmap(font.bytes);
  const merged = new Map(original);
  for (const [unicode, code] of added) {
    const glyph = original.get(code);
    if (glyph && !merged.has(unicode)) merged.set(unicode, glyph);
  }
  const view = new DataView(font.bytes.buffer, font.bytes.byteOffset, font.bytes.byteLength);
  const tables = [...font.tables].map(([tag, table]) => ({
    tag,
    data: tag === 'cmap' ? buildCmap(merged) : font.bytes.slice(table.offset, table.offset + table.length),
  }));
  return buildSfnt(view.getUint32(0), tables);
}
