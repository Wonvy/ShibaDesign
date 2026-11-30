import { bbox, clamp16, writeSimpleGlyph } from './glyph-write';
import { readNames } from './names';
import { FontFormatError, buildSfnt, toSfnt } from './sfnt';

/**
 * 可变字体（OpenType Font Variations）：一个文件里有一根或几根变化轴（粗细 wght、宽窄 wdth……），
 * 字形在默认样子上按轴的位置加上变化量。
 *
 * 画布上由排版引擎按轴的位置画（CanvasKit 的 fontVariations）。导出 PDF、SVG、转轮廓时要一个普通的字体文件：
 * instanceVariableFont 把 gvar 里的变化量加到 glyf 的字形上、按 HVAR（没有时按幻影点）改字宽，去掉变化用的表，
 * 得到这个位置上的静态字体。字形编号不变，子集、按字形编号写 PDF 的那一套照常用。
 *
 * 只认 TrueType 轮廓（glyf + gvar）的可变字体；CFF2 的抛 FontFormatError，由调用方改用别的办法（画成图片）。
 * 字体文件来自用户和系统，按不可信输入处理：越界时抛 FontFormatError。
 */

export interface VariationAxis {
  tag: string;
  min: number;
  default: number;
  max: number;
}

export interface NamedInstance {
  /** 名字表里的样式名编号 */
  subfamilyNameId: number;
  /** 样式名（"Bold"、"Condensed Light"），名字表里没有时 null */
  name: string | null;
  /** 这个样子的 PostScript 名（字体写了的话），系统列本机字体时按它分开列 */
  postscriptName: string | null;
  /** 每根轴的位置，顺序同 axes */
  coordinates: number[];
}

export interface VariationInfo {
  axes: VariationAxis[];
  instances: NamedInstance[];
}

interface Table {
  offset: number;
  length: number;
}

function directory(bytes: Uint8Array): Map<string, Table> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 12) throw new FontFormatError('font too short');
  const count = view.getUint16(4);
  const out = new Map<string, Table>();
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16;
    if (at + 16 > bytes.length) throw new FontFormatError('bad table directory');
    const tag = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
    const offset = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    if (offset + length > bytes.length) throw new FontFormatError('table out of range');
    out.set(tag, { offset, length });
  }
  return out;
}

const fixed = (view: DataView, at: number): number => view.getInt32(at) / 65536;
const f2dot14 = (view: DataView, at: number): number => view.getInt16(at) / 16384;

/** 可变字体的轴和命名的样子（"Bold"、"Light"）；不是可变字体时 null。认 TrueType、OpenType、WOFF */
export function variationInfo(input: Uint8Array): VariationInfo | null {
  const bytes = toSfnt(input);
  const fvar = directory(bytes).get('fvar');
  if (!fvar || fvar.length < 16) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const axesOffset = view.getUint16(fvar.offset + 4);
  const axisCount = view.getUint16(fvar.offset + 8);
  const axisSize = view.getUint16(fvar.offset + 10);
  const instanceCount = view.getUint16(fvar.offset + 12);
  const instanceSize = view.getUint16(fvar.offset + 14);
  const end = fvar.offset + fvar.length;
  if (axisCount === 0 || axisCount > 64 || axisSize < 20 || instanceSize < 4 + axisCount * 4) {
    throw new FontFormatError('bad fvar');
  }
  const axes: VariationAxis[] = [];
  for (let i = 0; i < axisCount; i++) {
    const at = fvar.offset + axesOffset + i * axisSize;
    if (at + 20 > end) throw new FontFormatError('bad fvar axis');
    const tag = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
    const min = fixed(view, at + 4);
    const def = fixed(view, at + 8);
    const max = fixed(view, at + 12);
    axes.push({ tag, min: Math.min(min, def), default: def, max: Math.max(max, def) });
  }
  const raw: { subfamily: number; postscript: number | null; coordinates: number[] }[] = [];
  const first = fvar.offset + axesOffset + axisCount * axisSize;
  for (let i = 0; i < instanceCount; i++) {
    const at = first + i * instanceSize;
    if (at + 4 + axisCount * 4 > end) break;
    const coordinates: number[] = [];
    for (let k = 0; k < axisCount; k++) coordinates.push(fixed(view, at + 4 + k * 4));
    const postscript =
      instanceSize >= 6 + axisCount * 4 && at + 6 + axisCount * 4 <= end
        ? view.getUint16(at + 4 + axisCount * 4)
        : null;
    raw.push({ subfamily: view.getUint16(at), postscript: postscript === 0xffff ? null : postscript, coordinates });
  }
  const ids = [...new Set(raw.flatMap((r) => (r.postscript === null ? [r.subfamily] : [r.subfamily, r.postscript])))];
  const names = readNames(bytes, view, directory(bytes).get('name'), ids);
  const instances = raw.map((r) => ({
    subfamilyNameId: r.subfamily,
    name: names.get(r.subfamily)?.[0] ?? null,
    postscriptName:
      r.postscript === null ? null : (names.get(r.postscript)?.[0]?.replace(/[^A-Za-z0-9._-]/g, '') ?? null),
    coordinates: r.coordinates,
  }));
  return { axes, instances };
}

/**
 * 粗细轴（wght）的范围，只认按 OpenType 规定用 1～1000 刻度的（和字重一样，排版时直接按字重设轴）。
 * 不是可变字体、没有粗细轴、刻度不标准的（苹果的老字体 Skia 是 0.48～3.2）时 null
 */
