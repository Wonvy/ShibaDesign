import { selectionBounds, type PixelBounds } from './pixel-selection';
import { poissonBlend, type PoissonPatchResult } from './poisson';

/**
 * 内容识别填充（Content-Aware Fill）：多尺度 PatchMatch + 泊松无缝融合收尾。
 *
 * 原理与 Photoshop 的内容识别填充一致：
 * 1. 只在选区包围盒四周外扩一段采样上下文窗口内计算（避免在大图上做无用功）；
 * 2. 建 2× 图像金字塔，在最粗层先按边界颜色迭代扩散填出大轮廓；
 * 3. 从粗到细逐层执行 PatchMatch 最近邻补丁匹配（只从完全不含洞的合法区域取样）与加权投票重建；
 * 4. 最终把重建好的纹理送进 poissonBlend，抹平与周围环境的光照色差，输出透明底局部补丁写入无损修补层。
 *
 * 全部用纯 TypedArray 和确定性伪随机数实现，零依赖、离线可用、测试结果可复现。
 */

export interface ContentAwareOptions {
  /** 补丁半径（默认 3，对应 7×7 纹理块；极小选区自动缩到 2） */
  patchRadius?: number;
  /** 每层金字塔的 EM 重建轮数（默认 3） */
  emIterations?: number;
  /** 每轮 EM 里的 PatchMatch 传播步数（默认 3） */
  pmIterations?: number;
  /** 最后是否过一遍泊松融合抹平光影接缝（默认 true） */
  poissonFinish?: boolean;
}

interface PyramidLevel {
  w: number;
  h: number;
  /** 不预乘 RGBA */
  rgba: Uint8Array;
  /** 1 = 待填补的洞，0 = 已知参考像素 */
  hole: Uint8Array;
}

/** 轻量确定性随机数（xorshift32），避免 Math.random 带来测试不稳定 */
class Rng {
  private state: number;
  constructor(seed = 0x51ba2026) {
    this.state = seed >>> 0 || 1;
  }
  nextInt(max: number): number {
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state % max;
  }
}

/** 把一层图像和洞掩码按 2×2 降采样到下一粗层（块里只要有已知像素就按已知像素均值算，洞占比超半才算洞） */
function downsampleLevel(src: PyramidLevel): PyramidLevel {
  const cw = Math.max(4, (src.w + 1) >> 1);
  const ch = Math.max(4, (src.h + 1) >> 1);
  const rgba = new Uint8Array(cw * ch * 4);
  const hole = new Uint8Array(cw * ch);

  for (let cy = 0; cy < ch; cy++) {
    const sy0 = cy * 2;
    const sy1 = Math.min(src.h - 1, sy0 + 1);
    for (let cx = 0; cx < cw; cx++) {
      const sx0 = cx * 2;
      const sx1 = Math.min(src.w - 1, sx0 + 1);
      const pts = [sy0 * src.w + sx0, sy0 * src.w + sx1, sy1 * src.w + sx0, sy1 * src.w + sx1];
      let knownCount = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      let ar = 0;
      let ag = 0;
      let ab = 0;
      let aa = 0;
      for (const idx of pts) {
        const at = idx * 4;
        ar += src.rgba[at]!;
        ag += src.rgba[at + 1]!;
        ab += src.rgba[at + 2]!;
        aa += src.rgba[at + 3]!;
        if (!src.hole[idx]) {
          knownCount++;
          r += src.rgba[at]!;
          g += src.rgba[at + 1]!;
          b += src.rgba[at + 2]!;
          a += src.rgba[at + 3]!;
        }
      }
      const ci = cy * cw + cx;
      const cat = ci * 4;
      if (knownCount >= 2) {
        hole[ci] = 0;
        rgba[cat] = Math.round(r / knownCount);
        rgba[cat + 1] = Math.round(g / knownCount);
        rgba[cat + 2] = Math.round(b / knownCount);
        rgba[cat + 3] = Math.round(a / knownCount);
      } else {
        hole[ci] = 1;
        rgba[cat] = Math.round(ar / 4);
        rgba[cat + 1] = Math.round(ag / 4);
        rgba[cat + 2] = Math.round(ab / 4);
        rgba[cat + 3] = Math.round(aa / 4);
      }
    }
  }
  return { w: cw, h: ch, rgba, hole };
}

