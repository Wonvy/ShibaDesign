import type { Color } from './model';

/** 解析 #rgb / #rrggbb / #rrggbbaa；格式不对时返回 null */
export function parseHex(input: string): Color | null {
  let hex = input.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(hex)) hex = [...hex].map((c) => c + c).join('');
  if (!/^([0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex)) return null;
  const n = (i: number): number => parseInt(hex.slice(i, i + 2), 16) / 255;
  return { r: n(0), g: n(2), b: n(4), a: hex.length === 8 ? n(6) : 1 };
}

/**
 * 解析颜色输入框里的文字：十六进制（有没有 # 都行），`rgb(…)` / `rgba(…)`（0–255，透明度 0–1 或百分比），
 * `hsl(…)` / `hsla(…)`（色相角度、饱和度和亮度百分比）。格式不对时返回 null
 */
export function parseColorText(input: string): Color | null {
  const text = input.trim().toLowerCase();
  const hex = parseHex(text);
  if (hex) return hex;
  const match = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(text);
  if (!match) return null;
  const parts = match[2]!.split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) return null;
  const alpha = (raw: string | undefined): number | null => {
    if (raw === undefined) return 1;
    const value = raw.endsWith('%') ? Number(raw.slice(0, -1)) / 100 : Number(raw);
    return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null;
  };
  const a = alpha(parts[3]);
  if (a === null) return null;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  if (match[1]!.startsWith('rgb')) {
    const channel = (raw: string): number | null => {
      const value = raw.endsWith('%') ? (Number(raw.slice(0, -1)) / 100) * 255 : Number(raw);
      return Number.isFinite(value) ? clamp(value / 255) : null;
    };
    const [r, g, b] = parts.slice(0, 3).map(channel);
    if (r === null || g === null || b === null || r === undefined || g === undefined || b === undefined) return null;
    return { r, g, b, a };
  }
  const h = Number(parts[0]!.replace(/deg$/, ''));
  const s = Number(parts[1]!.replace(/%$/, '')) / 100;
  const l = Number(parts[2]!.replace(/%$/, '')) / 100;
  if (![h, s, l].every(Number.isFinite)) return null;
  // HSL → RGB（CSS 规范里的算法）
  const k = (n: number) => (n + h / 30) % 12;
  const f = (n: number) => l - clamp(s) * Math.min(l, 1 - l) * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return { r: clamp(f(0)), g: clamp(f(8)), b: clamp(f(4)), a };
}

/**
 * 颜色输入框里的文字自己带不带透明度：八位十六进制、`rgba(…)` / `hsla(…)` 或者写了四个参数。
 * 不带时界面保持原来的透明度（输入 `ff0000` 不应该把半透明的填充改成不透明）
 */
export function hasExplicitAlpha(input: string): boolean {
  const text = input.trim();
  if (/^#?[0-9a-f]{8}$/i.test(text)) return true;
  const match = /^(?:rgba?|hsla?)\(([^)]*)\)$/i.exec(text);
  return !!match && match[1]!.split(/[\s,/]+/).filter(Boolean).length === 4;
}

/** 输出 #rrggbb，不含透明度 */
export function toHex(color: Color): string {
  const c = (v: number): string =>
    Math.round(Math.min(1, Math.max(0, v)) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${c(color.r)}${c(color.g)}${c(color.b)}`;
}

export function toCssColor(color: Color): string {
  const c = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 255);
  return `rgba(${c(color.r)}, ${c(color.g)}, ${c(color.b)}, ${color.a})`;
}

/** 色相（0–360）、饱和度、明度（0–1）。取色器的方块和色相条按它摆 */
export interface Hsv {
  h: number;
  s: number;
  v: number;
}

/**
 * RGB → HSV。灰色（饱和度 0）和黑色（明度 0）的色相没有意义，这时返回 `fallbackHue`：
 * 取色器在方块里拖到最左边、最下边时色相条不能跳回红色
 */
export function toHsv(color: Color, fallbackHue = 0): Hsv {
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  const r = clamp(color.r);
  const g = clamp(color.g);
  const b = clamp(color.b);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const v = max;
  const s = max === 0 ? 0 : d / max;
  if (d === 0 || max === 0) return { h: fallbackHue, s, v };
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { h, s, v };
}

/** HSV → RGB，透明度另给。结果取到六位小数：来回换算的浮点误差不会让 0.1（25.5 / 255）掉到 0.0999… 被取整成 25 */
export function fromHsv(hsv: Hsv, a = 1): Color {
  const h = (((hsv.h % 360) + 360) % 360) / 60;
  const s = Math.min(1, Math.max(0, hsv.s));
  const v = Math.min(1, Math.max(0, hsv.v));
  const f = (n: number): number => {
    const k = (n + h) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 1e6) / 1e6;
  };
  return { r: f(5), g: f(3), b: f(1), a: Math.min(1, Math.max(0, a)) };
}

/**
 * 两个颜色按 8 位通道、百分之一的透明度比是不是看起来一样（取色器拿它判断外面的值是不是自己刚改出来的）。
 * 严格相等用 styles.ts 的 `sameColor`
 */
export function looksSameColor(a: Color, b: Color): boolean {
  const c = (v: number): number => Math.round(Math.min(1, Math.max(0, v)) * 255);
  return c(a.r) === c(b.r) && c(a.g) === c(b.g) && c(a.b) === c(b.b) && Math.round(a.a * 100) === Math.round(b.a * 100);
}
