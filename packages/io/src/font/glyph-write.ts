/**
 * 写 TrueType 的简单字形（glyf 表里的一项）。可变字体实例化、WOFF2 还原 glyf 都用它：
 * 点按 TrueType 的紧凑写法（差值小于 256 的写一个字节，和上一个点一样的不写）。
 */

export interface SimpleGlyphData {
  /** 每个轮廓最后一个点的序号 */
  endPts: readonly number[];
  onCurve: readonly boolean[];
  xs: readonly number[];
  ys: readonly number[];
  /** 提示指令，省略表示没有 */
  instructions?: Uint8Array;
  /** 外框 [xMin, yMin, xMax, yMax]，省略时按点算 */
  bbox?: readonly [number, number, number, number];
  /** 轮廓有重叠（第一个点的标志里写 OVERLAP_SIMPLE），省略表示没有 */
  overlap?: boolean;
}

export const clamp16 = (v: number): number => Math.max(-32768, Math.min(32767, Math.round(v)));

export function bbox(xs: readonly number[], ys: readonly number[]): [number, number, number, number] {
  if (xs.length === 0) return [0, 0, 0, 0];
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < xs.length; i++) {
    x0 = Math.min(x0, xs[i]!);
    x1 = Math.max(x1, xs[i]!);
    y0 = Math.min(y0, ys[i]!);
    y1 = Math.max(y1, ys[i]!);
  }
  return [clamp16(x0), clamp16(y0), clamp16(x1), clamp16(y1)];
}

export function writeSimpleGlyph(glyph: SimpleGlyphData): Uint8Array {
  const { endPts, onCurve, xs, ys } = glyph;
  const instructions = glyph.instructions ?? new Uint8Array(0);
  const flags: number[] = [];
  const xBytes: number[] = [];
  const yBytes: number[] = [];
  let px = 0;
  let py = 0;
  for (let i = 0; i < xs.length; i++) {
    let flag = onCurve[i] ? 1 : 0;
    if (i === 0 && glyph.overlap) flag |= 0x40;
    const dx = xs[i]! - px;
    const dy = ys[i]! - py;
    px = xs[i]!;
    py = ys[i]!;
    if (dx === 0) flag |= 0x10;
    else if (Math.abs(dx) < 256) {
      flag |= 0x02 | (dx > 0 ? 0x10 : 0);
      xBytes.push(Math.abs(dx));
    } else xBytes.push((dx >> 8) & 0xff, dx & 0xff);
    if (dy === 0) flag |= 0x20;
    else if (Math.abs(dy) < 256) {
      flag |= 0x04 | (dy > 0 ? 0x20 : 0);
      yBytes.push(Math.abs(dy));
    } else yBytes.push((dy >> 8) & 0xff, dy & 0xff);
    flags.push(flag);
  }
  const box = glyph.bbox ?? bbox(xs, ys);
  const out = new Uint8Array(
    10 + endPts.length * 2 + 2 + instructions.length + flags.length + xBytes.length + yBytes.length,
  );
  const view = new DataView(out.buffer);
  view.setInt16(0, endPts.length);
  view.setInt16(2, box[0]);
  view.setInt16(4, box[1]);
  view.setInt16(6, box[2]);
  view.setInt16(8, box[3]);
  let at = 10;
  for (const p of endPts) {
    view.setUint16(at, p);
    at += 2;
  }
  view.setUint16(at, instructions.length);
  at += 2;
  out.set(instructions, at);
  at += instructions.length;
  out.set(flags, at);
  at += flags.length;
  out.set(xBytes, at);
  at += xBytes.length;
  out.set(yBytes, at);
  return out;
}