/** 最粗层初始填充：由边界向洞中心层层扩散（洋葱剥皮平均），再平滑几轮消除黑洞初值 */
function diffuseInit(level: PyramidLevel): void {
  const { w, h, rgba, hole } = level;
  const n = w * h;
  const filled = new Uint8Array(n);
  let remaining = 0;
  for (let i = 0; i < n; i++) {
    if (!hole[i]) filled[i] = 1;
    else remaining++;
  }
  if (remaining === 0) return;

  const dirs = [-1, 1, -w, w, -w - 1, -w + 1, w - 1, w + 1];
  const nextWave: number[] = [];
  for (let step = 0; step < Math.max(w, h) * 2 && remaining > 0; step++) {
    nextWave.length = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (filled[i]) continue;
        let cnt = 0;
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let d = 0; d < 8; d++) {
          const dx = d === 0 || d === 4 || d === 6 ? -1 : d === 1 || d === 5 || d === 7 ? 1 : 0;
          const dy = d === 2 || d === 4 || d === 5 ? -1 : d === 3 || d === 6 || d === 7 ? 1 : 0;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const ni = i + dirs[d]!;
          if (!filled[ni]) continue;
          const at = ni * 4;
          r += rgba[at]!;
          g += rgba[at + 1]!;
          b += rgba[at + 2]!;
          a += rgba[at + 3]!;
          cnt++;
        }
        if (cnt > 0) {
          const at = i * 4;
          rgba[at] = Math.round(r / cnt);
          rgba[at + 1] = Math.round(g / cnt);
          rgba[at + 2] = Math.round(b / cnt);
          rgba[at + 3] = Math.round(a / cnt);
          nextWave.push(i);
        }
      }
    }
    if (nextWave.length === 0) break;
    for (const idx of nextWave) {
      filled[idx] = 1;
      remaining--;
    }
  }
}

/** 收集单层中所有合法的源补丁中心（以 (x, y) 为中心的 (2pr+1)² 块完全在图内且不含洞） */
function collectValidSources(
  hole: Uint8Array,
  w: number,
  h: number,
  pr: number,
): { mask: Uint8Array; list: Int32Array } {
  const n = w * h;
  const mask = new Uint8Array(n);
  const tmp: number[] = [];
  for (let y = pr; y < h - pr; y++) {
    for (let x = pr; x < w - pr; x++) {
      let ok = true;
      for (let dy = -pr; dy <= pr && ok; dy++) {
        const row = (y + dy) * w;
        for (let dx = -pr; dx <= pr; dx++) {
          if (hole[row + x + dx]) {
            ok = false;
            break;
          }
        }
      }
      if (ok) {
        const idx = y * w + x;
        mask[idx] = 1;
        tmp.push(idx);
      }
    }
  }
  return { mask, list: Int32Array.from(tmp) };
}

/** 收集待匹配补丁中心：所有距离洞 ≤ pr 且补丁完全落在窗口内的点 */
function collectTargetCenters(hole: Uint8Array, w: number, h: number, pr: number): Int32Array {
  const tmp: number[] = [];
  for (let y = pr; y < h - pr; y++) {
    for (let x = pr; x < w - pr; x++) {
      let touchesHole = false;
      for (let dy = -pr; dy <= pr && !touchesHole; dy++) {
        const row = (y + dy) * w;
        for (let dx = -pr; dx <= pr; dx++) {
          if (hole[row + x + dx]) {
            touchesHole = true;
            break;
          }
        }
      }
      if (touchesHole) tmp.push(y * w + x);
    }
  }
  return Int32Array.from(tmp);
}

/** 计算两个 (2pr+1)² 补丁的加权 SSD 距离（已知区权重更高，强迫贴合洞边界结构），带早停剪枝 */
function patchDistance(
  rgba: Uint8Array,
  hole: Uint8Array,
  w: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  pr: number,
  limit: number,
): number {
  let err = 0;
  for (let dy = -pr; dy <= pr; dy++) {
    const rowA = (ay + dy) * w;
    const rowB = (by + dy) * w;
    for (let dx = -pr; dx <= pr; dx++) {
      const ia = rowA + ax + dx;
      const ib = rowB + bx + dx;
      const aAt = ia * 4;
      const bAt = ib * 4;
      const dr = rgba[aAt]! - rgba[bAt]!;
      const dg = rgba[aAt + 1]! - rgba[bAt + 1]!;
      const db = rgba[aAt + 2]! - rgba[bAt + 2]!;
      // 补丁里落在洞外的已知像素权重大 3 倍：确保接缝处的边缘线条精准延续进洞里
      const weight = hole[ia] ? 1 : 3;
      err += (dr * dr + dg * dg + db * db) * weight;
      if (err >= limit) return err;
    }
  }
  return err;
}

