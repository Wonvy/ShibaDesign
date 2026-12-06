import type { Point } from './rect';

/**
 * 图片像素选区与抠选算法：魔棒、快速选择、自由套索、选区运算（加选/减选/交集/反选）、
 * 羽化、扩展/收缩，以及用来画蚂蚁线的轮廓提取。
 *
 * 选区在内存里是一张与图片（或代理图）等大的单通道掩码（Uint8Array，0 到 255）。
 * 全部用纯 TypedArray 实现，不依赖渲染引擎和浏览器，在 Node 单测和 Worker 里都能直接跑。
 */

/** 修补层和像素选区的长边上限（与渲染器大图代理的上限一致） */
export const RETOUCH_MAX_SIDE = 4096;

/** 选区叠加方式：替换、加选、减选、交集 */
export type PixelSelectionOp = 'replace' | 'add' | 'subtract' | 'intersect';

/** 像素坐标系里的整数矩形：[x, x + width) × [y, y + height) */
export interface PixelBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 一张 width × height 的图片对应的修补层 / 选区工作分辨率 */
export function retouchSize(
  width: number,
  height: number,
  maxSide = RETOUCH_MAX_SIDE,
): { width: number; height: number } {
  const scale = Math.min(1, maxSide / Math.max(width, height, 1));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** 选区非零像素的最小整数包围盒；全为 0 时返回 null */
export function selectionBounds(mask: Uint8Array, width: number, height: number): PixelBounds | null {
  if (width <= 0 || height <= 0 || mask.length < width * height) return null;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (mask[row + x]! === 0) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX) return null;
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
}

/** 合并两份同尺寸的选区掩码 */
export function combineSelectionMasks(base: Uint8Array | null, incoming: Uint8Array, op: PixelSelectionOp): Uint8Array {
  const n = incoming.length;
  if (op === 'replace' || !base || base.length !== n) {
    if (op === 'subtract') return new Uint8Array(n);
    if (op === 'intersect') return base && base.length === n ? new Uint8Array(n) : new Uint8Array(incoming);
    return new Uint8Array(incoming);
  }
  const out = new Uint8Array(n);
  if (op === 'add') {
    // 用取大值而不是累加：在半透明抗锯齿边缘反复加选时不会把软边越叠越硬
    for (let i = 0; i < n; i++) out[i] = Math.max(base[i]!, incoming[i]!);
  } else if (op === 'subtract') {
    for (let i = 0; i < n; i++) out[i] = Math.max(0, base[i]! - incoming[i]!);
  } else {
    for (let i = 0; i < n; i++) out[i] = Math.min(base[i]!, incoming[i]!);
  }
  return out;
}

/** 反选选区 */
export function invertSelectionMask(mask: Uint8Array): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let i = 0; i < mask.length; i++) out[i] = 255 - mask[i]!;
  return out;
}

// ───────────── 羽化（三次分离方框模糊，近似高斯且时间与半径无关） ─────────────

function boxBlurPass(src: Float32Array, dst: Float32Array, tmp: Float32Array, w: number, h: number, r: number): void {
  const maxX = w - 1;
  const maxY = h - 1;
  const span = 2 * r + 1;
  // 横向滑动求和，边界外按边缘像素延拓（边缘选区不会无故变淡）
  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = src[row]! * (r + 1);
    for (let x = 1; x <= r; x++) sum += src[row + Math.min(x, maxX)]!;
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum / span;
      const addX = Math.min(maxX, x + r + 1);
      const subX = Math.max(0, x - r);
      sum += src[row + addX]! - src[row + subX]!;
    }
  }
  // 纵向滑动求和
  for (let x = 0; x < w; x++) {
    let sum = tmp[x]! * (r + 1);
    for (let y = 1; y <= r; y++) sum += tmp[Math.min(y, maxY) * w + x]!;
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = sum / span;
      const addY = Math.min(maxY, y + r + 1);
      const subY = Math.max(0, y - r);
      sum += tmp[addY * w + x]! - tmp[subY * w + x]!;
    }
  }
}

