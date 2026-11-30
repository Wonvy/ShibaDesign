import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { buildSfnt, parseSfnt, toSfnt, type SfntFont } from '../src/font/sfnt';

/**
 * 测试用的可变字体：拿 Inter 的常规体（默认）和粗体拼成一根粗细轴 400～700 的可变字体。
 * 两个文件出自同一套母版，字形编号一样，绝大多数字形的点数、轮廓、部件也一样：这些字形在 gvar 里写上
 * "粗体减常规"的变化量（峰值在 700），实例化到 700 应该和粗体文件逐点一样，到 550 正好一半。
 * 结构不一样的少数字形不写变化量（一直是常规的样子），比较时跳过。
 *
 * 字宽有两种写法：幻影点（默认），或者 HVAR（hvar: true，这时幻影点不写变化量）。
 * 点号有两种写法：全部点（默认，点数写 0），或者列出每个点、几个字形共用（sharedPoints: true）
 */

const require = createRequire(import.meta.url);

export function interStatic(weight: 400 | 700): Uint8Array {
  return toSfnt(
    new Uint8Array(readFileSync(require.resolve(`@fontsource/inter/files/inter-latin-${weight}-normal.woff`))),
  );
}

export interface GlyphPoints {
  kind: 'empty' | 'simple' | 'composite';
  endPts: number[];
  xs: number[];
  ys: number[];
  /** 组合字形的部件 */
  components: number[];
}

function view(font: SfntFont): DataView {
  return new DataView(font.bytes.buffer, font.bytes.byteOffset, font.bytes.byteLength);
}

/** 读一个字形的点（简单字形）或者部件的偏移（组合字形，只认偏移是坐标的） */
export function glyphPoints(font: SfntFont, gid: number): GlyphPoints {
  const v = view(font);
  const head = font.tables.get('head')!;
  const loca = font.tables.get('loca')!;
  const glyf = font.tables.get('glyf')!;
  const long = v.getInt16(head.offset + 50) === 1;
  const at = (i: number): number => (long ? v.getUint32(loca.offset + i * 4) : v.getUint16(loca.offset + i * 2) * 2);
  const start = glyf.offset + at(gid);
  const end = glyf.offset + at(gid + 1);
  const out: GlyphPoints = { kind: 'empty', endPts: [], xs: [], ys: [], components: [] };
  if (end <= start) return out;
  const contours = v.getInt16(start);
  let p = start + 10;
  if (contours < 0) {
    out.kind = 'composite';
    for (;;) {
      const flags = v.getUint16(p);
      out.components.push(v.getUint16(p + 2));
      p += 4;
      if (flags & 1) {
        out.xs.push(v.getInt16(p));
        out.ys.push(v.getInt16(p + 2));
        p += 4;
      } else {
        out.xs.push(v.getInt8(p));
        out.ys.push(v.getInt8(p + 1));
        p += 2;
      }
      p += flags & 0x08 ? 2 : flags & 0x40 ? 4 : flags & 0x80 ? 8 : 0;
      if (!(flags & 0x20)) break;
    }
    return out;
  }
  out.kind = 'simple';
  for (let i = 0; i < contours; i++, p += 2) out.endPts.push(v.getUint16(p));
  const count = contours > 0 ? out.endPts[contours - 1]! + 1 : 0;
  p += 2 + v.getUint16(p);
  const flags: number[] = [];
  while (flags.length < count) {
    const f = font.bytes[p++]!;
    flags.push(f);
    if (f & 8) for (let r = font.bytes[p++]!; r > 0; r--) flags.push(f);
  }
  const read = (short: number, same: number): number[] => {
    const values: number[] = [];
    let value = 0;
    for (const f of flags) {
      if (f & short) value += f & same ? font.bytes[p++]! : -font.bytes[p++]!;
      else if (!(f & same)) {
        value += v.getInt16(p);
        p += 2;
      }
      values.push(value);
    }
    return values;
  };
  out.xs = read(2, 0x10);
  out.ys = read(4, 0x20);
  return out;
}

