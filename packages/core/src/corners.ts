import type { Anchor, FrameNode, RectNode, SceneNode, Subpath } from './model';

/**
 * 顶点圆角：矩形四个角分别设半径、路径的尖角锚点带半径，三种样式（圆角、反向圆角、倒角），以及平滑度。
 *
 * 这里把"带圆角的折线"换成普通的贝塞尔锚点（圆弧用三次曲线近似，误差在万分之三以内）。
 * 渲染、命中、导出 PDF / SVG、轮廓化描边、布尔运算都用换出来的锚点，所以处处一致，不用各自处理。
 */

export const CORNER_STYLES = ['round', 'inverted', 'chamfer'] as const;
export type CornerStyle = (typeof CORNER_STYLES)[number];

export interface CornerOptions {
  /** 省略是圆角 */
  style?: CornerStyle;
  /** 平滑度 0 到 1：越大圆角往两边的直线上铺得越开，曲率变化越连续（像 iOS 图标）。省略是 0 */
  smoothing?: number;
}

interface Corner {
  x: number;
  y: number;
  radius: number;
}

interface Point {
  x: number;
  y: number;
}

/** 有四个角、可以分别圆角的盒子：矩形和画框（字段一样） */
export function hasBoxCorners(node: SceneNode | undefined | null): node is RectNode | FrameNode {
  return node?.type === 'rect' || node?.type === 'frame';
}

/** 矩形四个角的半径：左上、右上、右下、左下。没有分别设时四个角都是 cornerRadius */
export function rectCornerRadii(
  node: Pick<RectNode, 'cornerRadius' | 'cornerRadii'>,
): [number, number, number, number] {
  const r = node.cornerRadii;
  if (r) return [r[0], r[1], r[2], r[3]];
  return [node.cornerRadius, node.cornerRadius, node.cornerRadius, node.cornerRadius];
}

/** 矩形需不需要按这里的算法生成轮廓（四个角一样的普通圆角用 Skia 自己的圆角矩形就行） */
export function rectNeedsCorners(
  node: Pick<RectNode, 'cornerRadius' | 'cornerRadii' | 'cornerStyle' | 'cornerSmoothing'>,
): boolean {
  const radii = rectCornerRadii(node);
  const uniform = radii.every((r) => r === radii[0]);
  const plain = (node.cornerStyle ?? 'round') === 'round' && !node.cornerSmoothing;
  return !uniform || (!plain && radii.some((r) => r > 0));
}

/** 矩形的轮廓：四个角各按自己的半径 */
export function rectOutline(w: number, h: number, radii: readonly number[], options: CornerOptions = {}): Subpath {
  return roundPolygon(
    [
      { x: 0, y: 0, radius: radii[0] ?? 0 },
      { x: w, y: 0, radius: radii[1] ?? 0 },
      { x: w, y: h, radius: radii[2] ?? 0 },
      { x: 0, y: h, radius: radii[3] ?? 0 },
    ],
    true,
    options,
  );
}

const sub = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y });
const add = (a: Point, b: Point, k = 1): Point => ({ x: a.x + b.x * k, y: a.y + b.y * k });
const length = (a: Point): number => Math.hypot(a.x, a.y);
const unit = (a: Point): Point => {
  const l = length(a);
  return l > 1e-12 ? { x: a.x / l, y: a.y / l } : { x: 0, y: 0 };
};
const dot = (a: Point, b: Point): number => a.x * b.x + a.y * b.y;

function anchor(p: Point, inHandle: Point = p, outHandle: Point = p): Anchor {
  return { x: p.x, y: p.y, inX: inHandle.x, inY: inHandle.y, outX: outHandle.x, outY: outHandle.y };
}

