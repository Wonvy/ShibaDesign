import type { CanvasKit, Path, PathBuilder } from 'canvaskit-wasm';
import { ClipType, FillRule, booleanOpD, unionD, type PathsD } from 'clipper2-ts';
import type { BooleanOp } from '@shiba/core';
import { toPathData } from './path-data';

/**
 * 两条路径的布尔运算和由它搭起来的"分割""修边"。
 *
 * 平常用 Skia 的 PathOps（保留曲线）。它偶尔算不出来（返回 null），或者算出明显不对的结果——实测坐标很大时
 * 单精度不够，两个重叠矩形的并集算成空的——这时回退到 Clipper2（`clipper2-ts`，双精度、整数坐标，非常稳，
 * 但只认多边形）：把曲线拆成短直线再算，结果是多边形，曲线变成折线，在出问题的少数情况下换一个能用的结果。
 */

/** 布尔运算的统计：fallbacks 是 PathOps 不行、换成 Clipper2 的次数，count 是两个都不行的次数。稳健性测试读它 */
export const booleanFailures = { count: 0, fallbacks: 0 };

/** 一次 PathOps 运算。单独拿出来是为了测试时能换成一个"失败"的版本，验证回退 */
export type PrimaryCombine = (ck: CanvasKit, a: Path, b: Path, op: BooleanOp) => Path | null;

export const pathOpsCombine: PrimaryCombine = (ck, a, b, op) =>
  // 类型声明里的 path.makeCombined 在 0.42 的默认构建里并不存在，实测可用的是这个静态方法
  ck.Path.MakeFromOp(a, b, toSkPathOp(ck, op));

function toSkPathOp(ck: CanvasKit, op: BooleanOp) {
  switch (op) {
    case 'union':
      return ck.PathOp.Union;
    case 'subtract':
      return ck.PathOp.Difference;
    case 'intersect':
      return ck.PathOp.Intersect;
    case 'exclude':
      return ck.PathOp.XOR;
  }
}

/** 路径围出的面积是不是（几乎）为零：空路径、或者紧致外框有一边为零 */
export function isEmptyArea(path: Path): boolean {
  if (path.isEmpty()) return true;
  const [l = 0, t = 0, r = 0, b = 0] = path.computeTightBounds();
  return !(r - l > 1e-9 && b - t > 1e-9);
}

/**
 * PathOps 的结果是不是明显不对。只查能便宜地确定的情况：结果的外框不是有限的数；并集是空的，可两边有一个不是空的
 */
function implausible(a: Path, b: Path, op: BooleanOp, result: Path): boolean {
  const bounds = result.computeTightBounds();
  if (!bounds.every((v) => Number.isFinite(v))) return true;
  return op === 'union' && isEmptyArea(result) && !(isEmptyArea(a) && isEmptyArea(b));
}

/**
 * a 和 b 做布尔运算，返回新路径（调用方负责 delete）。PathOps 算不出来或者结果明显不对时用 Clipper2 再算一次；
 * 两个都不行时返回 null
 */
export function combinePaths(
  ck: CanvasKit,
  a: Path,
  b: Path,
  op: BooleanOp,
  primary: PrimaryCombine = pathOpsCombine,
): Path | null {
  const first = primary(ck, a, b, op);
  if (first && !implausible(a, b, op, first)) return first;
  first?.delete();
  const fallback = clipperCombine(ck, a, b, op);
  if (fallback) booleanFailures.fallbacks += 1;
  else booleanFailures.count += 1;
  return fallback;
}

/** 曲线拆成直线时，弦和曲线之间允许的最大偏差（文档单位） */
const FLATTEN_TOLERANCE = 0.05;
/** Clipper2 的双精度接口按十进制保留几位小数（内部换成整数算） */
const CLIPPER_PRECISION = 4;

/** 用 Clipper2 算一次。路径先拆成多边形，结果按奇偶规则填充。算不出来时返回 null */
export function clipperCombine(ck: CanvasKit, a: Path, b: Path, op: BooleanOp): Path | null {
  try {
    // 两边先各自按自己的填充规则化简成不自交的多边形，再用同一个规则做运算
    const subject = unionD(toPolygons(ck, a), fillRuleOf(ck, a));
    const clip = unionD(toPolygons(ck, b), fillRuleOf(ck, b));
    const result = booleanOpD(toClipType(op), subject, clip, FillRule.NonZero, CLIPPER_PRECISION);
    return fromPolygons(ck, result);
  } catch {
    return null;
  }
}

function toClipType(op: BooleanOp): ClipType {
  switch (op) {
    case 'union':
      return ClipType.Union;
    case 'subtract':
      return ClipType.Difference;
    case 'intersect':
      return ClipType.Intersection;
    case 'exclude':
      return ClipType.Xor;
  }
}