/** 羽化选区边缘：三次方框平均近似高斯模糊，O(width × height)，与半径无关 */
export function featherSelectionMask(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  const n = width * height;
  if (n === 0 || mask.length < n) return new Uint8Array(0);
  if (!(radius > 0)) return new Uint8Array(mask.subarray(0, n));
  const sigma = Math.min(radius, Math.max(width, height));
  // 按标准高斯方差拆成三遍箱体半径：3 遍 (2r + 1)² 方差和 ≈ 12 * sigma²
  const wIdeal = Math.sqrt((12 * sigma * sigma) / 3 + 1);
  let wl = Math.floor(wIdeal);
  if (wl % 2 === 0) wl--;
  wl = Math.max(3, wl);
  const wu = wl + 2;
  const mIdeal = (12 * sigma * sigma - 3 * wl * wl - 12 * wl - 9) / (-4 * wl - 4);
  const m = Math.round(mIdeal);
  const radii = [0, 1, 2].map((i) => Math.max(1, ((i < m ? wl : wu) - 1) >> 1));

  let a = new Float32Array(n);
  let b = new Float32Array(n);
  const tmp = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = mask[i]!;
  for (const r of radii) {
    boxBlurPass(a, b, tmp, width, height, r);
    const swap = a;
    a = b;
    b = swap;
  }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(Math.min(255, Math.max(0, a[i]!)));
  return out;
}

// ───────────── 扩展 / 收缩（精确 2D 欧氏距离变换，保持圆润边界） ─────────────

const INF_DIST = 1e12;

/** 1D 抛物线下包络（Felzenszwalb & Huttenlocher），O(n) 求精确平方欧氏距离变换 */
function edt1d(f: Float32Array, n: number, out: Float32Array, v: Int32Array, z: Float32Array): void {
  let k = 0;
  v[0] = 0;
  z[0] = -INF_DIST;
  z[1] = INF_DIST;
  for (let q = 1; q < n; q++) {
    const fq = f[q]!;
    if (fq >= INF_DIST * 0.5) continue;
    let s = (fq + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (k > 0 && s <= z[k]!) {
      k--;
      s = (fq + q * q - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF_DIST;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const dx = q - v[k]!;
    out[q] = dx * dx + f[v[k]!]!;
  }
}

/** 2D 精确欧氏距离平方：feature[i] !== 0 的像素距离为 0，其余为到最近特征像素的平方距离 */
function squaredDistanceTransform(feature: Uint8Array, width: number, height: number): Float32Array {
  const n = width * height;
  const dist = new Float32Array(n);
  let hasFeature = false;
  for (let i = 0; i < n; i++) {
    if (feature[i]!) {
      dist[i] = 0;
      hasFeature = true;
    } else {
      dist[i] = INF_DIST;
    }
  }
  if (!hasFeature) return dist;
  const maxDim = Math.max(width, height);
  const f = new Float32Array(maxDim);
  const d = new Float32Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float32Array(maxDim + 1);

  // 先按列算
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) f[y] = dist[y * width + x]!;
    edt1d(f, height, d, v, z);
    for (let y = 0; y < height; y++) dist[y * width + x] = d[y]!;
  }
  // 再按行算
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) f[x] = dist[row + x]!;
    edt1d(f, width, d, v, z);
    for (let x = 0; x < width; x++) dist[row + x] = d[x]!;
  }
  return dist;
}

/**
 * 扩展（delta > 0）或收缩（delta < 0）选区，单位像素。
 * 用精确欧氏距离变换做圆形扩张/腐蚀，角不会变方，边界留 1 像素抗锯齿过渡。
 */
export function expandSelectionMask(mask: Uint8Array, width: number, height: number, delta: number): Uint8Array {
  const n = width * height;
  if (n === 0 || mask.length < n) return new Uint8Array(0);
  if (Math.abs(delta) < 1e-3) return new Uint8Array(mask.subarray(0, n));

  const out = new Uint8Array(n);
  if (delta > 0) {
    const feature = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (mask[i]! >= 128) feature[i] = 1;
    const dist2 = squaredDistanceTransform(feature, width, height);
    for (let i = 0; i < n; i++) {
      const dist = Math.sqrt(dist2[i]!);
      // 距离边界 ≤ delta 的像素全选（dist ≤ delta），(delta, delta + 1) 的斜角处平滑抗锯齿
      const coverage = Math.min(1, Math.max(0, delta + 1 - dist));
      out[i] = Math.max(mask[i]!, Math.round(coverage * 255));
    }
  } else {
    const r = -delta;
    const background = new Uint8Array(n);
    for (let i = 0; i < n; i++) if (mask[i]! < 128) background[i] = 1;
    const dist2 = squaredDistanceTransform(background, width, height);
    for (let i = 0; i < n; i++) {
      const dist = Math.sqrt(dist2[i]!);
      // 距离未选中区域 ≤ r 的像素全部收缩掉（dist ≤ r），(r, r + 1) 的斜角处平滑抗锯齿
      const keep = Math.min(1, Math.max(0, dist - r));
      out[i] = Math.min(mask[i]!, Math.round(keep * 255));
    }
  }
  return out;
}

