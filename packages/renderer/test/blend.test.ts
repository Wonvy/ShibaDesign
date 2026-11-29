import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { AssetStore, DocStore, createNode, rgba, solid, type BlendMode } from '@shiba/core';
import {
  GeometryCache,
  ImageCache,
  NodeTypeRegistry,
  Renderer,
  loadCanvasKit,
  registerBuiltinNodeTypes,
  type CanvasKit,
} from '../src';

const require = createRequire(import.meta.url);
let ck: CanvasKit;
beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

/** 画板上一块底色 (0.8, 0.6, 0.4)，上面盖一块 (0.25, 0.5, 0.75)，上面那块用 mode 混合 */
function scene(mode: BlendMode, opacity = 1) {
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
  const ids = store.transact('scene', (tx) => {
    const board = tx.create(
      createNode('artboard', {
        parent: store.root.id,
        index: 'a0',
        seq: 1,
        size: [40, 40],
        fill: solid(rgba(0.8, 0.6, 0.4)),
        deck: null,
      }),
    );
    const top = tx.create(
      createNode('rect', {
        parent: board.id,
        index: 'a0',
        seq: 1,
        size: [40, 40],
        fill: solid(rgba(0.25, 0.5, 0.75)),
        stroke: null,
        cornerRadius: 0,
        blendMode: mode,
        opacity,
      }),
    );
    return { board: board.id, top: top.id };
  });
  return { store, renderer, ...ids };
}

function centre(mode: BlendMode): number[] {
  const { renderer, board } = scene(mode);
  const bitmap = renderer.renderToBitmap(board, 40, 40)!;
  const i = (20 * bitmap.width + 20) * 4;
  return [...bitmap.data.slice(i, i + 3)];
}

function near(actual: number[], expected: number[]): void {
  actual.forEach((v, i) => expect(Math.abs(v - expected[i]!), `通道 ${i}：${v}`).toBeLessThanOrEqual(2));
}

describe('Photoshop 独有的混合模式', () => {
  it('按公式混合：线性加深、线性减淡、减去、划分、亮光、线性光、点光、实色混合、深色、浅色', () => {
    // 底 (0.8, 0.6, 0.4)，混 (0.25, 0.5, 0.75)
    near(centre('linear-burn'), [13, 26, 38]);
    near(centre('linear-dodge'), [255, 255, 255]);
    near(centre('subtract'), [140, 26, 0]);
    near(centre('divide'), [255, 255, 136]);
    near(centre('vivid-light'), [153, 153, 204]);
    near(centre('linear-light'), [77, 153, 230]);
    near(centre('pin-light'), [128, 153, 128]);
    near(centre('hard-mix'), [255, 255, 255]);
    // 三个通道加起来：混 1.5 < 底 1.8，深色取混、浅色取底
    near(centre('darker-color'), [64, 128, 191]);
    near(centre('lighter-color'), [204, 153, 102]);
  });

  it('溶解：不透明度 50% 时大约一半的像素是上面的颜色、一半是下面的，没有混在一起的', () => {
    const { renderer, board } = scene('dissolve', 0.5);
    const bitmap = renderer.renderToBitmap(board, 40, 40)!;
    let top = 0;
    let bottom = 0;
    for (let i = 0; i < bitmap.data.length; i += 4) {
      const r = bitmap.data[i]!;
      if (Math.abs(r - 64) <= 2) top++;
      else if (Math.abs(r - 204) <= 2) bottom++;
    }
    expect(top + bottom).toBe(40 * 40);
    expect(top / (top + bottom)).toBeGreaterThan(0.35);
    expect(top / (top + bottom)).toBeLessThan(0.65);
  });

  it('导出用的烤图：画到这个节点为止，连同下面的底色一起，范围是画出来的范围', () => {
    const { renderer, top } = scene('linear-burn');
    const patch = renderer.renderComposite(top, 1)!;
    expect(patch.box).toEqual({ x: -1, y: -1, w: 42, h: 42 });
    const image = ck.MakeImageFromEncoded(patch.png)!;
    const pixels = image.readPixels(0, 0, {
      width: image.width(),
      height: image.height(),
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    })!;
    const i = (21 * image.width() + 21) * 4;
    near([...pixels.slice(i, i + 3)], [13, 26, 38]);
    image.delete();
  });
});
