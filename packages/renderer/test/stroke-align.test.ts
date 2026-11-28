import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { AssetStore, DocStore, createNode, rgba, solid, type SceneNode, type Stroke } from '@shiba/core';
import {
  GeometryCache,
  ImageCache,
  NodeTypeRegistry,
  Renderer,
  loadCanvasKit,
  registerBuiltinNodeTypes,
  strokeOutline,
  type CanvasKit,
} from '../src';

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

const W = 300;
const H = 200;
const black = rgba(0, 0, 0);

/** 白底的 300 × 200 画板里放一个 (100, 50) 起、100 × 100 的形状，只有描边 */
function setup(type: 'rect' | 'ellipse', stroke: Stroke, extra: Record<string, unknown> = {}) {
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
  const board = store.transact('board', (tx) =>
    tx.create(
      createNode('artboard', {
        parent: store.root.id,
        index: 'a0',
        seq: 1,
        size: [W, H],
        fill: solid(rgba(1, 1, 1)),
        deck: null,
      }),
    ),
  );
  const shape = store.transact('shape', (tx) =>
    tx.create(
      createNode(type, {
        parent: board.id,
        index: 'a0',
        seq: 1,
        size: [100, 100],
        transform: [1, 0, 0, 1, 100, 50],
        fill: null,
        stroke,
        ...extra,
      } as never),
    ),
  ) as SceneNode;
  return { store, geometry, renderer, board, shape };
}

/** 画板画出来的像素（不透明度通道之外取红色通道：0 是黑，255 是白） */
function canvasPixels(env: ReturnType<typeof setup>): Uint8ClampedArray {
  const bitmap = env.renderer.renderToBitmap(env.board.id, W, H)!;
  expect([bitmap.width, bitmap.height]).toEqual([W, H]);
  return bitmap.data;
}

/** 导出时用的那块"描边区域"填成黑色画出来的像素 */
function regionPixels(env: ReturnType<typeof setup>, stroke: Stroke, align: 'inside' | 'outside'): Uint8ClampedArray {
  const region = strokeOutline(ck, env.geometry.outlineOf(env.shape), stroke, align)!;
  const surface = ck.MakeSurface(W, H)!;
  const canvas = surface.getCanvas();
  canvas.clear(ck.WHITE);
  canvas.translate(100, 50);
  const paint = new ck.Paint();
  paint.setAntiAlias(true);
  paint.setColor(ck.BLACK);
  canvas.drawPath(region, paint);
  const pixels = canvas.readPixels(0, 0, {
    width: W,
    height: H,
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  })!;
  paint.delete();
  surface.delete();
  region.delete();
  return new Uint8ClampedArray(pixels);
}

const dark = (pixels: Uint8ClampedArray, x: number, y: number): boolean => pixels[(y * W + x) * 4]! < 128;

/** 两张图红色通道差得多的像素占多少、最大差多少 */
function compare(a: Uint8ClampedArray, b: Uint8ClampedArray): { share: number; max: number } {
  let different = 0;
  let max = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.abs(a[i]! - b[i]!);
    if (d > 8) different++;
    max = Math.max(max, d);
  }
  return { share: different / (W * H), max };
}

describe('描边的位置', () => {
  it('内侧描边全在形状里面，外侧全在外面，居中各占一半', () => {
    const stroke = (align?: Stroke['align']): Stroke => ({ color: black, width: 10, align });
    // 形状的左边在 x = 100；看 y = 100 这一行
    const center = canvasPixels(setup('rect', stroke()));
    expect([dark(center, 96, 100), dark(center, 103, 100), dark(center, 92, 100), dark(center, 108, 100)]).toEqual([
      true,
      true,
      false,
      false,
    ]);
    const inside = canvasPixels(setup('rect', stroke('inside')));
    expect([dark(inside, 97, 100), dark(inside, 102, 100), dark(inside, 108, 100), dark(inside, 112, 100)]).toEqual([
      false,
      true,
      true,
      false,
    ]);
    const outside = canvasPixels(setup('rect', stroke('outside')));
    expect([dark(outside, 88, 100), dark(outside, 92, 100), dark(outside, 98, 100), dark(outside, 103, 100)]).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  it('画出来的范围：内侧不伸出形状，外侧伸出一整个描边宽', () => {
    const inside = setup('rect', { color: black, width: 10, align: 'inside' });
    expect(inside.geometry.drawnBounds(inside.shape)).toEqual({ x: 0, y: 0, w: 100, h: 100 });
    const outside = setup('rect', { color: black, width: 10, align: 'outside' });
    const b = outside.geometry.drawnBounds(outside.shape);
    expect([b.x, b.y, b.w, b.h]).toEqual([-10, -10, 120, 120]);
  });

  it('导出用的描边区域和画布上画的一样（圆角、椭圆、虚线）', () => {
    const cases: { type: 'rect' | 'ellipse'; stroke: Stroke; extra?: Record<string, unknown> }[] = [
      { type: 'rect', stroke: { color: black, width: 12, align: 'inside' }, extra: { cornerRadius: 24 } },
      { type: 'rect', stroke: { color: black, width: 12, align: 'outside' }, extra: { cornerRadius: 24 } },
      { type: 'ellipse', stroke: { color: black, width: 8, align: 'outside', dash: [20, 10] } },
      { type: 'ellipse', stroke: { color: black, width: 8, align: 'inside', dash: [20, 10] } },
    ];
    for (const { type, stroke, extra } of cases) {
      const env = setup(type, stroke, extra);
      const { share, max } = compare(
        canvasPixels(env),
        regionPixels(env, stroke, stroke.align as 'inside' | 'outside'),
      );
      // 只在边缘的抗锯齿上有差别：画布是"描边 + 裁剪"两次抗锯齿，导出是一条路径一次抗锯齿。
      // 虚线另外在每一段的端头差不到半个像素：画布用 Skia 自带的虚线，导出用 path-ops.ts 自己拆的虚线
      // （和"轮廓化描边"一样），两边量曲线长度的精度不同。
      // 实测（差超过 8 个色阶的像素占比 / 最大差）：圆角矩形内侧 0.01% / 14，外侧 0.21% / 47，
      // 椭圆虚线外侧 0.76% / 136，内侧 0.67% / 114
      expect(share).toBeLessThan(stroke.dash ? 0.012 : 0.005);
      expect(max).toBeLessThan(160);
    }
  });

  it('开放路径的描边总是居中', () => {
    const env = setup('rect', { color: black, width: 10, align: 'inside' });
    const store = env.store;
    const line = store.transact('line', (tx) =>
      tx.create(
        createNode('path', {
          parent: env.board.id,
          index: 'a1',
          seq: 1,
          size: [100, 0],
          transform: [1, 0, 0, 1, 100, 180],
          subpaths: [
            {
              closed: false,
              anchors: [
                { x: 0, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
                { x: 100, y: 0, inX: 100, inY: 0, outX: 100, outY: 0 },
              ],
            },
          ],
          fillRule: 'nonzero',
          fill: null,
          stroke: { color: black, width: 10, align: 'inside' },
        } as never),
      ),
    );
    const pixels = canvasPixels(env);
    expect([dark(pixels, 150, 177), dark(pixels, 150, 183)]).toEqual([true, true]);
    expect(env.geometry.drawnBounds(line).h).toBeCloseTo(10, 5);
  });
});