// ───────────── 魔棒工具算法 ─────────────

export interface MagicWandOptions {
  /** 容差（0 到 255，默认 32）：通道差不超过此值算相近颜色 */
  tolerance?: number;
  /** 仅选择与点击处相邻的连通区域（默认 true）；false 时选全图所有相近颜色 */
  contiguous?: boolean;
  /** 边缘抗锯齿（默认 true）：紧贴容差边界的像素做软过渡，不锯齿 */
  antiAlias?: boolean;
}

/**
 * 魔棒选区：从点击像素 (seedX, seedY) 开始按颜色容差选出相近像素。
 * 连续模式用扁平数组 BFS，只对核心匹配像素（距离 ≤ tolerance）向外扩展，
 * 处于抗锯齿带 (tolerance, tolerance + aa] 的边缘像素赋部分透明度但不继续传播，避免泄漏出边界。
 */
export function magicWandSelect(
  rgba: Uint8Array,
  width: number,
  height: number,
  seedX: number,
  seedY: number,
  options: MagicWandOptions = {},
): Uint8Array {
  const n = width * height;
  const out = new Uint8Array(n);
  if (n === 0 || rgba.length < n * 4) return out;
  const sx = Math.floor(seedX);
  const sy = Math.floor(seedY);
  if (sx < 0 || sy < 0 || sx >= width || sy >= height) return out;

  const tol = Math.min(255, Math.max(0, options.tolerance ?? 32));
  const contiguous = options.contiguous ?? true;
  const antiAlias = options.antiAlias ?? true;
  // 抗锯齿过渡带：容差为 0 时保持严格精确匹配不扩散
  const aaWidth = antiAlias && tol > 0 ? Math.max(2, Math.min(16, tol * 0.25)) : 0;
  const maxDist = tol + aaWidth;

  const seedIdx = (sy * width + sx) * 4;
  const sr = rgba[seedIdx]!;
  const sg = rgba[seedIdx + 1]!;
  const sb = rgba[seedIdx + 2]!;
  const sa = rgba[seedIdx + 3]!;
  // 点击在几乎全透明处时只比较透明度（透明像素的 RGB 在不同软件里可能是任意值）
  const transparentSeed = sa < 8;

  const distanceAt = (pixelIndex: number): number => {
    const at = pixelIndex * 4;
    const da = Math.abs(rgba[at + 3]! - sa);
    if (transparentSeed) return da;
    const dr = Math.abs(rgba[at]! - sr);
    const dg = Math.abs(rgba[at + 1]! - sg);
    const db = Math.abs(rgba[at + 2]! - sb);
    return Math.max(dr, dg, db, da);
  };

  const alphaFromDist = (dist: number): number => {
    if (dist <= tol) return 255;
    if (aaWidth <= 0 || dist >= maxDist) return 0;
    return Math.round(((maxDist - dist) / aaWidth) * 255);
  };

  if (!contiguous) {
    for (let i = 0; i < n; i++) {
      const a = alphaFromDist(distanceAt(i));
      if (a > 0) out[i] = a;
    }
    return out;
  }

  const visited = new Uint8Array(n);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  const start = sy * width + sx;
  visited[start] = 1;
  out[start] = 255;
  queue[tail++] = start;

  while (head < tail) {
    const idx = queue[head++]!;
    const x = idx % width;
    const y = (idx - x) / width;

    // 4 邻域扩散：避免从斜角单像素细缝漏出去
    if (x > 0) {
      const next = idx - 1;
      if (!visited[next]) {
        visited[next] = 1;
        const d = distanceAt(next);
        if (d <= tol) {
          out[next] = 255;
          queue[tail++] = next;
        } else if (d < maxDist) {
          out[next] = alphaFromDist(d);
        }
      }
    }
    if (x + 1 < width) {
      const next = idx + 1;
      if (!visited[next]) {
        visited[next] = 1;
        const d = distanceAt(next);
        if (d <= tol) {
          out[next] = 255;
          queue[tail++] = next;
        } else if (d < maxDist) {
          out[next] = alphaFromDist(d);
        }
      }
    }
    if (y > 0) {
      const next = idx - width;
      if (!visited[next]) {
        visited[next] = 1;
        const d = distanceAt(next);
        if (d <= tol) {
          out[next] = 255;
          queue[tail++] = next;
        } else if (d < maxDist) {
          out[next] = alphaFromDist(d);
        }
      }
    }
    if (y + 1 < height) {
      const next = idx + width;
      if (!visited[next]) {
        visited[next] = 1;
        const d = distanceAt(next);
        if (d <= tol) {
          out[next] = 255;
          queue[tail++] = next;
        } else if (d < maxDist) {
          out[next] = alphaFromDist(d);
        }
      }
    }
  }
  return out;
}

