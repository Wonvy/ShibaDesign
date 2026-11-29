import { rgba, type Color } from '@shiba/core';
import {
  CLOSE,
  LINE,
  MOVE,
  type Box,
  type PdfGradient,
  type PdfImageSource,
  type PdfItem,
  type PdfSoftMask,
} from './ir';

/**
 * 软蒙版的背景色（BC）和转换函数（TR）。
 *
 * 按亮度遮的蒙版：蒙版组里的东西先叠在背景色上，算出亮度，再过一遍转换函数，结果是遮罩的值；
 * 按透明度遮的蒙版：透明度过一遍转换函数（背景色不用）。绝大多数文件两样都是默认值（黑底、不转换），
 * 但有的软件用白底做"外面不透明"、用反转的转换函数做"反过来遮"，以前读不懂，遮反了或者整个看不见。
 *
 * 我们的蒙版组只有"按亮度""按透明度"两种，没有这两样，所以在读的时候把它们烤进蒙版里的东西：
 * 每个颜色（填充、描边、渐变的色标、字、图片的每个像素）换成"亮度过一遍转换函数"的灰色（按透明度遮时换透明度），
 * 背景色过一遍转换函数后不是黑的（透明度的转换函数把 0 换成不是 0 的）时，最底下垫一块这个颜色的矩形，
 * 盖住蒙版组的范围。先转换再叠和先叠再转换在半透明的地方不完全一样，不透明的东西是一样的
 */

/** PDF 的亮度（非分离的混合模式用的系数） */
function luminosity(c: Color): number {
  // 三个系数加起来有浮点误差（白色算出来是 0.9999…），取到百万分之一
  return Math.round((0.3 * c.r + 0.59 * c.g + 0.11 * c.b) * 1e6) / 1e6;
}

/**
 * 背景色：pdf.js 已经按蒙版组的颜色空间换成了"#rrggbb"；也认一串数（1 个是灰度、3 个是 RGB、4 个是 CMYK，粗略换成 RGB）
 */