/**
 * 平滑的圆角（Figma 公开的"连续圆角"做法，原文按 90° 的角写，这里推广到任意夹角）：
 * 圆角在两条边上各多占 smoothing 倍的切线长度；中间真正的圆弧只扫过 φ·(1 - smoothing)（φ = π - θ 是整个转角），
 * 两头各用一段三次曲线从边上过渡到圆弧，过渡段各转 φ·smoothing / 2。过渡段的控制点按原文的 a、b、c、d 算：
 * c = R·tan(τ/2)·cos τ、d = c·tan τ（τ 是过渡段转过的角，d 正好是圆弧端点离边的距离），
 * 3b + c 等于过渡段沿边方向的长度，a = 2b。所以 90° 的角和 Figma 画出来的一样，别的角度是同一个思路。
 * p 是顶点，u、v 是两条边的方向（从顶点出发），tangent 是普通圆角的切线长度（R / tan(θ/2)），radius 是 R
 */
function smoothCorner(
  p: Point,
  u: Point,
  v: Point,
  sweep: number,
  radius: number,
  tangent: number,
  smoothing: number,
): Anchor[] {
  const tau = (sweep * smoothing) / 2;
  const arcSweep = sweep * (1 - smoothing);
  // 边上的起点：离顶点 (1 + s)·tangent
  const startIn = add(p, u, tangent * (1 + smoothing));
  const startOut = add(p, v, tangent * (1 + smoothing));
  // 圆心在角平分线上，离顶点 R / sin(θ/2)
  const bisector = unit(add(u, v));
  const theta = Math.PI - sweep;
  const center = add(p, bisector, radius / Math.sin(theta / 2));
  // 圆弧的两个端点：从原来的切点（离顶点 tangent）沿圆转过 τ
  const tIn = add(p, u, tangent);
  const tOut = add(p, v, tangent);
  const rotateToward = (t: Point, toward: Point): Point => {
    // 从 center → t 的方向朝 toward 那一侧转 τ
    const r0 = unit(sub(t, center));
    const side = unit(sub(toward, t));
    const cos = Math.cos(tau);
    const sin = Math.sin(tau);
    // 沿圆的切线方向（朝顶点那边）
    const tangentDir = unit(sub(side, { x: r0.x * dot(side, r0), y: r0.y * dot(side, r0) }));
    return add(center, { x: r0.x * cos + tangentDir.x * sin, y: r0.y * cos + tangentDir.y * sin }, radius);
  };
  const e1 = rotateToward(tIn, p);
  const e2 = rotateToward(tOut, p);
  const c = radius * Math.tan(tau / 2) * Math.cos(tau);
  // 过渡段沿边方向的长度：起点到圆弧端点在边方向上的投影
  const alongIn = dot(sub(e1, startIn), { x: -u.x, y: -u.y });
  const alongOut = dot(sub(e2, startOut), { x: -v.x, y: -v.y });
  const bIn = Math.max(0, (alongIn - c) / 3);
  const bOut = Math.max(0, (alongOut - c) / 3);
  // 圆弧端点处的切线方向：沿圆往前（从 e1 到 e2）
  const arcK = (4 / 3) * Math.tan(arcSweep / 4) * radius;
  const tangentAt = (e: Point, sign: number): Point => {
    const r0 = unit(sub(e, center));
    return { x: -r0.y * sign, y: r0.x * sign };
  };
  // 定方向：e1 处的切线要大致朝 e2
  let d1 = tangentAt(e1, 1);
  if (dot(d1, sub(e2, e1)) < 0) d1 = { x: -d1.x, y: -d1.y };
  let d2 = tangentAt(e2, 1);
  if (dot(d2, sub(e2, e1)) < 0) d2 = { x: -d2.x, y: -d2.y };
  return [
    anchor(startIn, startIn, add(startIn, u, -2 * bIn)),
    anchor(e1, add(startIn, u, -3 * bIn), add(e1, d1, arcK)),
    anchor(e2, add(e2, d2, -arcK), add(startOut, v, -3 * bOut)),
    anchor(startOut, add(startOut, v, -2 * bOut), startOut),
  ];
}

/**
 * 把一条折线（每个顶点带一个半径）换成贝塞尔锚点。
 * 每个角先按半径算出要占用两条边上多长（切点到顶点的距离）；相邻两个角加起来超过边长时按比例缩小，
 * 半径太大时就这样自动收小。开放的折线两头不圆
 */