export function weightRange(input: Uint8Array): [number, number] | null {
  const axis = variationInfo(input)?.axes.find((a) => a.tag === 'wght');
  if (!axis || axis.min < 1 || axis.max > 1000 || axis.max - axis.min < 1) return null;
  return [axis.min, axis.max];
}

/**
 * 可变字体里和这个 PostScript 名（没有时按样式名）对上的命名实例的轴值（{ wght: 700, wdth: 75 }）。
 * 系统把可变字体的每个命名样子当一个字体列出来（同一个文件），用它画这个样子。对不上时 null
 */
export function instanceCoordinates(
  input: Uint8Array,
  match: { postscriptName?: string; style?: string },
): Record<string, number> | null {
  const info = variationInfo(input);
  if (!info) return null;
  const ps = match.postscriptName?.replace(/[^A-Za-z0-9._-]/g, '');
  const style = match.style?.trim().toLowerCase();
  const found =
    (ps ? info.instances.find((i) => i.postscriptName === ps) : undefined) ??
    (style ? info.instances.find((i) => i.name?.trim().toLowerCase() === style) : undefined);
  if (!found) return null;
  return Object.fromEntries(info.axes.map((axis, k) => [axis.tag, found.coordinates[k] ?? axis.default]));
}

/**
 * 改字体文件里写的字重（OS/2 的 usWeightClass）。可变字体在排版引擎里按文件里写的字重认样子：
 * 默认是常规的可变字体拿去排粗体时，引擎会在粗细轴变粗之上再模拟加粗一次。改成要排的字重就不会了
 */
export function withWeightClass(input: Uint8Array, weight: number): Uint8Array {
  const bytes = toSfnt(input).slice();
  const os2 = directory(bytes).get('OS/2');
  if (!os2 || os2.length < 6) return bytes;
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint16(
    os2.offset + 4,
    Math.max(1, Math.min(1000, Math.round(weight))),
  );
  return bytes;
}

/** 轴的位置换算成 −1～1 的归一化坐标，再按 avar 改（OpenType 规定的算法），按 2.14 定点数的精度取整 */
function normalize(axes: readonly VariationAxis[], position: Readonly<Record<string, number>>, avar: number[][][]) {
  return axes.map((axis, i) => {
    const value = Math.max(axis.min, Math.min(axis.max, position[axis.tag] ?? axis.default));
    let n = 0;
    if (value < axis.default) n = axis.default === axis.min ? 0 : (value - axis.default) / (axis.default - axis.min);
    else if (value > axis.default)
      n = axis.max === axis.default ? 0 : (value - axis.default) / (axis.max - axis.default);
    const map = avar[i];
    if (map && map.length >= 2) {
      for (let k = 1; k < map.length; k++) {
        const [fromA, toA] = map[k - 1]!;
        const [fromB, toB] = map[k]!;
        if (n <= fromB!) {
          n = fromB === fromA ? toB! : toA! + ((n - fromA!) * (toB! - toA!)) / (fromB! - fromA!);
          break;
        }
      }
    }
    return Math.round(n * 16384) / 16384;
  });
}

function readAvar(bytes: Uint8Array, view: DataView, table: Table | undefined, axisCount: number): number[][][] {
  if (!table || table.length < 8) return [];
  const count = view.getUint16(table.offset + 6);
  const out: number[][][] = [];
  let at = table.offset + 8;
  const end = table.offset + table.length;
  for (let i = 0; i < Math.min(count, axisCount); i++) {
    if (at + 2 > end) break;
    const pairs = view.getUint16(at);
    at += 2;
    const map: number[][] = [];
    for (let k = 0; k < pairs && at + 4 <= end; k++, at += 4) map.push([f2dot14(view, at), f2dot14(view, at + 2)]);
    out.push(map);
  }
  return out;
}

/** 一个区域（每根轴的起点、峰值、终点）在这组坐标上的系数，见 OpenType 的 Item Variation Store */
function regionScalar(
  coords: readonly number[],
  start: readonly number[],
  peak: readonly number[],
  end: readonly number[],
) {
  let scalar = 1;
  for (let i = 0; i < coords.length; i++) {
    const p = peak[i] ?? 0;
    if (p === 0) continue;
    const v = coords[i] ?? 0;
    if (v === p) continue;
    const s = start[i] ?? Math.min(0, p);
    const e = end[i] ?? Math.max(0, p);
    if (s > p || p > e || (s < 0 && e > 0)) continue;
    if (v <= s || v >= e) return 0;
    scalar *= v < p ? (v - s) / (p - s) : (e - v) / (e - p);
  }
  return scalar;
}

// ───────────── 字形 ─────────────

interface SimpleGlyph {
  kind: 'simple';
  endPts: number[];
  onCurve: boolean[];
  xs: number[];
  ys: number[];
}

interface Component {
  flags: number;
  glyph: number;
  dx: number;
  dy: number;
  /** 变换矩阵（缩放、2×2），原样带着的字节 */
  transform: Uint8Array;
  /** 参数是对齐的点号而不是偏移（少见），这时偏移不变 */
  pointArgs: boolean;
  matrix: [number, number, number, number];
}

interface CompositeGlyph {
  kind: 'composite';
  components: Component[];
}

type Glyph = SimpleGlyph | CompositeGlyph | null;

