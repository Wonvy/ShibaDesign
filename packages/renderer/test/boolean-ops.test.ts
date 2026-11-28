import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import type { BooleanOp } from '@shiba/core';
import {
  booleanFailures,
  combinePaths,
  dividePaths,
  isEmptyArea,
  loadCanvasKit,
  splitFaces,
  toPathData,
  trimPaths,
  type CanvasKit,
} from '../src';
import type { Path } from 'canvaskit-wasm';

const require = createRequire(import.meta.url);
let ck: CanvasKit;
beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

const rect = (x: number, y: number, w: number, h: number): Path =>
  ck.Path.MakeFromSVGString(`M${x} ${y}L${x + w} ${y}L${x + w} ${y + h}L${x} ${y + h}Z`)!;
const oval = (x: number, y: number, w: number, h: number): Path => {
  const b = new ck.PathBuilder();
  b.addOval([x, y, x + w, y + h]);
  const p = b.detach();
  b.delete();
  return p;
};
const svg = (d: string): Path => ck.Path.MakeFromSVGString(d)!;

/** 路径里的命令（0 移动、1 直线、2 三次、3 二次、4 闭合），见 toPathData */
function verbs(p: Path): number[] {
  const data = toPathData(ck, p);
  const out: number[] = [];
  for (let i = 0; i < data.length;) {
    const v = data[i]!;
    out.push(v);
    i += v === 0 || v === 1 ? 3 : v === 2 ? 7 : v === 3 ? 5 : 1;
  }
  return out;
}

/** 紧致外框取两位小数 [左, 上, 右, 下] */
const bounds = (p: Path) => [...p.computeTightBounds()].map((v) => Math.round(v * 100) / 100);

/** 用一张 1 单位的格子数格子估算面积（只用来比较大小） */
function area(p: Path): number {
  const [l, t, r, b] = p.computeTightBounds() as unknown as number[];
  let n = 0;
  for (let x = Math.floor(l!) + 0.5; x < r!; x++)
    for (let y = Math.floor(t!) + 0.5; y < b!; y++) if (p.contains(x, y)) n++;
  return n;
}

function run(a: Path, b: Path, op: BooleanOp): Path | null {
  const result = combinePaths(ck, a, b, op);
  a.delete();
  b.delete();
  return result;
}