// ───────────── 快速选择工具算法（边缘感知测地扩张） ─────────────

/**
 * 计算每个像素的颜色边缘梯度强度（0 到 255）：
 * 对 R/G/B/A 四个通道分别算 Sobel 梯度取最大值，这样亮度相近但色相迥异的边界（比如红底绿叶）也能清晰识别。
 * 连续涂抹快速选择时只需算一次并缓存，拖动每帧直接复用。
 */
export function computeEdgeGradient(rgba: Uint8Array, width: number, height: number): Float32Array {
  const n = width * height;
  const grad = new Float32Array(n);
  if (width < 3 || height < 3 || rgba.length < n * 4) return grad;

  for (let y = 1; y < height - 1; y++) {
    const rowPrev = (y - 1) * width;
    const row = y * width;
    const rowNext = (y + 1) * width;
    for (let x = 1; x < width - 1; x++) {
      let maxMag = 0;
      for (let c = 0; c < 4; c++) {
        const tl = rgba[(rowPrev + x - 1) * 4 + c]!;
        const tc = rgba[(rowPrev + x) * 4 + c]!;
        const tr = rgba[(rowPrev + x + 1) * 4 + c]!;
        const ml = rgba[(row + x - 1) * 4 + c]!;
        const mr = rgba[(row + x + 1) * 4 + c]!;
        const bl = rgba[(rowNext + x - 1) * 4 + c]!;
        const bc = rgba[(rowNext + x) * 4 + c]!;
        const br = rgba[(rowNext + x + 1) * 4 + c]!;
        const gx = -tl + tr - 2 * ml + 2 * mr - bl + br;
        const gy = -tl - 2 * tc - tr + bl + 2 * bc + br;
        // Sobel 理论峰值 4 * 255，除以 4 归一化到 0–255 区间
        const mag = Math.hypot(gx, gy) * 0.25;
        if (mag > maxMag) maxMag = mag;
      }
      grad[row + x] = Math.min(255, maxMag);
    }
  }
  return grad;
}

export interface QuickSelectOptions {
  /** 加选（向外找同类区域）或减选（从当前选区扣除同类区域） */
  mode: 'add' | 'subtract';
  /** 画笔半径，图片像素 */
  radius: number;
  /** 灵敏度（1 到 100，默认 35）：越大越容易跨越柔和纹理，越小越保守贴边 */
  sensitivity?: number;
  /** 预先算好的 Sobel 边缘梯度图（省略时自动算） */
  gradient?: Float32Array;
}

/** 轻量二叉最小堆（纯数组，避免对象分配拖慢快速选择拖动） */
class MinHeap {
  private keys: Int32Array;
  private costs: Float32Array;
  size = 0;

  constructor(capacity: number) {
    this.keys = new Int32Array(capacity);
    this.costs = new Float32Array(capacity);
  }

