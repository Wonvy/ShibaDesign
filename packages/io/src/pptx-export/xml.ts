/**
 * 写 PPTX 用的 XML 拼装和单位换算小工具。
 *
 * 1 像素 = 9525 EMU（96 dpi），1 像素 = 0.75 磅 = 75 百分之一磅（DrawingML 字号、字距用）。
 */

export const EMU_PER_PX = 9525;
export const HUNDREDTH_PT_PER_PX = 75;

/** 像素 → EMU（整数） */
export function emu(px: number): number {
  if (!Number.isFinite(px)) return 0;
  return Math.round(px * EMU_PER_PX);
}

/** 像素 → 百分之一磅（整数） */
export function hundredthPt(px: number): number {
  if (!Number.isFinite(px)) return 0;
  return Math.round(px * HUNDREDTH_PT_PER_PX);
}

/** 角度（度，顺时针）→ 六万分之一度（规范到 [0, 21600000)） */
export function pptxAngle(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const normalized = ((deg % 360) + 360) % 360;
  return Math.round(normalized * 60000) % 21600000;
}

/** 0–1 → DrawingML 万分比（100000 = 100%） */
export function pct100k(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.round(Math.max(0, Math.min(1, v)) * 100000);
}

/** 0–1 的 RGBA → 6 位大写十六进制（不含透明度） */
export function hexRgb(r: number, g: number, b: number): string {
  const ch = (v: number) =>
    Math.round(Math.max(0, Math.min(1, v)) * 255)
      .toString(16)
      .padStart(2, '0')
      .toUpperCase();
  return `${ch(r)}${ch(g)}${ch(b)}`;
}

/** 去掉 XML 1.0 不允许的控制字符并转义特殊符号 */
export function escXml(text: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  return clean
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function xmlDecl(): string {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
}

export function tag(
  name: string,
  attrs?: Record<string, string | number | boolean | undefined>,
  body?: string,
): string {
  let attrStr = '';
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === false) continue;
      attrStr += ` ${k}="${escXml(v === true ? '1' : String(v))}"`;
    }
  }
  if (body === undefined || body === '') return `<${name}${attrStr}/>`;
  return `<${name}${attrStr}>${body}</${name}>`;
}