export function roundPolygon(points: readonly Corner[], closed: boolean, options: CornerOptions = {}): Subpath {
  const n = points.length;
  const style = options.style ?? 'round';
  const smoothing = Math.max(0, Math.min(1, options.smoothing ?? 0));
  if (n < 2) return { closed, anchors: points.map((p) => anchor(p)) };

  const prev = (i: number): number => (i - 1 + n) % n;
  const next = (i: number): number => (i + 1) % n;
  const rounds = (i: number): boolean => (closed || (i > 0 && i < n - 1)) && points[i]!.radius > 0;

  // 每个角：两条边的方向、夹角、想占用的长度
  const info = points.map((p, i) => {
    if (!rounds(i)) return null;
    const u = unit(sub(points[prev(i)]!, p));
    const v = unit(sub(points[next(i)]!, p));
    const cos = Math.max(-1, Math.min(1, dot(u, v)));
    const angle = Math.acos(cos);
    // 几乎是直线（或者折回去）的角没法圆
    if (angle < 1e-3 || Math.PI - angle < 1e-3) return null;
    const half = angle / 2;
    // 圆角：切点到顶点的距离 = r / tan(θ/2)；反向圆角、倒角按半径直接量
    const tangent = style === 'round' ? p.radius / Math.tan(half) : p.radius;
    return { u, v, angle, half, want: tangent * (1 + smoothing) };
  });

  // 一条边两头的角加起来不能超过边长
  const scale = info.map(() => 1);
  const segments = closed ? n : n - 1;
  for (let s = 0; s < segments; s++) {
    const a = s;
    const b = next(s);
    const lengthAB = length(sub(points[b]!, points[a]!));
    const need = (info[a]?.want ?? 0) + (info[b]?.want ?? 0);
    if (need > lengthAB && need > 0) {
      const k = lengthAB / need;
      scale[a] = Math.min(scale[a]!, k);
      scale[b] = Math.min(scale[b]!, k);
    }
  }

  const anchors: Anchor[] = [];
  points.forEach((p, i) => {
    const corner = info[i];
    if (!corner) {
      anchors.push(anchor(p));
      return;
    }
    const { u, v, angle, half } = corner;
    const used = corner.want * scale[i]!;
    const t1 = add(p, u, used);
    const t2 = add(p, v, used);
    if (style === 'chamfer') {
      anchors.push(anchor(t1), anchor(t2));
      return;
    }
    if (style === 'inverted') {
      // 以顶点为圆心的圆弧，往里凹（平滑度不起作用）
      const sweep = angle;
      const k = (4 / 3) * Math.tan(sweep / 4) * used;
      const d1 = unit(sub(v, { x: u.x * dot(u, v), y: u.y * dot(u, v) }));
      const d2 = unit(sub(u, { x: v.x * dot(u, v), y: v.y * dot(u, v) }));
      anchors.push(anchor(t1, t1, add(t1, d1, k)), anchor(t2, add(t2, d2, k), t2));
      return;
    }
    // 圆角：圆弧扫过 π - θ，三次曲线的控制柄长度 (4/3)·tan(φ/4)·r
    const radius = (used / (1 + smoothing)) * Math.tan(half);
    const sweep = Math.PI - angle;
    if (smoothing <= 0) {
      const k = (4 / 3) * Math.tan(sweep / 4) * radius;
      anchors.push(anchor(t1, t1, add(t1, u, -k)), anchor(t2, add(t2, v, -k), t2));
      return;
    }
    anchors.push(...smoothCorner(p, u, v, sweep, radius, used / (1 + smoothing), smoothing));
  });
  return { closed, anchors };
}

/** 锚点是不是尖角：两根控制柄都和锚点重合 */
function isSharp(a: Anchor): boolean {
  return a.inX === a.x && a.inY === a.y && a.outX === a.x && a.outY === a.y;
}

/** 一段三次曲线：起点、两个控制点、终点 */
interface Cubic {
  p0: Point;
  p1: Point;
  p2: Point;
  p3: Point;
}