  push(key: number, cost: number): void {
    if (this.size >= this.keys.length) {
      const next = this.keys.length * 2;
      const nextKeys = new Int32Array(next);
      const nextCosts = new Float32Array(next);
      nextKeys.set(this.keys);
      nextCosts.set(this.costs);
      this.keys = nextKeys;
      this.costs = nextCosts;
    }
    let i = this.size++;
    this.keys[i] = key;
    this.costs[i] = cost;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.costs[parent]! <= cost) break;
      this.keys[i] = this.keys[parent]!;
      this.costs[i] = this.costs[parent]!;
      this.keys[parent] = key;
      this.costs[parent] = cost;
      i = parent;
    }
  }

  pop(): { key: number; cost: number } {
    const key = this.keys[0]!;
    const cost = this.costs[0]!;
    const last = --this.size;
    if (last > 0) {
      const moveKey = this.keys[last]!;
      const moveCost = this.costs[last]!;
      let i = 0;
      while (true) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        let smallestCost = moveCost;
        if (left < last && this.costs[left]! < smallestCost) {
          smallest = left;
          smallestCost = this.costs[left]!;
        }
        if (right < last && this.costs[right]! < smallestCost) {
          smallest = right;
        }
        if (smallest === i) break;
        this.keys[i] = this.keys[smallest]!;
        this.costs[i] = this.costs[smallest]!;
        i = smallest;
      }
      this.keys[i] = moveKey;
      this.costs[i] = moveCost;
    }
    return { key, cost };
  }
}

/**
 * 从画笔涂抹经过的像素里挑出最多 maxClusters 个代表色（贪心最远点聚类），
 * 让有明暗渐变或少量纹理的物体表面都能顺畅扩张，同时防止画笔擦边时把背景杂色当成主色。
 */
function seedPalette(rgba: Uint8Array, seeds: readonly number[], maxClusters = 4): number[][] {
  if (seeds.length === 0) return [];
  // 步进采样最多约 256 个像素，大画笔也不会变慢
  const step = Math.max(1, Math.floor(seeds.length / 256));
  const samples: [number, number, number, number][] = [];
  for (let i = 0; i < seeds.length; i += step) {
    const at = seeds[i]! * 4;
    samples.push([rgba[at]!, rgba[at + 1]!, rgba[at + 2]!, rgba[at + 3]!]);
  }
  const centers: [number, number, number, number][] = [];
  // 第一个代表色取所有采样点的均值（抗噪点）
  let mr = 0;
  let mg = 0;
  let mb = 0;
  let ma = 0;
  for (const s of samples) {
    mr += s[0];
    mg += s[1];
    mb += s[2];
    ma += s[3];
  }
  const inv = 1 / samples.length;
  centers.push([mr * inv, mg * inv, mb * inv, ma * inv]);

  // 若画笔内颜色有明显高光/阴影变化（但忽略极少数离群像素），再补最多 3 个主代表色
  const threshold = 28;
  for (let c = 1; c < maxClusters; c++) {
    let bestSample: [number, number, number, number] | null = null;
    let bestDist = threshold;
    for (const s of samples) {
      let minDist = Infinity;
      for (const center of centers) {
        const d = Math.max(
          Math.abs(s[0] - center[0]),
          Math.abs(s[1] - center[1]),
          Math.abs(s[2] - center[2]),
          Math.abs(s[3] - center[3]),
        );
        if (d < minDist) minDist = d;
      }
      if (minDist > bestDist) {
        // 要求这个颜色在画笔里有一定支持度（至少 3% 采样点相近），避免单个杂点把边界色拉进来
        let support = 0;
        for (const other of samples) {
          const d = Math.max(
            Math.abs(s[0] - other[0]),
            Math.abs(s[1] - other[1]),
            Math.abs(s[2] - other[2]),
            Math.abs(s[3] - other[3]),
          );
          if (d < 22) support++;
        }
        if (support >= Math.max(2, samples.length * 0.05)) {
          bestDist = minDist;
          bestSample = s;
        }
      }
    }
    if (!bestSample) break;
    centers.push(bestSample);
  }
  return centers;
}

/**
 * 快速选择：沿画笔轨迹 points 涂抹，在颜色相近的连通区域里快速扩张，碰到强边缘（Sobel 梯度高）时自动刹停。
 * - mode = 'add'：画笔本身覆盖到的像素一定加入，再向外测地扩张；
 * - mode = 'subtract'：画笔本身覆盖到的像素一定扣除，再沿相似区域扣除（不越界咬进旁边的物体）。
 */
