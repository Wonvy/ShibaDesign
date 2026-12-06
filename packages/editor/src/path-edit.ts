import { multiply, translation, type Anchor, type Matrix, type PathNode, type Point, type Subpath } from '@shiba/core';
import { buildPath } from '@shiba/renderer';
import type { Editor } from './editor';

/**
 * 改钢笔路径的锚点：挪锚点和控制柄、在线段上加锚点、删锚点、尖角和平滑互相切换。
 * 坐标都是路径节点的本地坐标。改完用 normalizePath 把节点的外框重新对齐到路径的实际范围
 */

/** 锚点的键："子路径:锚点" */
export function anchorKey(sub: number, index: number): string {
  return `${sub}:${index}`;
}

export function parseKey(key: string): [number, number] {
  const [s, i] = key.split(':').map(Number);
  return [s ?? 0, i ?? 0];
}

/** 按住 Shift：从 from 到 to 的方向锁定在 45° 的倍数上，长度取在这个方向上的投影 */
export function constrain45(from: Point, to: Point): Point {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
  const length = dx * Math.cos(angle) + dy * Math.sin(angle);
  return { x: from.x + Math.cos(angle) * length, y: from.y + Math.sin(angle) * length };
}

/** 单侧控制柄是否非零（拉出来了） */
export function hasHandle(a: Anchor, which: 'in' | 'out'): boolean {
  const dx = (which === 'in' ? a.inX : a.outX) - a.x;
  const dy = (which === 'in' ? a.inY : a.outY) - a.y;
  return Math.hypot(dx, dy) > 1e-6;
}

/** 一段是不是直线（两端都没有朝向这段的控制柄） */
export function isStraightSegment(a: Anchor, b: Anchor): boolean {
  return !hasHandle(a, 'out') && !hasHandle(b, 'in');
}

/** 三次曲线上 t 处的点 */
function cubicAt(p0: Point, p1: Point, p2: Point, p3: Point, t: number): Point {
  const u = 1 - t;
  return {
    x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
    y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
  };
}

const lerp = (a: Point, b: Point, t: number): Point => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

/** 一条子路径有几段线段（闭合的最后一个锚点连回第一个） */
function segmentCount(sub: Subpath): number {
  return sub.closed ? sub.anchors.length : sub.anchors.length - 1;
}

/** 离这一点最近的线段，在 tolerance 以内时返回它和曲线参数 t */
export function segmentAt(
  subpaths: readonly Subpath[],
  point: Point,
  tolerance: number,
): { sub: number; index: number; t: number } | null {
  let best: { sub: number; index: number; t: number; distance: number } | null = null;
  subpaths.forEach((sub, s) => {
    const n = sub.anchors.length;
    for (let i = 0; i < segmentCount(sub); i++) {
      const a = sub.anchors[i]!;
      const b = sub.anchors[(i + 1) % n]!;
      const steps = 40;
      for (let k = 1; k < steps; k++) {
        const t = k / steps;
        const p = cubicAt(a, { x: a.outX, y: a.outY }, { x: b.inX, y: b.inY }, b, t);
        const distance = Math.hypot(p.x - point.x, p.y - point.y);
        if (distance <= tolerance && (!best || distance < best.distance)) best = { sub: s, index: i, t, distance };
      }
    }
  });
  if (!best) return null;
  const { sub, index, t } = best;
  return { sub, index, t };
}

