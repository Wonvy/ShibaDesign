import { HSL_BANDS, type HslBand, type HslBandAdjust, type ImageHsl } from './model';

/**
 * HSL 分色调整（8 个经典色系：红、橙、黄、绿、青、蓝、紫、洋红）：
 * 在 CPU 上把 8 个色相锚点插值成 256 格循环 1D 查找表，交给 SkSL 着色器一次查表完成。
 * 这样 GPU 上没有复杂分支、色系之间过渡丝滑，而且灰白中性色几乎不受色相扰动。
 */

/** 8 个色系中心对应的色相角度（0 到 360 度，与 Lightroom / Camera Raw 一致） */
export const HSL_BAND_ANGLES: Readonly<Record<HslBand, number>> = {
  red: 0,
  orange: 30,
  yellow: 60,
  green: 120,
  aqua: 180,
  blue: 240,
  purple: 275,
  magenta: 320,
};

const BAND_CENTERS = HSL_BANDS.map((band) => ({ band, angle: HSL_BAND_ANGLES[band] }));

export const NO_HSL_BAND: HslBandAdjust = { hue: 0, saturation: 0, lightness: 0 };

/** 整理 HSL 参数：去掉全为 0 的色系；所有色系都没改时返回 undefined */
export function cleanHsl(hsl: ImageHsl | undefined): ImageHsl | undefined {
  if (!hsl) return undefined;
  const out: ImageHsl = {};
  let any = false;
  for (const band of HSL_BANDS) {
    const v = hsl[band];
    if (!v) continue;
    const hue = clampRange(v.hue);
    const saturation = clampRange(v.saturation);
    const lightness = clampRange(v.lightness);
    if (hue === 0 && saturation === 0 && lightness === 0) continue;
    out[band] = { hue, saturation, lightness };
    any = true;
  }
  return any ? out : undefined;
}

/** 有没有实际生效的 HSL 分色调整 */
export function hasHsl(hsl: ImageHsl | undefined): boolean {
  if (!hsl) return false;
  for (const band of HSL_BANDS) {
    const v = hsl[band];
    if (v && (v.hue !== 0 || v.saturation !== 0 || v.lightness !== 0)) return true;
  }
  return false;
}

/**
 * 生成 256 × 1 的 RGBA 查找表（供 SkSL 着色器按色相 h ∈ [0, 1) 取样）：
 * - R 通道：色相偏移（-100..100 → 0..255，128 为 0）
 * - G 通道：饱和度偏移（-100..100 → 0..255，128 为 0）
 * - B 通道：明度偏移（-100..100 → 0..255，128 为 0）
 * - A 通道：固定 255
 *
 * 相邻两个色相锚点之间按光滑余弦（smoothstep）混合，保证色轮首尾（320° → 360°/0°）无缝衔接。
 */
export function hslLookupTable(hsl: ImageHsl | undefined): Uint8Array {
  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const at = i * 4;
    if (!hsl) {
      out[at] = 128;
      out[at + 1] = 128;
      out[at + 2] = 128;
      out[at + 3] = 255;
      continue;
    }
    const deg = (i / 256) * 360;
    // 找到包围 deg 的左右两个色系锚点（处理 320° 跨越 360° 回到 0° 的循环段）
    let leftIdx = BAND_CENTERS.length - 1;
    let rightIdx = 0;
    for (let k = 0; k < BAND_CENTERS.length; k++) {
      const curr = BAND_CENTERS[k]!.angle;
      const next = k + 1 < BAND_CENTERS.length ? BAND_CENTERS[k + 1]!.angle : 360;
      if (deg >= curr && deg < next) {
        leftIdx = k;
        rightIdx = (k + 1) % BAND_CENTERS.length;
        break;
      }
    }
    const leftAngle = BAND_CENTERS[leftIdx]!.angle;
    const rightAngle = rightIdx === 0 ? 360 : BAND_CENTERS[rightIdx]!.angle;
    const span = Math.max(1e-6, rightAngle - leftAngle);
    const u = Math.min(1, Math.max(0, (deg - leftAngle) / span));
    // 三次 Hermite 平滑插值，相邻锚点导数为 0，过渡更柔和
    const t = u * u * (3 - 2 * u);

    const a = hsl[BAND_CENTERS[leftIdx]!.band] ?? NO_HSL_BAND;
    const b = hsl[BAND_CENTERS[rightIdx]!.band] ?? NO_HSL_BAND;
    const ah = Number.isFinite(a.hue) ? a.hue : 0;
    const as = Number.isFinite(a.saturation) ? a.saturation : 0;
    const al = Number.isFinite(a.lightness) ? a.lightness : 0;
    const bh = Number.isFinite(b.hue) ? b.hue : 0;
    const bs = Number.isFinite(b.saturation) ? b.saturation : 0;
    const bl = Number.isFinite(b.lightness) ? b.lightness : 0;
    const dh = (ah * (1 - t) + bh * t) / 100;
    const ds = (as * (1 - t) + bs * t) / 100;
    const dl = (al * (1 - t) + bl * t) / 100;

    out[at] = encodeSigned(dh);
    out[at + 1] = encodeSigned(ds);
    out[at + 2] = encodeSigned(dl);
    out[at + 3] = 255;
  }
  return out;
}

function clampRange(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.round(Math.min(100, Math.max(-100, value)));
}

/** 把 [-1, 1] 编码成 0..255（0 精确映射到 128） */
function encodeSigned(v: number): number {
  const clamped = Math.min(1, Math.max(-1, v));
  return Math.min(255, Math.max(0, Math.round(clamped * 127 + 128)));
}
