import type { Color } from '@shiba/core';

/**
 * feColorMatrix（#200）：调色的滤镜（变灰、去饱和、换色相、按亮度变透明）。我们的形状没有"滤镜"，
 * 但纯色、渐变色标、描边、文字的颜色都是常数：按这个矩阵把颜色直接算好写进去，画出来和浏览器一样。
 * 4 × 5 的矩阵按行存（红、绿、蓝、透明度四行，每行四个系数加一个常数）。
 * SVG 滤镜默认在线性 RGB 里算（color-interpolation-filters: linearRGB），这时先把颜色换成线性的、算完再换回来
 */

export type ColorMatrix = number[];

export const IDENTITY_COLOR_MATRIX: ColorMatrix = [1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0];

/** feColorMatrix 的 type 和 values → 矩阵；写错时 null */
export function colorMatrixOf(type: string | undefined, values: readonly number[]): ColorMatrix | null {
  const kind = (type ?? 'matrix').trim();
  if (kind === 'matrix') {
    if (values.length === 0) return IDENTITY_COLOR_MATRIX.slice();
    return values.length === 20 && values.every(Number.isFinite) ? values.slice() : null;
  }
  if (kind === 'saturate') {
    const s = values.length === 0 ? 1 : values[0]!;
    if (!Number.isFinite(s)) return null;
    return [
      0.213 + 0.787 * s,
      0.715 - 0.715 * s,
      0.072 - 0.072 * s,
      0,
      0,
      0.213 - 0.213 * s,
      0.715 + 0.285 * s,
      0.072 - 0.072 * s,
      0,
      0,
      0.213 - 0.213 * s,
      0.715 - 0.715 * s,
      0.072 + 0.928 * s,
      0,
      0,
      0,
      0,
      0,
      1,
      0,
    ];
  }
  if (kind === 'hueRotate') {
    const degrees = values.length === 0 ? 0 : values[0]!;
    if (!Number.isFinite(degrees)) return null;
    const a = (degrees * Math.PI) / 180;
    const c = Math.cos(a);
    const s = Math.sin(a);
    return [
      0.213 + c * 0.787 - s * 0.213,
      0.715 - c * 0.715 - s * 0.715,
      0.072 - c * 0.072 + s * 0.928,
      0,
      0,
      0.213 - c * 0.213 + s * 0.143,
      0.715 + c * 0.285 + s * 0.14,
      0.072 - c * 0.072 - s * 0.283,
      0,
      0,
      0.213 - c * 0.213 - s * 0.787,
      0.715 - c * 0.715 + s * 0.715,
      0.072 + c * 0.928 + s * 0.072,
      0,
      0,
      0,
      0,
      0,
      1,
      0,
    ];
  }
  if (kind === 'luminanceToAlpha') {
    return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0.2125, 0.7154, 0.0721, 0, 0];
  }
  return null;
}

/** 先做 a 再做 b，合成一个矩阵 */
export function composeColorMatrix(a: ColorMatrix, b: ColorMatrix): ColorMatrix {
  const out: number[] = [];
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 5; col++) {
      let v = col === 4 ? b[row * 5 + 4]! : 0;
      for (let k = 0; k < 4; k++) v += b[row * 5 + k]! * a[k * 5 + col]!;
      out.push(v);
    }
  }
  return out;
}

const toLinear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toSrgb = (v: number): number => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
const unit = (v: number): number => Math.min(1, Math.max(0, v));

/** 按矩阵算一个颜色；linear 时在线性 RGB 里算 */
export function applyColorMatrix(m: ColorMatrix, color: Color, linear: boolean): Color {
  const into = linear ? toLinear : (v: number) => v;
  const back = linear ? toSrgb : (v: number) => v;
  const r = into(color.r);
  const g = into(color.g);
  const b = into(color.b);
  const a = color.a;
  const row = (i: number): number =>
    m[i * 5]! * r + m[i * 5 + 1]! * g + m[i * 5 + 2]! * b + m[i * 5 + 3]! * a + m[i * 5 + 4]!;
  const round = (v: number): number => Math.round(v * 10000) / 10000;
  return {
    r: round(unit(back(unit(row(0))))),
    g: round(unit(back(unit(row(1))))),
    b: round(unit(back(unit(row(2))))),
    a: round(unit(row(3))),
  };
}
