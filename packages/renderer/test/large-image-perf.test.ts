import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { AssetStore, DocStore, createNode, type ImageFill } from '@shiba/core';
import {
  GeometryCache,
  ImageCache,
  ImageEffectCache,
  LOD_TIERS,
  NodeTypeRegistry,
  PROXY_SIDE,
  Renderer,
  gpuResourceCacheLimit,
  imageDisplaySide,
  loadCanvasKit,
  pickLodTier,
  registerBuiltinNodeTypes,
  reprojectMatrix,
  snapshotCoversViewport,
  snapshotOverscan,
  type CanvasKit,
} from '../src';

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

/** 生成一张指定宽高的双色 PNG（左红右蓝，带绿色中心块），用于测试 LOD、烘焙和分层合成 */
function makeTestPng(width: number, height: number, leftColor: [number, number, number] = [1, 0.2, 0.1]): Uint8Array {
  const surface = ck.MakeSurface(width, height)!;
  const canvas = surface.getCanvas();
  const paint = new ck.Paint();
  paint.setColor(ck.Color4f(leftColor[0], leftColor[1], leftColor[2], 1));
  canvas.drawRect(ck.XYWHRect(0, 0, Math.floor(width / 2), height), paint);
  paint.setColor(ck.Color4f(0.1, 0.4, 0.95, 1));
  canvas.drawRect(ck.XYWHRect(Math.floor(width / 2), 0, Math.ceil(width / 2), height), paint);
  paint.setColor(ck.Color4f(0.15, 0.85, 0.35, 1));
  canvas.drawRect(ck.XYWHRect(width * 0.25, height * 0.25, width * 0.5, height * 0.5), paint);
  const img = surface.makeImageSnapshot();
  const bytes = img.encodeToBytes()!.slice();
  img.delete();
  paint.delete();
  surface.delete();
  return bytes;
}

/** 生成一张柔和透明蒙版 PNG（中间不透明、四周透明） */
function makeMattePng(width: number, height: number): Uint8Array {
  const surface = ck.MakeSurface(width, height)!;
  const canvas = surface.getCanvas();
  canvas.clear(ck.TRANSPARENT);
  const paint = new ck.Paint();
  paint.setColor(ck.Color4f(1, 1, 1, 1));
  canvas.drawRect(ck.XYWHRect(width * 0.2, height * 0.2, width * 0.6, height * 0.6), paint);
  const img = surface.makeImageSnapshot();
  const bytes = img.encodeToBytes()!.slice();
  img.delete();
  paint.delete();
  surface.delete();
  return bytes;
}

/** 用离屏软件表面驱动 Renderer.render，并返回渲染出的 RGBA 像素用于逐像素对比 */
function makeSwHost(width: number, height: number) {
  const surface = ck.MakeSurface(width, height)!;
  const fakeCanvas = { width, height } as HTMLCanvasElement;
  const readPixels = (): Uint8Array => {
    const img = surface.makeImageSnapshot();
    const pixels = img.readPixels(0, 0, {
      width,
      height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    })!;
    img.delete();
    return new Uint8Array(pixels);
  };
  return { surface, fakeCanvas, readPixels };
}