/** 在第 index 段的 t 处加一个锚点（de Casteljau 把曲线拆成两段，形状不变） */
export function splitSegment(subpaths: readonly Subpath[], sub: number, index: number, t: number): Subpath[] {
  return subpaths.map((s, si) => {
    if (si !== sub) return s;
    const n = s.anchors.length;
    const a = s.anchors[index]!;
    const b = s.anchors[(index + 1) % n]!;
    const p0 = { x: a.x, y: a.y };
    const p1 = { x: a.outX, y: a.outY };
    const p2 = { x: b.inX, y: b.inY };
    const p3 = { x: b.x, y: b.y };
    const q0 = lerp(p0, p1, t);
    const q1 = lerp(p1, p2, t);
    const q2 = lerp(p2, p3, t);
    const r0 = lerp(q0, q1, t);
    const r1 = lerp(q1, q2, t);
    const m = lerp(r0, r1, t);
    const anchors = [...s.anchors];
    anchors[index] = { ...a, outX: q0.x, outY: q0.y };
    const bIndex = (index + 1) % n;
    anchors[bIndex] = { ...b, inX: q2.x, inY: q2.y };
    const inserted: Anchor = { x: m.x, y: m.y, inX: r0.x, inY: r0.y, outX: r1.x, outY: r1.y };
    anchors.splice(index + 1, 0, inserted);
    return { closed: s.closed, anchors };
  });
}

/** 删掉一些锚点，路径保持连着；剩不到两个锚点的子路径去掉 */
export function deleteAnchors(subpaths: readonly Subpath[], keys: ReadonlySet<string>): Subpath[] {
  return subpaths
    .map((s, si) => ({ closed: s.closed, anchors: s.anchors.filter((_, i) => !keys.has(anchorKey(si, i))) }))
    .filter((s) => s.anchors.length >= 2);
}

/** 锚点是平滑的（至少有一根控制柄） */
export function isSmooth(a: Anchor): boolean {
  return hasHandle(a, 'in') || hasHandle(a, 'out');
}

/** 两根控制柄是否都存在且共线相反（真正的平滑连续锚点） */
function hasCollinearHandles(a: Anchor): boolean {
  const v1x = a.inX - a.x;
  const v1y = a.inY - a.y;
  const v2x = a.outX - a.x;
  const v2y = a.outY - a.y;
  const l1 = Math.hypot(v1x, v1y);
  const l2 = Math.hypot(v2x, v2y);
  if (l1 <= 1e-6 || l2 <= 1e-6) return false;
  const cross = v1x * v2y - v1y * v2x;
  return Math.abs(cross) < 1e-5 * (l1 * l2 + 1) && v1x * v2x + v1y * v2y < 0;
}

/** 把单个锚点转为尖角（收回两根控制柄） */
export function setAnchorCorner(subpaths: readonly Subpath[], key: string): Subpath[] {
  const [sub, index] = parseKey(key);
  return subpaths.map((s, si) => {
    if (si !== sub) return s;
    const a = s.anchors[index];
    if (!a) return s;
    const anchors = [...s.anchors];
    anchors[index] = { ...a, inX: a.x, inY: a.y, outX: a.x, outY: a.y };
    return { closed: s.closed, anchors };
  });
}

/** 收回单根控制柄（另一根保持不动，Illustrator 锚点工具单击控制柄端点的做法） */
export function retractHandle(subpaths: readonly Subpath[], key: string, which: 'in' | 'out'): Subpath[] {
  const [sub, index] = parseKey(key);
  return subpaths.map((s, si) => {
    if (si !== sub) return s;
    const a = s.anchors[index];
    if (!a) return s;
    const anchors = [...s.anchors];
    anchors[index] = which === 'in' ? { ...a, inX: a.x, inY: a.y } : { ...a, outX: a.x, outY: a.y };
    return { closed: s.closed, anchors };
  });
}

/**
 * 从锚点拉出一对对称控制柄（Illustrator 锚点工具拖锚点的做法）：
 * out 指向 outTo，in 在反方向对称；breakIn 为真时只拉 out、保留原 in 不动
 */
export function pullHandles(
  subpaths: readonly Subpath[],
  key: string,
  outTo: Point,
  options: { breakIn?: boolean } = {},
): Subpath[] {
  const [sub, index] = parseKey(key);
  return subpaths.map((s, si) => {
    if (si !== sub) return s;
    const a = s.anchors[index];
    if (!a) return s;
    const { radius: _r, ...plain } = a;
    const anchors = [...s.anchors];
    anchors[index] = options.breakIn
      ? { ...plain, outX: outTo.x, outY: outTo.y }
      : {
          ...plain,
          outX: outTo.x,
          outY: outTo.y,
          inX: 2 * a.x - outTo.x,
          inY: 2 * a.y - outTo.y,
        };
    return { closed: s.closed, anchors };
  });
}

