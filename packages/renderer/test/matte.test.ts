import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { AssetStore, DocStore, createNode, matteToRgba, type ImageFill } from '@shiba/core';
import { encodePng } from '@shiba/io';
import {
  GeometryCache,
  ImageCache,
  NodeTypeRegistry,
  Renderer,
  loadCanvasKit,
  registerBuiltinNodeTypes,
  type Bitmap,
  type CanvasKit,
} from '../src';
import { bakeImage, bakePlan } from '../src/bake';

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

/** 8 × 4 的图：每列颜色不同 */
function photo(): Uint8Array {
  const pixels = new Uint8Array(8 * 4 * 3);
  for (let y = 0; y < 4; y++) for (let x = 0; x < 8; x++) pixels.set([200, x * 30, 255 - x * 30], (y * 8 + x) * 3);
  return encodePng(8, 4, pixels, 3);
}

/** 4 × 2 的蒙版（图片的一半大小）：左边两列留下，右边两列去掉 */
function halfMatte(): Uint8Array {
  return encodePng(4, 2, matteToRgba(new Uint8Array([255, 255, 0, 0, 255, 255, 0, 0])), 4);
}

async function setup(size: [number, number], fill: Partial<ImageFill>) {
  const store = DocStore.create();
  const assets = new AssetStore();
  const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
  const geometry = new GeometryCache(ck, store, registry);
  const images = new ImageCache(ck, assets);
  const renderer = new Renderer(ck, {} as HTMLCanvasElement, store, registry, geometry, images);
  const image = await assets.add(photo(), { mime: 'image/png', width: 8, height: 4 });
  const matte = await assets.add(halfMatte(), { mime: 'image/png', width: 4, height: 2 });
  const imageFill: ImageFill = {
    type: 'image',
    assetId: image.id,
    fit: 'stretch',
    matte: { assetId: matte.id },
    ...fill,
  };
  const node = store.transact('rect', (tx) =>
    tx.create(
      createNode('rect', {
        parent: store.root.id,
        index: 'a0',
        seq: 1,
        size,
        fill: imageFill,
        stroke: null,
        cornerRadius: 0,
      }),
    ),
  );
  return { renderer, images, node, fill: imageFill, matteId: matte.id };
}

const alphaAt = (bitmap: Bitmap, x: number, y: number) => bitmap.data[(y * bitmap.width + x) * 4 + 3]!;

describe('去背景的蒙版', () => {
  it('画布上按蒙版去掉背景，蒙版拉伸到图片大小', async () => {
    const { renderer, node } = await setup([8, 4], {});
    const bitmap = renderer.renderToBitmap(node.id, 8, 4)!;
    for (let y = 0; y < 4; y++) {
      expect(alphaAt(bitmap, 0, y)).toBe(255);
      expect(alphaAt(bitmap, 1, y)).toBe(255);
      expect(alphaAt(bitmap, 6, y)).toBe(0);
      expect(alphaAt(bitmap, 7, y)).toBe(0);
    }
    // 留下的部分颜色不变
    expect([...bitmap.data.slice(0, 3)]).toEqual([200, 0, 255]);
  });

  it('隐藏蒙版时显示原图', async () => {
    const { renderer, node, fill } = await setup([8, 4], {});
    const hidden = await setup([8, 4], { matte: { ...fill.matte!, hidden: true } });
    expect(alphaAt(hidden.renderer.renderToBitmap(hidden.node.id, 8, 4)!, 7, 0)).toBe(255);
    expect(alphaAt(renderer.renderToBitmap(node.id, 8, 4)!, 7, 0)).toBe(0);
  });

  it('蒙版跟着图片在形状里的位置走（铺满、平移）', async () => {
    // 4 × 4 的框铺满 8 × 4 的图：显示图片的第 2 到 5 列，正好是蒙版从留下到去掉的过渡（蒙版放大两倍，双线性插值）
    const middle = await setup([4, 4], { fit: 'cover' });
    const a = middle.renderer.renderToBitmap(middle.node.id, 4, 4)!;
    expect([0, 1, 2, 3].map((x) => alphaAt(a, x, 1))).toEqual([255, 191, 64, 0]);
    // 推到最右：显示左边四列，留下（最右一列开始过渡）
    const left = await setup([4, 4], { fit: 'cover', panX: 1 });
    const b = left.renderer.renderToBitmap(left.node.id, 4, 4)!;
    expect([0, 1, 2, 3].map((x) => alphaAt(b, x, 1))).toEqual([255, 255, 255, 191]);
    // 推到最左：显示右边四列，去掉
    const right = await setup([4, 4], { fit: 'cover', panX: -1 });
    const c = right.renderer.renderToBitmap(right.node.id, 4, 4)!;
    expect([0, 1, 2, 3].map((x) => alphaAt(c, x, 1))).toEqual([64, 0, 0, 0]);
  });

  it('导出时烤进像素，和画布上一样（连同调色、滤镜）', async () => {
    const { renderer, images, node, fill, matteId } = await setup([8, 4], {
      adjust: { brightness: 10, contrast: 20, saturation: -30, temperature: 15, tint: 0, hue: 0, blur: 0, sharpen: 60 },
      filter: { preset: 'film', amount: 70 },
    });
    const canvas = renderer.renderToBitmap(node.id, 8, 4)!;
    const baked = bakeImage(ck, fill, images.get(fill.assetId)!, 1, null, images.get(matteId))!;
    const pixels = baked.image.readPixels(0, 0, {
      width: 8,
      height: 4,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array;
    baked.dispose();
    let max = 0;
    for (let i = 0; i < pixels.length; i++) {
      // 完全透明的像素颜色没有意义
      if (pixels[(i >> 2) * 4 + 3] === 0 && canvas.data[(i >> 2) * 4 + 3] === 0) continue;
      max = Math.max(max, Math.abs(pixels[i]! - canvas.data[i]!));
    }
    expect(max).toBeLessThanOrEqual(1);
    expect(pixels[7 * 4 + 3]).toBe(0);
  });

  it('有蒙版时一定要烤（不能原样嵌入），隐藏时不算', async () => {
    const { images, fill, matteId } = await setup([8, 4], {});
    const image = images.get(fill.assetId)!;
    const plan = bakePlan(fill, image, 1);
    expect(plan.matte).toBe(matteId);
    const plain = bakePlan({ ...fill, matte: undefined }, image, 1);
    expect(plain.matte).toBeNull();
    expect(plan.key).not.toBe(plain.key);
    expect(bakePlan({ ...fill, matte: { assetId: matteId, hidden: true } }, image, 1).matte).toBeNull();
    // 没给蒙版图片（还没解码好）：按原图
    const unmasked = bakeImage(ck, fill, image, 1);
    expect(unmasked!.image).toBe(image);
  });

  it('画笔边画边看：图片缓存可以临时顶替一个资源', async () => {
    const { renderer, images, node, matteId } = await setup([8, 4], {});
    const surface = ck.MakeSurface(4, 2)!;
    surface.getCanvas().clear(ck.WHITE);
    const full = surface.makeImageSnapshot();
    images.setOverride(matteId, full);
    expect(alphaAt(renderer.renderToBitmap(node.id, 8, 4)!, 7, 0)).toBe(255);
    images.setOverride(matteId, null);
    expect(alphaAt(renderer.renderToBitmap(node.id, 8, 4)!, 7, 0)).toBe(0);
    full.delete();
    surface.delete();
  });
});