/** 在单层金字塔上跑多轮 PatchMatch + 补丁投票重建 */
function solveLevel(
  level: PyramidLevel,
  pr: number,
  nnX: Int32Array,
  nnY: Int32Array,
  emIterations: number,
  pmIterations: number,
  rng: Rng,
): void {
  const { w, h, rgba, hole } = level;
  const n = w * h;
  const { mask: validSrc, list: srcList } = collectValidSources(hole, w, h, pr);
  if (srcList.length === 0) return;
  const targets = collectTargetCenters(hole, w, h, pr);
  if (targets.length === 0) return;

  const nnDist = new Float32Array(n).fill(Infinity);
  const isTarget = new Uint8Array(n);
  for (let k = 0; k < targets.length; k++) {
    const idx = targets[k]!;
    isTarget[idx] = 1;
    let sx = nnX[idx]!;
    let sy = nnY[idx]!;
    if (sx < pr || sy < pr || sx >= w - pr || sy >= h - pr || !validSrc[sy * w + sx]) {
      const pick = srcList[rng.nextInt(srcList.length)]!;
      sx = pick % w;
      sy = (pick - sx) / w;
      nnX[idx] = sx;
      nnY[idx] = sy;
    }
  }

  const accR = new Float32Array(n);
  const accG = new Float32Array(n);
  const accB = new Float32Array(n);
  const accA = new Float32Array(n);
  const accW = new Float32Array(n);
  const maxSearch = Math.max(w, h);
  const patchScale = (2 * pr + 1) * (2 * pr + 1) * 1800;

  for (let em = 0; em < emIterations; em++) {
    // 1. 重算当前像素下每个目标补丁的误差
    for (let k = 0; k < targets.length; k++) {
      const idx = targets[k]!;
      const tx = idx % w;
      const ty = (idx - tx) / w;
      nnDist[idx] = patchDistance(rgba, hole, w, tx, ty, nnX[idx]!, nnY[idx]!, pr, Infinity);
    }

    // 2. PatchMatch 传播 + 指数缩小随机搜索
    for (let iter = 0; iter < pmIterations; iter++) {
      const forward = (iter & 1) === 0;
      const start = forward ? 0 : targets.length - 1;
      const end = forward ? targets.length : -1;
      const step = forward ? 1 : -1;
      const dir = forward ? -1 : 1;

      for (let k = start; k !== end; k += step) {
        const idx = targets[k]!;
        const tx = idx % w;
        const ty = (idx - tx) / w;
        let bestX = nnX[idx]!;
        let bestY = nnY[idx]!;
        let bestD = nnDist[idx]!;

        const tryCandidate = (cx: number, cy: number): void => {
          if (cx < pr || cy < pr || cx >= w - pr || cy >= h - pr) return;
          if (!validSrc[cy * w + cx]) return;
          const d = patchDistance(rgba, hole, w, tx, ty, cx, cy, pr, bestD);
          if (d < bestD) {
            bestD = d;
            bestX = cx;
            bestY = cy;
          }
        };

        // 水平与垂直邻居偏移传播
        const nxh = tx + dir;
        if (nxh >= pr && nxh < w - pr) {
          const nb = ty * w + nxh;
          if (isTarget[nb]) tryCandidate(nnX[nb]! - dir, nnY[nb]!);
        }
        const nyv = ty + dir;
        if (nyv >= pr && nyv < h - pr) {
          const nb = nyv * w + tx;
          if (isTarget[nb]) tryCandidate(nnX[nb]!, nnY[nb]! - dir);
        }

        // 随机搜索：半径每次减半，快速跳出局部最优
        let radius = maxSearch;
        while (radius >= 2) {
          const minX = Math.max(pr, bestX - radius);
          const maxX = Math.min(w - pr - 1, bestX + radius);
          const minY = Math.max(pr, bestY - radius);
          const maxY = Math.min(h - pr - 1, bestY + radius);
          if (maxX >= minX && maxY >= minY) {
            const rx = minX + rng.nextInt(maxX - minX + 1);
            const ry = minY + rng.nextInt(maxY - minY + 1);
            tryCandidate(rx, ry);
          }
          radius >>= 1;
        }
        // 额外抽一个全局合法源补丁，防止大洞把局部搜索困住
        const globalPick = srcList[rng.nextInt(srcList.length)]!;
        const gx = globalPick % w;
        tryCandidate(gx, (globalPick - gx) / w);

        nnX[idx] = bestX;
        nnY[idx] = bestY;
        nnDist[idx] = bestD;
      }
    }

    // 3. 加权补丁投票重建（越匹配的补丁权重越高，同时平滑混合避免拼贴块感）
    accR.fill(0);
    accG.fill(0);
    accB.fill(0);
    accA.fill(0);
    accW.fill(0);

    for (let k = 0; k < targets.length; k++) {
      const idx = targets[k]!;
      const tx = idx % w;
      const ty = (idx - tx) / w;
      const sx = nnX[idx]!;
      const sy = nnY[idx]!;
      const sim = Math.exp(-nnDist[idx]! / patchScale) + 1e-4;
      for (let dy = -pr; dy <= pr; dy++) {
        const dRow = (ty + dy) * w;
        const sRow = (sy + dy) * w;
        for (let dx = -pr; dx <= pr; dx++) {
          const di = dRow + tx + dx;
          if (!hole[di]) continue;
          const sAt = (sRow + sx + dx) * 4;
          accR[di]! += rgba[sAt]! * sim;
          accG[di]! += rgba[sAt + 1]! * sim;
          accB[di]! += rgba[sAt + 2]! * sim;
          accA[di]! += rgba[sAt + 3]! * sim;
          accW[di]! += sim;
        }
      }
    }

    for (let i = 0; i < n; i++) {
      if (!hole[i]) continue;
      const wt = accW[i]!;
      if (wt <= 0) continue;
      const at = i * 4;
      rgba[at] = Math.round(accR[i]! / wt);
      rgba[at + 1] = Math.round(accG[i]! / wt);
      rgba[at + 2] = Math.round(accB[i]! / wt);
      rgba[at + 3] = Math.round(accA[i]! / wt);
    }
  }
}

