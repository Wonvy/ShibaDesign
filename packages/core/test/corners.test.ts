import { describe, expect, it } from 'vitest';
import {
  canRoundAnchor,
  rectCornerRadii,
  rectNeedsCorners,
  rectOutline,
  roundPolygon,
  roundSubpaths,
  validateDocument,
  DocStore,
  createNode,
  type Anchor,
  type Subpath,
} from '../src';

const square = (r: number) => [
  { x: 0, y: 0, radius: r },
  { x: 100, y: 0, radius: r },
  { x: 100, y: 100, radius: r },
  { x: 0, y: 100, radius: r },
];

function expectPoint(a: { x: number; y: number }, x: number, y: number): void {
  expect(a.x).toBeCloseTo(x, 9);
  expect(a.y).toBeCloseTo(y, 9);
}

/** 一段三次曲线上 t 处的点 */
function bezier(a: Anchor, b: Anchor, t: number): { x: number; y: number } {
  const u = 1 - t;
  return {
    x: u * u * u * a.x + 3 * u * u * t * a.outX + 3 * u * t * t * b.inX + t * t * t * b.x,
    y: u * u * u * a.y + 3 * u * u * t * a.outY + 3 * u * t * t * b.inY + t * t * t * b.y,
  };
}

describe('顶点圆角', () => {
  it('圆角：每个角两个切点，曲线贴着圆弧（误差很小）', () => {
    const sub = roundPolygon(square(20), true);
    expect(sub.anchors).toHaveLength(8);
    const [t1, t2] = sub.anchors as [Anchor, Anchor];
    // 左上角：切点在两条边上离顶点 20 的地方
    expectPoint(t1, 0, 20);
    expectPoint(t2, 20, 0);
    // 曲线上每个点到圆心 (20, 20) 的距离都接近 20
    for (const t of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      const p = bezier(t1, t2, t);
      expect(Math.abs(Math.hypot(p.x - 20, p.y - 20) - 20)).toBeLessThan(0.006);
    }
  });

  it('半径太大时按边长收小；相邻的角按比例分', () => {
    const sub = roundPolygon(square(80), true);
    const [t1, t2] = sub.anchors as [Anchor, Anchor];
    expectPoint(t1, 0, 50);
    expectPoint(t2, 50, 0);
    // 左上 60、右上 20：上边 100 够用，各用各的
    const mixed = rectOutline(100, 100, [60, 20, 0, 0]);
    expectPoint(mixed.anchors[1]!, 60, 0);
    expectPoint(mixed.anchors[2]!, 80, 0);
  });

  it('倒角是直线；反向圆角往里凹；四个角不一样时右下没有圆角', () => {
    const chamfer = roundPolygon(square(20), true, { style: 'chamfer' });
    expect(chamfer.anchors.every((a) => a.inX === a.x && a.outX === a.x && a.inY === a.y && a.outY === a.y)).toBe(true);
    const inverted = roundPolygon(square(20), true, { style: 'inverted' });
    const [i1, i2] = inverted.anchors as [Anchor, Anchor];
    const mid = bezier(i1, i2, 0.5);
    // 凹进去：中点离左上角顶点 (0, 0) 的距离接近 20，比切点连线的中点（约 14.1）远
    expect(Math.hypot(mid.x, mid.y)).toBeCloseTo(20, 1);
    const rect = rectOutline(200, 100, [10, 10, 0, 10]);
    expect(rect.anchors).toHaveLength(7);
  });

  it('平滑度把切点往外推，0 时和普通圆角一样', () => {
    expect(roundPolygon(square(20), true, { smoothing: 0 })).toEqual(roundPolygon(square(20), true));
    const smooth = roundPolygon(square(20), true, { smoothing: 0.6 });
    expectPoint(smooth.anchors[0]!, 0, 32);
  });

  it('90° 的角平滑时和 Figma 公开的连续圆角画法一样', () => {
    // Figma（figma-squircle）的公式：p = (1 + s)R，圆弧扫过 90°(1 - s)，过渡段的 a、b、c、d
    const R = 20;
    const s = 0.6;
    const rad = (deg: number) => (deg * Math.PI) / 180;
    const p = (1 + s) * R;
    const arcMeasure = 90 * (1 - s);
    const arcSection = Math.sin(rad(arcMeasure / 2)) * R * Math.SQRT2;
    const alpha = (90 - arcMeasure) / 2;
    const c = R * Math.tan(rad(alpha / 2)) * Math.cos(rad(45 * s));
    const d = c * Math.tan(rad(45 * s));
    const b = (p - arcSection - c - d) / 3;
    const a = 2 * b;
    // 左上角：沿左边往上走到 (0, p)，再过渡到上边的 (p, 0)。我们的锚点：边上的起点、圆弧两头、另一条边上的终点
    const [start, e1, e2, end] = roundPolygon(square(R), true, { smoothing: s }).anchors as Anchor[];
    expectPoint(start!, 0, p);
    // 从 (0, p) 往上：第一个控制点 a，第二个 a + b，圆弧端点在 (d, p - (a + b + c))
    expect(start!.outY).toBeCloseTo(p - a, 6);
    expect(e1!.inY).toBeCloseTo(p - (a + b), 6);
    expect(e1!.x).toBeCloseTo(d, 6);
    expect(e1!.y).toBeCloseTo(p - (a + b + c), 6);
    // 圆弧走过 (arcSection, -arcSection)
    expect(e2!.x - e1!.x).toBeCloseTo(arcSection, 6);
    expect(e2!.y - e1!.y).toBeCloseTo(-arcSection, 6);
    expectPoint(end!, p, 0);
  });

  it('矩形什么时候要按这里的算法生成', () => {
    const base = { cornerRadius: 8 };
    expect(rectNeedsCorners(base)).toBe(false);
    expect(rectNeedsCorners({ ...base, cornerRadii: [8, 8, 8, 8] })).toBe(false);
    expect(rectNeedsCorners({ ...base, cornerRadii: [8, 0, 8, 8] })).toBe(true);
    expect(rectNeedsCorners({ ...base, cornerStyle: 'chamfer' })).toBe(true);
    expect(rectNeedsCorners({ ...base, cornerSmoothing: 0.5 })).toBe(true);
    expect(rectNeedsCorners({ cornerRadius: 0, cornerStyle: 'chamfer' })).toBe(false);
    expect(rectCornerRadii({ cornerRadius: 3 })).toEqual([3, 3, 3, 3]);
  });

  it('路径：尖角能圆，开放路径的两头不行；平滑的锚点不行', () => {
    const corner = (x: number, y: number, radius?: number): Anchor => ({
      x,
      y,
      inX: x,
      inY: y,
      outX: x,
      outY: y,
      radius,
    });
    const open: Subpath = { closed: false, anchors: [corner(0, 0), corner(100, 0, 10), corner(100, 100)] };
    expect(canRoundAnchor(open, 0)).toBe(false);
    expect(canRoundAnchor(open, 1)).toBe(true);
    const rounded = roundSubpaths([open])[0]!;
    expect(rounded.anchors).toHaveLength(4);
    expectPoint(rounded.anchors[1]!, 90, 0);
    // 平滑的锚点（两根控制柄在一条线上、方向相反）不能圆
    const smooth: Subpath = {
      closed: false,
      anchors: [corner(0, 0), { x: 50, y: 0, inX: 40, inY: 0, outX: 60, outY: 0, radius: 5 }, corner(100, 0)],
    };
    expect(canRoundAnchor(smooth, 1)).toBe(false);
  });

  it('一边是曲线的角：在曲线上按弧长找切点、拆开曲线，中间是一段圆弧，两头和原来的线、曲线相切', () => {
    const corner = (x: number, y: number, radius?: number): Anchor => ({
      x,
      y,
      inX: x,
      inY: y,
      outX: x,
      outY: y,
      radius,
    });
    // 中间的角：进来是直线（朝右），出去是一段往右下鼓的曲线，出去的方向是 45°
    const curvy: Subpath = {
      closed: false,
      anchors: [corner(0, 0), corner(100, 0, 10), { x: 100, y: 100, inX: 150, inY: 50, outX: 100, outY: 100 }],
    };
    expect(canRoundAnchor(curvy, 1)).toBe(true);
    const result = roundSubpaths([curvy])[0]!;
    expect(result.anchors).toHaveLength(4);
    // 夹角 135°：切点离顶点 10 / tan(67.5°) ≈ 4.14
    const want = 10 / Math.tan((135 / 2) * (Math.PI / 180));
    // 弧长按 64 段折线近似，误差不到 0.01
    expect(result.anchors[1]!.x).toBeCloseTo(100 - want, 1);
    expect(result.anchors[1]!.y).toBeCloseTo(0, 6);
    // 第二个切点在原来的曲线上（离顶点约 4.14 的弧长），终点不动
    const q2 = result.anchors[2]!;
    expect(Math.hypot(q2.x - 100, q2.y)).toBeCloseTo(want, 0);
    expectPoint(result.anchors[3]!, 100, 100);
    // 圆弧在第一个切点处朝右（和直线相切），在第二个切点处和曲线的方向一致（大约 45°）
    const a1 = result.anchors[1]!;
    expect(a1.outY - a1.y).toBeCloseTo(0, 6);
    expect(a1.outX).toBeGreaterThan(a1.x);
    const dir = Math.atan2(q2.y - q2.inY, q2.x - q2.inX);
    expect((dir * 180) / Math.PI).toBeGreaterThan(30);
    expect((dir * 180) / Math.PI).toBeLessThan(60);
    // 剩下那一截曲线接在第二个切点后面：出控制柄和终点的入控制柄都还在原来那段曲线附近
    expect(q2.outX).toBeGreaterThan(q2.x);
  });

  it('文件校验：圆角的字段', () => {
    const store = DocStore.create();
    store.transact('rect', (tx) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [10, 10],
          cornerRadius: 0,
          cornerRadii: [1, 2, 3, 4],
          cornerStyle: 'inverted',
          cornerSmoothing: 0.5,
          fill: null,
          stroke: null,
        }),
      ),
    );
    const good = store.toJSON();
    expect(() => validateDocument(good)).not.toThrow();
    const rect = Object.values(good.nodes).find((n) => n.type === 'rect')!;
    const bad = (patch: Record<string, unknown>) => ({
      ...good,
      nodes: { ...good.nodes, [rect.id]: { ...rect, ...patch } },
    });
    expect(() => validateDocument(bad({ cornerRadii: [1, 2, 3] }))).toThrow();
    expect(() => validateDocument(bad({ cornerRadii: [1, 2, 3, -1] }))).toThrow();
    expect(() => validateDocument(bad({ cornerStyle: 'wavy' }))).toThrow();
    expect(() => validateDocument(bad({ cornerSmoothing: 2 }))).toThrow();
  });
});