describe('布尔运算的刁钻情况', () => {
  it('边重合、完全重合、只差一点点、共线的一段：结果都对，不需要回退', () => {
    const before = { ...booleanFailures };
    // 共用一条边的两个矩形：并集是一个 200 × 100 的矩形，交集是空的
    const union = run(rect(0, 0, 100, 100), rect(100, 0, 100, 100), 'union')!;
    expect(bounds(union)).toEqual([0, 0, 200, 100]);
    expect(union.contains(100, 50)).toBe(true);
    expect(isEmptyArea(run(rect(0, 0, 100, 100), rect(100, 0, 100, 100), 'intersect')!)).toBe(true);
    // 一模一样的两个：减去是空的，交集是它自己，排除是空的
    expect(isEmptyArea(run(rect(0, 0, 100, 100), rect(0, 0, 100, 100), 'subtract')!)).toBe(true);
    expect(bounds(run(rect(0, 0, 100, 100), rect(0, 0, 100, 100), 'intersect')!)).toEqual([0, 0, 100, 100]);
    expect(isEmptyArea(run(oval(0, 0, 100, 100), oval(0, 0, 100, 100), 'exclude')!)).toBe(true);
    // 两个圆只差 1e-7：排除几乎是空的
    expect(isEmptyArea(run(oval(0, 0, 100, 100), oval(1e-7, 0, 100, 100), 'exclude')!)).toBe(true);
    // 隔着 1e-9、压着 1e-7：并集照样是一整块
    expect(bounds(run(rect(0, 0, 100, 100), rect(100 + 1e-9, 0, 100, 100), 'union')!)).toEqual([0, 0, 200, 100]);
    expect(bounds(run(rect(0, 0, 100, 100), rect(100 - 1e-7, 0, 100, 100), 'union')!)).toEqual([0, 0, 200, 100]);
    // 下边有一半共线
    const partial = run(rect(0, 0, 100, 100), rect(50, 100, 100, 100), 'union')!;
    expect(bounds(partial)).toEqual([0, 0, 150, 200]);
    expect(partial.contains(75, 100)).toBe(true);
    // 两个圆相切于一点
    expect(bounds(run(oval(0, 0, 100, 100), oval(100, 0, 100, 100), 'union')!)).toEqual([0, 0, 200, 100]);
    expect(booleanFailures).toEqual(before);
  });

  it('极短的线段、极小的形状、自交的形状', () => {
    const before = { ...booleanFailures };
    const tiny = run(svg('M0 0L100 0L100 1e-6L100.000001 100L0 100Z'), rect(50, 50, 100, 100), 'subtract')!;
    expect(bounds(tiny)).toEqual([0, 0, 100, 100]);
    expect(tiny.contains(25, 25)).toBe(true);
    expect(tiny.contains(75, 75)).toBe(false);
    expect(bounds(run(rect(0, 0, 100, 100), rect(50, 50, 1e-6, 1e-6), 'subtract')!)).toEqual([0, 0, 100, 100]);
    // 蝴蝶结（自交）和中间的方块求交：只剩两个三角形里落在方块中的部分
    const bowtie = run(svg('M0 0L100 100L100 0L0 100Z'), rect(25, 25, 50, 50), 'intersect')!;
    expect(bowtie.contains(30, 50)).toBe(true);
    expect(bowtie.contains(50, 30)).toBe(false);
    expect(booleanFailures).toEqual(before);
  });

  it('坐标很大时 PathOps 把并集算成空的：发现不对，换 Clipper2 算出一整块', () => {
    const before = booleanFailures.fallbacks;
    const union = run(rect(1e9, 1e9, 100, 100), rect(1e9 + 50, 1e9 + 50, 100, 100), 'union')!;
    expect(booleanFailures.fallbacks).toBe(before + 1);
    expect(isEmptyArea(union)).toBe(false);
    const [l, t, r, b] = union.computeTightBounds() as unknown as number[];
    // 单精度在 1e9 附近的间隔是 64，所以只能大致对上
    expect(Math.abs(l! - 1e9)).toBeLessThan(128);
    expect(r! - l!).toBeGreaterThan(64);
    expect(b! - t!).toBeGreaterThan(64);
  });
});

describe('回退到 Clipper2', () => {
  const failing = () => null;

  it('PathOps 算不出来时用 Clipper2 算，曲线变成折线，误差在容差以内', () => {
    const before = { ...booleanFailures };
    const a = oval(0, 0, 100, 100);
    const b = rect(50, 0, 100, 100);
    const result = combinePaths(ck, a, b, 'subtract', failing)!;
    expect(booleanFailures.fallbacks).toBe(before.fallbacks + 1);
    expect(booleanFailures.count).toBe(before.count);
    // 结果只有直线，没有曲线
    expect(verbs(result)).toContain(1);
    expect(verbs(result).some((v) => v === 2 || v === 3)).toBe(false);
    // 左半个圆：半径 49.8 处在里面，50.2 处在外面；右边被减掉
    const at = (r: number, deg: number) =>
      [50 + r * Math.cos((deg * Math.PI) / 180), 50 + r * Math.sin((deg * Math.PI) / 180)] as const;
    for (const deg of [100, 135, 180, 225, 260]) {
      expect(result.contains(...at(49.8, deg))).toBe(true);
      expect(result.contains(...at(50.2, deg))).toBe(false);
    }
    expect(result.contains(60, 50)).toBe(false);
    for (const p of [a, b, result]) p.delete();
  });

  it('四种运算回退后都和 PathOps 的结果面积一样（差不到 1%）', () => {
    for (const op of ['union', 'subtract', 'intersect', 'exclude'] as const) {
      const a = oval(0, 0, 80, 80);
      const b = rect(40, 20, 80, 40);
      const exact = combinePaths(ck, a, b, op)!;
      const fallback = combinePaths(ck, a, b, op, failing)!;
      expect(Math.abs(area(exact) - area(fallback)) / area(exact)).toBeLessThan(0.01);
      for (const p of [a, b, exact, fallback]) p.delete();
    }
  });

  it('奇偶规则填充的路径（有洞）照规则化简后再算', () => {
    const ring = svg('M0 0L100 0L100 100L0 100Z M25 25L75 25L75 75L25 75Z');
    ring.setFillType(ck.FillType.EvenOdd);
    const bar = rect(40, -10, 20, 120);
    const result = combinePaths(ck, ring, bar, 'union', failing)!;
    expect(result.contains(10, 10)).toBe(true);
    expect(result.contains(30, 50)).toBe(false);
    expect(result.contains(50, 50)).toBe(true);
    for (const p of [ring, bar, result]) p.delete();
  });
});

