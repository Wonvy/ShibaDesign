import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { AssetStore, DocStore, createNode, rgba, type Stroke } from '@shiba/core';
import {
  GeometryCache,
  ImageCache,
  NodeTypeRegistry,
  Renderer,
  loadCanvasKit,
  offsetOutline,
  registerBuiltinNodeTypes,
  strokeBounds,
  strokeOutline,
  type CanvasKit,
} from '../src';

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

/** 画一条只有描边的横线（宽 200 的矩形的上边），返回上边那一行像素是不是画上了 */
function topEdge(stroke: Stroke): boolean[] {
  const store = DocStore.create();
  const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
  const geometry = new GeometryCache(ck, store, registry);
  const renderer = new Renderer(
    ck,
    {} as HTMLCanvasElement,
    store,
    registry,
    geometry,
    new ImageCache(ck, new AssetStore()),
  );
  const node = store.transact('rect', (tx) =>
    tx.create(
      createNode('rect', {
        parent: store.root.id,
        index: store.indexOnTop(store.root.id),
        seq: 1,
        size: [200, 40],
        cornerRadius: 0,
        fill: null,
        stroke,
      }),
    ),
  );
  const bitmap = renderer.renderToBitmap(node.id, 200, 40)!;
  const row: boolean[] = [];
  // 第 1 行在描边里（描边居中，线宽 4，上下各占 2）
  for (let x = 0; x < bitmap.width; x++) row.push(bitmap.data[(1 * bitmap.width + x) * 4 + 3]! > 128);
  return row;
}

describe('虚线描边', () => {
  const black = rgba(0, 0, 0);

  it('按间隔一段画一段不画；实线整行都画', () => {
    const solid = topEdge({ color: black, width: 4 });
    expect(solid.slice(5, 195).every(Boolean)).toBe(true);
    const dashed = topEdge({ color: black, width: 4, dash: [20, 20] });
    expect(dashed[10]).toBe(true);
    expect(dashed[30]).toBe(false);
    expect(dashed[50]).toBe(true);
    // 起始偏移把虚线往前错开
    const shifted = topEdge({ color: black, width: 4, dash: [20, 20], dashOffset: 20 });
    expect(shifted[10]).toBe(false);
    expect(shifted[30]).toBe(true);
  });

  it('点线是长度为 0 的实线段加圆头，画出一串圆点', () => {
    const dots = topEdge({ color: black, width: 4, dash: [0, 10], cap: 'round' });
    expect(dots[10]).toBe(true);
    expect(dots[15]).toBe(false);
    expect(dots[20]).toBe(true);
    // 平头的话，长度为 0 的线段什么都不画
    expect(
      topEdge({ color: black, width: 4, dash: [0, 10] })
        .slice(5, 195)
        .some(Boolean),
    ).toBe(false);
  });
});

describe('箭头', () => {
  /** 一条折线：从 (0,0) 往右到 (200,0)，再往下到 (200,100)；终点朝下 */
  function elbow(stroke: Stroke) {
    const store = DocStore.create();
    const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
    const geometry = new GeometryCache(ck, store, registry);
    const renderer = new Renderer(
      ck,
      {} as HTMLCanvasElement,
      store,
      registry,
      geometry,
      new ImageCache(ck, new AssetStore()),
    );
    const corner = (x: number, y: number) => ({ x, y, inX: x, inY: y, outX: x, outY: y });
    const node = store.transact('path', (tx) =>
      tx.create(
        createNode('path', {
          parent: store.root.id,
          index: store.indexOnTop(store.root.id),
          seq: 1,
          size: [200, 100],
          subpaths: [{ closed: false, anchors: [corner(0, 0), corner(200, 0), corner(200, 100)] }],
          fillRule: 'nonzero',
          fill: null,
          stroke,
        }),
      ),
    );
    const bitmap = renderer.renderToBitmap(node.id, 200, 100)!;
    const painted = (x: number, y: number) => bitmap.data[(y * bitmap.width + x) * 4 + 3]! > 128;
    return { painted, bounds: geometry.drawnBounds(node) };
  }

  it('实心三角箭头画在终点，比线宽；线在箭头下面缩回去，箭头的尖还在端点上', () => {
    const black = rgba(0, 0, 0);
    // (196, 90)：在线（x 198 到 202）的左边；箭头离尖 10 像素的地方宽到 ±5.5，盖得到
    expect(elbow({ color: black, width: 4 }).painted(196, 90)).toBe(false);
    const arrow = elbow({ color: black, width: 4, arrowEnd: 'triangle' });
    expect(arrow.painted(196, 90)).toBe(true);
    expect(arrow.painted(199, 98)).toBe(true);
    // 起点没有箭头，线还是原来的粗细
    expect(arrow.painted(10, 1)).toBe(true);
    expect(arrow.painted(10, 6)).toBe(false);
  });

  it('空心三角里面是空的、线停在底边；菱形是实心的；箭头放大一倍时盖得更宽', () => {
    const black = rgba(0, 0, 0);
    // 终点在 (200, 100)，朝下；三角长 20、半宽 11，底边在 y = 80。位图只到 x = 199（外框右边以外的半边看不到）
    const open = elbow({ color: black, width: 4, arrowEnd: 'triangleOpen' });
    expect(open.painted(199, 88)).toBe(false);
    expect(open.painted(196, 90)).toBe(true);
    expect(open.painted(199, 70)).toBe(true);
    const diamond = elbow({ color: black, width: 4, arrowEnd: 'diamond' });
    expect(diamond.painted(199, 90)).toBe(true);
    expect(diamond.painted(195, 98)).toBe(false);
    // 离尖 30 像素、线左边 8 像素的地方：默认的箭头（长 20）够不着，放大一倍（长 40、那里半宽 16.5）盖得到
    expect(elbow({ color: black, width: 4, arrowEnd: 'triangle' }).painted(192, 70)).toBe(false);
    expect(elbow({ color: black, width: 4, arrowEnd: 'triangle', arrowScale: 2 }).painted(192, 70)).toBe(true);
  });

  it('画出来的范围包括伸出外框的箭头', () => {
    const black = rgba(0, 0, 0);
    const plain = elbow({ color: black, width: 4 }).bounds;
    const arrow = elbow({ color: black, width: 4, arrowStart: 'circle', arrowEnd: 'triangle' }).bounds;
    // 三角箭头半宽 11，伸到 x = 211；起点的圆半径 7.9，伸到 y = -7.9
    expect(arrow.x + arrow.w).toBeGreaterThan(plain.x + plain.w + 5);
    expect(arrow.y).toBeLessThan(plain.y - 4);
  });
});