/**
 * 内容识别填充主入口：
 * 输入整张图片的不预乘 RGBA 与像素选区掩码（0..255），自动从周围已知区域合成匹配的背景纹理填补选区，
 * 返回透明底的局部补丁（可直接写入无损修补层，选区外 alpha 为 0、边缘保留原选区羽化）。
 */
export function contentAwareFill(
  rgba: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  options: ContentAwareOptions = {},
): PoissonPatchResult | null {
  const n = width * height;
  if (n === 0 || rgba.length < n * 4 || mask.length < n) return null;
  const bounds = selectionBounds(mask, width, height);
  if (!bounds) return null;

  // 在选区包围盒四周扩充充足上下文区域，只在局部工作窗口内跑 PatchMatch
  const span = Math.max(bounds.width, bounds.height);
  const margin = Math.max(40, Math.min(200, Math.round(span * 1.5)));
  const wx0 = Math.max(0, bounds.x - margin);
  const wy0 = Math.max(0, bounds.y - margin);
  const wx1 = Math.min(width, bounds.x + bounds.width + margin);
  const wy1 = Math.min(height, bounds.y + bounds.height + margin);
  const winW = wx1 - wx0;
  const winH = wy1 - wy0;

  const winRgba = new Uint8Array(winW * winH * 4);
  const winHole = new Uint8Array(winW * winH);
  const winMask = new Uint8Array(winW * winH);
  let knownCount = 0;
  for (let y = 0; y < winH; y++) {
    const gy = wy0 + y;
    for (let x = 0; x < winW; x++) {
      const gx = wx0 + x;
      const srcAt = (gy * width + gx) * 4;
      const dstIdx = y * winW + x;
      const dstAt = dstIdx * 4;
      winRgba[dstAt] = rgba[srcAt]!;
      winRgba[dstAt + 1] = rgba[srcAt + 1]!;
      winRgba[dstAt + 2] = rgba[srcAt + 2]!;
      winRgba[dstAt + 3] = rgba[srcAt + 3]!;
      const m = mask[gy * width + gx]!;
      winMask[dstIdx] = m;
      if (m >= 32) winHole[dstIdx] = 1;
      else knownCount++;
    }
  }
  // 整块窗口几乎没有已知参考像素时放弃（避免无中生有乱填）
  if (knownCount < 16) return null;

  const basePr = Math.min(4, Math.max(2, options.patchRadius ?? (span < 16 ? 2 : 3)));
  const emIters = Math.max(1, Math.min(6, options.emIterations ?? 3));
  const pmIters = Math.max(1, Math.min(6, options.pmIterations ?? 3));

  // 构建 2× 降采样金字塔（直到最粗层选区直径 ≤ 12 像素或达到 4 层）
  const pyramid: PyramidLevel[] = [{ w: winW, h: winH, rgba: new Uint8Array(winRgba), hole: winHole }];
  let curSpan = span;
  while (pyramid.length < 4 && curSpan > 12) {
    const prev = pyramid[pyramid.length - 1]!;
    if (prev.w < 20 || prev.h < 20) break;
    pyramid.push(downsampleLevel(prev));
    curSpan >>= 1;
  }

  const rng = new Rng();
  let prevNnX: Int32Array | null = null;
  let prevNnY: Int32Array | null = null;
  let prevW = 0;
  let prevH = 0;

  // 从最粗层一路重建到最细层
  for (let li = pyramid.length - 1; li >= 0; li--) {
    const level = pyramid[li]!;
    const pr = Math.min(basePr, Math.max(2, Math.floor(Math.min(level.w, level.h) / 6)));
    const nnX = new Int32Array(level.w * level.h).fill(-1);
    const nnY = new Int32Array(level.w * level.h).fill(-1);

    if (li === pyramid.length - 1) {
      diffuseInit(level);
    } else if (prevNnX && prevNnY) {
      // 把上一粗层的像素结果与最近邻偏移场 2× 上采样到本层
      const coarse = pyramid[li + 1]!;
      for (let y = 0; y < level.h; y++) {
        const cy = Math.min(prevH - 1, y >> 1);
        for (let x = 0; x < level.w; x++) {
          const cx = Math.min(prevW - 1, x >> 1);
          const ci = cy * prevW + cx;
          const fi = y * level.w + x;
          if (prevNnX[ci]! >= 0) {
            nnX[fi] = Math.min(level.w - 1 - pr, Math.max(pr, prevNnX[ci]! * 2 + (x & 1)));
            nnY[fi] = Math.min(level.h - 1 - pr, Math.max(pr, prevNnY[ci]! * 2 + (y & 1)));
          }
          if (level.hole[fi]) {
            const cAt = ci * 4;
            const fAt = fi * 4;
            level.rgba[fAt] = coarse.rgba[cAt]!;
            level.rgba[fAt + 1] = coarse.rgba[cAt + 1]!;
            level.rgba[fAt + 2] = coarse.rgba[cAt + 2]!;
            level.rgba[fAt + 3] = coarse.rgba[cAt + 3]!;
          }
        }
      }
    }

    solveLevel(level, pr, nnX, nnY, li === 0 ? emIters : emIters + 1, pmIters, rng);
    prevNnX = nnX;
    prevNnY = nnY;
    prevW = level.w;
    prevH = level.h;
  }

  const filledWin = pyramid[0]!.rgba;
  // 收尾：过一遍泊松融合抹平任何光影/色调接缝
  if (options.poissonFinish !== false) {
    const blended = poissonBlend(winRgba, filledWin, winMask, winW, winH, 0, 0, {
      mode: 'normal',
      cycles: 5,
      diffusion: 4,
    });
    if (blended) {
      const globalBounds: PixelBounds = {
        x: wx0 + blended.bounds.x,
        y: wy0 + blended.bounds.y,
        width: blended.bounds.width,
        height: blended.bounds.height,
      };
      return { bounds: globalBounds, rgba: blended.rgba };
    }
  }

  // 直接输出局部补丁（不走泊松时）
  const out = new Uint8Array(bounds.width * bounds.height * 4);
  for (let py = 0; py < bounds.height; py++) {
    const wy = bounds.y - wy0 + py;
    for (let px = 0; px < bounds.width; px++) {
      const wx = bounds.x - wx0 + px;
      const m = winMask[wy * winW + wx]!;
      if (m === 0) continue;
      const sAt = (wy * winW + wx) * 4;
      const dAt = (py * bounds.width + px) * 4;
      out[dAt] = filledWin[sAt]!;
      out[dAt + 1] = filledWin[sAt + 1]!;
      out[dAt + 2] = filledWin[sAt + 2]!;
      out[dAt + 3] = Math.round((m * filledWin[sAt + 3]!) / 255);
    }
  }
  return { bounds, rgba: out };
}