/** 子路径里第 i 段（第 i 个锚点到下一个）的曲线 */
function segmentOf(sub: Subpath, i: number): Cubic {
  const n = sub.anchors.length;
  const a = sub.anchors[i]!;
  const b = sub.anchors[(i + 1) % n]!;
  return { p0: { x: a.x, y: a.y }, p1: { x: a.outX, y: a.outY }, p2: { x: b.inX, y: b.inY }, p3: { x: b.x, y: b.y } };
}

/** 这一段是不是直线（两个控制点都和端点重合） */
function isStraight(c: Cubic): boolean {
  return c.p1.x === c.p0.x && c.p1.y === c.p0.y && c.p2.x === c.p3.x && c.p2.y === c.p3.y;
}

/**
 * 一个角两边的方向（从顶点出发、单位向量）：u 沿进来的那段往回，v 沿出去的那段往前。
 * 曲线取顶点处的切线（控制柄的方向，控制柄和顶点重合时取下一个控制点，再不行取另一头）
 */
export function cornerTangents(sub: Subpath, index: number): { u: Point; v: Point } | null {
  const n = sub.anchors.length;
  if (n < 3 && sub.closed) return null;
  if (n < 3 || (!sub.closed && (index === 0 || index === n - 1))) return null;
  const into = segmentOf(sub, (index - 1 + n) % n);
  const out = segmentOf(sub, index);
  const v0 = into.p3;
  const pick = (...candidates: Point[]): Point | null => {
    for (const c of candidates) if (length(sub_(c, v0)) > 1e-9) return unit(sub_(c, v0));
    return null;
  };
  const u = pick(into.p2, into.p1, into.p0);
  const v = pick(out.p1, out.p2, out.p3);
  return u && v ? { u, v } : null;
}

const sub_ = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y });

/**
 * 一个锚点能不能加圆角：开放路径的两头不行；两边的方向不能是一条直线（平滑的锚点）也不能折回去。
 * 两边是直线、是曲线都可以（曲线的按弧长找切点，见 roundSubpaths）
 */
export function canRoundAnchor(sub: Subpath, index: number): boolean {
  const t = cornerTangents(sub, index);
  if (!t) return false;
  const angle = Math.acos(Math.max(-1, Math.min(1, dot(t.u, t.v))));
  return angle > 0.01 && Math.PI - angle > 0.01;
}

/** 路径里有没有带圆角的锚点 */
export function hasRoundedAnchors(subpaths: readonly Subpath[]): boolean {
  return subpaths.some((s) => s.anchors.some((a) => (a.radius ?? 0) > 0));
}

/**
 * 路径的锚点圆角。全是直线的子路径整个交给 roundPolygon（样式、平滑度都支持）。
 * 有曲线的子路径：两边都是直线的角照旧交给 roundPolygon 单独圆（切点长度受两边线段长度的一半限制）；
 * 一边或两边是曲线的角，在两边的曲线上按弧长量出切点（离顶点 r / tan(θ/2)，θ 是顶点处两条切线的夹角），
 * 在切点把曲线拆开（de Casteljau），中间换成一段圆弧（倒角是直线），所以相邻锚点的控制柄也跟着变。
 * 曲线上的角不支持反向圆角和平滑度（当成普通圆角）；切点离顶点不超过那一段弧长的一半
 */
export function roundSubpaths(subpaths: readonly Subpath[], options: CornerOptions = {}): Subpath[] {
  return subpaths.map((s) => {
    if (!s.anchors.some((a) => (a.radius ?? 0) > 0)) return s;
    // 全是直线的：整个交给 roundPolygon（最常见：多边形、星形、拼合出来的折线）
    const allStraight = s.anchors.every((_, i) => isSharp(s.anchors[i]!));
    if (allStraight) {
      return roundPolygon(
        s.anchors.map((a, i) => ({ x: a.x, y: a.y, radius: canRoundAnchor(s, i) ? (a.radius ?? 0) : 0 })),
        s.closed,
        options,
      );
    }
    return roundMixed(s, options);
  });
}