export function backdropColor(values: unknown): Color | null {
  if (typeof values === 'string') {
    const hex = /^#([0-9a-f]{6})$/i.exec(values);
    if (!hex) return null;
    const n = parseInt(hex[1]!, 16);
    return rgba(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
  }
  if (!Array.isArray(values) || !values.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  const v = values as number[];
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  if (v.length === 1) return rgba(clamp(v[0]!), clamp(v[0]!), clamp(v[0]!));
  if (v.length === 3) return rgba(clamp(v[0]!), clamp(v[1]!), clamp(v[2]!));
  if (v.length === 4) {
    const k = clamp(v[3]!);
    return rgba((1 - clamp(v[0]!)) * (1 - k), (1 - clamp(v[1]!)) * (1 - k), (1 - clamp(v[2]!)) * (1 - k));
  }
  return null;
}

/** 转换表（256 项，0–255）查一个 0–1 的值；没有表时原样 */
function lookup(transfer: ArrayLike<number> | null, value: number): number {
  if (!transfer || transfer.length < 256) return value;
  const index = Math.round(Math.min(1, Math.max(0, value)) * 255);
  return Math.min(1, Math.max(0, (transfer[index] ?? index) / 255));
}

/** 转换表是不是什么都不改（每一项都等于下标，差一个色阶以内） */
function identity(transfer: ArrayLike<number> | null): boolean {
  if (!transfer || transfer.length < 256) return true;
  for (let i = 0; i < 256; i++) if (Math.abs((transfer[i] ?? i) - i) > 1) return false;
  return true;
}

/**
 * 把背景色、转换函数烤进软蒙版里的东西。都是默认值时原样返回
 * @param box 蒙版组的范围（页面坐标），垫底的矩形铺满它
 */
export function bakeMaskTransfer(
  subtype: PdfSoftMask['subtype'],
  items: PdfItem[],
  backdrop: Color | null,
  transfer: ArrayLike<number> | null,
  box: Box,
): PdfItem[] {
  const map = identity(transfer) ? null : transfer;
  const luminous = subtype === 'luminosity';
  // 外面（没画东西的地方）的值：按亮度是背景色的亮度，按透明度是 0；都过一遍转换函数
  const outside = luminous ? lookup(map, backdrop ? luminosity(backdrop) : 0) : lookup(map, 0);
  if (!map && outside < 1 / 512) return items;

  /** 一个颜色换成遮罩要的样子：按亮度遮换成灰色，按透明度遮换透明度 */
  const color = (c: Color): Color => {
    if (luminous) {
      const g = lookup(map, luminosity(c));
      return rgba(g, g, g, c.a);
    }
    return { ...c, a: lookup(map, c.a) };
  };
  const gradient = (g: PdfGradient | undefined): PdfGradient | undefined =>
    g ? { ...g, stops: g.stops.map((stop) => ({ ...stop, color: color(stop.color) })) } : g;
  const image = (source: PdfImageSource, tint: Color | null): PdfImageSource => {
    // 换成 RGBA 一个个像素换（1 位的黑白图、上色的蒙版图也展开）
    const { width, height } = source;
    const out = new Uint8Array(width * height * 4);
    const data = source.data;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        let r: number, g: number, b: number, a: number;
        if (source.format === 'rgba') {
          [r, g, b, a] = [data[i * 4]!, data[i * 4 + 1]!, data[i * 4 + 2]!, data[i * 4 + 3]!];
        } else if (source.format === 'rgb') {
          [r, g, b, a] = [data[i * 3]!, data[i * 3 + 1]!, data[i * 3 + 2]!, 255];
        } else {
          const row = Math.ceil(width / 8);
          const bit = (data[y * row + (x >> 3)]! >> (7 - (x & 7))) & 1;
          if (source.format === 'bw') [r, g, b, a] = bit ? [255, 255, 255, 255] : [0, 0, 0, 255];
          else {
            const c = tint ?? rgba(0, 0, 0);
            [r, g, b, a] = [c.r * 255, c.g * 255, c.b * 255, bit ? 0 : 255];
          }
        }
        const mapped = color(rgba(r / 255, g / 255, b / 255, a / 255));
        out[i * 4] = Math.round(mapped.r * 255);
        out[i * 4 + 1] = Math.round(mapped.g * 255);
        out[i * 4 + 2] = Math.round(mapped.b * 255);
        out[i * 4 + 3] = Math.round(mapped.a * 255);
      }
    }
    return { width, height, format: 'rgba', data: out };
  };
  const bake = (item: PdfItem): PdfItem => {
    switch (item.kind) {
      case 'path':
        return {
          ...item,
          fill: item.fill ? color(item.fill) : null,
          gradient: gradient(item.gradient),
          stroke: item.stroke ? { ...item.stroke, color: color(item.stroke.color) } : null,
        };
      case 'text':
        return {
          ...item,
          fill: item.fill ? color(item.fill) : null,
          gradient: gradient(item.gradient),
          stroke: item.stroke ? { ...item.stroke, color: color(item.stroke.color) } : null,
          glyphs: item.glyphs.map((glyph) => (glyph.fill ? { ...glyph, fill: color(glyph.fill) } : glyph)),
          styles: item.styles.map((run) => (run.fill ? { ...run, fill: color(run.fill) } : run)),
        };
      case 'image':
        return { ...item, source: image(item.source, item.tint), tint: null };
      case 'group':
        return { ...item, items: item.items.map(bake) };
    }
  };
  const baked = items.map(bake);
  if (outside < 1 / 512) return baked;
  // 垫底：外面的值（按亮度遮是灰色，按透明度遮是这么透明的黑色）铺满蒙版组的范围
  const fill = luminous ? rgba(outside, outside, outside) : rgba(0, 0, 0, outside);
  const under: PdfItem = {
    kind: 'path',
    data: [MOVE, box.x0, box.y0, LINE, box.x1, box.y0, LINE, box.x1, box.y1, LINE, box.x0, box.y1, CLOSE],
    fill,
    fillRule: 'nonzero',
    stroke: null,
    blendMode: 'normal',
    clip: null,
  };
  return [under, ...baked];
}
