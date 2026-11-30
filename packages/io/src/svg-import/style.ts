import type { Color } from '@shiba/core';
import { parseCssColor } from './color';
import type { Declarations } from './css';
import { parseLength, parseLengthList } from './geometry';

/**
 * SVG 元素算好的样式：按 CSS 的规则一层层继承（填充、描边、字体这些子元素跟着父元素），
 * 不继承的几项（不透明度、裁剪、蒙版、滤镜、混合模式、display）每个元素自己从声明里读。
 */

export type Paint =
  | { kind: 'none' }
  | { kind: 'color'; color: Color }
  | { kind: 'current' }
  | { kind: 'url'; id: string; fallback: Paint | null };

export interface Style {
  fill: Paint;
  fillOpacity: number;
  fillRule: 'nonzero' | 'evenodd';
  clipRule: 'nonzero' | 'evenodd';
  stroke: Paint;
  strokeWidth: number;
  strokeOpacity: number;
  lineCap: 'butt' | 'round' | 'square';
  lineJoin: 'miter' | 'round' | 'bevel';
  miterLimit: number;
  dashArray: number[] | null;
  dashOffset: number;
  visible: boolean;
  /** currentColor 用的颜色 */
  color: Color;
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  /** font-weight 是不是自己写了（没写时按字体名里的 Bold、Light 猜） */
  fontWeightSet: boolean;
  italic: boolean;
  textAnchor: 'start' | 'middle' | 'end';
  letterSpacing: number;
  underline: boolean;
  strikethrough: boolean;
  /** 空白原样保留（xml:space="preserve"、white-space: pre） */
  preserveSpace: boolean;
  vertical: boolean;
  /** 竖排的几列从左往右排（vertical-lr）。我们的竖排文本只有从右往左，这种每列单独一个文本 */
  leftToRight: boolean;
  markerStart: string | null;
  markerMid: string | null;
  markerEnd: string | null;
}

/** 浏览器的默认值：黑色填充、没有描边、16 像素的衬线字（浏览器里没写字体的 SVG 文字是 Times） */
export const DEFAULT_STYLE: Style = {
  fill: { kind: 'color', color: { r: 0, g: 0, b: 0, a: 1 } },
  fillOpacity: 1,
  fillRule: 'nonzero',
  clipRule: 'nonzero',
  stroke: { kind: 'none' },
  strokeWidth: 1,
  strokeOpacity: 1,
  lineCap: 'butt',
  lineJoin: 'miter',
  miterLimit: 4,
  dashArray: null,
  dashOffset: 0,
  visible: true,
  color: { r: 0, g: 0, b: 0, a: 1 },
  fontFamily: 'serif',
  fontSize: 16,
  fontWeight: 400,
  fontWeightSet: false,
  italic: false,
  textAnchor: 'start',
  letterSpacing: 0,
  underline: false,
  strikethrough: false,
  preserveSpace: false,
  vertical: false,
  leftToRight: false,
  markerStart: null,
  markerMid: null,
  markerEnd: null,
};

/** 可以写成属性的样式（presentation attributes），和写在 style 里一样，只是优先级最低 */
export const PRESENTATION_ATTRIBUTES = [
  'fill',
  'fill-opacity',
  'fill-rule',
  'clip-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'stroke-dasharray',
  'stroke-dashoffset',
  'opacity',
  'display',
  'visibility',
  'color',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'text-anchor',
  'letter-spacing',
  'text-decoration',
  'clip-path',
  'mask',
  'filter',
  'mix-blend-mode',
  'stop-color',
  'stop-opacity',
  'marker',
  'marker-start',
  'marker-mid',
  'marker-end',
  'overflow',
  'vector-effect',
  'writing-mode',
  'white-space',
  'mask-type',
  'font',
];

/** url(#id) 引用的 id；不是这种写法时返回 null */
export function urlId(value: string | undefined): string | null {
  if (!value) return null;
  const match = /^\s*url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/.exec(value);
  return match ? match[1]! : null;
}

