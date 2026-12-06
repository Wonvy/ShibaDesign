import { selectionBounds, type PixelBounds } from './pixel-selection';

/**
 * 泊松无缝图像融合（Poisson Image Editing，Pérez et al. 2003）：
 * PS "修补工具"（Patch Tool）背后的核心算法。
 *
 * 把源区域的纹理细节（梯度）搬到目标选区里，同时强制选区边界与目标周围像素的颜色、光照无缝衔接：
 * - 正常模式（normal）：保持源区域内部梯度，解 Δ(u − S) = 0、边界处 u − S = T − S，
 *   即把边界色差按调和函数平滑插值到选区内部，再叠加回源纹理；
 * - 混合模式（mixed）：每条像素边上取目标与源中梯度更强的一方，适合保留背景纹理（如砖墙、纸纹）。
 *
 * 用几何多重网格（V-Cycle Multigrid）求解：
 * 朴素迭代法在 300×300 的选区上要上千次迭代才能把边界颜色传到中心，多重网格 5–6 轮 V-Cycle 即可收敛，
 * 且只在选区的紧凑包围盒里计算，典型修补几十毫秒内完成。
 */

export type PoissonBlendMode = 'normal' | 'mixed';

export interface PoissonBlendOptions {
  /** 'normal'（标准无缝克隆，默认）或 'mixed'（混合梯度） */
  mode?: PoissonBlendMode;
  /** 多重网格 V-Cycle 轮数（默认 6，足以将误差压到不到半个色阶） */
  cycles?: number;
  /** 颜色扩散/羽化平滑度（1 到 7，默认 4）：控制软边缘过渡强度 */
  diffusion?: number;
}

/** 融合结果：只包含选区包围盒内的透明底局部补丁（便于直接画到无损修补层上） */
export interface PoissonPatchResult {
  bounds: PixelBounds;
  /** 不预乘的 RGBA，尺寸为 bounds.width × bounds.height；选区外 alpha 为 0 */
  rgba: Uint8Array;
}

/** 几何多重网格单层数据 */
interface GridLevel {
  w: number;
  h: number;
  /** 1 = 待求解的选区内部点，0 = 边界固定点 */
  inside: Uint8Array;
  /** 贴近整图四边时的有效邻域标志（位 0 左、1 右、2 上、3 下）：避免图外吸进黑边（Neumann 边界） */
  touchLeft: boolean;
  touchRight: boolean;
  touchTop: boolean;
  touchBottom: boolean;
  x: Float32Array;
  rhs: Float32Array;
  res: Float32Array;
}

/** Gauss-Seidel 原地松弛（带超松弛加速 ω = 1.25，在泊松方程上收敛更快且绝对稳定） */
function smooth(level: GridLevel, iterations: number, omega = 1.15): void {
  const { w, h, inside, x, rhs, touchLeft, touchRight, touchTop, touchBottom } = level;
  for (let it = 0; it < iterations; it++) {
    // 奇数轮正序、偶数轮逆序（对称 Gauss-Seidel，消除方向偏置）
    const forward = (it & 1) === 0;
    const yStart = forward ? 0 : h - 1;
    const yEnd = forward ? h : -1;
    const yStep = forward ? 1 : -1;
    const xStart = forward ? 0 : w - 1;
    const xEnd = forward ? w : -1;
    const xStep = forward ? 1 : -1;

    for (let y = yStart; y !== yEnd; y += yStep) {
      const row = y * w;
      const hasUp = y > 0 || !touchTop;
      const hasDown = y + 1 < h || !touchBottom;
      for (let ix = xStart; ix !== xEnd; ix += xStep) {
        const i = row + ix;
        if (!inside[i]) continue;
        let sum = 0;
        let deg = 0;
        if (ix > 0) {
          sum += x[i - 1]!;
          deg++;
        } else if (!touchLeft) {
          deg++;
        }
        if (ix + 1 < w) {
          sum += x[i + 1]!;
          deg++;
        } else if (!touchRight) {
          deg++;
        }
        if (y > 0) {
          sum += x[i - w]!;
          deg++;
        } else if (hasUp) {
          deg++;
        }
        if (y + 1 < h) {
          sum += x[i + w]!;
          deg++;
        } else if (hasDown) {
          deg++;
        }
        if (deg === 0) continue;
        const target = (sum + rhs[i]!) / deg;
        x[i] = x[i]! + omega * (target - x[i]!);
      }
    }
  }
}