export function quickSelectStroke(
  rgba: Uint8Array,
  width: number,
  height: number,
  currentMask: Uint8Array | null,
  points: readonly Point[],
  options: QuickSelectOptions,
): Uint8Array {
  const n = width * height;
  const out = currentMask && currentMask.length === n ? new Uint8Array(currentMask) : new Uint8Array(n);
  if (n === 0 || rgba.length < n * 4 || points.length === 0) return out;

  const r = Math.max(1, options.radius);
  const sensitivity = Math.min(100, Math.max(1, options.sensitivity ?? 35));
  const grad =
    options.gradient && options.gradient.length === n ? options.gradient : computeEdgeGradient(rgba, width, height);

  // 1. 光栅化画笔轨迹上的种子像素（胶囊段：两头圆的粗线）
  const inBrush = new Uint8Array(n);
  const seeds: number[] = [];
  const stampSegment = (a: Point, b: Point): void => {
    const x0 = Math.max(0, Math.floor(Math.min(a.x, b.x) - r));
    const y0 = Math.max(0, Math.floor(Math.min(a.y, b.y) - r));
    const x1 = Math.min(width - 1, Math.ceil(Math.max(a.x, b.x) + r));
    const y1 = Math.min(height - 1, Math.ceil(Math.max(a.y, b.y) + r));
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    const r2 = r * r;
    for (let y = y0; y <= y1; y++) {
      const row = y * width;
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5 - a.x;
        const py = y + 0.5 - a.y;
        const t = len2 > 0 ? Math.min(1, Math.max(0, (px * dx + py * dy) / len2)) : 0;
        const ex = px - t * dx;
        const ey = py - t * dy;
        if (ex * ex + ey * ey > r2) continue;
        const idx = row + x;
        if (!inBrush[idx]) {
          inBrush[idx] = 1;
          seeds.push(idx);
        }
      }
    }
  };
  if (points.length === 1) stampSegment(points[0]!, points[0]!);
  else for (let i = 1; i < points.length; i++) stampSegment(points[i - 1]!, points[i]!);
  if (seeds.length === 0) return out;

  const palette = seedPalette(rgba, seeds);
  const paletteDist = (idx: number): number => {
    const at = idx * 4;
    const pr = rgba[at]!;
    const pg = rgba[at + 1]!;
    const pb = rgba[at + 2]!;
    const pa = rgba[at + 3]!;
    let minD = Infinity;
    for (const c of palette) {
      const d = Math.max(Math.abs(pr - c[0]!), Math.abs(pg - c[1]!), Math.abs(pb - c[2]!), Math.abs(pa - c[3]!));
      if (d < minD) minD = d;
    }
    return minD;
  };

  // 颜色容差和测地总预算：sensitivity=35 时 tol ≈ 46、maxCost ≈ 184
  const tol = 8 + sensitivity * 1.1;
  const maxStepColor = tol * 0.9;
  const maxGradBarrier = Math.max(22, tol * 1.15);
  const maxSeedDiff = tol * 1.65;
  const maxCost = tol * 4.2;

  const dist = new Float32Array(n).fill(Infinity);
  const visited = new Uint8Array(n);
  const heap = new MinHeap(Math.max(1024, seeds.length * 4));
  const region: number[] = [];

  for (const idx of seeds) {
    // 减选模式下画笔下的像素一定要先扣掉，但不把已经未选中的大片背景拿去扩张
    if (options.mode === 'subtract' && out[idx]! === 0) continue;
    dist[idx] = 0;
    heap.push(idx, 0);
  }
  // 如果减选画笔全在选区外，但边缘碰到，直接返回
  if (options.mode === 'subtract') {
    for (const idx of seeds) out[idx] = 0;
  }

  const dirs = [-1, 1, -width, width];
  while (heap.size > 0) {
    const { key: idx, cost } = heap.pop();
    if (visited[idx]) continue;
    visited[idx] = 1;
    region.push(idx);

    const x = idx % width;
    const y = (idx - x) / width;
    const atP = idx * 4;
    const pr = rgba[atP]!;
    const pg = rgba[atP + 1]!;
    const pb = rgba[atP + 2]!;
    const pa = rgba[atP + 3]!;

    for (let d = 0; d < 4; d++) {
      if (d === 0 && x === 0) continue;
      if (d === 1 && x + 1 >= width) continue;
      if (d === 2 && y === 0) continue;
      if (d === 3 && y + 1 >= height) continue;
      const next = idx + dirs[d]!;
      if (visited[next]) continue;
      if (options.mode === 'subtract' && out[next]! === 0) continue;

      const atQ = next * 4;
      const edgeDiff = Math.max(
        Math.abs(rgba[atQ]! - pr),
        Math.abs(rgba[atQ + 1]! - pg),
        Math.abs(rgba[atQ + 2]! - pb),
        Math.abs(rgba[atQ + 3]! - pa),
      );
      const gradQ = grad[next]!;
      const seedDiff = paletteDist(next);
      // 碰到明显的颜色跳变、梯度边界或远离种子色系时立刻停住
      if (edgeDiff > maxStepColor || gradQ > maxGradBarrier || seedDiff > maxSeedDiff) continue;

      const step = 0.25 + edgeDiff * 0.28 + gradQ * 0.45 + seedDiff * 0.1;
      const nextCost = cost + step;
      if (nextCost <= maxCost && nextCost < dist[next]!) {
        dist[next] = nextCost;
        heap.push(next, nextCost);
      }
    }
  }

  // 把扩张出来的区域写入选区（或从选区减去），并对最外缘一圈做柔和抗锯齿过渡
  if (options.mode === 'add') {
    for (const idx of region) out[idx] = 255;
    for (const idx of seeds) out[idx] = 255;
  } else {
    for (const idx of region) out[idx] = 0;
  }

  // 抗锯齿：检查扩张区域外缘的 1 像素邻居，颜色半像时给柔和权重，避免生硬阶梯
  const aaBand = Math.max(4, tol * 0.35);
  for (const idx of region) {
    const x = idx % width;
    const y = (idx - x) / width;
    for (let d = 0; d < 4; d++) {
      if (d === 0 && x === 0) continue;
      if (d === 1 && x + 1 >= width) continue;
      if (d === 2 && y === 0) continue;
      if (d === 3 && y + 1 >= height) continue;
      const nb = idx + dirs[d]!;
      if (visited[nb]) continue;
      const sd = paletteDist(nb);
      if (sd >= maxSeedDiff + aaBand) continue;
      const t = Math.min(1, Math.max(0, (maxSeedDiff + aaBand - sd) / (aaBand * 2)));
      if (options.mode === 'add') {
        const v = Math.round(t * 255);
        if (v > out[nb]!) out[nb] = v;
      } else {
        const v = Math.round((1 - t) * 255);
        if (v < out[nb]!) out[nb] = v;
      }
    }
  }
  return out;
}