export function parsePaint(value: string): Paint | null {
  const text = value.trim();
  if (text === 'none') return { kind: 'none' };
  if (/^currentcolor$/i.test(text)) return { kind: 'current' };
  // 只在别的东西里用的值（标记里的 context-fill）：没有那个上下文，当成不画
  if (/^context-(fill|stroke)$/.test(text)) return { kind: 'none' };
  const id = urlId(text);
  if (id) {
    const rest = text.replace(/^\s*url\([^)]*\)\s*/, '');
    return { kind: 'url', id, fallback: rest ? parsePaint(rest) : null };
  }
  const color = parseCssColor(text);
  return color ? { kind: 'color', color } : null;
}

function opacity(value: string | undefined): number | null {
  if (value === undefined) return null;
  const text = value.trim();
  const n = text.endsWith('%') ? Number(text.slice(0, -1)) / 100 : Number(text);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null;
}

export function parseOpacity(value: string | undefined, fallback = 1): number {
  return opacity(value) ?? fallback;
}

const FONT_SIZES: Record<string, number> = {
  'xx-small': 9,
  'x-small': 10,
  small: 13,
  medium: 16,
  large: 18,
  'x-large': 24,
  'xx-large': 32,
  'xxx-large': 48,
};

function fontWeightOf(value: string, parent: number): number | null {
  const text = value.trim().toLowerCase();
  if (text === 'normal') return 400;
  if (text === 'bold') return 700;
  if (text === 'bolder') return parent >= 600 ? 900 : parent >= 400 ? 700 : 400;
  if (text === 'lighter') return parent >= 800 ? 700 : parent >= 600 ? 400 : 100;
  const n = Number(text);
  return Number.isFinite(n) && n >= 1 && n <= 1000 ? Math.min(900, Math.max(100, Math.round(n / 100) * 100)) : null;
}

/** font 简写："italic bold 12px/1.5 Georgia, serif" 拆成几项（只认常见的写法） */
function expandFont(value: string, out: Declarations): void {
  const match =
    /^\s*((?:(?:italic|oblique|normal|bold|bolder|lighter|\d{3}|small-caps)\s+)*)([\d.]+(?:px|pt|em|rem|%)?)(?:\s*\/\s*\S+)?\s+(.+)$/i.exec(
      value,
    );
  if (!match) return;
  for (const word of match[1]!.trim().split(/\s+/).filter(Boolean)) {
    if (/^(italic|oblique)$/i.test(word)) out['font-style'] ??= word;
    else if (/^(bold|bolder|lighter|\d{3})$/i.test(word)) out['font-weight'] ??= word;
  }
  out['font-size'] ??= match[2]!;
  out['font-family'] ??= match[3]!;
}

