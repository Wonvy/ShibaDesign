/**
 * 去背景的蒙版（ImageFill.matte）的几个纯计算：蒙版多大、模型的输出怎么变成蒙版、蒙版怎么存成 PNG。
 * 模型怎么跑在网页那边（apps/web 的 matting），这里不管。
 */

/** 蒙版长边最多这么多像素：图片再大，蒙版也只存这么大，画的时候拉伸到图片大小（边缘是模型给的软边，拉伸看不出来） */
export const MATTE_MAX_SIDE = 2048;

/** 一张 width × height 的图片配多大的蒙版：宽高比和图片一样，长边不超过 maxSide，图片更小时和图片一样大 */
export function matteSize(width: number, height: number, maxSide = MATTE_MAX_SIDE): { width: number; height: number } {
  const scale = Math.min(1, maxSide / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * 模型的输出（side × side 的浮点数，越大越像前景）→ width × height 的蒙版（0 到 255）。
 * 先按最小值、最大值拉伸到 0 到 1（和 ISNet 原作者的推理代码、rembg 一样，模型对整张图都不太确定时也能分出前后），
 * 再双线性缩放到蒙版大小（模型的输入是把整张图压成正方形，这里拉回原来的宽高比）。
 * 输出全是一个值（比如全黑）时没法拉伸，当成全部留下，免得一下子把整张图去掉
 */
export function matteFromScores(scores: Float32Array, side: number, width: number, height: number): Uint8Array {
  if (scores.length < side * side) throw new RangeError('模型输出的大小不对');
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = 0; i < side * side; i++) {
    const v = scores[i]!;
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  const out = new Uint8Array(width * height);
  if (!(hi - lo > 1e-6)) return out.fill(255);
  const range = hi - lo;
  const value = (x: number, y: number): number => {
    const v = scores[y * side + x]!;
    return Number.isFinite(v) ? (v - lo) / range : 0;
  };
  // 按像素中心对齐：目标像素 (x + 0.5) 对应源坐标 (x + 0.5) × side / width − 0.5
  const fx = side / width;
  const fy = side / height;
  for (let y = 0; y < height; y++) {
    const sy = Math.min(side - 1, Math.max(0, (y + 0.5) * fy - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(side - 1, y0 + 1);
    const ty = sy - y0;
    for (let x = 0; x < width; x++) {
      const sx = Math.min(side - 1, Math.max(0, (x + 0.5) * fx - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(side - 1, x0 + 1);
      const tx = sx - x0;
      const top = value(x0, y0) * (1 - tx) + value(x1, y0) * tx;
      const bottom = value(x0, y1) * (1 - tx) + value(x1, y1) * tx;
      out[y * width + x] = Math.round(Math.min(1, Math.max(0, top * (1 - ty) + bottom * ty)) * 255);
    }
  }
  return out;
}

/** 蒙版 → 存 PNG 用的不预乘 RGBA 像素：颜色是白色（不用），透明度是蒙版。颜色全一样，PNG 压缩后几乎只剩透明度 */
export function matteToRgba(alpha: Uint8Array): Uint8Array {
  const out = new Uint8Array(alpha.length * 4);
  for (let i = 0; i < alpha.length; i++) {
    out[i * 4] = 255;
    out[i * 4 + 1] = 255;
    out[i * 4 + 2] = 255;
    out[i * 4 + 3] = alpha[i]!;
  }
  return out;
}
