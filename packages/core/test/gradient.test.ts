import { describe, expect, it } from 'vitest';
import {
  angularWedges,
  createNode,
  cssText,
  defaultGradient,
  DocumentError,
  gradientAverage,
  gradientColorAt,
  gradientCss,
  gradientDegenerate,
  linearGradientAngle,
  linearGradientPoints,
  nodeCss,
  normalizeStops,
  rebaseGradient,
  reverseStops,
  rgba,
  validateDocument,
  type GradientFill,
} from '../src';

const RED = rgba(1, 0, 0);
const BLUE = rgba(0, 0, 1);

describe('渐变', () => {
  it('按画面上的角度摆线性渐变：两头的色标正好落在外框的对角上，读回来还是同一个角度', () => {
    expect(linearGradientPoints(0, 200, 100)).toEqual({ start: { x: 0, y: 0.5 }, end: { x: 1, y: 0.5 } });
    expect(linearGradientPoints(90, 200, 100)).toEqual({ start: { x: 0.5, y: 0 }, end: { x: 0.5, y: 1 } });
    // 宽矮的框里 45° 的色带：起点在左上角之外一点，让左上角正好是第一个色标
    const diagonal = linearGradientPoints(45, 200, 100);
    expect(linearGradientAngle(diagonal, 200, 100)).toBe(45);
    for (const angle of [0, 30, 90, 135, 200, 315]) {
      expect(linearGradientAngle(linearGradientPoints(angle, 300, 120), 300, 120)).toBe(angle);
    }
  });

  it('颜色和透明度分开直线过渡；两头之外延续首尾的颜色', () => {
    const stops = [
      { offset: 0.2, color: RED },
      { offset: 0.8, color: { ...BLUE, a: 0 } },
    ];
    expect(gradientColorAt(stops, 0)).toEqual(RED);
    const middle = gradientColorAt(stops, 0.5);
    expect([middle.r, middle.g, middle.b, middle.a].map((v) => Math.round(v * 1000) / 1000)).toEqual([
      0.5, 0, 0.5, 0.5,
    ]);
    expect(gradientColorAt(stops, 1)).toEqual({ ...BLUE, a: 0 });
    const average = gradientAverage([
      { offset: 0, color: RED },
      { offset: 1, color: BLUE },
    ]);
    expect(average.r).toBeCloseTo(0.5, 2);
    expect(average.b).toBeCloseTo(0.5, 2);
  });

  it('色标整理、反向、默认渐变', () => {
    expect(
      normalizeStops([
        { offset: 1.5, color: BLUE },
        { offset: -1, color: RED },
      ]),
    ).toEqual([
      { offset: 0, color: RED },
      { offset: 1, color: BLUE },
    ]);
    expect(
      reverseStops([
        { offset: 0.2, color: RED },
        { offset: 1, color: BLUE },
      ]),
    ).toEqual([
      { offset: 0, color: BLUE },
      { offset: 0.8, color: RED },
    ]);
    const fill = defaultGradient(rgba(0.1, 0.2, 0.8), 'linear', 100, 100);
    expect(fill.stops[0]!.color).toEqual(rgba(0.1, 0.2, 0.8));
    // 深色往浅里过渡
    expect(fill.stops[1]!.color.r).toBeGreaterThan(0.5);
  });

  it('CSS 写法：线性渐变的色标位置换算到 CSS 的色带上，径向用相对外框的百分比', () => {
    const fill: GradientFill = {
      type: 'gradient',
      kind: 'linear',
      ...linearGradientPoints(90, 100, 50),
      stops: [
        { offset: 0, color: RED },
        { offset: 1, color: BLUE },
      ],
    };
    expect(gradientCss(fill, 100, 50)).toBe('linear-gradient(180deg, rgba(255, 0, 0, 1) 0%, rgba(0, 0, 255, 1) 100%)');
    const radial: GradientFill = { ...fill, kind: 'radial', start: { x: 0.5, y: 0.5 }, end: { x: 1, y: 0.5 } };
    expect(gradientCss(radial, 100, 50)).toBe(
      'radial-gradient(50% 100% at 50% 50%, rgba(255, 0, 0, 1) 0%, rgba(0, 0, 255, 1) 100%)',
    );
  });

  it('文件里的渐变要过校验：色标至少两个、位置在 0 到 1 之间', () => {
    const root = createNode('page', { parent: null, index: 'a0', seq: 1 });
    const doc = (fill: unknown) => ({
      version: 1,
      rootId: root.id,
      nodes: {
        [root.id]: root,
        r: {
          ...createNode('rect', { parent: root.id, index: 'a1', seq: 1, cornerRadius: 0, fill: null, stroke: null }),
          id: 'r',
          fill,
        },
      },
    });
    const good = {
      type: 'gradient',
      kind: 'linear',
      start: { x: 0, y: 0 },
      end: { x: 1, y: 0 },
      stops: [
        { offset: 0, color: RED },
        { offset: 1, color: BLUE },
      ],
    };
    expect(() => validateDocument(doc(good))).not.toThrow();
    for (const bad of [
      { ...good, stops: [{ offset: 0, color: RED }] },
      {
        ...good,
        stops: [
          { offset: 0, color: RED },
          { offset: 2, color: BLUE },
        ],
      },
      { ...good, start: { x: 'a', y: 0 } },
    ]) {
      expect(() => validateDocument(doc(bad))).toThrow(DocumentError);
    }
  });
});

