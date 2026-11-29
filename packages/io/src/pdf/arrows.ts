import {
  arrowMetrics,
  type Anchor,
  type ArrowHead,
  type Matrix,
  type PathNode,
  type Point,
  type SceneNode,
  type Subpath,
} from '@shiba/core';

/**
 * 打开 PDF 时认回箭头。导出 PDF 时箭头是分开写的两个东西（见 renderer 的 arrows.ts）：一条缩短过的描边线，
 * 紧跟着一个按描边颜色填充的箭头（两头都有时是一个路径里的两块）。读回来是两个对象，这里在它们挨着、
 * 颜色一样、箭头的位置和大小正好对得上我们自己的画法时，合成一条带箭头的线（线伸回到箭头的尖），去掉箭头对象。
 *
 * 认得的是实心的几种：三角、菱形、圆点、方块（几何形状能直接比）。开口的箭头、横杠、空心的三角和圆是按线宽描出来的轮廓，
 * 形状太碎，照旧是两个对象
 */

type Shape = { kind: 'poly'; points: Point[] } | { kind: 'circle'; center: Point; r: number };

const dot = (a: Point, b: Point): number => a.x * b.x + a.y * b.y;
const sub = (a: Point, b: Point): Point => ({ x: a.x - b.x, y: a.y - b.y });
const dist = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);
const unit = (p: Point): Point => {
  const l = Math.hypot(p.x, p.y);
  return l > 1e-9 ? { x: p.x / l, y: p.y / l } : { x: 0, y: 0 };
};

/** 只平移的变换的平移量；转过、缩放过时返回 null（自己导出的线和箭头都只平移） */
function offsetOf(m: Matrix): Point | null {
  const ok = Math.abs(m[0] - 1) < 1e-9 && Math.abs(m[3] - 1) < 1e-9 && Math.abs(m[1]) < 1e-9 && Math.abs(m[2]) < 1e-9;
  return ok ? { x: m[4], y: m[5] } : null;
}

const isCorner = (a: Anchor): boolean => a.inX === a.x && a.inY === a.y && a.outX === a.x && a.outY === a.y;

/** 箭头对象的几块形状（父节点坐标）：路径的每个闭合子路径（尖角的是多边形，四段曲线的当成圆），矩形、椭圆各一块 */
function shapesOf(node: SceneNode, at: Point): Shape[] | null {
  if (node.type === 'ellipse') {
    const [w, h] = node.size;
    if (Math.abs(w - h) > Math.max(0.05, w * 0.02)) return null;
    return [{ kind: 'circle', center: { x: at.x + w / 2, y: at.y + h / 2 }, r: (w + h) / 4 }];
  }
  if (node.type === 'rect') {
    const [w, h] = node.size;
    if ((node.cornerRadius ?? 0) > 0) return null;
    return [
      {
        kind: 'poly',
        points: [
          { x: at.x, y: at.y },
          { x: at.x + w, y: at.y },
          { x: at.x + w, y: at.y + h },
          { x: at.x, y: at.y + h },
        ],
      },
    ];
  }
  if (node.type !== 'path') return null;
  const out: Shape[] = [];
  for (const s of node.subpaths) {
    if (!s.closed) return null;
    const points = s.anchors.map((a) => ({ x: a.x + at.x, y: a.y + at.y }));
    if (s.anchors.every(isCorner)) {
      out.push({ kind: 'poly', points });
    } else if (s.anchors.length === 4) {
      const center = { x: points.reduce((n, p) => n + p.x, 0) / 4, y: points.reduce((n, p) => n + p.y, 0) / 4 };
      const radii = points.map((p) => dist(p, center));
      const r = radii.reduce((n, v) => n + v, 0) / 4;
      if (radii.some((v) => Math.abs(v - r) > Math.max(0.05, r * 0.03))) return null;
      out.push({ kind: 'circle', center, r });
    } else return null;
  }
  return out;
}

/** 线的一头：端点（父节点坐标）和朝外的方向 */
interface End {
  which: 'start' | 'end';
  point: Point;
  dir: Point;
}

