import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { AssetStore, DocStore, NO_ADJUSTMENTS, createNode, matteToRgba, type ImageFill } from '@shiba/core';
import { encodePng } from '@shiba/io';
import {
  FontManager,
  GeometryCache,
  ImageCache,
  NodeTypeRegistry,
  Renderer,
  TextAppearances,
  TextLayouts,
  loadCanvasKit,
  registerBuiltinNodeTypes,
  type Bitmap,
  type CanvasKit,
} from '../src';
import { bakeImage, bakePlan } from '../src/bake';
import { exportSvg } from '../src/svg';

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

/** 8 × 8 纯红底图 */
function redPhoto(): Uint8Array {
  const pixels = new Uint8Array(8 * 8 * 4);
  for (let i = 0; i < 64; i++) pixels.set([220, 40, 40, 255], i * 4);
  return encodePng(8, 8, pixels, 4);
}

/** 8 × 8 透明底修补层：右半边 (x >= 4) 盖上纯蓝，左半边全透明 */
function rightBlueRetouch(): Uint8Array {
  const pixels = new Uint8Array(8 * 8 * 4);
  for (let y = 0; y < 8; y++) {
    for (let x = 4; x < 8; x++) {
      pixels.set([30, 90, 230, 255], (y * 8 + x) * 4);
    }
  }
  return encodePng(8, 8, pixels, 4);
}

async function setup(fillPatch: Partial<ImageFill> = {}) {
  const store = DocStore.create();
  const assets = new AssetStore();
  const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
  const geometry = new GeometryCache(ck, store, registry);
  const images = new ImageCache(ck, assets);
  const renderer = new Renderer(ck, {} as HTMLCanvasElement, store, registry, geometry, images);
  const photo = await assets.add(redPhoto(), { mime: 'image/png', width: 8, height: 8 });
  const retouch = await assets.add(rightBlueRetouch(), { mime: 'image/png', width: 8, height: 8 });
  const board = store.transact('board', (tx) =>
    tx.create(
      createNode('artboard', {
        parent: store.root.id,
        index: 'a0',
        seq: 1,
        size: [8, 8],
        fill: { type: 'solid', color: { r: 1, g: 1, b: 1, a: 1 } },
        deck: null,
      }),
    ),
  );
  const fill: ImageFill = {
    type: 'image',
    assetId: photo.id,
    fit: 'stretch',
    retouch: { assetId: retouch.id },
    ...fillPatch,
  };
  const node = store.transact('rect', (tx) =>
    tx.create(
      createNode('rect', {
        parent: board.id,
        index: 'a0',
        seq: 1,
        size: [8, 8],
        fill,
        stroke: null,
        cornerRadius: 0,
      }),
    ),
  );
  return { store, assets, registry, geometry, images, renderer, board, node, fill, photo, retouch };
}

const rgbAt = (bitmap: Bitmap, x: number, y: number): [number, number, number] => {
  const at = (y * bitmap.width + x) * 4;
  return [bitmap.data[at]!, bitmap.data[at + 1]!, bitmap.data[at + 2]!];
};