describe('角度渐变', () => {
  const angular = {
    type: 'gradient' as const,
    kind: 'angular' as const,
    start: { x: 0.5, y: 0.5 },
    end: { x: 0.5, y: 0 },
    stops: [
      { offset: 0, color: rgba(1, 0, 0) },
      { offset: 1, color: rgba(0, 0, 1) },
    ],
  };
  const box = { x: 0, y: 0, w: 200, h: 100 };

  it('CSS 写成 conic-gradient：起始方向从正上方顺时针量，圆心是百分比', () => {
    expect(gradientCss(angular, 200, 100)).toBe(
      'conic-gradient(from 0deg at 50% 50%, rgba(255, 0, 0, 1) 0%, rgba(0, 0, 255, 1) 100%)',
    );
    expect(gradientCss({ ...angular, end: { x: 1, y: 0.5 } }, 200, 100)).toContain('from 90deg');
  });

  it('拆成楔形：180 块，从起始方向顺时针，颜色按中间的角度取，半径盖住外框', () => {
    const wedges = angularWedges(angular, box);
    expect(wedges).toHaveLength(180);
    const [cx, cy, x1, y1] = wedges[0]!.points;
    expect([cx, cy]).toEqual([100, 50]);
    // 第一块从正上方开始（起始方向朝上），稍微往右转
    expect(x1).toBeCloseTo(100);
    expect(y1).toBeLessThan(-100);
    expect(wedges[0]!.color.r).toBeGreaterThan(0.99);
    expect(wedges[179]!.color.b).toBeGreaterThan(0.99);
    expect(wedges[90]!.color.r).toBeCloseTo(0.5, 1);
  });

  it('圆心和 end 重合时没法画；文件校验认得角度渐变', () => {
    expect(gradientDegenerate({ start: { x: 0.5, y: 0.5 }, end: { x: 0.5, y: 0.5 } }, box)).toBe(true);
    expect(gradientDegenerate(angular, box)).toBe(false);
    const page = createNode('page', { parent: null, index: 'a0', seq: 1 });
    const rect = createNode('rect', {
      parent: page.id,
      index: 'a0',
      seq: 1,
      size: [10, 10],
      cornerRadius: 0,
      fill: angular,
      stroke: null,
    });
    expect(() =>
      validateDocument({ version: 1, rootId: page.id, nodes: { [page.id]: page, [rect.id]: rect } }),
    ).not.toThrow();
  });
});

describe('渐变换外框、渐变文字和描边', () => {
  const gradient = {
    type: 'gradient' as const,
    kind: 'linear' as const,
    start: { x: 0, y: 0.5 },
    end: { x: 1, y: 0.5 },
    stops: [
      { offset: 0, color: rgba(1, 0, 0) },
      { offset: 1, color: rgba(0, 0, 1) },
    ],
  };

  it('换成按另一个外框记，画出来的位置不变', () => {
    const moved = rebaseGradient(gradient, { x: 0, y: 0, w: 200, h: 100 }, { x: 50, y: 25, w: 100, h: 50 });
    expect(moved.start).toEqual({ x: -0.5, y: 0.5 });
    expect(moved.end).toEqual({ x: 1.5, y: 0.5 });
  });

  it('文件校验认得渐变文字、渐变描边；不是渐变的不认', () => {
    const page = createNode('page', { parent: null, index: 'a0', seq: 1 });
    const doc = (extra: Record<string, unknown>) => {
      const rect = createNode('rect', {
        parent: page.id,
        index: 'a0',
        seq: 1,
        size: [10, 10],
        cornerRadius: 0,
        fill: null,
        stroke: { color: rgba(0, 0, 0), width: 1, ...extra } as never,
      });
      return { version: 1, rootId: page.id, nodes: { [page.id]: page, [rect.id]: rect } };
    };
    expect(() => validateDocument(doc({ gradient }))).not.toThrow();
    expect(() => validateDocument(doc({ gradient: { type: 'solid', color: rgba(0, 0, 0) } }))).toThrow();
  });

  it('CSS：渐变文字写成背景只留字形，渐变描边写平均色', () => {
    const textNode = createNode('text', {
      parent: null,
      index: 'a0',
      seq: 1,
      text: 'Hi',
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 20,
        fontWeight: 400,
        lineHeight: 1.2,
        letterSpacing: 0,
      },
      align: 'left',
      sizing: 'auto',
      fill: { type: 'solid', color: rgba(0, 0, 0) },
      fillGradient: gradient,
    });
    const css = cssText(nodeCss(textNode, { width: 100, height: 24 }));
    expect(css).toContain('background: linear-gradient(');
    expect(css).toContain('background-clip: text;');
    expect(css).toContain('color: transparent;');
    const rect = createNode('rect', {
      parent: null,
      index: 'a0',
      seq: 1,
      size: [10, 10],
      cornerRadius: 0,
      fill: null,
      stroke: { color: rgba(0, 1, 0), width: 2, gradient },
    });
    expect(cssText(nodeCss(rect, { width: 10, height: 10 }))).toContain('border: 2px solid #800080');
  });
});