function endsOf(path: Subpath, at: Point): End[] {
  const a = path.anchors;
  const n = a.length;
  const p = (anchor: Anchor): Point => ({ x: anchor.x + at.x, y: anchor.y + at.y });
  // 朝外的方向：端点的控制柄方向，没有控制柄时取相邻的锚点
  const outward = (tip: Anchor, handle: Point, before: Anchor): Point => {
    const t = p(tip);
    const h = { x: handle.x + at.x, y: handle.y + at.y };
    return dist(t, h) > 1e-6 ? unit(sub(t, h)) : unit(sub(t, p(before)));
  };
  return [
    { which: 'end', point: p(a[n - 1]!), dir: outward(a[n - 1]!, { x: a[n - 1]!.inX, y: a[n - 1]!.inY }, a[n - 2]!) },
    { which: 'start', point: p(a[0]!), dir: outward(a[0]!, { x: a[0]!.outX, y: a[0]!.outY }, a[1]!) },
  ];
}

/** 允许的误差：大小的 6%，至少 0.4 个单位（导出时坐标写到小数点后三位，读回来有舍入） */
const near = (a: number, b: number, size: number): boolean => Math.abs(a - b) <= Math.max(0.4, size * 0.06);

/** 这块形状是不是这一头的某种箭头；是的话返回样式、大小倍数和箭头的尖 */
function match(shape: Shape, end: End, width: number): { head: ArrowHead; scale: number; tip: Point } | null {
  const n = { x: -end.dir.y, y: end.dir.x };
  if (shape.kind === 'circle') {
    const scale = shape.r / arrowMetrics('circle', width).half;
    const m = arrowMetrics('circle', width, scale);
    const offset = sub(shape.center, end.point);
    if (!near(dot(offset, end.dir), m.trim, m.half) || Math.abs(dot(offset, n)) > Math.max(0.4, m.half * 0.06)) {
      return null;
    }
    return { head: 'circle', scale, tip: shape.center };
  }
  const pts = shape.points;
  const along = (p: Point): number => dot(sub(p, end.point), end.dir);
  const across = (p: Point): number => dot(sub(p, end.point), n);
  const tip = pts.reduce((best, p) => (along(p) > along(best) ? p : best), pts[0]!);
  if (Math.abs(across(tip)) > 0.6) {
    // 尖不在线的延长线上：可能是方块（没有尖，四个角对称）
    if (pts.length !== 4) return null;
    const center = { x: pts.reduce((s, p) => s + p.x, 0) / 4, y: pts.reduce((s, p) => s + p.y, 0) / 4 };
    const half = pts.reduce((s, p) => s + Math.abs(dot(sub(p, center), end.dir)), 0) / 4;
    const scale = half / arrowMetrics('square', width).half;
    const m = arrowMetrics('square', width, scale);
    const ok =
      pts.every((p) => near(Math.abs(dot(sub(p, center), end.dir)), m.half, m.half)) &&
      pts.every((p) => near(Math.abs(dot(sub(p, center), n)), m.half, m.half)) &&
      near(along(center), m.trim, m.half) &&
      Math.abs(across(center)) <= Math.max(0.4, m.half * 0.06);
    return ok ? { head: 'square', scale, tip: center } : null;
  }
  const rest = pts.filter((p) => p !== tip);
  if (pts.length === 3) {
    const length = along(tip) - (along(rest[0]!) + along(rest[1]!)) / 2;
    const scale = length / arrowMetrics('triangle', width).length;
    const m = arrowMetrics('triangle', width, scale);
    const ok =
      near(along(tip), m.trim, m.length) &&
      rest.every((p) => near(along(tip) - along(p), m.length, m.length)) &&
      near(Math.abs(across(rest[0]!) - across(rest[1]!)) / 2, m.half, m.length);
    return ok ? { head: 'triangle', scale, tip } : null;
  }
  if (pts.length === 4) {
    const back = rest.reduce((best, p) => (along(p) < along(best) ? p : best), rest[0]!);
    const sides = rest.filter((p) => p !== back);
    const length = along(tip) - along(back);
    const scale = length / arrowMetrics('diamond', width).length;
    const m = arrowMetrics('diamond', width, scale);
    const ok =
      near(along(tip), m.trim, m.length) &&
      Math.abs(across(back)) <= 0.6 &&
      sides.every((p) => near(along(tip) - along(p), m.length / 2, m.length)) &&
      near(Math.abs(across(sides[0]!) - across(sides[1]!)) / 2, m.half, m.length);
    return ok ? { head: 'diamond', scale, tip } : null;
  }
  return null;
}