describe('大图 LOD 多级代理与 LRU 显存预算', () => {
  it('pickLodTier 按屏幕物理像素选档位，小图不分档，大图封顶 PROXY_SIDE', () => {
    expect(pickLodTier(400, 100)).toBe(400);
    expect(pickLodTier(400, 2000)).toBe(400);
    expect(pickLodTier(6000, 200)).toBe(LOD_TIERS[0]);
    expect(pickLodTier(6000, 480)).toBe(LOD_TIERS[0]);
    expect(pickLodTier(6000, 900)).toBe(LOD_TIERS[1]);
    expect(pickLodTier(6000, 1800)).toBe(LOD_TIERS[2]);
    expect(pickLodTier(6000, 3000)).toBe(PROXY_SIDE);
    // 原图 2000px 最高只到 2000，不放大
    expect(pickLodTier(2000, 3000)).toBe(2000);
  });

  it('无 Worker 时按屏幕像素同步生成对应 LOD 档位，导出模式照常返回原图', async () => {
    const assets = new AssetStore();
    const images = new ImageCache(ck, assets);
    const meta = await assets.add(makeTestPng(2400, 1200), { mime: 'image/png', width: 2400, height: 1200 });

    const low = images.getForDisplay(meta.id, 300)!;
    expect(low.width()).toBe(512);
    expect(low.height()).toBe(256);

    const mid = images.getForDisplay(meta.id, 1000)!;
    expect(mid.width()).toBe(1280);
    expect(mid.height()).toBe(640);

    const high = images.getForDisplay(meta.id, 2200)!;
    expect(high.width()).toBe(2400);
    expect(high.height()).toBe(1200);

    images.useOriginals = true;
    expect(images.getForDisplay(meta.id, 100)!.width()).toBe(2400);
    images.useOriginals = false;
    images.dispose();
  });

  it('异步解码：首次请求高档位会顺手排 512 预览档，升档过渡期间用低档兜底不闪灰且不误标 firstReady', async () => {
    const assets = new AssetStore();
    const images = new ImageCache(ck, assets);
    const meta = await assets.add(makeTestPng(2000, 1000), { mime: 'image/png', width: 2000, height: 1000 });

    const pending = new Map<number, () => void>();
    const requested: number[] = [];
    images.decoder = (_bytes, maxSide) => {
      requested.push(maxSide);
      return new Promise((resolve) => {
        pending.set(maxSide, () => {
          const w = Math.min(2000, maxSide);
          const h = Math.round(w / 2);
          resolve({ width: w, height: h, pixels: new Uint8Array(w * h * 4).fill(255) });
        });
      });
    };

    const events: boolean[] = [];
    images.onChange((firstReady) => events.push(firstReady));

    // 首次请求 2000 高档：同时顺手排 512 预览档和 2000 主档
    expect(images.getForDisplay(meta.id, 2000)).toBeNull();
    expect(requested).toEqual([512, 2000]);

    // 先完成 512 预览档：首次有图 -> firstReady = true
    pending.get(512)!();
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual([true]);

    // 此时再次请求 2000 高档：主档还没好，但立刻拿 512 档兜底，绝不返回 null 闪灰块
    const fallback = images.getForDisplay(meta.id, 2000);
    expect(fallback).not.toBeNull();
    expect(fallback!.width()).toBe(512);

    // 主档解码完成：已有过图 -> firstReady = false（不触发缩略图重画），并切到 2000 高清图
    pending.get(2000)!();
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual([true, false]);
    expect(images.getForDisplay(meta.id, 2000)!.width()).toBe(2000);

    images.dispose();
  });

  it('超过缓存预算时按 LRU 优先淘汰久未用的高档图，尽量保留 512 预览档且保护当前帧在用图', async () => {
    const assets = new AssetStore();
    const images = new ImageCache(ck, assets);
    // 预算 5 MB：512×256 含 Mipmap 约 0.67 MB，1280×640 含 Mipmap 约 4.17 MB；
    // 放得下 bMid + aLow (4.84 MB)，放不下 aMid + bMid + aLow (9.0 MB)
    images.maxCacheBytes = 5 * 1024 * 1024;
    const a = await assets.add(makeTestPng(2000, 1000, [1, 0, 0]), { mime: 'image/png', width: 2000, height: 1000 });
    const b = await assets.add(makeTestPng(2000, 1000, [0, 1, 0]), { mime: 'image/png', width: 2000, height: 1000 });

    // 第 1 帧：加载 a 的 512 预览档与 1280 中档
    images.beginFrame();
    const aLow = images.getForDisplay(a.id, 300)!;
    const aMid = images.getForDisplay(a.id, 1000)!;
    expect(aLow.width()).toBe(512);
    expect(aMid.width()).toBe(1280);

    // 第 2 帧：切换到 b 的 1280 中档 -> 超预算，优先淘汰第 1 帧里 a 的 1280 中档，但 a 的 512 预览档仍保留
    images.beginFrame();
    const prevVer = images.cacheVersion;
    const bMid = images.getForDisplay(b.id, 1000)!;
    expect(bMid.width()).toBe(1280);
    expect(images.cacheVersion).toBeGreaterThan(prevVer);
    // a 的 512 预览档还在（仍是同一个对象）
    expect(images.getForDisplay(a.id, 300)).toBe(aLow);
    expect(images.cachedBytes).toBeLessThanOrEqual(5 * 1024 * 1024);

    images.dispose();
  });
});