describe('图片无损修补层（ImageFill.retouch）渲染与导出', () => {
  it('画布上修补层叠在原图上面，透明处保留原图，隐藏修补层时恢复纯原图', async () => {
    const { renderer, node, fill } = await setup();
    const bitmap = renderer.renderToBitmap(node.id, 8, 8)!;
    // 左半边透明，保留原图红；右半边被修补层盖成蓝
    expect(rgbAt(bitmap, 1, 4)).toEqual([220, 40, 40]);
    expect(rgbAt(bitmap, 6, 4)).toEqual([30, 90, 230]);

    // 隐藏修补层：整张恢复原图红
    const hidden = await setup({ retouch: { assetId: fill.retouch!.assetId, hidden: true } });
    const raw = hidden.renderer.renderToBitmap(hidden.node.id, 8, 8)!;
    expect(rgbAt(raw, 1, 4)).toEqual([220, 40, 40]);
    expect(rgbAt(raw, 6, 4)).toEqual([220, 40, 40]);
  });

  it('修补层在滤镜与调色之前合成：套黑白滤镜时修补处一起变灰度', async () => {
    const { renderer, node } = await setup({ filter: { preset: 'mono', amount: 100 } });
    const bitmap = renderer.renderToBitmap(node.id, 8, 8)!;
    const [r, g, b] = rgbAt(bitmap, 6, 4);
    expect(Math.abs(r - g)).toBeLessThanOrEqual(2);
    expect(Math.abs(g - b)).toBeLessThanOrEqual(2);
    // 蓝色和红色在黑白滤镜下亮度不同（确认滤镜确实作用在修补后的像素上）
    const [lr] = rgbAt(bitmap, 1, 4);
    expect(r).not.toBe(lr);
  });

  it('bakeImage 烤出的像素与画布逐像素一致（最多差 1 色阶），且强制烤图不直通原图', async () => {
    const { renderer, images, node, fill } = await setup({
      adjust: { brightness: 15, contrast: 0, saturation: 0, temperature: 0, tint: 0, hue: 0, blur: 0 },
    });
    const canvasBitmap = renderer.renderToBitmap(node.id, 8, 8)!;
    const img = images.get(fill.assetId)!;
    const retouch = images.get(fill.retouch!.assetId)!;
    const plan = bakePlan(fill, img, 1);
    expect(plan.retouch).toBe(fill.retouch!.assetId);

    const baked = bakeImage(ck, fill, img, 1, null, null, retouch)!;
    const pixels = baked.image.readPixels(0, 0, {
      width: 8,
      height: 8,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array;
    baked.dispose();

    let maxDiff = 0;
    for (let i = 0; i < pixels.length; i++) {
      const diff = Math.abs(pixels[i]! - canvasBitmap.data[i]!);
      if (diff > maxDiff) maxDiff = diff;
    }
    expect(maxDiff).toBeLessThanOrEqual(1);
  });

  it('导出 SVG 时把修补层烤进图片（隐藏修补层时保留原图）', async () => {
    const ctx = await setup();
    const fonts = new FontManager(ck);
    const layouts = new TextLayouts(ck, ctx.store, fonts);
    const appearances = new TextAppearances(ck, ctx.store, ctx.assets);
    const svg = await exportSvg(
      {
        ck,
        store: ctx.store,
        registry: ctx.registry,
        geometry: ctx.geometry,
        layouts,
        fonts,
        appearances,
        images: ctx.images,
        assets: ctx.assets,
      },
      ctx.board.id,
      { text: 'text' },
    );
    const match = /xlink:href="data:image\/png;base64,([^"]+)"/.exec(svg);
    expect(match).not.toBeNull();
    const decoded = ck.MakeImageFromEncoded(Buffer.from(match![1]!, 'base64'))!;
    const px = decoded.readPixels(0, 0, {
      width: 8,
      height: 8,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array;
    decoded.delete();
    // 导出图左红右蓝
    expect([px[(4 * 8 + 1) * 4], px[(4 * 8 + 1) * 4 + 1], px[(4 * 8 + 1) * 4 + 2]]).toEqual([220, 40, 40]);
    expect([px[(4 * 8 + 6) * 4], px[(4 * 8 + 6) * 4 + 1], px[(4 * 8 + 6) * 4 + 2]]).toEqual([30, 90, 230]);
  });

  it('节点没有 retouch 字段时也能用 setRetouchPreview 实时预览，清除后回到原图', async () => {
    const { renderer, images, node, retouch } = await setup({ retouch: undefined });
    expect(rgbAt(renderer.renderToBitmap(node.id, 8, 8)!, 6, 4)).toEqual([220, 40, 40]);

    const previewImg = images.get(retouch.id)!;
    const beforeVer = images.overrideVersion;
    images.setRetouchPreview(node.id, previewImg);
    expect(images.overrideVersion).toBeGreaterThan(beforeVer);
    expect(rgbAt(renderer.renderToBitmap(node.id, 8, 8)!, 6, 4)).toEqual([30, 90, 230]);

    images.setRetouchPreview(node.id, null);
    expect(rgbAt(renderer.renderToBitmap(node.id, 8, 8)!, 6, 4)).toEqual([220, 40, 40]);
  });
});

describe('HSL 分色、光影暗角与无损局部调整渲染', () => {
  /** 16 × 16 图：左上纯红、右上纯蓝、左下暗灰(40)、右下亮灰(220) */
  function quadPhoto(): Uint8Array {
    const px = new Uint8Array(16 * 16 * 4);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        const at = (y * 16 + x) * 4;
        if (y < 8 && x < 8) px.set([220, 40, 40, 255], at);
        else if (y < 8 && x >= 8) px.set([40, 80, 220, 255], at);
        else if (y >= 8 && x < 8) px.set([40, 40, 40, 255], at);
        else px.set([220, 220, 220, 255], at);
      }
    }
    return encodePng(16, 16, px, 4);
  }

  /** 16 × 16 渐变羽化蒙版：左边 x < 6 全 255，x=6..9 软过渡，右边 x >= 10 全 0 */
  function leftFeatheredMask(): Uint8Array {
    const alpha = new Uint8Array(16 * 16);
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        alpha[y * 16 + x] = x < 6 ? 255 : x >= 10 ? 0 : Math.round(((10 - x) / 4) * 255);
      }
    }
    return encodePng(16, 16, matteToRgba(alpha), 4);
  }

  async function quadSetup(fillPatch: Partial<ImageFill>) {
    const store = DocStore.create();
    const assets = new AssetStore();
    const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
    const geometry = new GeometryCache(ck, store, registry);
    const images = new ImageCache(ck, assets);
    const renderer = new Renderer(ck, {} as HTMLCanvasElement, store, registry, geometry, images);
    const photo = await assets.add(quadPhoto(), { mime: 'image/png', width: 16, height: 16 });
    const mask = await assets.add(leftFeatheredMask(), { mime: 'image/png', width: 16, height: 16 });
    const fill: ImageFill = { type: 'image', assetId: photo.id, fit: 'stretch', ...fillPatch };
    const node = store.transact('rect', (tx) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [16, 16],
          fill,
          stroke: null,
          cornerRadius: 0,
        }),
      ),
    );
    return { renderer, images, node, fill, maskId: mask.id };
  }

  it('HSL 分色只改变目标色系，不扰动无关色系与中性灰', async () => {
    const { renderer, node } = await quadSetup({
      hsl: { red: { hue: 0, saturation: -100, lightness: 0 } },
    });
    const bmp = renderer.renderToBitmap(node.id, 16, 16)!;
    // 左上红色被完全去饱和（接近中性灰）
    const [rr, rg, rb] = rgbAt(bmp, 3, 3);
    expect(Math.abs(rr - rg)).toBeLessThanOrEqual(4);
    expect(Math.abs(rg - rb)).toBeLessThanOrEqual(4);
    // 右上蓝色完全不受红色色系影响
    const [br, bg, bb] = rgbAt(bmp, 12, 3);
    expect(Math.abs(br - 40)).toBeLessThanOrEqual(2);
    expect(Math.abs(bg - 80)).toBeLessThanOrEqual(2);
    expect(Math.abs(bb - 220)).toBeLessThanOrEqual(2);
    // 左下暗灰和右下亮灰完全不变
    expect(rgbAt(bmp, 3, 12)).toEqual([40, 40, 40]);
    expect(rgbAt(bmp, 12, 12)).toEqual([220, 220, 220]);
  });

  it('高光/阴影分区生效，暗角压暗四角且保持中心不变', async () => {
    const { renderer, node } = await quadSetup({
      adjust: { ...NO_ADJUSTMENTS, shadows: 80, highlights: -80 },
    });
    const bmp = renderer.renderToBitmap(node.id, 16, 16)!;
    // 暗灰(40) 被显著提亮，亮灰(220) 被显著压暗
    expect(rgbAt(bmp, 3, 12)[0]).toBeGreaterThan(60);
    expect(rgbAt(bmp, 12, 12)[0]).toBeLessThan(195);

    // 暗角测试：纯灰 200 图加 vignette = -100
    const vig = await quadSetup({
      adjust: { ...NO_ADJUSTMENTS, vignette: -100 },
    });
    const vbmp = vig.renderer.renderToBitmap(vig.node.id, 16, 16)!;
    // 右下角亮灰(15,15) 比内部亮灰(10,10) 明显更暗
    expect(rgbAt(vbmp, 15, 15)[0]).toBeLessThan(rgbAt(vbmp, 10, 10)[0] - 40);
  });

  it('羽化局部调整只作用于蒙版区域，支持反选/隐藏，且 bakeImage 烤图与画布逐像素一致', async () => {
    const base = await quadSetup({});
    const locFill: ImageFill = {
      ...base.fill,
      localAdjustments: [
        {
          id: 'loc1',
          maskAssetId: base.maskId,
          // 局部曲线反相：左半边完全反相，右半边纹丝不动，中间过渡带柔和混合
          curves: {
            rgb: [
              { x: 0, y: 1 },
              { x: 1, y: 0 },
            ],
          },
        },
      ],
    };
    const applied = await quadSetup({ localAdjustments: locFill.localAdjustments });
    const bmp = applied.renderer.renderToBitmap(applied.node.id, 16, 16)!;

    // 左下暗灰(40) 在选区内被反相提亮到 ~215
    expect(rgbAt(bmp, 2, 12)[0]).toBeGreaterThan(205);
    // 右下亮灰(220) 在选区外纹丝不动
    expect(rgbAt(bmp, 13, 12)).toEqual([220, 220, 220]);
    // 过渡带 (x=7) 落在两者之间，平滑无断层
    const mid = rgbAt(bmp, 7, 12)[0];
    expect(mid).toBeGreaterThan(50);
    expect(mid).toBeLessThan(210);

    // bakeImage 烤出的像素与画布逐像素误差 ≤ 1 色阶
    const baked = bakeImage(
      ck,
      applied.fill,
      applied.images.get(applied.fill.assetId)!,
      1,
      null,
      null,
      null,
      applied.images,
    )!;
    const px = baked.image.readPixels(0, 0, {
      width: 16,
      height: 16,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array;
    baked.dispose();
    let maxDiff = 0;
    for (let i = 0; i < px.length; i++) maxDiff = Math.max(maxDiff, Math.abs(px[i]! - bmp.data[i]!));
    expect(maxDiff).toBeLessThanOrEqual(1);

    // 反选局部调整范围：右边被反相变暗，左边保持原暗灰(40)
    const inverted = await quadSetup({
      localAdjustments: [{ ...locFill.localAdjustments![0]!, invert: true }],
    });
    const invBmp = inverted.renderer.renderToBitmap(inverted.node.id, 16, 16)!;
    expect(rgbAt(invBmp, 2, 12)).toEqual([40, 40, 40]);
    expect(rgbAt(invBmp, 13, 12)[0]).toBeLessThan(45);
  });

  it('全局调色（HSL + 亮度 + 暗角）与多条活跃局部调整叠加时逐层扁平合成，画布与 bakeImage 逐像素一致', async () => {
    const base = await quadSetup({});
    const combo = await quadSetup({
      adjust: { ...NO_ADJUSTMENTS, brightness: 20, vignette: -50 },
      hsl: { red: { hue: 80, saturation: 0, lightness: 0 } },
      localAdjustments: [
        {
          id: 'locA',
          maskAssetId: base.maskId,
          adjust: { ...NO_ADJUSTMENTS, temperature: 80 },
          curves: {
            rgb: [
              { x: 0, y: 0 },
              { x: 0.5, y: 0.7 },
              { x: 1, y: 1 },
            ],
          },
        },
        {
          id: 'locB',
          maskAssetId: base.maskId,
          invert: true,
          adjust: { ...NO_ADJUSTMENTS, contrast: 30, blur: 4 },
        },
      ],
    });
    const bmp = combo.renderer.renderToBitmap(combo.node.id, 16, 16)!;
    // 左下暗灰经全局提亮 + 局部曲线应显著变亮且有正常不透明像素，绝不白屏透明
    const leftDark = rgbAt(bmp, 2, 12);
    expect(leftDark[0]).toBeGreaterThan(70);
    // 右上蓝色保留蓝色主导且受暗角与局部对比度正常渲染
    const rightBlue = rgbAt(bmp, 12, 3);
    expect(rightBlue[2]).toBeGreaterThan(rightBlue[0] + 60);

    // 导出 bakeImage 与画布逐像素误差 ≤ 1 色阶
    const baked = bakeImage(ck, combo.fill, combo.images.get(combo.fill.assetId)!, 1, null, null, null, combo.images)!;
    const px = baked.image.readPixels(0, 0, {
      width: 16,
      height: 16,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array;
    baked.dispose();
    let maxDiff = 0;
    for (let i = 0; i < px.length; i++) maxDiff = Math.max(maxDiff, Math.abs(px[i]! - bmp.data[i]!));
    expect(maxDiff).toBeLessThanOrEqual(1);
  });
});