/**
 * 尖角和平滑互相切换：平滑的去掉两根控制柄；尖角的按前后两个锚点的方向拉出一对对称的控制柄，
 * 长度是到前后锚点距离的三分之一
 */
export function toggleSmooth(subpaths: readonly Subpath[], key: string): Subpath[] {
  const [sub, index] = parseKey(key);
  return subpaths.map((s, si) => {
    if (si !== sub) return s;
    const n = s.anchors.length;
    const a = s.anchors[index]!;
    const anchors = [...s.anchors];
    if (isSmooth(a)) {
      anchors[index] = { ...a, inX: a.x, inY: a.y, outX: a.x, outY: a.y };
    } else {
      const before = s.anchors[(index - 1 + n) % n]!;
      const after = s.anchors[(index + 1) % n]!;
      const hasBefore = s.closed || index > 0;
      const hasAfter = s.closed || index < n - 1;
      const dx = (hasAfter ? after.x : a.x) - (hasBefore ? before.x : a.x);
      const dy = (hasAfter ? after.y : a.y) - (hasBefore ? before.y : a.y);
      const length = Math.hypot(dx, dy) || 1;
      const ux = dx / length;
      const uy = dy / length;
      const inLength = hasBefore ? Math.hypot(a.x - before.x, a.y - before.y) / 3 : 0;
      const outLength = hasAfter ? Math.hypot(after.x - a.x, after.y - a.y) / 3 : 0;
      const { radius: _r, ...plain } = a;
      anchors[index] = {
        ...plain,
        inX: a.x - ux * inLength,
        inY: a.y - uy * inLength,
        outX: a.x + ux * outLength,
        outY: a.y + uy * outLength,
      };
    }
    return { closed: s.closed, anchors };
  });
}

/** 把一些锚点都变成尖角（smooth 为 false）或都变成平滑；已经是的不动 */
export function setSmooth(subpaths: readonly Subpath[], keys: ReadonlySet<string>, smooth: boolean): Subpath[] {
  let out: readonly Subpath[] = subpaths;
  for (const key of keys) {
    const [s, i] = parseKey(key);
    const a = out[s]?.anchors[i];
    if (a && isSmooth(a) !== smooth) out = toggleSmooth(out, key);
  }
  return [...out];
}

/** 锚点是开放子路径的一头（第一个或最后一个） */
export function isEndpoint(subpaths: readonly Subpath[], key: string): boolean {
  const [s, i] = parseKey(key);
  const sub = subpaths[s];
  return !!sub && !sub.closed && sub.anchors.length > 0 && (i === 0 || i === sub.anchors.length - 1);
}

/** 尖角化一头：开放路径的起点没有进来的控制柄，终点没有出去的控制柄 */
const noIn = (a: Anchor): Anchor => ({ ...a, inX: a.x, inY: a.y });
const noOut = (a: Anchor): Anchor => ({ ...a, outX: a.x, outY: a.y });

/** 能不能在这个锚点断开：闭合子路径的任何锚点，开放子路径中间的锚点 */
export function canBreakAt(subpaths: readonly Subpath[], key: string): boolean {
  const [s, i] = parseKey(key);
  const sub = subpaths[s];
  if (!sub || i < 0 || i >= sub.anchors.length) return false;
  return sub.closed ? sub.anchors.length >= 2 : i > 0 && i < sub.anchors.length - 1;
}

/**
 * 在锚点处断开（Illustrator 的"在所选锚点处剪切路径"）：闭合的子路径变成从这个锚点开始、绕一圈回到它的开放路径；
 * 开放的子路径在这里分成两段。断开处的锚点复制一份，两头各一个，路径的样子不变。
 * 返回新的子路径和断开后两头的键（选中它们方便接着拖开）
 */