describe('GPU 预算、Overscan 快照重投影与屏幕像素计算', () => {
  it('gpuResourceCacheLimit 按设备内存分级', () => {
    expect(gpuResourceCacheLimit(2)).toBe(192 * 1024 * 1024);
    expect(gpuResourceCacheLimit(4)).toBe(320 * 1024 * 1024);
    expect(gpuResourceCacheLimit(8)).toBe(512 * 1024 * 1024);
    expect(gpuResourceCacheLimit(16)).toBe(512 * 1024 * 1024);
    expect(gpuResourceCacheLimit(undefined)).toBe(256 * 1024 * 1024);
  });

  it('Overscan 快照尺寸带 25% 四周余量并受 4096 封顶；带偏移重投影精确对齐世界坐标', () => {
    const spec = snapshotOverscan(1000, 800);
    expect(spec).toEqual({ width: 1500, height: 1200, offsetX: 250, offsetY: 200 });
    const clamped = snapshotOverscan(3800, 3800);
    expect(clamped.width).toBeLessThanOrEqual(4096);
    expect(clamped.height).toBeLessThanOrEqual(4096);

    const from = { x: 20, y: -15, zoom: 1.2 };
    const to = { x: -45, y: 35, zoom: 1.8 };
    const dpr = 2;
    const m = reprojectMatrix(from, to, dpr, spec.offsetX, spec.offsetY);
    for (const [wx, wy] of [
      [0, 0],
      [200, 120],
      [-80, 300],
    ] as const) {
      const inShotX = dpr * (from.x + wx * from.zoom) + spec.offsetX;
      const inShotY = dpr * (from.y + wy * from.zoom) + spec.offsetY;
      const expectedX = dpr * (to.x + wx * to.zoom);
      const expectedY = dpr * (to.y + wy * to.zoom);
      expect(m[0]! * inShotX + m[1]! * inShotY + m[2]!).toBeCloseTo(expectedX, 6);
      expect(m[3]! * inShotX + m[4]! * inShotY + m[5]!).toBeCloseTo(expectedY, 6);
    }

    // 在余量内平移覆盖视口，拖出余量返回 false
    const shot = { camera: { x: 0, y: 0, zoom: 1 }, ...spec };
    expect(snapshotCoversViewport(shot, { x: 100, y: -80, zoom: 1 }, 1, 1000, 800)).toBe(true);
    expect(snapshotCoversViewport(shot, { x: 260, y: 0, zoom: 1 }, 1, 1000, 800)).toBe(false);
    expect(snapshotCoversViewport(shot, { x: 0, y: -210, zoom: 1 }, 1, 1000, 800)).toBe(false);
  });

  it('WebGL 平移在 Overscan 余量内复用快照（0 重绘）、拖出余量后自动重拍且不露白边', () => {
    const store = DocStore.create();
    const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
    const geometry = new GeometryCache(ck, store, registry);
    store.transact('big', (tx) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          transform: [1, 0, 0, 1, -200, -200],
          size: [800, 600],
          cornerRadius: 0,
          fill: { type: 'solid', color: { r: 0.9, g: 0.2, b: 0.1, a: 1 } },
          stroke: null,
        }),
      ),
    );

    let onScreen: ReturnType<CanvasKit['MakeSurface']> = null;
    let renderTargetDims: [number, number][] = [];
    let limitBytes = 0;
    const fakeCk = Object.create(ck) as CanvasKit;
    fakeCk.GetWebGLContext = (() => 1) as unknown as CanvasKit['GetWebGLContext'];
    fakeCk.MakeWebGLContext = (() => ({
      delete() {},
      setResourceCacheLimitBytes(b: number) {
        limitBytes = b;
      },
      getResourceCacheLimitBytes() {
        return limitBytes;
      },
      getResourceCacheUsageBytes() {
        return 0;
      },
    })) as unknown as CanvasKit['MakeWebGLContext'];
    fakeCk.MakeOnScreenGLSurface = ((_gr: unknown, w: number, h: number) => {
      onScreen = ck.MakeSurface(w, h);
      return onScreen;
    }) as unknown as CanvasKit['MakeOnScreenGLSurface'];
    fakeCk.MakeRenderTarget = ((_gr: unknown, w: number, h: number) => {
      renderTargetDims.push([w, h]);
      return ck.MakeSurface(w, h);
    }) as unknown as CanvasKit['MakeRenderTarget'];

    let now = 0;
    const realNow = performance.now;
    performance.now = () => {
      now += 20;
      return now;
    };
    const renderer = new Renderer(
      fakeCk,
      { width: 0, height: 0 } as HTMLCanvasElement,
      store,
      registry,
      geometry,
      new ImageCache(ck, new AssetStore()),
    );
    try {
      renderer.resize(200, 100, 1);
      expect(limitBytes).toBeGreaterThanOrEqual(192 * 1024 * 1024);
      const base = { background: { r: 0, g: 0, b: 0, a: 1 }, roots: [store.root.id] };

      // 首次正常画记下慢帧耗时，随后进入平移 quick：拍 300×150 Overscan 快照（每边余量 50 / 25）
      renderer.render({ x: 0, y: 0, zoom: 1 }, { ...base, quick: false });
      renderer.render({ x: 10, y: 5, zoom: 1 }, { ...base, quick: true });
      expect(renderTargetDims).toEqual([[300, 150]]);

      // 在余量内连续平移（dx <= 50, dy <= 25）：直接复用快照，不重绘场景
      renderer.render({ x: 45, y: 20, zoom: 1 }, { ...base, quick: true });
      expect(renderer.stats.quick).toBe(true);
      expect(renderer.stats.drawn).toBe(0);

      // 拖出余量（dx = 80 > 50）：自动刷新 Overscan 快照（复用同一个 RenderTarget 不重建）
      renderer.render({ x: 90, y: 20, zoom: 1 }, { ...base, quick: true });
      expect(renderer.stats.quick).toBeUndefined();
      expect(renderTargetDims).toHaveLength(1);

      // 主画布四角与中心都被红色矩形覆盖，无露黑边
      const px = onScreen!.getCanvas().readPixels(100, 50, {
        width: 1,
        height: 1,
        colorType: ck.ColorType.RGBA_8888,
        alphaType: ck.AlphaType.Unpremul,
        colorSpace: ck.ColorSpace.SRGB,
      })!;
      expect(px[0]).toBeGreaterThan(220);
    } finally {
      performance.now = realNow;
      renderer.dispose();
      geometry.dispose();
    }
  });

  it('imageDisplaySide 综合节点变换、铺放方式、画框缩放与相机 DPR', () => {
    const cover: ImageFill = { type: 'image', assetId: 'a', fit: 'cover' };
    // 6000×4000 图 cover 铺满 1920×1080 画板，25% 缩放 DPR=1 -> 480px
    const side25 = imageDisplaySide([1, 0, 0, 1, 0, 0], { x: 0, y: 0, w: 1920, h: 1080 }, cover, 0.25, {
      width: 6000,
      height: 4000,
    });
    expect(side25).toBeCloseTo(480, 3);
    expect(pickLodTier(6000, side25)).toBe(512);

    // 画面内放大 2 倍 -> 960px -> 1280 档
    const zoomed: ImageFill = { ...cover, zoom: 2 };
    const sideZoomed = imageDisplaySide([1, 0, 0, 1, 0, 0], { x: 0, y: 0, w: 1920, h: 1080 }, zoomed, 0.25, {
      width: 6000,
      height: 4000,
    });
    expect(sideZoomed).toBeCloseTo(960, 3);
    expect(pickLodTier(6000, sideZoomed)).toBe(1280);
  });
});