function cubicAt(c: Cubic, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * u * c.p0.x + 3 * u * u * t * c.p1.x + 3 * u * t * t * c.p2.x + t * t * t * c.p3.x,
    y: u * u * u * c.p0.y + 3 * u * u * t * c.p1.y + 3 * u * t * t * c.p2.y + t * t * t * c.p3.y,
  };
}

/** 曲线在 t 处的方向（单位向量）；退化时用两头的连线 */
function cubicDirection(c: Cubic, t: number): Point {
  const u = 1 - t;
  const d = {
    x: 3 * u * u * (c.p1.x - c.p0.x) + 6 * u * t * (c.p2.x - c.p1.x) + 3 * t * t * (c.p3.x - c.p2.x),
    y: 3 * u * u * (c.p1.y - c.p0.y) + 6 * u * t * (c.p2.y - c.p1.y) + 3 * t * t * (c.p3.y - c.p2.y),
  };
  return length(d) > 1e-9 ? unit(d) : unit(sub_(c.p3, c.p0));
}

/** 64 段折线近似的弧长表：第 k 个是从 t = 0 到 t = k/64 的长度 */
const ARC_STEPS = 64;
function arcTable(c: Cubic): number[] {
  const out = [0];
  let previous = c.p0;
  for (let k = 1; k <= ARC_STEPS; k++) {
    const p = cubicAt(c, k / ARC_STEPS);
    out.push(out[k - 1]! + length(sub_(p, previous)));
    previous = p;
  }
  return out;
}

/** 弧长表里从起点量 distance 的地方的参数 */
function paramAt(table: readonly number[], distance: number): number {
  const total = table[ARC_STEPS]!;
  if (distance <= 0) return 0;
  if (distance >= total) return 1;
  let k = 1;
  while (table[k]! < distance) k++;
  const a = table[k - 1]!;
  const b = table[k]!;
  return (k - 1 + (b > a ? (distance - a) / (b - a) : 0)) / ARC_STEPS;
}