/** 读一个字形（只读轮廓，提示指令不要：变化以后对不上了） */
function readGlyph(bytes: Uint8Array, view: DataView, start: number, end: number): Glyph {
  if (end <= start) return null;
  if (end - start < 10) throw new FontFormatError('glyph too short');
  const contours = view.getInt16(start);
  if (contours >= 0) {
    let at = start + 10;
    const endPts: number[] = [];
    for (let i = 0; i < contours; i++, at += 2) endPts.push(view.getUint16(at));
    const count = contours > 0 ? endPts[contours - 1]! + 1 : 0;
    if (count > 65535 || at + 2 > end) throw new FontFormatError('bad glyph');
    at += 2 + view.getUint16(at);
    const flags: number[] = [];
    while (flags.length < count) {
      if (at >= end) throw new FontFormatError('bad glyph flags');
      const flag = bytes[at++]!;
      flags.push(flag);
      if (flag & 0x08) {
        const repeat = bytes[at++] ?? 0;
        for (let r = 0; r < repeat && flags.length < count; r++) flags.push(flag);
      }
    }
    const read = (short: number, same: number): number[] => {
      const out: number[] = [];
      let value = 0;
      for (const flag of flags) {
        if (flag & short) {
          if (at >= end) throw new FontFormatError('bad glyph coordinates');
          value += flag & same ? bytes[at++]! : -bytes[at++]!;
        } else if (!(flag & same)) {
          if (at + 2 > end) throw new FontFormatError('bad glyph coordinates');
          value += view.getInt16(at);
          at += 2;
        }
        out.push(value);
      }
      return out;
    };
    const xs = read(0x02, 0x10);
    const ys = read(0x04, 0x20);
    return { kind: 'simple', endPts, onCurve: flags.map((f) => (f & 1) !== 0), xs, ys };
  }
  const components: Component[] = [];
  let at = start + 10;
  for (;;) {
    if (at + 4 > end) throw new FontFormatError('bad composite glyph');
    const flags = view.getUint16(at);
    const glyph = view.getUint16(at + 2);
    at += 4;
    let dx: number;
    let dy: number;
    if (flags & 0x0001) {
      if (at + 4 > end) throw new FontFormatError('bad composite glyph');
      dx = flags & 0x0002 ? view.getInt16(at) : view.getUint16(at);
      dy = flags & 0x0002 ? view.getInt16(at + 2) : view.getUint16(at + 2);
      at += 4;
    } else {
      if (at + 2 > end) throw new FontFormatError('bad composite glyph');
      dx = flags & 0x0002 ? view.getInt8(at) : bytes[at]!;
      dy = flags & 0x0002 ? view.getInt8(at + 1) : bytes[at + 1]!;
      at += 2;
    }
    const transformLength = flags & 0x0008 ? 2 : flags & 0x0040 ? 4 : flags & 0x0080 ? 8 : 0;
    if (at + transformLength > end) throw new FontFormatError('bad composite glyph');
    const transform = bytes.slice(at, at + transformLength);
    let matrix: [number, number, number, number] = [1, 0, 0, 1];
    if (flags & 0x0008) matrix = [f2dot14(view, at), 0, 0, f2dot14(view, at)];
    else if (flags & 0x0040) matrix = [f2dot14(view, at), 0, 0, f2dot14(view, at + 2)];
    else if (flags & 0x0080) {
      matrix = [f2dot14(view, at), f2dot14(view, at + 2), f2dot14(view, at + 4), f2dot14(view, at + 6)];
    }
    at += transformLength;
    components.push({ flags, glyph, dx, dy, transform, pointArgs: !(flags & 0x0002), matrix });
    if (!(flags & 0x0020)) break;
  }
  return { kind: 'composite', components };
}