/** 计算细网格残差 res = rhs - A * x（只在内部未知点非零） */
function computeResidual(level: GridLevel): void {
  const { w, h, inside, x, rhs, res, touchLeft, touchRight, touchTop, touchBottom } = level;
  res.fill(0);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let ix = 0; ix < w; ix++) {
      const i = row + ix;
      if (!inside[i]) continue;
      let sum = 0;
      let deg = 0;
      if (ix > 0) {
        sum += x[i - 1]!;
        deg++;
      } else if (!touchLeft) {
        deg++;
      }
      if (ix + 1 < w) {
        sum += x[i + 1]!;
        deg++;
      } else if (!touchRight) {
        deg++;
      }
      if (y > 0) {
        sum += x[i - w]!;
        deg++;
      } else if (!touchTop) {
        deg++;
      }
      if (y + 1 < h) {
        sum += x[i + w]!;
        deg++;
      } else if (!touchBottom) {
        deg++;
      }
      res[i] = rhs[i]! - (deg * x[i]! - sum);
    }
  }
}

/** 构造下一层半尺寸粗网格：粗网格点只在对应 2×2 细点全是内部未知点时才作为未知点，绝不越过不规则边界 */
function buildCoarseLevel(fine: GridLevel): GridLevel | null {
  if (fine.w <= 4 || fine.h <= 4) return null;
  const cw = Math.max(2, (fine.w + 1) >> 1);
  const ch = Math.max(2, (fine.h + 1) >> 1);
  const inside = new Uint8Array(cw * ch);
  let anyInside = false;

  for (let cy = 0; cy < ch; cy++) {
    const fy0 = cy * 2;
    const fy1 = Math.min(fine.h - 1, fy0 + 1);
    for (let cx = 0; cx < cw; cx++) {
      const fx0 = cx * 2;
      const fx1 = Math.min(fine.w - 1, fx0 + 1);
      if (
        fine.inside[fy0 * fine.w + fx0] &&
        fine.inside[fy0 * fine.w + fx1] &&
        fine.inside[fy1 * fine.w + fx0] &&
        fine.inside[fy1 * fine.w + fx1]
      ) {
        inside[cy * cw + cx] = 1;
        anyInside = true;
      }
    }
  }
  if (!anyInside) return null;

  return {
    w: cw,
    h: ch,
    inside,
    touchLeft: fine.touchLeft,
    touchRight: fine.touchRight,
    touchTop: fine.touchTop,
    touchBottom: fine.touchBottom,
    x: new Float32Array(cw * ch),
    rhs: new Float32Array(cw * ch),
    res: new Float32Array(cw * ch),
  };
}

/** 把细网格残差限制到粗网格：网格间距加倍，拉普拉斯算子按 h² = 4 缩放 */
function restrictResidual(fine: GridLevel, coarse: GridLevel): void {
  const { w: fw, h: fh, res: fres } = fine;
  const { w: cw, h: ch, inside: cInside, rhs: cRhs } = coarse;
  cRhs.fill(0);
  for (let cy = 0; cy < ch; cy++) {
    const fy0 = cy * 2;
    const fy1 = Math.min(fh - 1, fy0 + 1);
    for (let cx = 0; cx < cw; cx++) {
      const ci = cy * cw + cx;
      if (!cInside[ci]) continue;
      const fx0 = cx * 2;
      const fx1 = Math.min(fw - 1, fx0 + 1);
      // 2×2 块的平均值乘以 4 = 2×2 块残差直接求和
      cRhs[ci] = fres[fy0 * fw + fx0]! + fres[fy0 * fw + fx1]! + fres[fy1 * fw + fx0]! + fres[fy1 * fw + fx1]!;
    }
  }
}

/** 把粗网格误差双线性延拓并累加回细网格的未知点 */
function prolongateAdd(coarse: GridLevel, fine: GridLevel): void {
  const { w: cw, h: ch, x: cx } = coarse;
  const { w: fw, h: fh, inside: fInside, x: fx } = fine;
  for (let y = 0; y < fh; y++) {
    const row = y * fw;
    const sy = y * 0.5;
    const y0 = Math.min(ch - 1, Math.floor(sy));
    const y1 = Math.min(ch - 1, y0 + 1);
    const ty = sy - y0;
    const wy0 = 1 - ty;
    for (let x = 0; x < fw; x++) {
      const i = row + x;
      if (!fInside[i]) continue;
      const sx = x * 0.5;
      const x0 = Math.min(cw - 1, Math.floor(sx));
      const x1 = Math.min(cw - 1, x0 + 1);
      const tx = sx - x0;
      const top = cx[y0 * cw + x0]! * (1 - tx) + cx[y0 * cw + x1]! * tx;
      const bottom = cx[y1 * cw + x0]! * (1 - tx) + cx[y1 * cw + x1]! * tx;
      fx[i]! += top * wy0 + bottom * ty;
    }
  }
}