/** viewport 是百分比的参照（宽、高） */
export function computeStyle(parent: Style, raw: Declarations, viewport: { w: number; h: number }): Style {
  const style: Style = { ...parent };
  const declared: Declarations = { ...raw };
  if (declared.font) expandFont(declared.font, declared);
  // 写成 inherit 的就是父元素的值（已经在 style 里了）
  const value = (name: string): string | undefined => {
    const v = declared[name];
    return v === undefined || v.trim() === 'inherit' ? undefined : v;
  };
  const diagonal = Math.sqrt((viewport.w * viewport.w + viewport.h * viewport.h) / 2);
  // color 要先算：同一个元素上的 currentColor 用的是它自己的 color
  const color = value('color');
  if (color) {
    const c = parseCssColor(color);
    if (c) style.color = c;
  }
  const fill = value('fill');
  if (fill) style.fill = parsePaint(fill) ?? style.fill;
  const stroke = value('stroke');
  if (stroke) style.stroke = parsePaint(stroke) ?? style.stroke;
  style.fillOpacity = opacity(value('fill-opacity')) ?? style.fillOpacity;
  style.strokeOpacity = opacity(value('stroke-opacity')) ?? style.strokeOpacity;
  const fillRule = value('fill-rule');
  if (fillRule === 'evenodd' || fillRule === 'nonzero') style.fillRule = fillRule;
  const clipRule = value('clip-rule');
  if (clipRule === 'evenodd' || clipRule === 'nonzero') style.clipRule = clipRule;

  const fontSize = value('font-size');
  if (fontSize) {
    const keyword = FONT_SIZES[fontSize.trim().toLowerCase()];
    const size = keyword ?? parseLength(fontSize, parent.fontSize, parent.fontSize);
    if (size !== null && size > 0) style.fontSize = size;
  }
  const strokeWidth = value('stroke-width');
  if (strokeWidth) {
    const width = parseLength(strokeWidth, diagonal, style.fontSize);
    if (width !== null && width >= 0) style.strokeWidth = width;
  }
  const cap = value('stroke-linecap');
  if (cap === 'butt' || cap === 'round' || cap === 'square') style.lineCap = cap;
  const join = value('stroke-linejoin');
  if (join === 'miter' || join === 'round' || join === 'bevel') style.lineJoin = join;
  else if (join === 'miter-clip' || join === 'arcs') style.lineJoin = 'miter';
  const miter = Number(value('stroke-miterlimit'));
  if (Number.isFinite(miter) && miter >= 1) style.miterLimit = miter;
  const dash = value('stroke-dasharray');
  if (dash) {
    if (dash.trim() === 'none') style.dashArray = null;
    else {
      const list = parseLengthList(dash, diagonal, style.fontSize);
      if (list && list.every((v) => v >= 0)) {
        const doubled = list.length % 2 === 1 ? [...list, ...list] : list;
        style.dashArray = doubled.some((v) => v > 0) ? doubled : null;
      }
    }
  }
  const dashOffset = value('stroke-dashoffset');
  if (dashOffset) style.dashOffset = parseLength(dashOffset, diagonal, style.fontSize) ?? style.dashOffset;

  const visibility = value('visibility');
  if (visibility) style.visible = visibility.trim() === 'visible';

  const family = value('font-family');
  if (family) style.fontFamily = family;
  const weight = value('font-weight');
  if (weight) {
    const w = fontWeightOf(weight, parent.fontWeight);
    if (w !== null) {
      style.fontWeight = w;
      style.fontWeightSet = true;
    }
  }
  const fontStyle = value('font-style');
  if (fontStyle) style.italic = /^(italic|oblique)/.test(fontStyle.trim());
  const anchor = value('text-anchor');
  if (anchor === 'start' || anchor === 'middle' || anchor === 'end') style.textAnchor = anchor;
  const spacing = value('letter-spacing');
  if (spacing) {
    style.letterSpacing = spacing.trim() === 'normal' ? 0 : (parseLength(spacing, 0, style.fontSize) ?? 0);
  }
  const decoration = value('text-decoration');
  if (decoration) {
    style.underline = /underline/.test(decoration);
    style.strikethrough = /line-through/.test(decoration);
  }
  const space = raw['xml:space'];
  if (space === 'preserve') style.preserveSpace = true;
  else if (space === 'default') style.preserveSpace = false;
  const whiteSpace = value('white-space');
  if (whiteSpace) style.preserveSpace = /^(pre|pre-wrap|break-spaces)$/.test(whiteSpace.trim());
  const writing = value('writing-mode');
  if (writing) {
    style.vertical = /^(tb|tb-rl|vertical-rl|vertical-lr)$/.test(writing.trim());
    style.leftToRight = writing.trim() === 'vertical-lr';
  }

  const marker = value('marker');
  if (marker) style.markerStart = style.markerMid = style.markerEnd = urlId(marker);
  const markerStart = value('marker-start');
  if (markerStart) style.markerStart = urlId(markerStart);
  const markerMid = value('marker-mid');
  if (markerMid) style.markerMid = urlId(markerMid);
  const markerEnd = value('marker-end');
  if (markerEnd) style.markerEnd = urlId(markerEnd);
  return style;
}