describe('分割、修边', () => {
  it('两个方块重叠：分成三块，重叠的那块属于上面的', () => {
    const shapes = [rect(0, 0, 100, 100), rect(50, 50, 100, 100)];
    const pieces = dividePaths(ck, shapes);
    expect(pieces).toHaveLength(3);
    const owner = (x: number, y: number) => pieces.filter((p) => p.path.contains(x, y)).map((p) => p.source);
    expect(owner(25, 25)).toEqual([0]);
    expect(owner(75, 75)).toEqual([1]);
    expect(owner(125, 125)).toEqual([1]);
    for (const p of [...shapes, ...pieces.map((x) => x.path)]) p.delete();
  });

  it('不连着的部分拆开：横条被竖条切成两段，竖条露出的上下两截也各是一块', () => {
    const shapes = [rect(0, 0, 300, 100), rect(100, -50, 100, 200)];
    const pieces = dividePaths(ck, shapes);
    expect(pieces).toHaveLength(5);
    expect(pieces.filter((p) => p.source === 0)).toHaveLength(2);
    expect(pieces.filter((p) => p.source === 1)).toHaveLength(3);
    for (const p of [...shapes, ...pieces.map((x) => x.path)]) p.delete();
  });

  it('套在里面的：外面一圈带着洞是一块，里面的是另一块', () => {
    const shapes = [rect(0, 0, 100, 100), rect(25, 25, 50, 50)];
    const pieces = dividePaths(ck, shapes);
    expect(pieces).toHaveLength(2);
    const ring = pieces.find((p) => p.source === 0)!.path;
    expect(ring.contains(10, 10)).toBe(true);
    expect(ring.contains(50, 50)).toBe(false);
    expect(pieces.find((p) => p.source === 1)!.path.contains(50, 50)).toBe(true);
    for (const p of [...shapes, ...pieces.map((x) => x.path)]) p.delete();
  });

  it('修边：每个去掉被上面盖住的部分，各自一块；全被盖住的没有', () => {
    const shapes = [rect(40, 40, 20, 20), rect(0, 0, 100, 100), rect(50, 0, 100, 100), oval(120, 120, 10, 10)];
    const pieces = trimPaths(ck, shapes);
    // 最下面的小方块被第二个整个盖住
    expect(pieces.map((p) => p.source)).toEqual([1, 2, 3]);
    expect(pieces[0]!.path.contains(25, 50)).toBe(true);
    expect(pieces[0]!.path.contains(75, 50)).toBe(false);
    expect(pieces[1]!.path.contains(75, 50)).toBe(true);
    for (const p of [...shapes, ...pieces.map((x) => x.path)]) p.delete();
  });

  it('按连通的面拆路径：洞里还有一个岛时是两块', () => {
    const path = svg('M0 0L100 0L100 100L0 100Z M20 20L80 20L80 80L20 80Z M40 40L60 40L60 60L40 60Z');
    path.setFillType(ck.FillType.EvenOdd);
    const faces = splitFaces(ck, path);
    expect(faces).toHaveLength(2);
    const ring = faces.find((f) => f.contains(10, 10))!;
    expect(ring.contains(30, 30)).toBe(false);
    expect(ring.contains(50, 50)).toBe(false);
    expect(faces.find((f) => f.contains(50, 50))).toBeDefined();
    for (const f of [path, ...faces]) f.delete();
  });
});