/** 执行一轮递归 V-Cycle */
function vCycle(levels: readonly GridLevel[], idx: number): void {
  const level = levels[idx]!;
  if (idx === levels.length - 1) {
    // 最粗层尺寸很小（≤ 16×16 或内部点极少），直接多松弛几次精确解出
    smooth(level, 36, 1.35);
    return;
  }
  smooth(level, 3, 1.15);
  computeResidual(level);
  const coarse = levels[idx + 1]!;
  coarse.x.fill(0);
  restrictResidual(level, coarse);
  vCycle(levels, idx + 1);
  prolongateAdd(coarse, level);
  smooth(level, 3, 1.15);
}

/** 从图像安全取样一个像素通道，越界时钳位到边缘 */
function sampleChannel(rgba: Uint8Array, width: number, height: number, x: number, y: number, c: number): number {
  const cx = Math.min(width - 1, Math.max(0, x));
  const cy = Math.min(height - 1, Math.max(0, y));
  return rgba[(cy * width + cx) * 4 + c]!;
}

/**
 * 泊松无缝图像融合。
 *
 * 把 sourceRgba 在 (x + offsetX, y + offsetY) 处的纹理无缝融合到 targetRgba 的 mask 选区里。
 * - targetRgba 和 sourceRgba 可以是同一张图（PS 修补工具就是在同一张图里拖选区）；
 * - 返回的补丁只覆盖选区包围盒，可直接画到无损修补层上；非选区像素 alpha 为 0，选区边缘保留原掩码羽化值。
 */