export function breakAt(subpaths: readonly Subpath[], key: string): { subpaths: Subpath[]; ends: string[] } {
  if (!canBreakAt(subpaths, key)) return { subpaths: [...subpaths], ends: [] };
  const [s, i] = parseKey(key);
  const sub = subpaths[s]!;
  const n = sub.anchors.length;
  const out = [...subpaths];
  if (sub.closed) {
    const rotated = [...sub.anchors.slice(i), ...sub.anchors.slice(0, i)];
    const start = rotated[0]!;
    out[s] = { closed: false, anchors: [noIn(start), ...rotated.slice(1), noOut(start)] };
    return { subpaths: out, ends: [anchorKey(s, 0), anchorKey(s, n)] };
  }
  const at = sub.anchors[i]!;
  out.splice(
    s,
    1,
    { closed: false, anchors: [...sub.anchors.slice(0, i), noOut(at)] },
    { closed: false, anchors: [noIn(at), ...sub.anchors.slice(i + 1)] },
  );
  return { subpaths: out, ends: [anchorKey(s, i), anchorKey(s + 1, 0)] };
}

/** 把一条子路径倒过来：锚点倒序，进出的控制柄对调 */
export function reverseSubpath(sub: Subpath): Subpath {
  return {
    closed: sub.closed,
    anchors: [...sub.anchors].reverse().map((a) => ({ ...a, inX: a.outX, inY: a.outY, outX: a.inX, outY: a.inY })),
  };
}

/** 两个锚点能不能连起来：都是开放子路径的一头，而且不是同一个锚点 */
export function canJoin(subpaths: readonly Subpath[], a: string, b: string): boolean {
  if (a === b || !isEndpoint(subpaths, a) || !isEndpoint(subpaths, b)) return false;
  const [sa] = parseKey(a);
  const [sb] = parseKey(b);
  // 同一条子路径的两头：至少要有两个锚点（只有一个锚点时两头是同一个）
  return sa !== sb || subpaths[sa]!.anchors.length >= 2;
}

/**
 * 连接两个端点（Illustrator 的"连接"）：同一条子路径的两头就闭合它；两条子路径就接成一条，中间用直线连起来。
 * 两个端点在同一个位置时合成一个锚点（保留两边的控制柄）
 */
export function joinEndpoints(subpaths: readonly Subpath[], a: string, b: string): Subpath[] {
  if (!canJoin(subpaths, a, b)) return [...subpaths];
  const [sa, ia] = parseKey(a);
  const [sb, ib] = parseKey(b);
  const same = (p: Anchor, q: Anchor): boolean => Math.hypot(p.x - q.x, p.y - q.y) < 1e-6;
  if (sa === sb) {
    const sub = subpaths[sa]!;
    const anchors = [...sub.anchors];
    const first = anchors[0]!;
    const last = anchors[anchors.length - 1]!;
    // 首尾重合：合成一个锚点，首点接过尾点进来的控制柄
    if (anchors.length > 2 && same(first, last)) {
      anchors.pop();
      anchors[0] = { ...first, inX: last.inX, inY: last.inY };
    }
    const out = [...subpaths];
    out[sa] = { closed: true, anchors };
    return out;
  }
  // 让 a 成为第一条的终点、b 成为第二条的起点，再接起来
  let first = subpaths[sa]!;
  let second = subpaths[sb]!;
  if (ia === 0 && first.anchors.length > 1) first = reverseSubpath(first);
  if (ib !== 0) second = reverseSubpath(second);
  const left = [...first.anchors];
  const right = [...second.anchors];
  const end = left[left.length - 1]!;
  const start = right[0]!;
  if (same(end, start)) {
    left[left.length - 1] = { ...end, outX: start.outX, outY: start.outY };
    right.shift();
  }
  const merged: Subpath = { closed: false, anchors: [...left, ...right] };
  return subpaths.flatMap((sub, k) => (k === sa ? [merged] : k === sb ? [] : [sub]));
}