export function lsbOf(font: SfntFont, gid: number): number {
  const v = view(font);
  const hhea = font.tables.get('hhea')!;
  const hmtx = font.tables.get('hmtx')!;
  const n = v.getUint16(hhea.offset + 34);
  return gid < n ? v.getInt16(hmtx.offset + gid * 4 + 2) : v.getInt16(hmtx.offset + n * 4 + (gid - n) * 2);
}

/** 两个字形结构一样（能写变化量） */
export function compatible(a: GlyphPoints, b: GlyphPoints): boolean {
  return (
    a.kind === b.kind &&
    a.xs.length === b.xs.length &&
    a.endPts.join() === b.endPts.join() &&
    a.components.join() === b.components.join()
  );
}

class Writer {
  bytes: number[] = [];
  u8(v: number): this {
    this.bytes.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    return this.u8(v >> 8).u8(v);
  }
  i16(v: number): this {
    return this.u16(v & 0xffff);
  }
  u32(v: number): this {
    return this.u16(v >>> 16).u16(v & 0xffff);
  }
  tag(t: string): this {
    for (const c of t) this.u8(c.charCodeAt(0));
    return this;
  }
  fixed(v: number): this {
    return this.u32(Math.round(v * 65536) >>> 0);
  }
  data(): Uint8Array {
    return new Uint8Array(this.bytes);
  }
}

function packPoints(w: Writer, points: readonly number[]): void {
  if (points.length < 128) w.u8(points.length);
  else w.u8(0x80 | (points.length >> 8)).u8(points.length);
  let previous = 0;
  for (let i = 0; i < points.length; i += 128) {
    const run = points.slice(i, i + 128);
    const diffs = run.map((p) => {
      const d = p - previous;
      previous = p;
      return d;
    });
    const words = diffs.some((d) => d > 255);
    w.u8((words ? 0x80 : 0) | (run.length - 1));
    for (const d of diffs) {
      if (words) w.u16(d);
      else w.u8(d);
    }
  }
}

function packDeltas(w: Writer, deltas: readonly number[]): void {
  for (let i = 0; i < deltas.length; i += 64) {
    const run = deltas.slice(i, i + 64);
    w.u8(0x40 | (run.length - 1));
    for (const d of run) w.i16(d);
  }
}