describe('斜接限制', () => {
  const corner = (x: number, y: number) => ({ x, y, inX: x, inY: y, outX: x, outY: y });
  // 很尖的 V：两边夹角的一半 tan = 10 / 80，尖角伸出去约 8 倍线宽的一半
  const vee = [corner(40, 130), corner(50, 50), corner(60, 130)];

  /** 画这个 V（线宽 10），返回 (50, y) 那一点画没画上 */
  function painted(miterLimit: number | undefined, y: number): boolean {
    const store = DocStore.create();
    const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
    const geometry = new GeometryCache(ck, store, registry);
    const renderer = new Renderer(
      ck,
      {} as HTMLCanvasElement,
      store,
      registry,
      geometry,
      new ImageCache(ck, new AssetStore()),
    );
    // 画到位图时按节点的外框裁，放一个透明的大矩形把范围撑开
    const group = store.transact('group', (tx) =>
      tx.create(createNode('group', { parent: store.root.id, index: 'a0', seq: 1 })),
    );
    store.transact('frame', (tx) =>
      tx.create(
        createNode('rect', {
          parent: group.id,
          index: 'a0',
          seq: 1,
          size: [100, 140],
          cornerRadius: 0,
          fill: null,
          stroke: null,
        }),
      ),
    );
    store.transact('vee', (tx) =>
      tx.create(
        createNode('path', {
          parent: group.id,
          index: 'a1',
          seq: 1,
          size: [100, 140],
          subpaths: [{ closed: false, anchors: vee }],
          fillRule: 'nonzero',
          fill: null,
          stroke: { color: rgba(0, 0, 0), width: 10, ...(miterLimit ? { miterLimit } : {}) },
        }),
      ),
    );
    const bitmap = renderer.renderToBitmap(group.id, 100, 140)!;
    return bitmap.data[(y * bitmap.width + 50) * 4 + 3]! > 128;
  }

  it('默认的 4 时尖角改成斜角；设成 10 时尖出去', () => {
    // 斜角的那条边在 y ≈ 49.4（两边描边外侧在顶点处的两点连线），下面画上了、上面没有
    expect(painted(undefined, 52)).toBe(true);
    expect(painted(undefined, 47)).toBe(false);
    expect(painted(undefined, 30)).toBe(false);
    expect(painted(10, 47)).toBe(true);
    expect(painted(10, 30)).toBe(true);
    expect(painted(10, 15)).toBe(true);
  });

  it('轮廓化描边和描边的范围也按它算', () => {
    const path = ck.Path.MakeFromSVGString('M40 130L50 50L60 130')!;
    const top = (limit?: number) => {
      const stroke = { color: rgba(0, 0, 0), width: 10, ...(limit ? { miterLimit: limit } : {}) };
      const outline = strokeOutline(ck, path, stroke)!;
      const result = [outline.computeTightBounds()[1]!, strokeBounds(ck, path, stroke)!.y];
      outline.delete();
      return result.map((v) => Math.round(v));
    };
    // 斜角时顶上在 50 上面一点；尖出去时到 50 - 5 × 8.06 ≈ 10
    expect(top()[0]).toBeGreaterThan(45);
    expect(top(10)).toEqual([10, 10]);
    path.delete();
  });
});

