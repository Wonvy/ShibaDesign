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

/**
 * 边缘细化：按原图的颜色把蒙版"拿不准"的那一圈重新算一遍。模型（ISNet）的边是一圈模糊的软边，
 * 毛发、细枝在这一圈里只是一团半透明；原图里其实分得清哪里是前景的颜色、哪里是背景的颜色。
 *
 * 做法（简化的抠图：先分三区，再按颜色解透明度）：
 * - 蒙版 ≥ 95% 的是肯定留下的，≤ 5% 的是肯定去掉的，中间是拿不准的；
 * - 拿不准的像素在附近（半径 R 的方框，R 按蒙版大小定，找不到时再往外找）找肯定留下的像素的平均颜色 F 和肯定去掉的平均颜色 B，
 *   把它自己的颜色 I 投到 F、B 的连线上：透明度 = (I − B)·(F − B) / |F − B|²，夹在 0 到 1。
 *   边缘上的像素颜色正好是 F、B 按覆盖比例混出来的，所以这样算出来的就是覆盖比例：模糊的边变清楚，
 *   一根根的毛发是前景色就留下、是背景色就去掉；
 * - F、B 很接近（前后景颜色差不多，比如透明的玻璃、同色的背景）时颜色说明不了什么，按差多少逐渐退回模型给的值；
 *   附近找不到肯定的像素时也用模型的值；
 * - 最后用引导滤波（He 等人的 Guided Image Filtering，半径 1）把逐像素算出来的透明度里的噪点按原图的边抹平一点。
 * 肯定留下、肯定去掉的像素原样不动。各处的平均都用滑动的方框求和，和半径无关，2048 × 2048 的蒙版一秒左右。
 * @param alpha 蒙版，0 到 255，width × height
 * @param guide 同样大小的原图，不预乘的 RGBA
 */
export function refineMatte(
  alpha: Uint8Array,
  guide: Uint8Array,
  width: number,
  height: number,
  options: { radius?: number } = {},
): Uint8Array {
  const n = width * height;
  if (alpha.length < n || guide.length < n * 4 || n === 0) return alpha;
  // 找前后景颜色的范围：512 的图 8 像素，2048 的 32 像素；找不到的再往外找（见 nearbyColor）
  const R = options.radius ?? Math.max(8, Math.round(Math.max(width, height) / 64));

  const unknown = new Uint8Array(n);
  const fg = new Float32Array(n);
  const bg = new Float32Array(n);
  let any = false;
  for (let i = 0; i < n; i++) {
    const a = alpha[i]!;
    if (a >= 242) fg[i] = 1;
    else if (a <= 13) bg[i] = 1;
    else {
      unknown[i] = 1;
      any = true;
    }
  }
  if (!any) return alpha;

  const channel = (c: number): Float32Array => {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = guide[i * 4 + c]! / 255;
    return out;
  };
  const I = [channel(0), channel(1), channel(2)] as const;
  const mean = (data: Float32Array, r: number): Float32Array => boxMean(data, width, height, r);
  const masked = (data: Float32Array, mask: Float32Array): Float32Array => {
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = data[i]! * mask[i]!;
    return out;
  };
  /**
   * 附近肯定的像素的平均颜色：先在半径 R 里找，找不到的再在 3R、8R 里找（软边很宽、细线离主体很远时）。
   * 返回每个像素的平均颜色（三个通道），找不到时是 NaN
   */
  const nearbyColor = (mask: Float32Array): Float32Array[] => {
    const out = [new Float32Array(n).fill(NaN), new Float32Array(n).fill(NaN), new Float32Array(n).fill(NaN)];
    const sums = I.map((c) => masked(c, mask));
    let missing = true;
    for (const radius of [R, R * 3, R * 8]) {
      if (!missing) break;
      const count = mean(mask, radius);
      const means = sums.map((sum) => mean(sum, radius));
      missing = false;
      for (let i = 0; i < n; i++) {
        if (!unknown[i] || !Number.isNaN(out[0]![i]!)) continue;
        if (count[i]! < 1e-6) {
          missing = true;
          continue;
        }
        for (let c = 0; c < 3; c++) out[c]![i] = means[c]![i]! / count[i]!;
      }
    }
    return out;
  };
  const F = nearbyColor(fg);
  const B = nearbyColor(bg);

  const estimate = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = alpha[i]! / 255;
    if (!unknown[i] || Number.isNaN(F[0]![i]!) || Number.isNaN(B[0]![i]!)) {
      estimate[i] = p;
      continue;
    }
    let dot = 0;
    let len = 0;
    for (let c = 0; c < 3; c++) {
      const f = F[c]![i]!;
      const b = B[c]![i]!;
      dot += (I[c]![i]! - b) * (f - b);
      len += (f - b) * (f - b);
    }
    // 前后景颜色差得越多越信颜色：差 0.08 以下全信模型，0.25 以上全信颜色
    const d = Math.sqrt(len);
    const t = Math.min(1, Math.max(0, (d - 0.08) / 0.17));
    const trust = t * t * (3 - 2 * t);
    const fromColor = len > 1e-9 ? Math.min(1, Math.max(0, dot / len)) : p;
    estimate[i] = trust * fromColor + (1 - trust) * p;
  }

  // 引导滤波（半径 1、灰度的原图当引导）抹掉逐像素的噪点
  const gray = new Float32Array(n);
  for (let i = 0; i < n; i++) gray[i] = 0.299 * I[0][i]! + 0.587 * I[1][i]! + 0.114 * I[2][i]!;
  const r = 1;
  const eps = 1e-3;
  const mI = mean(gray, r);
  const mP = mean(estimate, r);
  const mIP = mean(masked(gray, estimate), r);
  const mII = mean(masked(gray, gray), r);
  const a = new Float32Array(n);
  const b = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const cov = mIP[i]! - mI[i]! * mP[i]!;
    const variance = mII[i]! - mI[i]! * mI[i]!;
    a[i] = cov / (variance + eps);
    b[i] = mP[i]! - a[i]! * mI[i]!;
  }
  const mA = mean(a, r);
  const mB = mean(b, r);
  const out = new Uint8Array(alpha.subarray(0, n));
  for (let i = 0; i < n; i++) {
    if (!unknown[i]) continue;
    const q = mA[i]! * gray[i]! + mB[i]!;
    out[i] = Math.round(Math.min(1, Math.max(0, q)) * 255);
  }
  return out;
}

/** 方框平均：每个像素周围 (2r + 1)² 的窗口（超出图片的部分不算）的平均值。先横着再竖着，滑动求和 */
function boxMean(data: Float32Array, width: number, height: number, r: number): Float32Array {
  const tmp = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let sum = 0;
    for (let x = 0; x <= Math.min(r, width - 1); x++) sum += data[row + x]!;
    for (let x = 0; x < width; x++) {
      const lo = Math.max(0, x - r);
      const hi = Math.min(width - 1, x + r);
      tmp[row + x] = sum / (hi - lo + 1);
      if (x + r + 1 < width) sum += data[row + x + r + 1]!;
      if (x - r >= 0) sum -= data[row + x - r]!;
    }
  }
  const out = new Float32Array(width * height);
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let y = 0; y <= Math.min(r, height - 1); y++) sum += tmp[y * width + x]!;
    for (let y = 0; y < height; y++) {
      const lo = Math.max(0, y - r);
      const hi = Math.min(height - 1, y + r);
      out[y * width + x] = sum / (hi - lo + 1);
      if (y + r + 1 < height) sum += tmp[(y + r + 1) * width + x]!;
      if (y - r >= 0) sum -= tmp[(y - r) * width + x]!;
    }
  }
  return out;
}