/** 闭合这些锚点所在的开放子路径；keys 为空时闭合全部开放的子路径。返回是否有改动和新的子路径 */
export function closeSubpaths(subpaths: readonly Subpath[], keys: ReadonlySet<string>): Subpath[] {
  const which = new Set([...keys].map((key) => parseKey(key)[0]));
  return subpaths.map((sub, s) =>
    !sub.closed && sub.anchors.length >= 2 && (keys.size === 0 || which.has(s)) ? { ...sub, closed: true } : sub,
  );
}

/** 挪一些锚点（连同它们的控制柄） */
export function moveAnchors(
  subpaths: readonly Subpath[],
  keys: ReadonlySet<string>,
  dx: number,
  dy: number,
): Subpath[] {
  return subpaths.map((s, si) => ({
    closed: s.closed,
    anchors: s.anchors.map((a, i) =>
      keys.has(anchorKey(si, i))
        ? { ...a, x: a.x + dx, y: a.y + dy, inX: a.inX + dx, inY: a.inY + dy, outX: a.outX + dx, outY: a.outY + dy }
        : a,
    ),
  }));
}

/**
 * 拖一根控制柄。另一根原来存在且和它在一条直线上（平滑锚点）时跟着反向转，长度不变；
 * 原本没有另一根控制柄（半曲线角点）时不凭空长出来；按着 Alt（breakSymmetry）只动这一根
 */
export function moveHandle(
  subpaths: readonly Subpath[],
  key: string,
  which: 'in' | 'out',
  to: Point,
  breakSymmetry: boolean,
): Subpath[] {
  const [sub, index] = parseKey(key);
  return subpaths.map((s, si) => {
    if (si !== sub) return s;
    const a = s.anchors[index]!;
    const other = which === 'in' ? { x: a.outX, y: a.outY } : { x: a.inX, y: a.inY };
    const collinear = hasCollinearHandles(a);
    let next: Anchor = which === 'in' ? { ...a, inX: to.x, inY: to.y } : { ...a, outX: to.x, outY: to.y };
    if (!breakSymmetry && collinear) {
      const dx = to.x - a.x;
      const dy = to.y - a.y;
      const length = Math.hypot(dx, dy);
      const keep = Math.hypot(other.x - a.x, other.y - a.y);
      if (length > 1e-6) {
        const mirror = { x: a.x - (dx / length) * keep, y: a.y - (dy / length) * keep };
        next = which === 'in' ? { ...next, outX: mirror.x, outY: mirror.y } : { ...next, inX: mirror.x, inY: mirror.y };
      }
    }
    const anchors = [...s.anchors];
    anchors[index] = next;
    return { closed: s.closed, anchors };
  });
}

/**
 * 拖动一条路径线段直接拉弯 / 重塑（Illustrator 的 Path Segment Reshape）：
 * - 默认按曲线在 t 处的基函数比例分配位移给两端控制柄（a.out 和 b.in），让曲线在 t 处紧跟鼠标；
 * - symmetric 为真（按住 Shift）时，两根控制柄垂直于两端连线且等长，拉出对称圆弧；
 * - keepSmooth 为真（直接选择工具拖曲线段）时，原本平滑的端点另一侧控制柄跟着反向旋转保持平滑，
 *   锚点工具和钢笔按住 Alt 拖线段传 false，只弯这一段不动邻段
 */