describe('偏移路径的端点', () => {
  it('没闭合的路径外扩：平头到端点为止，圆头是半圆，方头伸出去；不给时按拐角（以前的做法）', () => {
    const line = ck.Path.MakeFromSVGString('M0 0L100 0')!;
    const out = (cap?: 'butt' | 'round' | 'square', join: 'miter' | 'round' = 'miter') => {
      const p = offsetOutline(ck, line, 10, join, cap)!;
      const result = {
        bounds: [...p.computeTightBounds()].map((v) => Math.round(v)),
        corner: p.contains(-9, -9),
        side: p.contains(-5, 0),
      };
      p.delete();
      return result;
    };
    expect(out('butt')).toEqual({ bounds: [0, -10, 100, 10], corner: false, side: false });
    expect(out('round')).toEqual({ bounds: [-10, -10, 110, 10], corner: false, side: true });
    expect(out('square')).toEqual({ bounds: [-10, -10, 110, 10], corner: true, side: true });
    expect(out(undefined)).toEqual(out('butt'));
    expect(out(undefined, 'round')).toEqual(out('round', 'round'));
    line.delete();
  });
});

describe('角度渐变', () => {
  it('从圆心指向 end 的方向开始，顺时针由第一个色标转到最后一个', () => {
    const store = DocStore.create();
    const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
    const geometry = new GeometryCache(ck, store, registry);
    const renderer = new Renderer(
      ck,
      {} as HTMLCanvasElement,
      store,
      registry,
      geometry,
      new ImageCache(ck, new AssetStore()),
    );
    const node = store.transact('rect', (tx) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [100, 100],
          cornerRadius: 0,
          fill: {
            type: 'gradient',
            kind: 'angular',
            start: { x: 0.5, y: 0.5 },
            end: { x: 1, y: 0.5 },
            stops: [
              { offset: 0, color: rgba(1, 0, 0) },
              { offset: 1, color: rgba(0, 0, 1) },
            ],
          },
          stroke: null,
        }),
      ),
    );
    const bitmap = renderer.renderToBitmap(node.id, 100, 100)!;
    const at = (x: number, y: number) => [...bitmap.data.slice((y * 100 + x) * 4, (y * 100 + x) * 4 + 3)];
    // 正右边稍往下（刚转过一点）：红；正下方（转了 1/4）：四分之一蓝；正左边（一半）：一半；正右边稍往上（快转完）：蓝
    const [r0, , b0] = at(90, 52);
    expect(r0).toBeGreaterThan(240);
    expect(b0).toBeLessThan(15);
    const [r1, , b1] = at(50, 95);
    expect(Math.abs(r1! - 191)).toBeLessThan(8);
    expect(Math.abs(b1! - 64)).toBeLessThan(8);
    const [r2, , b2] = at(5, 50);
    expect(Math.abs(r2! - 128)).toBeLessThan(8);
    expect(Math.abs(b2! - 128)).toBeLessThan(8);
    const [r3, , b3] = at(90, 47);
    expect(b3).toBeGreaterThan(240);
    expect(r3).toBeLessThan(15);
  });
});

describe('渐变描边', () => {
  it('描边按渐变上色，相对位置按节点的外框：左边的描边红、右边的蓝、中间一半', () => {
    const store = DocStore.create();
    const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
    const geometry = new GeometryCache(ck, store, registry);
    const renderer = new Renderer(
      ck,
      {} as HTMLCanvasElement,
      store,
      registry,
      geometry,
      new ImageCache(ck, new AssetStore()),
    );
    const node = store.transact('rect', (tx) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [200, 100],
          cornerRadius: 0,
          fill: null,
          stroke: {
            color: rgba(0, 1, 0),
            width: 10,
            align: 'inside',
            gradient: {
              type: 'gradient' as const,
              kind: 'linear' as const,
              start: { x: 0, y: 0.5 },
              end: { x: 1, y: 0.5 },
              stops: [
                { offset: 0, color: rgba(1, 0, 0) },
                { offset: 1, color: rgba(0, 0, 1) },
              ],
            },
          },
        }),
      ),
    );
    const bitmap = renderer.renderToBitmap(node.id, 200, 100)!;
    const at = (x: number, y: number) => [...bitmap.data.slice((y * 200 + x) * 4, (y * 200 + x) * 4 + 4)];
    const [lr, lg, lb] = at(3, 50);
    expect(lr).toBeGreaterThan(240);
    expect(lg).toBeLessThan(10);
    expect(lb).toBeLessThan(15);
    const [rr, , rb] = at(196, 50);
    expect(rb).toBeGreaterThan(240);
    expect(rr).toBeLessThan(15);
    const [mr, mg, mb] = at(100, 3);
    expect(Math.abs(mr! - 128)).toBeLessThan(6);
    expect(Math.abs(mb! - 128)).toBeLessThan(6);
    expect(mg).toBeLessThan(10);
    // 里面没有画
    expect(at(100, 50)[3]).toBe(0);
  });
});