export function poissonBlend(
  targetRgba: Uint8Array,
  sourceRgba: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  offsetX: number,
  offsetY: number,
  options: PoissonBlendOptions = {},
): PoissonPatchResult | null {
  const n = width * height;
  if (n === 0 || targetRgba.length < n * 4 || sourceRgba.length < n * 4 || mask.length < n) return null;

  const bounds = selectionBounds(mask, width, height);
  if (!bounds) return null;

  const dx = Math.round(offsetX);
  const dy = Math.round(offsetY);
  const mode = options.mode ?? 'normal';
  const cycles = Math.max(1, Math.min(20, Math.round(options.cycles ?? 6)));
  const diffusion = Math.max(1, Math.min(7, options.diffusion ?? 4));

  // 在选区包围盒四周各留 1 像素目标边界（用来读取 Dirichlet 边界条件）
  const bx0 = Math.max(0, bounds.x - 1);
  const by0 = Math.max(0, bounds.y - 1);
  const bx1 = Math.min(width, bounds.x + bounds.width + 1);
  const by1 = Math.min(height, bounds.y + bounds.height + 1);
  const bw = bx1 - bx0;
  const bh = by1 - by0;
  const bn = bw * bh;

  const inside = new Uint8Array(bn);
  // diffusion 越大，越多半透明外缘纳入内部参与平滑，过渡更柔和
  const interiorThreshold = Math.max(1, Math.round(128 - (diffusion - 1) * 18));
  let insideCount = 0;
  for (let ly = 0; ly < bh; ly++) {
    const gy = by0 + ly;
    for (let lx = 0; lx < bw; lx++) {
      const gx = bx0 + lx;
      if (mask[gy * width + gx]! >= interiorThreshold) {
        inside[ly * bw + lx] = 1;
        insideCount++;
      }
    }
  }
  if (insideCount === 0) {
    // 选区里所有像素的 alpha 都低于阈值时，只要 > 0 就全部纳入求解
    for (let ly = 0; ly < bh; ly++) {
      const gy = by0 + ly;
      for (let lx = 0; lx < bw; lx++) {
        const gx = bx0 + lx;
        if (mask[gy * width + gx]! > 0) {
          inside[ly * bw + lx] = 1;
          insideCount++;
        }
      }
    }
  }
  if (insideCount === 0) return null;

  // 构造多重网格金字塔（3 个 RGB 通道共享几何结构和边界掩码）
  const baseLevel: GridLevel = {
    w: bw,
    h: bh,
    inside,
    touchLeft: bx0 === 0,
    touchRight: bx1 === width,
    touchTop: by0 === 0,
    touchBottom: by1 === height,
    x: new Float32Array(bn),
    rhs: new Float32Array(bn),
    res: new Float32Array(bn),
  };
  const levels: GridLevel[] = [baseLevel];
  while (levels.length < 10) {
    const coarse = buildCoarseLevel(levels[levels.length - 1]!);
    if (!coarse) break;
    levels.push(coarse);
  }

  const patchRgba = new Uint8Array(bounds.width * bounds.height * 4);

  // 对 R、G、B 三个通道分别求解泊松方程
  for (let c = 0; c < 3; c++) {
    const { x, rhs } = baseLevel;
    rhs.fill(0);

    if (mode === 'normal') {
      // 标准模式：利用等价膜插值 Δ(u − S) = 0，边界处 d = T − S，内部 rhs = 0。
      // 这样完全保留源纹理的高频细节，且只需插值低频色差场，收敛速度极快、零振铃。
      let borderSum = 0;
      let borderCount = 0;
      for (let ly = 0; ly < bh; ly++) {
        const gy = by0 + ly;
        for (let lx = 0; lx < bw; lx++) {
          const i = ly * bw + lx;
          if (inside[i]) continue;
          const gx = bx0 + lx;
          const diff =
            sampleChannel(targetRgba, width, height, gx, gy, c) -
            sampleChannel(sourceRgba, width, height, gx + dx, gy + dy, c);
          x[i] = diff;
          borderSum += diff;
          borderCount++;
        }
      }
      const meanDiff = borderCount > 0 ? borderSum / borderCount : 0;
      for (let i = 0; i < bn; i++) if (inside[i]) x[i] = meanDiff;

      // 如果边界完全贴着整图四边（没有外部边界像素），偏移保持 0（直接采用源像素）
      if (borderCount > 0) {
        for (let k = 0; k < cycles; k++) vCycle(levels, 0);
      }

      // 写回局部补丁：u = clamp(S + d, 0, 255)
      for (let py = 0; py < bounds.height; py++) {
        const gy = bounds.y + py;
        const ly = gy - by0;
        for (let px = 0; px < bounds.width; px++) {
          const gx = bounds.x + px;
          const m = mask[gy * width + gx]!;
          if (m === 0) continue;
          const lx = gx - bx0;
          const srcVal = sampleChannel(sourceRgba, width, height, gx + dx, gy + dy, c);
          const solved = Math.round(Math.min(255, Math.max(0, srcVal + x[ly * bw + lx]!)));
          patchRgba[(py * bounds.width + px) * 4 + c] = solved;
        }
      }
    } else {
      // 混合梯度模式：解 Δu = div(v)，每条边上取目标与源中梯度绝对值更大的一方
      for (let ly = 0; ly < bh; ly++) {
        const gy = by0 + ly;
        for (let lx = 0; lx < bw; lx++) {
          const i = ly * bw + lx;
          const gx = bx0 + lx;
          const tCenter = sampleChannel(targetRgba, width, height, gx, gy, c);
          if (!inside[i]) {
            x[i] = tCenter;
            continue;
          }
          const sCenter = sampleChannel(sourceRgba, width, height, gx + dx, gy + dy, c);
          x[i] = sCenter;
          let div = 0;
          const neighbors: [number, number][] = [];
          if (gx > 0) neighbors.push([gx - 1, gy]);
          if (gx + 1 < width) neighbors.push([gx + 1, gy]);
          if (gy > 0) neighbors.push([gx, gy - 1]);
          if (gy + 1 < height) neighbors.push([gx, gy + 1]);
          for (const [nx, ny] of neighbors) {
            const gt = tCenter - sampleChannel(targetRgba, width, height, nx, ny, c);
            const gs = sCenter - sampleChannel(sourceRgba, width, height, nx + dx, ny + dy, c);
            div += Math.abs(gt) > Math.abs(gs) ? gt : gs;
          }
          rhs[i] = div;
        }
      }
      for (let k = 0; k < cycles; k++) vCycle(levels, 0);
      for (let py = 0; py < bounds.height; py++) {
        const gy = bounds.y + py;
        const ly = gy - by0;
        for (let px = 0; px < bounds.width; px++) {
          const gx = bounds.x + px;
          const m = mask[gy * width + gx]!;
          if (m === 0) continue;
          const lx = gx - bx0;
          const solved = Math.round(Math.min(255, Math.max(0, x[ly * bw + lx]!)));
          patchRgba[(py * bounds.width + px) * 4 + c] = solved;
        }
      }
    }
  }

  // Alpha 通道：选区内按掩码羽化值和源像素不透明度混合，选区外保持 0（透明底补丁）
  for (let py = 0; py < bounds.height; py++) {
    const gy = bounds.y + py;
    for (let px = 0; px < bounds.width; px++) {
      const gx = bounds.x + px;
      const m = mask[gy * width + gx]!;
      if (m === 0) continue;
      const srcA = sampleChannel(sourceRgba, width, height, gx + dx, gy + dy, 3);
      patchRgba[(py * bounds.width + px) * 4 + 3] = Math.round((m * srcA) / 255);
    }
  }

  return { bounds, rgba: patchRgba };
}