function fillRuleOf(ck: CanvasKit, path: Path): FillRule {
  return path.getFillType() === ck.FillType.EvenOdd ? FillRule.EvenOdd : FillRule.NonZero;
}

/**
 * Skia 路径拆成多边形：直线照抄，二次、三次曲线按控制点连线的长度均匀切成若干段（偏差不超过 FLATTEN_TOLERANCE）。
 * 每个子路径是一个多边形（填充时没闭合的也当闭合的）
 */
export function toPolygons(ck: CanvasKit, path: Path): PathsD {
  const data = toPathData(ck, path);
  const out: PathsD = [];
  let current: { x: number; y: number }[] = [];
  let x = 0;
  let y = 0;
  const flush = (): void => {
    if (current.length >= 3) out.push(current);
    current = [];
  };
  for (let i = 0; i < data.length;) {
    const verb = data[i++]!;
    if (verb === 0) {
      flush();
      x = data[i++]!;
      y = data[i++]!;
      current.push({ x, y });
    } else if (verb === 1) {
      x = data[i++]!;
      y = data[i++]!;
      current.push({ x, y });
    } else if (verb === 2 || verb === 3) {
      const cubic = verb === 2;
      const pts = data.slice(i, i + (cubic ? 6 : 4));
      i += cubic ? 6 : 4;
      const [x1, y1, x2, y2] = pts as [number, number, number, number];
      const [ex, ey] = cubic ? [pts[4]!, pts[5]!] : [x2, y2];
      const hull = cubic
        ? Math.hypot(x1 - x, y1 - y) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(ex - x2, ey - y2)
        : Math.hypot(x1 - x, y1 - y) + Math.hypot(ex - x1, ey - y1);
      // 弦高误差大约是 L² / (8 n²)，取 n 让它不超过容差；至少 2 段、最多 256 段
      const n = Math.min(256, Math.max(2, Math.ceil(hull / Math.sqrt(8 * FLATTEN_TOLERANCE))));
      for (let k = 1; k <= n; k++) {
        const t = k / n;
        const u = 1 - t;
        if (cubic) {
          current.push({
            x: u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * ex,
            y: u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * ey,
          });
        } else {
          current.push({ x: u * u * x + 2 * u * t * x1 + t * t * ex, y: u * u * y + 2 * u * t * y1 + t * t * ey });
        }
      }
      x = ex;
      y = ey;
    } else if (verb === 4) {
      flush();
    } else {
      break;
    }
  }
  flush();
  return out;
}

/** 多边形拼回 Skia 路径，按奇偶规则填充（Clipper2 的结果里洞和外轮廓方向相反，两种规则都对） */
export function fromPolygons(ck: CanvasKit, polygons: PathsD): Path {
  const builder = new ck.PathBuilder();
  builder.setFillType(ck.FillType.EvenOdd);
  for (const polygon of polygons) {
    if (polygon.length < 3) continue;
    builder.moveTo(polygon[0]!.x, polygon[0]!.y);
    for (let i = 1; i < polygon.length; i++) builder.lineTo(polygon[i]!.x, polygon[i]!.y);
    builder.close();
  }
  const path = builder.detach();
  builder.delete();
  return path;
}

/** 分割、修边的一块：路径和它来自第几个形状（从下往上数） */
export interface PathPiece {
  path: Path;
  source: number;
}

/** 复制一条路径（Path 不可变，经过 PathBuilder） */
function copyPath(ck: CanvasKit, path: Path): Path {
  const builder = new ck.PathBuilder(path);
  builder.setFillType(path.getFillType());
  const out = builder.detach();
  builder.delete();
  return out;
}

/**
 * 分割（Illustrator 的"分割"）：几个形状（从下到上）重叠的地方切成互不重叠的小块，每块属于盖在它最上面的那个形状
 * （用它的颜色）。连在一起的才算一块：不连着的部分拆开，洞跟着围住它的那一圈。不负责 delete 传入的路径
 */
export function dividePaths(ck: CanvasKit, paths: readonly Path[], primary?: PrimaryCombine): PathPiece[] {
  let regions: PathPiece[] = [];
  for (let i = 0; i < paths.length; i++) {
    const shape = paths[i]!;
    const next: PathPiece[] = [];
    let rest: Path | null = copyPath(ck, shape);
    for (const region of regions) {
      const inside = combinePaths(ck, region.path, shape, 'intersect', primary);
      const outside = combinePaths(ck, region.path, shape, 'subtract', primary);
      keep(next, outside, region.source);
      keep(next, inside, i);
      if (rest) {
        const left = combinePaths(ck, rest, region.path, 'subtract', primary);
        rest.delete();
        rest = left;
      }
      region.path.delete();
    }
    keep(next, rest, i);
    regions = next;
  }
  return regions.flatMap((region) => {
    const faces = splitFaces(ck, region.path);
    region.path.delete();
    return faces.map((path) => ({ path, source: region.source }));
  });
}