/**
 * line 是一条描边的开放路径、heads 紧跟在它后面、是按它的描边颜色填充的箭头时，返回合成的带箭头的线；
 * 对不上时返回 null
 */
export function recoverArrows(line: SceneNode, heads: SceneNode): SceneNode | null {
  if (line.type !== 'path' || line.fill || !line.stroke || !(line.stroke.width > 0)) return null;
  if (line.stroke.arrowStart || line.stroke.arrowEnd) return null;
  if (line.subpaths.length !== 1 || line.subpaths[0]!.closed || line.subpaths[0]!.anchors.length < 2) return null;
  if (!('fill' in heads) || heads.fill?.type !== 'solid' || !('stroke' in heads) || heads.stroke) return null;
  if (heads.blendMode !== line.blendMode || heads.opacity !== line.opacity) return null;
  const c = heads.fill.color;
  const s = line.stroke.color;
  if (Math.abs(c.r - s.r) + Math.abs(c.g - s.g) + Math.abs(c.b - s.b) + Math.abs(c.a - s.a) > 0.02) return null;
  const lineAt = offsetOf(line.transform);
  const headsAt = offsetOf(heads.transform);
  if (!lineAt || !headsAt) return null;
  const shapes = shapesOf(heads, headsAt);
  if (!shapes || shapes.length === 0 || shapes.length > 2) return null;
  const ends = endsOf(line.subpaths[0]!, lineAt);
  const found = new Map<'start' | 'end', { head: ArrowHead; scale: number; tip: Point }>();
  for (const shape of shapes) {
    const hit = ends.map((end) => ({ end, m: match(shape, end, line.stroke!.width) })).find((x) => x.m !== null);
    if (!hit || found.has(hit.end.which)) return null;
    found.set(hit.end.which, hit.m!);
  }
  // 两头的大小倍数写在同一个字段里：不一样时对不上
  const scales = [...found.values()].map((f) => f.scale);
  if (scales.length === 2 && Math.abs(scales[0]! - scales[1]!) > 0.05) return null;
  const scale = Math.round(scales[0]! * 100) / 100;

  // 线伸回到箭头的尖：端点挪过去，控制柄跟着挪（缩短时是把曲线拆开了，伸回去用平移近似）
  const anchors = line.subpaths[0]!.anchors.map((a) => ({
    ...a,
    x: a.x + lineAt.x,
    y: a.y + lineAt.y,
    inX: a.inX + lineAt.x,
    inY: a.inY + lineAt.y,
    outX: a.outX + lineAt.x,
    outY: a.outY + lineAt.y,
  }));
  const extend = (i: number, tip: Point): void => {
    const a = anchors[i]!;
    const dx = tip.x - a.x;
    const dy = tip.y - a.y;
    anchors[i] = { ...a, x: tip.x, y: tip.y, inX: a.inX + dx, inY: a.inY + dy, outX: a.outX + dx, outY: a.outY + dy };
  };
  const end = found.get('end');
  const start = found.get('start');
  if (end) extend(anchors.length - 1, end.tip);
  if (start) extend(0, start.tip);
  // 外框按锚点和控制柄重新算，锚点换回以外框左上角为原点
  const xs = anchors.flatMap((a) => [a.x, a.inX, a.outX]);
  const ys = anchors.flatMap((a) => [a.y, a.inY, a.outY]);
  const ox = Math.min(...xs);
  const oy = Math.min(...ys);
  const local = anchors.map((a) => ({
    ...a,
    x: a.x - ox,
    y: a.y - oy,
    inX: a.inX - ox,
    inY: a.inY - oy,
    outX: a.outX - ox,
    outY: a.outY - oy,
  }));
  const stroke = {
    ...line.stroke,
    ...(end ? { arrowEnd: end.head } : {}),
    ...(start ? { arrowStart: start.head } : {}),
    ...(Math.abs(scale - 1) > 0.02 ? { arrowScale: scale } : {}),
  };
  const result: PathNode = {
    ...line,
    transform: [1, 0, 0, 1, ox, oy],
    size: [Math.max(...xs) - ox, Math.max(...ys) - oy],
    subpaths: [{ closed: false, anchors: local }],
    stroke,
  };
  return result;
}
