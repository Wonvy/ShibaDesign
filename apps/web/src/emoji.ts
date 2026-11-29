import type { ColorEmojiSource } from '@shiba/renderer';

/**
 * 彩色表情的位图：用浏览器自带的彩色表情字体画（苹果的 Apple Color Emoji、Windows 的 Segoe UI Emoji、
 * 安卓和 Linux 上的 Noto Color Emoji），不用随应用带一个几兆、CanvasKit 还画不出颜色的彩色表情字体。
 * 排版照旧按单色的 Noto Emoji（每个表情占多宽、墨迹在哪），画的时候换成这里的位图，见 renderer 的 emoji.ts。
 *
 * 不同系统的表情长得不一样，所以同一个文件在不同电脑上看到的表情画风可能不同；导出的 PNG、PDF、SVG 里
 * 放的是导出那台电脑上画的位图。系统里没有彩色表情字体（画出来的笑脸没有颜色）时返回 null，照旧画单色的。
 */

/** 位图的边长（像素）：画布放大到四倍看 40 号字的表情也还清楚 */
const SIZE = 160;
const FONT = `${SIZE}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", "Twemoji Mozilla", sans-serif`;

export function browserColorEmoji(): ColorEmojiSource | null {
  if (typeof document === 'undefined') return null;
  const measure = document.createElement('canvas').getContext('2d');
  if (!measure) return null;
  measure.font = FONT;

  /** 画一个表情：墨迹居中、较长的一边占满正方形。画不出来（没有墨迹、几个表情并排画出来了）时 null */
  const paint = (cluster: string): HTMLCanvasElement | null => {
    const m = measure.measureText(cluster);
    const w = m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
    const h = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
    // 系统字体不认识这个序列时会把几个表情并排画出来，又宽又扁：不如单色字体里连好的那个字
    if (!(w > 0 && h > 0) || w > h * 1.4) return null;
    const side = Math.ceil(Math.max(w, h));
    const canvas = document.createElement('canvas');
    canvas.width = side;
    canvas.height = side;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.font = FONT;
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(cluster, (side - w) / 2 + m.actualBoundingBoxLeft, (side - h) / 2 + m.actualBoundingBoxAscent);
    return canvas;
  };

  // 先画一个笑脸看看有没有颜色：没有彩色表情字体时浏览器用普通字体画成黑白的（或者方框）
  const probe = paint('\u{1F600}');
  const ctx = probe?.getContext('2d');
  if (!probe || !ctx) return null;
  const pixels = ctx.getImageData(0, 0, probe.width, probe.height).data;
  let colorful = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const [r, g, b, a] = [pixels[i]!, pixels[i + 1]!, pixels[i + 2]!, pixels[i + 3]!];
    if (a > 128 && Math.max(r, g, b) - Math.min(r, g, b) > 48) colorful += 1;
  }
  if (colorful < (probe.width * probe.height) / 20) return null;

  return {
    png(cluster) {
      const canvas = paint(cluster);
      if (!canvas) return null;
      const url = canvas.toDataURL('image/png');
      const binary = atob(url.slice(url.indexOf(',') + 1));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return bytes;
    },
  };
}