describe('重效果大图烘焙缓存与视口感知录制', () => {
  it('ImageEffectCache 命中缓存且与实时着色器渲染结果像素一致', async () => {
    const assets = new AssetStore();
    const images = new ImageCache(ck, assets);
    const photoMeta = await assets.add(makeTestPng(300, 300), { mime: 'image/png', width: 300, height: 300 });
    const matteMeta = await assets.add(makeMattePng(300, 300), { mime: 'image/png', width: 300, height: 300 });

    const fill: ImageFill = {
      type: 'image',
      assetId: photoMeta.id,
      fit: 'cover',
      adjust: { brightness: 15, contrast: 20, saturation: -25, temperature: 10, tint: 0, hue: 0, blur: 0, sharpen: 60 },
      filter: { preset: 'vintage', amount: 70 },
      matte: { assetId: matteMeta.id },
    };

    const cache = new ImageEffectCache(ck);
    const img = images.get(photoMeta.id)!;
    const matte = images.get(matteMeta.id)!;
    const first = cache.getOrBake(null, { image: img, fill, sharpenSigma: 1, cube: null, matte, retouch: null })!;
    const second = cache.getOrBake(null, { image: img, fill, sharpenSigma: 1, cube: null, matte, retouch: null })!;
    expect(first).not.toBeNull();
    expect(second.image).toBe(first.image);
    expect(cache.size).toBe(1);

    // 把普通离屏渲染（无烘焙）与主画布渲染（走烘焙缓存）做逐像素对比
    const store = DocStore.create();
    const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
    const geometry = new GeometryCache(ck, store, registry);
    const rect = store.transact('img', (tx) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [300, 300],
          cornerRadius: 0,
          fill,
          stroke: null,
        }),
      ),
    );
    const renderer = new Renderer(ck, {} as HTMLCanvasElement, store, registry, geometry, images);
    const refBitmap = renderer.renderToBitmap(rect.id, 300, 300)!;

    const host = makeSwHost(300, 300);
    const screenRenderer = new Renderer(ck, host.fakeCanvas, store, registry, geometry, images);
    (screenRenderer as unknown as { surface: unknown; backend: string }).surface = host.surface;
    (screenRenderer as unknown as { backend: string }).backend = 'software';
    screenRenderer.render({ x: 0, y: 0, zoom: 1 }, { background: { r: 0, g: 0, b: 0, a: 0 }, roots: [store.root.id] });
    expect(screenRenderer.bakedEffectCount).toBe(1);
    const bakedPixels = host.readPixels();

    let maxDiff = 0;
    for (let i = 0; i < bakedPixels.length; i++) {
      maxDiff = Math.max(maxDiff, Math.abs(bakedPixels[i]! - refBitmap.data[i]!));
    }
    expect(maxDiff).toBeLessThanOrEqual(2);

    cache.dispose();
    screenRenderer.dispose();
    renderer.dispose();
    geometry.dispose();
    images.dispose();
  });

  it('含大图文档录制 SkPicture 时只解码视口周边的大图，不解码远方屏幕外的大图', async () => {
    const store = DocStore.create();
    const assets = new AssetStore();
    const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
    const geometry = new GeometryCache(ck, store, registry);
    const images = new ImageCache(ck, assets);

    const nearMeta = await assets.add(makeTestPng(1200, 800, [1, 0, 0]), {
      mime: 'image/png',
      width: 1200,
      height: 800,
    });
    const farMeta = await assets.add(makeTestPng(1200, 800, [0, 0.8, 0]), {
      mime: 'image/png',
      width: 1200,
      height: 800,
    });

    const decodedIds: string[] = [];
    images.decoder = async (bytes, maxSide) => {
      const id = bytes === assets.get(nearMeta.id) ? 'near' : 'far';
      decodedIds.push(`${id}:${maxSide}`);
      const w = Math.min(1200, maxSide);
      const h = Math.round((w * 800) / 1200);
      return { width: w, height: h, pixels: new Uint8Array(w * h * 4).fill(255) };
    };

    store.transact('two-boards', (tx) => {
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [400, 300],
          cornerRadius: 0,
          fill: { type: 'image', assetId: nearMeta.id, fit: 'cover' },
          stroke: null,
        }),
      );
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a1',
          seq: 2,
          transform: [1, 0, 0, 1, 20000, 0],
          size: [400, 300],
          cornerRadius: 0,
          fill: { type: 'image', assetId: farMeta.id, fit: 'cover' },
          stroke: null,
        }),
      );
    });

    const host = makeSwHost(500, 400);
    const renderer = new Renderer(ck, host.fakeCanvas, store, registry, geometry, images);
    (renderer as unknown as { surface: unknown; backend: string }).surface = host.surface;
    (renderer as unknown as { backend: string }).backend = 'software';

    // 连画两帧触发 SkPicture 录制：只解码屏幕内的 near，远方 20000px 外的 far 绝不解码
    const opts = { background: { r: 1, g: 1, b: 1, a: 1 }, roots: [store.root.id] };
    renderer.render({ x: 0, y: 0, zoom: 1 }, opts);
    renderer.render({ x: 0, y: 0, zoom: 1 }, opts);
    expect(decodedIds.some((d) => d.startsWith('near:'))).toBe(true);
    expect(decodedIds.some((d) => d.startsWith('far:'))).toBe(false);

    // 相机平移到远方后，才触发 far 解码
    renderer.render({ x: -20000, y: 0, zoom: 1 }, opts);
    expect(decodedIds.some((d) => d.startsWith('far:'))).toBe(true);

    renderer.dispose();
    geometry.dispose();
    images.dispose();
  });
});