function writeComposite(glyph: CompositeGlyph, box: [number, number, number, number]): Uint8Array {
  const parts: Uint8Array[] = [];
  const header = new Uint8Array(10);
  const hv = new DataView(header.buffer);
  hv.setInt16(0, -1);
  hv.setInt16(2, box[0]);
  hv.setInt16(4, box[1]);
  hv.setInt16(6, box[2]);
  hv.setInt16(8, box[3]);
  parts.push(header);
  glyph.components.forEach((c, i) => {
    // 偏移一律写成 16 位，提示指令去掉
    let flags = (c.flags | 0x0001) & ~0x0100 & ~0x0020;
    if (i < glyph.components.length - 1) flags |= 0x0020;
    const part = new Uint8Array(8 + c.transform.length);
    const v = new DataView(part.buffer);
    v.setUint16(0, flags);
    v.setUint16(2, c.glyph);
    if (c.pointArgs) {
      v.setUint16(4, c.dx);
      v.setUint16(6, c.dy);
    } else {
      v.setInt16(4, clamp16(c.dx));
      v.setInt16(6, clamp16(c.dy));
    }
    part.set(c.transform, 8);
    parts.push(part);
  });
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// ───────────── gvar ─────────────

/** 压缩的点号（0 个表示全部点） */
function readPoints(
  bytes: Uint8Array,
  view: DataView,
  at: number,
  end: number,
): { points: number[] | null; at: number } {
  if (at >= end) throw new FontFormatError('bad gvar points');
  let count = bytes[at++]!;
  if (count & 0x80) {
    if (at >= end) throw new FontFormatError('bad gvar points');
    count = ((count & 0x7f) << 8) | bytes[at++]!;
  }
  if (count === 0) return { points: null, at };
  const points: number[] = [];
  let value = 0;
  while (points.length < count) {
    if (at >= end) throw new FontFormatError('bad gvar points');
    const control = bytes[at++]!;
    const run = (control & 0x7f) + 1;
    const words = (control & 0x80) !== 0;
    for (let i = 0; i < run && points.length < count; i++) {
      if (at + (words ? 2 : 1) > end) throw new FontFormatError('bad gvar points');
      value += words ? view.getUint16(at) : bytes[at]!;
      at += words ? 2 : 1;
      points.push(value);
    }
  }
  return { points, at };
}

/** 压缩的变化量 */
function readDeltas(bytes: Uint8Array, view: DataView, at: number, end: number, count: number) {
  const out: number[] = [];
  while (out.length < count) {
    if (at >= end) throw new FontFormatError('bad gvar deltas');
    const control = bytes[at++]!;
    const run = (control & 0x3f) + 1;
    for (let i = 0; i < run && out.length < count; i++) {
      if (control & 0x80) out.push(0);
      else if (control & 0x40) {
        if (at + 2 > end) throw new FontFormatError('bad gvar deltas');
        out.push(view.getInt16(at));
        at += 2;
      } else {
        if (at >= end) throw new FontFormatError('bad gvar deltas');
        out.push(view.getInt8(at));
        at += 1;
      }
    }
  }
  return { deltas: out, at };
}

/**
 * 没写变化量的点按同一个轮廓里前后两个写了的点插值（OpenType 的 IUP）：
 * 坐标在两点之间的按比例，在外面的跟着近的那一个
 */
function interpolateUntouched(
  endPts: readonly number[],
  orig: readonly number[],
  deltas: number[],
  touched: readonly boolean[],
): void {
  let start = 0;
  for (const endPt of endPts) {
    const indices: number[] = [];
    for (let i = start; i <= endPt; i++) if (touched[i]) indices.push(i);
    if (indices.length > 0 && indices.length < endPt - start + 1) {
      for (let k = 0; k < indices.length; k++) {
        const i1 = indices[k]!;
        const i2 = indices[(k + 1) % indices.length]!;
        // i1 和 i2 之间（沿轮廓往后数）的点
        for (let p = i1 + 1; ; p++) {
          if (p > endPt) p = start;
          if (p === i2) break;
          const c1 = orig[i1]!;
          const c2 = orig[i2]!;
          const d1 = deltas[i1]!;
          const d2 = deltas[i2]!;
          const c = orig[p]!;
          let d: number;
          if (c1 === c2) d = d1 === d2 ? d1 : 0;
          else if (c <= Math.min(c1, c2)) d = c1 < c2 ? d1 : d2;
          else if (c >= Math.max(c1, c2)) d = c1 > c2 ? d1 : d2;
          else d = d1 + ((c - c1) / (c2 - c1)) * (d2 - d1);
          deltas[p] = d;
        }
      }
    }
    start = endPt + 1;
  }
}

/**
 * 一个字形在这组归一化坐标上每个点的变化量（x、y），点数是字形的点（组合字形是每个部件一个）加 4 个幻影点
 */
function glyphDeltas(
  bytes: Uint8Array,
  view: DataView,
  gvar: Table,
  gid: number,
  coords: readonly number[],
  pointCount: number,
  endPts: readonly number[] | null,
  origX: readonly number[],
  origY: readonly number[],
): { dx: number[]; dy: number[] } | null {
  const base = gvar.offset;
  const end = gvar.offset + gvar.length;
  const axisCount = view.getUint16(base + 4);
  const sharedCount = view.getUint16(base + 6);
  const sharedOffset = view.getUint32(base + 8);
  const glyphCount = view.getUint16(base + 12);
  const longOffsets = (view.getUint16(base + 14) & 1) !== 0;
  const dataStart = view.getUint32(base + 16);
  if (gid >= glyphCount || axisCount !== coords.length) return null;
  const offsetAt = (i: number): number =>
    longOffsets ? view.getUint32(base + 20 + i * 4) : view.getUint16(base + 20 + i * 2) * 2;
  const start = base + dataStart + offsetAt(gid);
  const stop = base + dataStart + offsetAt(gid + 1);
  if (stop <= start) return null;
  if (stop > end || start + 4 > stop) throw new FontFormatError('bad gvar glyph data');
  const shared = (index: number): number[] => {
    if (index >= sharedCount) throw new FontFormatError('bad gvar shared tuple');
    const at = base + sharedOffset + index * axisCount * 2;
    if (at + axisCount * 2 > end) throw new FontFormatError('bad gvar shared tuple');
    return coords.map((_, i) => f2dot14(view, at + i * 2));
  };

  const countWord = view.getUint16(start);
  const tupleCount = countWord & 0x0fff;
  let data = start + view.getUint16(start + 2);
  let sharedPoints: number[] | null = null;
  if (countWord & 0x8000) {
    const read = readPoints(bytes, view, data, stop);
    sharedPoints = read.points;
    data = read.at;
  }
  const dx = new Array<number>(pointCount).fill(0);
  const dy = new Array<number>(pointCount).fill(0);
  let header = start + 4;
  let any = false;
  for (let t = 0; t < tupleCount; t++) {
    if (header + 4 > stop) throw new FontFormatError('bad gvar tuple');
    const size = view.getUint16(header);
    const index = view.getUint16(header + 2);
    header += 4;
    let peak: number[];
    if (index & 0x8000) {
      if (header + axisCount * 2 > stop) throw new FontFormatError('bad gvar tuple');
      peak = coords.map((_, i) => f2dot14(view, header + i * 2));
      header += axisCount * 2;
    } else peak = shared(index & 0x0fff);
    let startTuple: number[] | null = null;
    let endTuple: number[] | null = null;
    if (index & 0x4000) {
      if (header + axisCount * 4 > stop) throw new FontFormatError('bad gvar tuple');
      startTuple = coords.map((_, i) => f2dot14(view, header + i * 2));
      endTuple = coords.map((_, i) => f2dot14(view, header + axisCount * 2 + i * 2));
      header += axisCount * 4;
    }
    const tupleData = data;
    const tupleEnd = data + size;
    data = tupleEnd;
    if (tupleEnd > stop) throw new FontFormatError('bad gvar tuple data');
    const scalar = regionScalar(
      coords,
      startTuple ?? peak.map((p) => Math.min(0, p)),
      peak,
      endTuple ?? peak.map((p) => Math.max(0, p)),
    );
    if (scalar === 0) continue;
    let at = tupleData;
    let points = sharedPoints;
    if (index & 0x2000) {
      const read = readPoints(bytes, view, at, tupleEnd);
      points = read.points;
      at = read.at;
    }
    const n = points ? points.length : pointCount;
    const xs = readDeltas(bytes, view, at, tupleEnd, n);
    const ys = readDeltas(bytes, view, xs.at, tupleEnd, n);
    if (!points) {
      for (let i = 0; i < pointCount; i++) {
        dx[i]! += xs.deltas[i]! * scalar;
        dy[i]! += ys.deltas[i]! * scalar;
      }
    } else {
      const tx = new Array<number>(pointCount).fill(0);
      const ty = new Array<number>(pointCount).fill(0);
      const touched = new Array<boolean>(pointCount).fill(false);
      points.forEach((p, i) => {
        if (p >= pointCount) return;
        tx[p] = xs.deltas[i]!;
        ty[p] = ys.deltas[i]!;
        touched[p] = true;
      });
      if (endPts) {
        interpolateUntouched(endPts, origX, tx, touched);
        interpolateUntouched(endPts, origY, ty, touched);
      }
      for (let i = 0; i < pointCount; i++) {
        dx[i]! += tx[i]! * scalar;
        dy[i]! += ty[i]! * scalar;
      }
    }
    any = true;
  }
  return any ? { dx, dy } : null;
}

// ───────────── HVAR ─────────────

/** HVAR 里每个字形的字宽变化量 */
function hvarDeltas(view: DataView, hvar: Table, coords: readonly number[], glyphCount: number): number[] | null {
  const base = hvar.offset;
  const end = hvar.offset + hvar.length;
  if (hvar.length < 20) return null;
  const storeOffset = view.getUint32(base + 4);
  const mapOffset = view.getUint32(base + 8);
  if (!storeOffset) return null;
  const store = base + storeOffset;
  if (store + 8 > end) throw new FontFormatError('bad HVAR');
  const regionListOffset = view.getUint32(store + 2);
  const dataCount = view.getUint16(store + 6);
  const regions = store + regionListOffset;
  if (regions + 4 > end) throw new FontFormatError('bad HVAR regions');
  const regionAxes = view.getUint16(regions);
  const regionCount = view.getUint16(regions + 2);
  if (regions + 4 + regionCount * regionAxes * 6 > end) throw new FontFormatError('bad HVAR regions');
  const regionScalars: number[] = [];
  for (let r = 0; r < regionCount; r++) {
    const s: number[] = [];
    const p: number[] = [];
    const e: number[] = [];
    for (let a = 0; a < regionAxes; a++) {
      const at = regions + 4 + (r * regionAxes + a) * 6;
      s.push(f2dot14(view, at));
      p.push(f2dot14(view, at + 2));
      e.push(f2dot14(view, at + 4));
    }
    regionScalars.push(regionScalar(coords, s, p, e));
  }
  const delta = (outer: number, inner: number): number => {
    if (outer >= dataCount || store + 8 + outer * 4 + 4 > end) return 0;
    const at = store + view.getUint32(store + 8 + outer * 4);
    if (at + 6 > end) return 0;
    const itemCount = view.getUint16(at);
    const wordWord = view.getUint16(at + 2);
    const longWords = (wordWord & 0x8000) !== 0;
    const wordCount = wordWord & 0x7fff;
    const regionIndexCount = view.getUint16(at + 4);
    if (inner >= itemCount) return 0;
    const rowSize = longWords
      ? wordCount * 4 + (regionIndexCount - wordCount) * 2
      : wordCount * 2 + (regionIndexCount - wordCount);
    const row = at + 6 + regionIndexCount * 2 + inner * rowSize;
    if (row + rowSize > end) return 0;
    let sum = 0;
    let cursor = row;
    for (let k = 0; k < regionIndexCount; k++) {
      let value: number;
      if (k < wordCount) {
        value = longWords ? view.getInt32(cursor) : view.getInt16(cursor);
        cursor += longWords ? 4 : 2;
      } else {
        value = longWords ? view.getInt16(cursor) : view.getInt8(cursor);
        cursor += longWords ? 2 : 1;
      }
      const region = view.getUint16(at + 6 + k * 2);
      sum += value * (regionScalars[region] ?? 0);
    }
    return sum;
  };
  // 字形到 (outer, inner) 的映射；没有时 outer 是 0、inner 是字形编号
  let mapping: ((gid: number) => [number, number]) | null = null;
  if (mapOffset) {
    const map = base + mapOffset;
    if (map + 4 > end) throw new FontFormatError('bad HVAR mapping');
    const format = view.getUint8(map);
    const entryFormat = view.getUint8(map + 1);
    const count = format === 1 ? view.getUint32(map + 2) : view.getUint16(map + 2);
    const dataAt = map + (format === 1 ? 6 : 4);
    const entrySize = ((entryFormat & 0x30) >> 4) + 1;
    const innerBits = (entryFormat & 0x0f) + 1;
    mapping = (gid) => {
      const i = Math.min(gid, count - 1);
      const at = dataAt + i * entrySize;
      if (i < 0 || at + entrySize > end) return [0, gid];
      let entry = 0;
      for (let b = 0; b < entrySize; b++) entry = entry * 256 + view.getUint8(at + b);
      return [Math.floor(entry / 2 ** innerBits), entry & ((1 << innerBits) - 1)];
    };
  }
  const out: number[] = [];
  for (let gid = 0; gid < glyphCount; gid++) {
    const [outer, inner] = mapping ? mapping(gid) : [0, gid];
    out.push(delta(outer, inner));
  }
  return out;
}

// ───────────── 名字 ─────────────

const WEIGHT_NAMES: Readonly<Record<number, string>> = {
  100: 'Thin',
  200: 'ExtraLight',
  300: 'Light',
  400: 'Regular',
  500: 'Medium',
  600: 'SemiBold',
  700: 'Bold',
  800: 'ExtraBold',
  900: 'Black',
};

/**
 * 实例的 PostScript 名：正好是某个命名实例的用它写的名字；否则是默认名字的家族部分加上粗细
 * （"STIXTwoText-SemiBold"、"Inter-W650"），别的轴不是默认值时再加上轴和值
 */
function instanceName(
  bytes: Uint8Array,
  view: DataView,
  tables: Map<string, Table>,
  info: VariationInfo,
  position: Readonly<Record<string, number>>,
): string {
  const value = (axis: VariationAxis): number =>
    Math.max(axis.min, Math.min(axis.max, position[axis.tag] ?? axis.default));
  const named = info.instances.find(
    (instance) =>
      instance.postscriptName &&
      info.axes.every((axis, i) => Math.abs((instance.coordinates[i] ?? axis.default) - value(axis)) < 0.01),
  );
  if (named?.postscriptName) return named.postscriptName;
  const current = (readNames(bytes, view, tables.get('name'), [6]).get(6)?.[0] ?? 'Font').replace(
    /[^A-Za-z0-9]/g,
    (c) => (c === '-' ? '-' : ''),
  );
  const parts: string[] = [];
  for (const axis of info.axes) {
    const v = Math.round(value(axis));
    if (axis.tag === 'wght') parts.push(WEIGHT_NAMES[v] ?? `W${v}`);
    else if (Math.abs(value(axis) - axis.default) >= 0.01) parts.push(`${axis.tag.trim()}${v}`);
  }
  return `${current.split('-')[0] || 'Font'}-${parts.join('') || 'Regular'}`.slice(0, 63);
}

/** 名字表里的 PostScript 名（6 号）换成别的；不是 0 型的名字表原样返回 */
function withPostscriptName(table: Uint8Array, name: string): Uint8Array {
  const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
  if (table.length < 6 || view.getUint16(0) !== 0) return table;
  const count = view.getUint16(2);
  const storage = view.getUint16(4);
  if (6 + count * 12 > table.length) return table;
  const records: { header: number[]; data: Uint8Array }[] = [];
  for (let i = 0; i < count; i++) {
    const at = 6 + i * 12;
    const platform = view.getUint16(at);
    const header = [platform, view.getUint16(at + 2), view.getUint16(at + 4), view.getUint16(at + 6)];
    const length = view.getUint16(at + 8);
    const offset = storage + view.getUint16(at + 10);
    let data = table.subarray(offset, Math.min(table.length, offset + length));
    if (header[3] === 6) {
      const ascii = name.replace(/[^\x20-\x7e]/g, '');
      if (platform === 0 || platform === 3) {
        data = new Uint8Array(ascii.length * 2);
        for (let k = 0; k < ascii.length; k++) data[k * 2 + 1] = ascii.charCodeAt(k);
      } else data = new TextEncoder().encode(ascii);
    }
    records.push({ header, data });
  }
  const size = records.reduce((n, r) => n + r.data.length, 0);
  const out = new Uint8Array(6 + count * 12 + size);
  const ov = new DataView(out.buffer);
  ov.setUint16(0, 0);
  ov.setUint16(2, count);
  ov.setUint16(4, 6 + count * 12);
  let offset = 0;
  records.forEach((record, i) => {
    const at = 6 + i * 12;
    record.header.forEach((v, k) => ov.setUint16(at + k * 2, v));
    ov.setUint16(at + 8, record.data.length);
    ov.setUint16(at + 10, offset);
    out.set(record.data, 6 + count * 12 + offset);
    offset += record.data.length;
  });
  return out;
}

// ───────────── 实例化 ─────────────

/** 去掉的表：变化用的，以及按旧字形算好的设备度量（hdmx 这些，变了以后不对） */
const DROP = new Set(['fvar', 'gvar', 'avar', 'HVAR', 'VVAR', 'MVAR', 'STAT', 'cvar', 'DSIG', 'hdmx', 'LTSH', 'VDMX']);

/**
 * 可变字体在某个位置上的静态字体（比如 { wght: 650 }）。没写的轴用默认值。不是可变字体时原样返回。
 * 只认 TrueType 轮廓（glyf），CFF2 的抛 FontFormatError
 */
export function instanceVariableFont(input: Uint8Array, position: Readonly<Record<string, number>>): Uint8Array {
  const bytes = toSfnt(input);
  const tables = directory(bytes);
  const info = variationInfo(bytes);
  if (!info) return bytes;
  const head = tables.get('head');
  const loca = tables.get('loca');
  const glyf = tables.get('glyf');
  const hhea = tables.get('hhea');
  const hmtx = tables.get('hmtx');
  const maxp = tables.get('maxp');
  if (!glyf || !loca) throw new FontFormatError('only TrueType variable fonts can be instanced');
  if (!head || head.length < 54 || !hhea || hhea.length < 36 || !hmtx || !maxp || maxp.length < 6) {
    throw new FontFormatError('missing tables');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const coords = normalize(info.axes, position, readAvar(bytes, view, tables.get('avar'), info.axes.length));
  const numGlyphs = view.getUint16(maxp.offset + 4);
  const longLoca = view.getInt16(head.offset + 50) === 1;
  if (loca.length < (numGlyphs + 1) * (longLoca ? 4 : 2)) throw new FontFormatError('bad loca');
  const location = (g: number): number =>
    longLoca ? view.getUint32(loca.offset + g * 4) : view.getUint16(loca.offset + g * 2) * 2;
  const numberOfHMetrics = view.getUint16(hhea.offset + 34);
  if (numberOfHMetrics === 0 || numberOfHMetrics * 4 > hmtx.length) throw new FontFormatError('bad hmtx');
  const advance = (g: number): number => view.getUint16(hmtx.offset + Math.min(g, numberOfHMetrics - 1) * 4);
  const lsb = (g: number): number =>
    g < numberOfHMetrics
      ? view.getInt16(hmtx.offset + g * 4 + 2)
      : hmtx.offset + numberOfHMetrics * 4 + (g - numberOfHMetrics) * 2 + 2 <= hmtx.offset + hmtx.length
        ? view.getInt16(hmtx.offset + numberOfHMetrics * 4 + (g - numberOfHMetrics) * 2)
        : 0;
  const gvar = tables.get('gvar');
  const zero = coords.every((c) => c === 0);

  const glyphs: Glyph[] = [];
  const advances: number[] = [];
  for (let g = 0; g < numGlyphs; g++) {
    const start = glyf.offset + location(g);
    const end = glyf.offset + location(g + 1);
    if (end > glyf.offset + glyf.length) throw new FontFormatError('bad glyph offset');
    const glyph = readGlyph(bytes, view, start, end);
    let adv = advance(g);
    if (gvar && !zero) {
      // 幻影点：左边（原点）、右边（字宽），以及上下两个（竖排用，这里不管）
      const xMin = glyph && end - start >= 10 ? view.getInt16(start + 2) : 0;
      const pp1 = xMin - lsb(g);
      const origX =
        glyph?.kind === 'simple'
          ? [...glyph.xs, pp1, pp1 + adv, 0, 0]
          : glyph?.kind === 'composite'
            ? [...glyph.components.map((c) => c.dx), pp1, pp1 + adv, 0, 0]
            : [pp1, pp1 + adv, 0, 0];
      const origY =
        glyph?.kind === 'simple'
          ? [...glyph.ys, 0, 0, 0, 0]
          : glyph?.kind === 'composite'
            ? [...glyph.components.map((c) => c.dy), 0, 0, 0, 0]
            : [0, 0, 0, 0];
      const deltas = glyphDeltas(
        bytes,
        view,
        gvar,
        g,
        coords,
        origX.length,
        glyph?.kind === 'simple' ? glyph.endPts : null,
        origX,
        origY,
      );
      if (deltas) {
        const n = origX.length - 4;
        const shift = deltas.dx[n]!;
        if (glyph?.kind === 'simple') {
          glyph.xs = glyph.xs.map((x, i) => Math.round(x + deltas.dx[i]! - shift));
          glyph.ys = glyph.ys.map((y, i) => Math.round(y + deltas.dy[i]!));
        } else if (glyph?.kind === 'composite') {
          glyph.components.forEach((c, i) => {
            if (c.pointArgs) return;
            c.dx = Math.round(c.dx + deltas.dx[i]! - shift);
            c.dy = Math.round(c.dy + deltas.dy[i]!);
          });
        }
        adv = adv + deltas.dx[n + 1]! - shift;
      }
    }
    glyphs.push(glyph);
    advances.push(adv);
  }
  const hvar = tables.get('HVAR');
  if (hvar && !zero) {
    const deltas = hvarDeltas(view, hvar, coords, numGlyphs);
    // 有 HVAR 时字宽以它为准（这类字体的幻影点常常不写变化量）
    if (deltas) for (let g = 0; g < numGlyphs; g++) advances[g] = advance(g) + deltas[g]!;
  }

  // 组合字形的外框：由部件变化后的外框拼出来（部件有缩放时按四个角变换）
  const boxes = new Map<number, [number, number, number, number]>();
  const boxOf = (g: number, depth = 0): [number, number, number, number] => {
    const cached = boxes.get(g);
    if (cached) return cached;
    const glyph = glyphs[g];
    let box: [number, number, number, number] = [0, 0, 0, 0];
    if (glyph?.kind === 'simple') box = bbox(glyph.xs, glyph.ys);
    else if (glyph?.kind === 'composite' && depth < 16) {
      const xs: number[] = [];
      const ys: number[] = [];
      for (const c of glyph.components) {
        if (c.glyph >= glyphs.length) continue;
        const [x0, y0, x1, y1] = boxOf(c.glyph, depth + 1);
        const [a, b, cc, d] = c.matrix;
        const ox = c.pointArgs ? 0 : c.dx;
        const oy = c.pointArgs ? 0 : c.dy;
        for (const [x, y] of [
          [x0, y0],
          [x1, y0],
          [x0, y1],
          [x1, y1],
        ] as const) {
          xs.push(a * x + cc * y + ox);
          ys.push(b * x + d * y + oy);
        }
      }
      box = bbox(xs, ys);
    }
    boxes.set(g, box);
    return box;
  };

  // 新的 glyf、loca、hmtx
  const encoded: Uint8Array[] = [];
  let glyfSize = 0;
  for (let g = 0; g < numGlyphs; g++) {
    const glyph = glyphs[g];
    const data =
      glyph?.kind === 'simple'
        ? writeSimpleGlyph(glyph)
        : glyph?.kind === 'composite'
          ? writeComposite(glyph, boxOf(g))
          : new Uint8Array(0);
    encoded.push(data);
    glyfSize += (data.length + 3) & ~3;
  }
  const newGlyf = new Uint8Array(glyfSize);
  const newLoca = new Uint8Array((numGlyphs + 1) * 4);
  const locaView = new DataView(newLoca.buffer);
  const newHmtx = new Uint8Array(numGlyphs * 4);
  const hmtxView = new DataView(newHmtx.buffer);
  let offset = 0;
  let xMin = Infinity;
  let yMin = Infinity;
  let xMax = -Infinity;
  let yMax = -Infinity;
  let advanceMax = 0;
  let minLsb = Infinity;
  let minRsb = Infinity;
  let maxExtent = -Infinity;
  for (let g = 0; g < numGlyphs; g++) {
    locaView.setUint32(g * 4, offset);
    newGlyf.set(encoded[g]!, offset);
    offset += (encoded[g]!.length + 3) & ~3;
    const adv = Math.max(0, Math.min(65535, Math.round(advances[g]!)));
    const box = glyphs[g] ? boxOf(g) : null;
    const left = box ? box[0] : 0;
    hmtxView.setUint16(g * 4, adv);
    hmtxView.setInt16(g * 4 + 2, left);
    advanceMax = Math.max(advanceMax, adv);
    if (box && (box[2] > box[0] || box[3] > box[1])) {
      xMin = Math.min(xMin, box[0]);
      yMin = Math.min(yMin, box[1]);
      xMax = Math.max(xMax, box[2]);
      yMax = Math.max(yMax, box[3]);
      minLsb = Math.min(minLsb, box[0]);
      minRsb = Math.min(minRsb, adv - box[2]);
      maxExtent = Math.max(maxExtent, box[2]);
    }
  }
  locaView.setUint32(numGlyphs * 4, offset);

  const copy = (tag: string): Uint8Array => {
    const t = tables.get(tag)!;
    return bytes.slice(t.offset, t.offset + t.length);
  };
  const newHead = copy('head');
  const headView = new DataView(newHead.buffer);
  if (Number.isFinite(xMin)) {
    headView.setInt16(36, clamp16(xMin));
    headView.setInt16(38, clamp16(yMin));
    headView.setInt16(40, clamp16(xMax));
    headView.setInt16(42, clamp16(yMax));
  }
  headView.setInt16(50, 1);
  const newHhea = copy('hhea');
  const hheaView = new DataView(newHhea.buffer);
  hheaView.setUint16(10, advanceMax);
  if (Number.isFinite(minLsb)) {
    hheaView.setInt16(12, clamp16(minLsb));
    hheaView.setInt16(14, clamp16(minRsb));
    hheaView.setInt16(16, clamp16(maxExtent));
  }
  hheaView.setUint16(34, numGlyphs);

  const out: { tag: string; data: Uint8Array }[] = [];
  for (const tag of tables.keys()) {
    if (DROP.has(tag)) continue;
    if (tag === 'glyf') out.push({ tag, data: newGlyf });
    else if (tag === 'loca') out.push({ tag, data: newLoca });
    else if (tag === 'hmtx') out.push({ tag, data: newHmtx });
    else if (tag === 'head') out.push({ tag, data: newHead });
    else if (tag === 'hhea') out.push({ tag, data: newHhea });
    else if (tag === 'name') {
      // PostScript 名改成这个样子的（导出的 PDF 里字体叫这个名字，再打开时按它认粗细）
      out.push({ tag, data: withPostscriptName(copy('name'), instanceName(bytes, view, tables, info, position)) });
    } else if (tag === 'OS/2') {
      const data = copy('OS/2');
      const wght = position.wght;
      if (wght !== undefined && data.length >= 6) {
        new DataView(data.buffer).setUint16(4, Math.max(1, Math.min(1000, Math.round(wght))));
      }
      out.push({ tag, data });
    } else out.push({ tag, data: copy(tag) });
  }
  return buildSfnt(0x00010000, out);
}