// ───────────── 自由套索多边形光栅化（修补工具用） ─────────────

/**
 * 把闭合套索多边形（图片像素坐标）光栅化成 0 到 255 的选区掩码（2×2 超采样抗锯齿）。
 * feather > 0 时额外羽化边缘。
 */
export function rasterizeLasso(points: readonly Point[], width: number, height: number, feather = 0): Uint8Array {
  const n = width * height;
  const mask = new Uint8Array(n);
  if (n === 0 || points.length < 3) return mask;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const yStart = Math.max(0, Math.floor(minY));
  const yEnd = Math.min(height - 1, Math.ceil(maxY));
  const xStart = Math.max(0, Math.floor(minX));
  const xEnd = Math.min(width - 1, Math.ceil(maxX));
  if (xStart > xEnd || yStart > yEnd) return mask;

  const count = points.length;
  // 2×2 子像素采样（偏移 0.25、0.75），每条扫描线一次求交，既快又抗锯齿
  const subOffsets = [0.25, 0.75];
  const xs: number[] = [];

  for (let y = yStart; y <= yEnd; y++) {
    const row = y * width;
    for (const sy of subOffsets) {
      const py = y + sy;
      xs.length = 0;
      for (let i = 0, j = count - 1; i < count; j = i++) {
        const a = points[j]!;
        const b = points[i]!;
        if ((a.y <= py && b.y > py) || (b.y <= py && a.y > py)) {
          xs.push(a.x + ((py - a.y) * (b.x - a.x)) / (b.y - a.y));
        }
      }
      if (xs.length < 2) continue;
      xs.sort((u, v) => u - v);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const left = Math.max(xStart, Math.floor(xs[k]!));
        const right = Math.min(xEnd, Math.ceil(xs[k + 1]!));
        for (let x = left; x <= right; x++) {
          let hits = 0;
          for (const sx of subOffsets) {
            const px = x + sx;
            if (px >= xs[k]! && px < xs[k + 1]!) hits++;
          }
          if (hits > 0) mask[row + x] = Math.min(255, mask[row + x]! + hits * 64);
        }
      }
    }
  }
  // 4 个子像素都命中时 4 * 64 = 256 被夹到 255；1/2/3 次分别对应 64/128/192
  return feather > 0 ? featherSelectionMask(mask, width, height, feather) : mask;
}