export function variableInter(options: { hvar?: boolean; sharedPoints?: boolean } = {}): Uint8Array {
  const regular = parseSfnt(interStatic(400));
  const bold = parseSfnt(interStatic(700));
  const count = regular.numGlyphs;

  // 每个字形的变化量（点、加 4 个幻影点）
  const deltas: ({ dx: number[]; dy: number[] } | null)[] = [];
  const advanceDeltas: number[] = [];
  for (let g = 0; g < count; g++) {
    const a = glyphPoints(regular, g);
    const b = glyphPoints(bold, g);
    advanceDeltas.push(bold.advance(g) - regular.advance(g));
    if (!compatible(a, b)) {
      deltas.push(null);
      continue;
    }
    const xMin = (font: SfntFont, p: GlyphPoints): number =>
      p.kind === 'empty' ? 0 : view(font).getInt16(glyphStart(font, g) + 2);
    const pp1a = xMin(regular, a) - lsbOf(regular, g);
    const pp1b = xMin(bold, b) - lsbOf(bold, g);
    const phantom = options.hvar
      ? [0, 0, 0, 0]
      : [pp1b - pp1a, pp1b + bold.advance(g) - (pp1a + regular.advance(g)), 0, 0];
    deltas.push({
      dx: [...a.xs.map((x, i) => b.xs[i]! - x), ...phantom],
      dy: [...a.ys.map((y, i) => b.ys[i]! - y), 0, 0, 0, 0],
    });
  }

  // gvar
  const glyphData = deltas.map((d) => {
    if (!d || (d.dx.every((x) => x === 0) && d.dy.every((y) => y === 0))) return new Uint8Array(0);
    const all = d.dx.map((_, i) => i);
    const body = new Writer();
    if (!options.sharedPoints) body.u8(0); // 私有点号：0 个表示全部点
    packDeltas(body, d.dx);
    packDeltas(body, d.dy);
    const w = new Writer();
    const shared = new Writer();
    if (options.sharedPoints) packPoints(shared, all);
    w.u16((options.sharedPoints ? 0x8000 : 0) | 1);
    w.u16(4 + 6);
    w.u16(body.bytes.length)
      .u16(0x8000 | (options.sharedPoints ? 0 : 0x2000))
      .i16(0x4000);
    w.bytes.push(...shared.bytes, ...body.bytes);
    return w.data();
  });
  const gvar = new Writer();
  const offsetsSize = (count + 1) * 4;
  gvar
    .u16(1)
    .u16(0)
    .u16(1)
    .u16(0)
    .u32(20 + offsetsSize)
    .u16(count)
    .u16(1)
    .u32(20 + offsetsSize);
  let offset = 0;
  for (const data of glyphData) {
    gvar.u32(offset);
    offset += data.length;
  }
  gvar.u32(offset);
  for (const data of glyphData) gvar.bytes.push(...data);

  // fvar：一根粗细轴，两个命名的样子（带 PostScript 名），名字写进新的名字表
  const fvar = new Writer();
  fvar.u16(1).u16(0).u16(16).u16(2).u16(1).u16(20).u16(2).u16(10);
  fvar.tag('wght').fixed(400).fixed(400).fixed(700).u16(0).u16(256);
  fvar.u16(2).u16(0).fixed(400).u16(6);
  fvar.u16(257).u16(0).fixed(700).u16(258);
  const names: [number, string][] = [
    [1, 'Inter'],
    [2, 'Regular'],
    [6, 'Inter-Regular'],
    [256, 'Weight'],
    [257, 'Bold'],
    [258, 'Inter-Bold'],
  ];
  const nameTable = new Writer();
  nameTable
    .u16(0)
    .u16(names.length)
    .u16(6 + names.length * 12);
  let stringOffset = 0;
  for (const [id, text] of names) {
    nameTable
      .u16(3)
      .u16(1)
      .u16(0x409)
      .u16(id)
      .u16(text.length * 2)
      .u16(stringOffset);
    stringOffset += text.length * 2;
  }
  for (const [, text] of names) for (const c of text) nameTable.u16(c.charCodeAt(0));

  const tables: { tag: string; data: Uint8Array }[] = [...regular.tables].map(([tag, t]) => ({
    tag,
    data: regular.bytes.slice(t.offset, t.offset + t.length),
  }));
  const withoutName = tables.filter((t) => t.tag !== 'name');
  tables.length = 0;
  tables.push(...withoutName, { tag: 'name', data: nameTable.data() });
  tables.push({ tag: 'fvar', data: fvar.data() }, { tag: 'gvar', data: gvar.data() });
  if (options.hvar) {
    // 一个区域（峰值在 700），一组变化量：每个字形的字宽差
    const hvar = new Writer();
    hvar.u16(1).u16(0).u32(20).u32(0).u32(0).u32(0);
    hvar.u16(1).u32(12).u16(1).u32(22);
    hvar.u16(1).u16(1).i16(0).i16(0x4000).i16(0x4000);
    hvar.u16(count).u16(1).u16(1).u16(0);
    for (const d of advanceDeltas) hvar.i16(d);
    tables.push({ tag: 'HVAR', data: hvar.data() });
  }
  return buildSfnt(0x00010000, tables);
}

function glyphStart(font: SfntFont, gid: number): number {
  const v = view(font);
  const head = font.tables.get('head')!;
  const loca = font.tables.get('loca')!;
  const long = v.getInt16(head.offset + 50) === 1;
  return (
    font.tables.get('glyf')!.offset +
    (long ? v.getUint32(loca.offset + gid * 4) : v.getUint16(loca.offset + gid * 2) * 2)
  );
}