const lerp = (a: Point, b: Point, t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** 曲线在 [a, b] 这一截（0 ≤ a ≤ b ≤ 1）的控制点 */
function subCubic(c: Cubic, a: number, b: number): Cubic {
  const split = (q: Cubic, t: number): [Cubic, Cubic] => {
    const q01 = lerp(q.p0, q.p1, t);
    const q12 = lerp(q.p1, q.p2, t);
    const q23 = lerp(q.p2, q.p3, t);
    const r0 = lerp(q01, q12, t);
    const r1 = lerp(q12, q23, t);
    const m = lerp(r0, r1, t);
    return [
      { p0: q.p0, p1: q01, p2: r0, p3: m },
      { p0: m, p1: r1, p2: q23, p3: q.p3 },
    ];
  };
  let piece = b < 1 ? split(c, b)[0] : c;
  if (a > 0 && b > 0) piece = split(piece, a / b)[1];
  return piece;
}

/** 曲线上的角圆出来的样子：两个切点的参数（进来那段上、出去那段上）和中间那段圆弧的两个锚点 */
interface CurvedCorner {
  tIn: number;
  tOut: number;
  first: Anchor;
  second: Anchor;
}

function roundMixed(s: Subpath, options: CornerOptions): Subpath {
  const n = s.anchors.length;
  const style = options.style ?? 'round';
  const segments = s.closed ? n : n - 1;
  const cubics = Array.from({ length: segments }, (_, i) => segmentOf(s, i));
  const tables = cubics.map(arcTable);
  const straightCorner = new Map<number, Anchor[]>();
  const curved = new Map<number, CurvedCorner>();

  s.anchors.forEach((a, i) => {
    const radius = a.radius ?? 0;
    if (radius <= 0 || !canRoundAnchor(s, i)) return;
    const inSeg = (i - 1 + n) % n;
    const outSeg = i;
    const before = cubics[inSeg]!;
    const after = cubics[outSeg]!;
    if (isStraight(before) && isStraight(after)) {
      // 两边都是直线：照旧交给 roundPolygon（样式、平滑度都支持）
      const half = (p: Point): Point => ({ x: (p.x + a.x) / 2, y: (p.y + a.y) / 2 });
      const piece = roundPolygon(
        [
          { ...half(before.p0), radius: 0 },
          { x: a.x, y: a.y, radius },
          { ...half(after.p3), radius: 0 },
        ],
        false,
        options,
      );
      straightCorner.set(i, piece.anchors.slice(1, -1));
      return;
    }
    const { u, v } = cornerTangents(s, i)!;
    const angle = Math.acos(Math.max(-1, Math.min(1, dot(u, v))));
    const half = angle / 2;
    const want = style === 'chamfer' ? radius : radius / Math.tan(half);
    // 切点离顶点不超过两边弧长的一半（相邻的角各占一半）
    const lenIn = tables[inSeg]![ARC_STEPS]!;
    const lenOut = tables[outSeg]![ARC_STEPS]!;
    const used = Math.min(want, lenIn / 2, lenOut / 2);
    if (!(used > 1e-6)) return;
    const tIn = paramAt(tables[inSeg]!, lenIn - used);
    const tOut = paramAt(tables[outSeg]!, used);
    const q1 = cubicAt(before, tIn);
    const q2 = cubicAt(after, tOut);
    if (style === 'chamfer') {
      curved.set(i, { tIn, tOut, first: anchor(q1), second: anchor(q2) });
      return;
    }
    // 圆弧：两头沿曲线在切点处的方向，转过的角度 φ，控制柄 (4/3)·tan(φ/4)·R，R 按弦长和 φ 算
    const d1 = cubicDirection(before, tIn);
    const d2 = cubicDirection(after, tOut);
    const turn = Math.acos(Math.max(-1, Math.min(1, dot(d1, d2))));
    const chord = length(sub_(q2, q1));
    const r = turn > 1e-6 ? chord / (2 * Math.sin(turn / 2)) : 0;
    const k = (4 / 3) * Math.tan(turn / 4) * r;
    curved.set(i, {
      tIn,
      tOut,
      first: anchor(q1, q1, add(q1, d1, k)),
      second: anchor(q2, add(q2, d2, -k), q2),
    });
  });

  // 每一段实际剩下的那一截：起点那头的角在曲线上时从它的切点开始，终点那头同理
  const pieceOf = (seg: number): Cubic => {
    const start = curved.get(seg)?.tOut ?? 0;
    const end = curved.get((seg + 1) % n)?.tIn ?? 1;
    return start === 0 && end === 1 ? cubics[seg]! : subCubic(cubics[seg]!, start, end);
  };
  const out: Anchor[] = [];
  s.anchors.forEach((a, i) => {
    const inSeg = s.closed || i > 0 ? (i - 1 + n) % n : -1;
    const outSeg = s.closed || i < n - 1 ? i : -1;
    const straight = straightCorner.get(i);
    if (straight) {
      out.push(...straight);
      return;
    }
    const corner = curved.get(i);
    if (corner) {
      const into = inSeg >= 0 ? pieceOf(inSeg) : null;
      const from = outSeg >= 0 ? pieceOf(outSeg) : null;
      out.push({ ...corner.first, inX: into?.p2.x ?? corner.first.x, inY: into?.p2.y ?? corner.first.y });
      out.push({ ...corner.second, outX: from?.p1.x ?? corner.second.x, outY: from?.p1.y ?? corner.second.y });
      return;
    }
    const { radius: _r, ...plain } = a;
    const into = inSeg >= 0 ? pieceOf(inSeg) : null;
    const from = outSeg >= 0 ? pieceOf(outSeg) : null;
    out.push({
      ...plain,
      ...(into ? { inX: into.p2.x, inY: into.p2.y } : {}),
      ...(from ? { outX: from.p1.x, outY: from.p1.y } : {}),
    });
  });
  return { closed: s.closed, anchors: out };
}

/** 矩形一个角最大能有多大的半径（再大就被收小了），给画布上的控件和属性面板用 */
export function maxRectRadius(w: number, h: number): number {
  return Math.max(0, Math.min(w, h) / 2);
}