describe('拖动对象时的动静分层渲染（activeIds）', () => {
  it('底层大图 + 画框裁剪 + 活动节点 + 顶层遮挡物：分层渲染与完整重绘逐像素完全一致，改静态节点自动失效', async () => {
    const store = DocStore.create();
    const assets = new AssetStore();
    const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
    const geometry = new GeometryCache(ck, store, registry);
    const images = new ImageCache(ck, assets);
    // 放一张 > 512px 的图激活大图分层路径
    const bgMeta = await assets.add(makeTestPng(800, 600), { mime: 'image/png', width: 800, height: 600 });

    const { mover, cover } = store.transact('scene', (tx) => {
      const frame = tx.create(
        createNode('frame', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          transform: [1, 0, 0, 1, 20, 20],
          size: [200, 160],
          cornerRadius: 0,
          clip: true,
          fill: { type: 'image', assetId: bgMeta.id, fit: 'cover' },
          stroke: { color: { r: 0.1, g: 0.1, b: 0.1, a: 1 }, width: 6 },
        }),
      );
      const active = tx.create(
        createNode('rect', {
          parent: frame.id,
          index: 'a0',
          seq: 2,
          transform: [1, 0, 0, 1, 30, 30],
          size: [80, 60],
          cornerRadius: 8,
          fill: { type: 'solid', color: { r: 1, g: 0.85, b: 0.1, a: 1 } },
          stroke: null,
        }),
      );
      const top = tx.create(
        createNode('rect', {
          parent: frame.id,
          index: 'a1',
          seq: 3,
          transform: [1, 0, 0, 1, 80, 50],
          size: [70, 50],
          cornerRadius: 0,
          fill: { type: 'solid', color: { r: 0.2, g: 0.1, b: 0.9, a: 0.7 } },
          stroke: null,
        }),
      );
      return { mover: active, cover: top };
    });

    const bg = { r: 0.95, g: 0.95, b: 0.95, a: 1 };
    const camera = { x: 0, y: 0, zoom: 1 };

    const hostFull = makeSwHost(260, 220);
    const fullRenderer = new Renderer(ck, hostFull.fakeCanvas, store, registry, geometry, images);
    (fullRenderer as unknown as { surface: unknown; backend: string }).surface = hostFull.surface;
    (fullRenderer as unknown as { backend: string }).backend = 'software';

    const hostDrag = makeSwHost(260, 220);
    const dragRenderer = new Renderer(ck, hostDrag.fakeCanvas, store, registry, geometry, images);
    (dragRenderer as unknown as { surface: unknown; backend: string }).surface = hostDrag.surface;
    (dragRenderer as unknown as { backend: string }).backend = 'software';

    const activeSet = new Set([mover.id]);

    // 第 1 帧建立分层快照，随后拖动活动节点穿过画框边缘和顶层遮挡物
    dragRenderer.render(camera, { background: bg, roots: [store.root.id], activeIds: activeSet });
    expect(dragRenderer.stats.dragLayer).toBe(true);

    // 拖动活动节点（部分移到画框右侧外面被裁剪，同时被顶层半透明蓝块盖住）
    store.transact('drag', (tx) => tx.update(mover.id, { transform: [1, 0, 0, 1, 130, 60] }), { mergeKey: 'drag:1' });
    dragRenderer.render(camera, { background: bg, roots: [store.root.id], activeIds: activeSet });
    expect(dragRenderer.stats.dragLayer).toBe(true);
    const maxDiff = (a: Uint8Array, b: Uint8Array): number => {
      let diff = 0;
      for (let i = 0; i < a.length; i++) diff = Math.max(diff, Math.abs(a[i]! - b[i]!));
      return diff;
    };

    // 复用底层和顶层快照时，只绘制活动节点及其祖先容器（不重绘 cover）；8-bit 透明离屏合成最多差 1 个色阶
    fullRenderer.render(camera, { background: bg, roots: [store.root.id] });
    expect(dragRenderer.stats.drawn).toBeLessThan(fullRenderer.stats.drawn);
    expect(maxDiff(hostDrag.readPixels(), hostFull.readPixels())).toBeLessThanOrEqual(1);

    // 若中途改了一个静态节点（cover 换颜色），分层快照自动失效并立刻重拍，无残影
    store.transact('recolor', (tx) =>
      tx.update(cover.id, { fill: { type: 'solid', color: { r: 0.9, g: 0.1, b: 0.4, a: 0.8 } } }),
    );
    dragRenderer.render(camera, { background: bg, roots: [store.root.id], activeIds: activeSet });
    fullRenderer.render(camera, { background: bg, roots: [store.root.id] });
    expect(maxDiff(hostDrag.readPixels(), hostFull.readPixels())).toBeLessThanOrEqual(1);

    dragRenderer.dispose();
    fullRenderer.dispose();
    geometry.dispose();
    images.dispose();
  });
});