export function reshapeSegment(
  subpaths: readonly Subpath[],
  sub: number,
  index: number,
  t: number,
  delta: Point,
  options: { symmetric?: boolean; mouse?: Point; keepSmooth?: boolean } = {},
): Subpath[] {
  return subpaths.map((s, si) => {
    if (si !== sub) return s;
    const n = s.anchors.length;
    if (n < 2) return s;
    const a = s.anchors[index]!;
    const bIndex = (index + 1) % n;
    const b = s.anchors[bIndex]!;

    let nextOut: Point;
    let nextIn: Point;
    if (options.symmetric && options.mouse) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy);
      if (len > 1e-6) {
        const nx = -dy / len;
        const ny = dx / len;
        const midX = (a.x + b.x) / 2;
        const midY = (a.y + b.y) / 2;
        const h = (options.mouse.x - midX) * nx + (options.mouse.y - midY) * ny;
        const scale = (4 / 3) * h;
        nextOut = { x: a.x + nx * scale, y: a.y + ny * scale };
        nextIn = { x: b.x + nx * scale, y: b.y + ny * scale };
      } else {
        nextOut = { x: a.outX, y: a.outY };
        nextIn = { x: b.inX, y: b.inY };
      }
    } else {
      const tc = Math.min(0.85, Math.max(0.15, t));
      const u = 1 - tc;
      const c1 = 3 * u * u * tc;
      const c2 = 3 * u * tc * tc;
      const denom = c1 * c1 + c2 * c2;
      const d1x = (c1 / denom) * delta.x;
      const d1y = (c1 / denom) * delta.y;
      const d2x = (c2 / denom) * delta.x;
      const d2y = (c2 / denom) * delta.y;
      nextOut = { x: a.outX + d1x, y: a.outY + d1y };
      nextIn = { x: b.inX + d2x, y: b.inY + d2y };
    }

    const { radius: _ra, ...plainA } = a;
    const { radius: _rb, ...plainB } = b;
    let nextA: Anchor = { ...plainA, outX: nextOut.x, outY: nextOut.y };
    let nextB: Anchor = { ...plainB, inX: nextIn.x, inY: nextIn.y };

    if (options.keepSmooth) {
      if (hasCollinearHandles(a)) {
        const vx = nextOut.x - a.x;
        const vy = nextOut.y - a.y;
        const vl = Math.hypot(vx, vy);
        const keep = Math.hypot(a.inX - a.x, a.inY - a.y);
        if (vl > 1e-6) nextA = { ...nextA, inX: a.x - (vx / vl) * keep, inY: a.y - (vy / vl) * keep };
      }
      if (hasCollinearHandles(b)) {
        const vx = nextIn.x - b.x;
        const vy = nextIn.y - b.y;
        const vl = Math.hypot(vx, vy);
        const keep = Math.hypot(b.outX - b.x, b.outY - b.y);
        if (vl > 1e-6) nextB = { ...nextB, outX: b.x - (vx / vl) * keep, outY: b.y - (vy / vl) * keep };
      }
    }

    const anchors = [...s.anchors];
    anchors[index] = nextA;
    anchors[bIndex] = nextB;
    return { closed: s.closed, anchors };
  });
}

/**
 * 把节点的外框重新对齐到路径的实际范围：锚点平移到以外框左上角为原点，变换矩阵相应地挪一下，
 * 路径在画布上的位置不变（和钢笔画完时的做法一样）
 */
export function normalizePath(
  editor: Editor,
  node: PathNode,
  subpaths: readonly Subpath[],
): { subpaths: Subpath[]; transform: Matrix; size: readonly [number, number] } {
  const probe = buildPath(editor.ck, subpaths, node.fillRule);
  const [x0, y0, x1, y1] = probe.computeTightBounds();
  probe.delete();
  const ox = Number.isFinite(x0) ? x0! : 0;
  const oy = Number.isFinite(y0) ? y0! : 0;
  const shifted = subpaths.map((s) => ({
    closed: s.closed,
    anchors: s.anchors.map((a) => ({
      ...a,
      x: a.x - ox,
      y: a.y - oy,
      inX: a.inX - ox,
      inY: a.inY - oy,
      outX: a.outX - ox,
      outY: a.outY - oy,
    })),
  }));
  return {
    subpaths: shifted,
    transform: multiply(node.transform, translation(ox, oy)),
    size: [Math.max(0, (x1 ?? 0) - ox), Math.max(0, (y1 ?? 0) - oy)],
  };
}