/**
 * 修边（Illustrator 的"修边"）：每个形状去掉被上面的形状盖住的部分，各自保持一块（不拆开）。
 * 全被盖住的没有。结果从下到上。不负责 delete 传入的路径
 */
export function trimPaths(ck: CanvasKit, paths: readonly Path[], primary?: PrimaryCombine): PathPiece[] {
  const out: PathPiece[] = [];
  let cover: Path | null = null;
  for (let i = paths.length - 1; i >= 0; i--) {
    const shape = paths[i]!;
    const visible = cover ? combinePaths(ck, shape, cover, 'subtract', primary) : copyPath(ck, shape);
    keep(out, visible, i);
    const grown: Path | null = cover ? combinePaths(ck, cover, shape, 'union', primary) : copyPath(ck, shape);
    cover?.delete();
    cover = grown;
  }
  cover?.delete();
  return out.reverse();
}

/** 有面积的留下，没有的删掉 */
function keep(into: PathPiece[], path: Path | null, source: number): void {
  if (!path) return;
  if (isEmptyArea(path)) path.delete();
  else into.push({ path, source });
}

/**
 * 按连通的面拆开一条（PathOps 算出来的、轮廓互不相交的）路径：每个轮廓看被几个别的轮廓包着，
 * 包着偶数层的是外轮廓（一个面），奇数层的是洞，归到直接包着它的那个外轮廓。每个面单独一条路径，按奇偶规则填充。
 * 只有一个轮廓时原样复制一份
 */
export function splitFaces(ck: CanvasKit, path: Path): Path[] {
  const data = toPathData(ck, path);
  // 按"移动"切成一个个轮廓（命令数组的区间）
  const starts: number[] = [];
  for (let i = 0; i < data.length;) {
    const verb = data[i]!;
    if (verb === 0) starts.push(i);
    i += verb === 0 || verb === 1 ? 3 : verb === 2 ? 7 : verb === 3 ? 5 : 1;
  }
  if (starts.length <= 1) return isEmptyArea(path) ? [] : [copyPath(ck, path)];
  const contours = starts.map((start, k) => {
    const end = starts[k + 1] ?? data.length;
    const builder = new ck.PathBuilder();
    builder.setFillType(ck.FillType.EvenOdd);
    appendData(builder, data, start, end);
    const p = builder.detach();
    builder.delete();
    return { start, end, path: p, empty: isEmptyArea(p) };
  });
  const live = contours.filter((c) => !c.empty);
  // a 在 b 里面：a 减去 b 是空的
  const inside = (a: (typeof live)[number], b: (typeof live)[number]): boolean => {
    if (a === b) return false;
    const diff = ck.Path.MakeFromOp(a.path, b.path, ck.PathOp.Difference);
    const result = diff ? isEmptyArea(diff) : false;
    diff?.delete();
    return result;
  };
  const containers = live.map((c) => live.filter((other) => inside(c, other)));
  const faces: Path[] = [];
  live.forEach((outer, k) => {
    const depth = containers[k]!.length;
    if (depth % 2 === 1) return;
    const builder = new ck.PathBuilder();
    builder.setFillType(ck.FillType.EvenOdd);
    appendData(builder, data, outer.start, outer.end);
    // 洞：比它深一层、而且被它包着的
    live.forEach((hole, j) => {
      if (containers[j]!.length === depth + 1 && containers[j]!.includes(outer)) {
        appendData(builder, data, hole.start, hole.end);
      }
    });
    faces.push(builder.detach());
    builder.delete();
  });
  for (const c of contours) c.path.delete();
  return faces;
}

/** 把 toPathData 格式的一段命令加到 PathBuilder 里 */
function appendData(builder: PathBuilder, data: readonly number[], start: number, end: number): void {
  for (let i = start; i < end;) {
    const verb = data[i++]!;
    if (verb === 0) builder.moveTo(data[i++]!, data[i++]!);
    else if (verb === 1) builder.lineTo(data[i++]!, data[i++]!);
    else if (verb === 2) {
      builder.cubicTo(data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!, data[i + 4]!, data[i + 5]!);
      i += 6;
    } else if (verb === 3) {
      builder.quadTo(data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!);
      i += 4;
    } else if (verb === 4) builder.close();
    else break;
  }
}