// ───────────── 轮廓提取（用于画布蚂蚁线） ─────────────

/**
 * 提取选区的闭合轮廓折线（图片像素格网坐标），供画布覆盖层绘制流动蚂蚁线。
 *
 * 沿像素格网边线生成有向边界边（选中区在右侧），按"右转优先"串成互不自交的闭合环，
 * 再把共线的水平/垂直线段合并，大矩形最终只剩 4 个顶点，60fps 绘制不卡顿。
 */
export function traceSelectionContours(mask: Uint8Array, width: number, height: number, threshold = 128): Point[][] {
  if (width <= 0 || height <= 0 || mask.length < width * height) return [];
  const bounds = selectionBounds(mask, width, height);
  if (!bounds) return [];

  const inside = (x: number, y: number): boolean =>
    x >= 0 && y >= 0 && x < width && y < height && mask[y * width + x]! >= threshold;

  // 方向编码：0 右(+1,0)、1 下(0,+1)、2 左(-1,0)、3 上(0,-1)
  const dx = [1, 0, -1, 0] as const;
  const dy = [0, 1, 0, -1] as const;
  const stride = width + 1;
  // 每个格点 (gx, gy) 最多有 4 条出边，按位掩码存在 Uint8Array 里，零哈希表开销
  const edges = new Uint8Array((width + 1) * (height + 1));
  const starts: number[] = [];

  const y0 = bounds.y;
  const y1 = bounds.y + bounds.height;
  const x0 = bounds.x;
  const x1 = bounds.x + bounds.width;

  const addEdge = (gx: number, gy: number, dir: number): void => {
    const key = gy * stride + gx;
    if (edges[key] === 0) starts.push(key);
    edges[key]! |= 1 << dir;
  };

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (!inside(x, y)) continue;
      if (!inside(x, y - 1)) addEdge(x, y, 0); // 上边：往右
      if (!inside(x + 1, y)) addEdge(x + 1, y, 1); // 右边：往下
      if (!inside(x, y + 1)) addEdge(x + 1, y + 1, 2); // 下边：往左
      if (!inside(x - 1, y)) addEdge(x, y + 1, 3); // 左边：往上
    }
  }

  const loops: Point[][] = [];
  for (const startKey of starts) {
    while (edges[startKey]! !== 0) {
      let curKey = startKey;
      // 找第一条可用出边
      let startDir = 0;
      while (startDir < 4 && (edges[curKey]! & (1 << startDir)) === 0) startDir++;
      let dir = startDir;
      const raw: Point[] = [];
      let prevDir = -1;

      while (true) {
        const bit = 1 << dir;
        if ((edges[curKey]! & bit) === 0) break;
        edges[curKey]! &= ~bit;
        const gx = curKey % stride;
        const gy = (curKey - gx) / stride;
        // 只有方向拐弯时才记录顶点（共线点直接跳过）
        if (dir !== prevDir) raw.push({ x: gx, y: gy });
        prevDir = dir;

        const nx = gx + dx[dir]!;
        const ny = gy + dy[dir]!;
        curKey = ny * stride + nx;

        // 十字路口优先右转（保持选中区域在右侧，不形成 8 字自交）：
        // 若回到起点且右转/直行正好接回出发边，说明当前环已经闭合，不要串进另一条环
        const right = (dir + 1) & 3;
        const left = (dir + 3) & 3;
        if (curKey === startKey && (edges[curKey]! === 0 || right === startDir || dir === startDir)) break;

        const maskAt = edges[curKey]!;
        if (maskAt === 0) break;
        if (maskAt & (1 << right)) dir = right;
        else if (maskAt & (1 << dir)) dir = dir;
        else if (maskAt & (1 << left)) dir = left;
        else {
          let nextDir = 0;
          while (nextDir < 4 && (maskAt & (1 << nextDir)) === 0) nextDir++;
          dir = nextDir;
        }
      }

      if (raw.length >= 3) {
        // 如果首尾和第二个点共线，去掉冗余起点
        const first = raw[0]!;
        const second = raw[1]!;
        const last = raw[raw.length - 1]!;
        if ((first.x === second.x && first.x === last.x) || (first.y === second.y && first.y === last.y)) {
          raw.shift();
        }
        if (raw.length >= 3) loops.push(raw);
      }
    }
  }
  return loops;
}
