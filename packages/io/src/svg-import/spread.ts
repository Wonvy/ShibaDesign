import { MAX_GRADIENT_STOPS, applyToPoint, gradientColorAt, invert, type Color } from '@shiba/core';
import type { PdfGradient } from '../pdf/ir';

/**
 * 渐变的 spreadMethod（#200）：pad 是两头延续首尾的颜色（我们的渐变就是这样），repeat 是一遍遍重复，reflect 是来回反射。
 * 我们的渐变只会延续，所以把重复、反射展开成一条更长的渐变：按形状在渐变方向上覆盖的范围，把色标一遍遍抄进去
 * （反射的奇数遍倒过来），线性渐变的起点终点、径向渐变的半径跟着拉长。遍数太多（色标放不下）时照旧延续
 */

export type SpreadMethod = 'pad' | 'repeat' | 'reflect';

/** 最多展开几遍 */
const MAX_PERIODS = 64;

const round = (v: number): number => Math.round(v * 10000) / 10000 || 0;

export function parseSpreadMethod(value: string | undefined): SpreadMethod {
  const v = value?.trim();
  return v === 'repeat' || v === 'reflect' ? v : 'pad';
}

/**
 * 展开重复、反射。corners 是要填的形状在画板坐标里的几个角（包围盒的四个角），用来算渐变要铺多远
 */
export function spreadGradient(
  gradient: PdfGradient,
  method: SpreadMethod,
  corners: readonly { x: number; y: number }[],
): PdfGradient {
  if (method === 'pad' || corners.length === 0) return gradient;
  const back = invert(gradient.matrix);
  if (!back) return gradient;
  const points = corners.map((c) => {
    const [x, y] = applyToPoint(back, c.x, c.y);
    return { x, y };
  });
  let tmin: number;
  let tmax: number;
  if (gradient.kind === 'linear') {
    const dx = gradient.x1 - gradient.x0;
    const dy = gradient.y1 - gradient.y0;
    const len2 = dx * dx + dy * dy;
    if (len2 <= 1e-12) return gradient;
    const ts = points.map((p) => ((p.x - gradient.x0) * dx + (p.y - gradient.y0) * dy) / len2);
    tmin = Math.min(0, ...ts);
    tmax = Math.max(1, ...ts);
  } else {
    if (gradient.r1 <= 1e-9) return gradient;
    const ts = points.map((p) => Math.hypot(p.x - gradient.x1, p.y - gradient.y1) / gradient.r1);
    tmin = 0;
    tmax = Math.max(1, ...ts);
  }
  const first = Math.floor(tmin);
  const last = Math.ceil(tmax);
  const periods = last - first;
  if (periods <= 1 || periods > MAX_PERIODS || periods * gradient.stops.length > MAX_GRADIENT_STOPS) return gradient;

  // 一遍的色标（第 k 遍；反射的奇数遍倒过来）
  const pass = (k: number): { offset: number; color: Color }[] => {
    const reversed = method === 'reflect' && Math.abs(k) % 2 === 1;
    const list = gradient.stops.map((s) => ({ offset: reversed ? 1 - s.offset : s.offset, color: s.color }));
    return reversed ? list.reverse() : list;
  };
  const stops: { offset: number; color: Color }[] = [];
  const span = tmax - tmin;
  for (let k = first; k < last; k++) {
    for (const s of pass(k)) {
      const t = k + s.offset;
      if (t < tmin - 1e-9 || t > tmax + 1e-9) continue;
      stops.push({ offset: round((t - tmin) / span), color: s.color });
    }
  }
  // 两头正好不在色标上时补上那里的颜色
  const colorAt = (t: number): Color => {
    const k = Math.floor(t);
    return gradientColorAt(pass(k), t - k);
  };
  if (!stops.length || stops[0]!.offset > 0) stops.unshift({ offset: 0, color: colorAt(tmin) });
  if (stops[stops.length - 1]!.offset < 1) stops.push({ offset: 1, color: colorAt(Math.min(tmax, last - 1e-9)) });

  if (gradient.kind === 'linear') {
    const dx = gradient.x1 - gradient.x0;
    const dy = gradient.y1 - gradient.y0;
    return {
      ...gradient,
      stops,
      x0: gradient.x0 + dx * tmin,
      y0: gradient.y0 + dy * tmin,
      x1: gradient.x0 + dx * tmax,
      y1: gradient.y0 + dy * tmax,
    };
  }
  return { ...gradient, stops, r1: gradient.r1 * tmax };
}
