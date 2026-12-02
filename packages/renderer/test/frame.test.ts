import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { AssetStore, DocStore, createNode, rgba, solid, translation, type FrameNode } from '@shiba/core';
import {
  GeometryCache,
  ImageCache,
  NodeTypeRegistry,
  Renderer,
  loadCanvasKit,
  registerBuiltinNodeTypes,
  type CanvasKit,
  type NodePose,
} from '../src';

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

/**
 * 一个 200 × 100 的编组里放一个画框（20,20 起，100 × 60，白底，2 像素黑描边），
 * 画框里一个红色矩形从 (50,10) 起往右伸出画框 80 像素
 */
function scene(frame: Partial<FrameNode> = {}) {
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
        size: [200, 100],
        fill: solid(rgba(0, 0, 1)),
        deck: null,
      }),
    );
    const node = tx.create(
      createNode('frame', {
        parent: board.id,
        index: 'a0',
        seq: 1,
        transform: translation(20, 20),
        size: [100, 60],
        fill: solid(rgba(1, 1, 1)),
        stroke: { color: rgba(0, 0, 0), width: 2 },
        cornerRadius: 0,
        clip: true,
        ...frame,
      }),
    );
    const child = tx.create(
      createNode('rect', {
        parent: node.id,
        index: 'a0',
        seq: 1,
        transform: translation(50, 10),
        size: [130, 20],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0)),
        stroke: null,
      }),
    );
    return { board: board.id, frame: node.id, child: child.id };
  });
  const bitmap = renderer.renderToBitmap(ids.board, 200, 100)!;
  const pixel = (x: number, y: number) => {
    const i = (y * bitmap.width + x) * 4;
    return [bitmap.data[i]!, bitmap.data[i + 1]!, bitmap.data[i + 2]!];
  };
  return { store, geometry, renderer, ids, pixel };
}

describe('画框', () => {
  it('先画填充，里面的东西按画框的轮廓裁掉，描边画在里面的东西上面', () => {
    const { pixel } = scene();
    // 画框的白底
    expect(pixel(30, 60)).toEqual([255, 255, 255]);
    // 里面的红色矩形
    expect(pixel(90, 40)).toEqual([255, 0, 0]);
    // 伸出画框的部分被裁掉，露出画板的蓝底
    expect(pixel(160, 40)).toEqual([0, 0, 255]);
    // 画框右边的描边（x = 119..121）盖在红色矩形上面
    expect(pixel(120, 40)).toEqual([0, 0, 0]);
  });

  it('关了裁剪时伸出去的部分也画出来；画出来的范围包括它', () => {
    const { pixel, geometry, store, ids } = scene({ clip: false });
    expect(pixel(160, 40)).toEqual([255, 0, 0]);
    const frame = store.get(ids.frame)!;
    expect(geometry.localBounds(frame)).toEqual({ x: 0, y: 0, w: 100, h: 60 });
    const drawn = geometry.drawnBounds(frame);
    expect(drawn.x + drawn.w).toBeCloseTo(180, 5);
  });

  it('圆角画框按圆角裁剪', () => {
    const { pixel } = scene({ cornerRadius: 20, stroke: null, fill: solid(rgba(0, 1, 0)) });
    // 左上角圆角外面露出画板的蓝底，里面是画框的绿底
    expect(pixel(22, 22)).toEqual([0, 0, 255]);
    expect(pixel(40, 40)).toEqual([0, 255, 0]);
  });

  it('命中：点里面的东西是那个东西，点空白处是画框；裁剪的画框外面点不中伸出去的部分', () => {
    const clipped = scene();
    const roots = [clipped.store.root.id];
    expect(clipped.geometry.hitTest(90, 40, roots, 1)?.id).toBe(clipped.ids.child);
    expect(clipped.geometry.hitTest(30, 60, roots, 1)?.id).toBe(clipped.ids.frame);
    expect(clipped.geometry.hitTest(160, 40, roots, 1)?.id).toBe(clipped.ids.board);

    const open = scene({ clip: false, fill: null });
    expect(open.geometry.hitTest(160, 40, [open.store.root.id], 1)?.id).toBe(open.ids.child);
    // 没有填充也点得中空白处
    expect(open.geometry.hitTest(30, 60, [open.store.root.id], 1)?.id).toBe(open.ids.frame);
  });
});

describe('在画布上取色', () => {
  it('按相机和设备像素比取到屏幕上那一个物理像素的颜色，画板外面是背景色', () => {
    const { renderer, store } = scene();
    const options = { background: rgba(0.5, 0.5, 0.5), roots: [store.root.id] };
    const at = (camera: { x: number; y: number; zoom: number }, x: number, y: number, dpr = 1) => {
      const c = renderer.sampleColor(camera, options, x, y, dpr)!;
      return [c.r, c.g, c.b, c.a].map((v) => Math.round(v * 255));
    };
    const plain = { x: 0, y: 0, zoom: 1 };
    expect(at(plain, 30, 60)).toEqual([255, 255, 255, 255]);
    expect(at(plain, 90, 40)).toEqual([255, 0, 0, 255]);
    expect(at(plain, 160, 40)).toEqual([0, 0, 255, 255]);
    expect(at(plain, 250, 40)).toEqual([128, 128, 128, 255]);
    // 放大两倍再挪开：屏幕上 (100 + 90·2, 50 + 40·2) 是红色矩形，(100 + 160·2, …) 是画板
    const zoomed = { x: 100, y: 50, zoom: 2 };
    expect(at(zoomed, 280, 130)).toEqual([255, 0, 0, 255]);
    expect(at(zoomed, 420, 130)).toEqual([0, 0, 255, 255]);
    expect(at(zoomed, 90, 130)).toEqual([128, 128, 128, 255]);
    // 高分屏：CSS 像素 (120.2, 40) 落在物理像素 (240, 80)，正好是描边（x = 119..121）
    expect(at(plain, 120.2, 40, 2)).toEqual([0, 0, 0, 255]);
    expect(at(plain, 121.6, 40, 2)).toEqual([0, 0, 255, 255]);
  });
});

describe('被裁掉的部分半透明地画出来', () => {
  it('蒙版组里的内容：蒙版外面的部分按 30% 画，蒙版里面不画（场景本身已经画了）', () => {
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
      const group = tx.create(createNode('group', { parent: store.root.id, index: 'a0', seq: 1, mask: 'shape' }));
      const content = tx.create(
        createNode('rect', {
          parent: group.id,
          index: 'a0',
          seq: 1,
          size: [200, 100],
          cornerRadius: 0,
          fill: solid(rgba(1, 0, 0)),
          stroke: null,
        }),
      );
      // 最上面那个是蒙版：中间一块 80 × 40
      tx.create(
        createNode('rect', {
          parent: group.id,
          index: 'a1',
          seq: 2,
          transform: translation(60, 30),
          size: [80, 40],
          cornerRadius: 0,
          fill: solid(rgba(0, 0, 0)),
          stroke: null,
        }),
      );
      return { content: content.id };
    });
    const surface = ck.MakeSurface(200, 100)!;
    const canvas = surface.getCanvas();
    canvas.clear(ck.TRANSPARENT);
    renderer.drawGhost(canvas, { kind: 'masked', id: ids.content });
    const pixels = canvas.readPixels(0, 0, {
      width: 200,
      height: 100,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    })!;
    surface.delete();
    const alpha = (x: number, y: number) => pixels[(y * 200 + x) * 4 + 3];
    // 蒙版外面：30% 的红
    expect(Math.abs(alpha(10, 10)! - 77)).toBeLessThan(3);
    expect(pixels[(10 * 200 + 10) * 4]).toBe(255);
    // 蒙版里面：不画
    expect(alpha(100, 50)).toBe(0);
  });
});

describe('换掉节点画出来的样子（时间轴上看某个时刻，#199）', () => {
  it('按换上的变换、不透明度画，藏起来的不画；文档不变，取色、场景缓存都按这一组', () => {
    const { renderer, store, ids } = scene();
    const base = { background: rgba(0.5, 0.5, 0.5), roots: [store.root.id] };
    const at = (options: typeof base & { poses?: Map<string, NodePose>; posesKey?: string }, x: number, y: number) => {
      const c = renderer.sampleColor({ x: 0, y: 0, zoom: 1 }, options, x, y)!;
      return [c.r, c.g, c.b].map((v) => Math.round(v * 255));
    };
    // 画框往下挪 30：原来白底的 (30, 30) 露出画板的蓝底，(30, 85) 变成画框的白底
    const moved = new Map([[ids.frame, { transform: translation(20, 50), opacity: 1, hidden: false }]]);
    expect(at({ ...base, poses: moved, posesKey: 'a' }, 30, 30)).toEqual([0, 0, 255]);
    expect(at({ ...base, poses: moved, posesKey: 'a' }, 30, 85)).toEqual([255, 255, 255]);
    // 半透明：白底叠在蓝底上
    const faded = new Map([[ids.frame, { transform: translation(20, 20), opacity: 0.5, hidden: false }]]);
    expect(at({ ...base, poses: faded, posesKey: 'b' }, 30, 30)).toEqual([128, 128, 255]);
    // 藏起来：整个画框和里面的红色矩形都不画
    const hidden = new Map([[ids.frame, { transform: translation(20, 20), opacity: 1, hidden: true }]]);
    expect(at({ ...base, poses: hidden, posesKey: 'c' }, 90, 40)).toEqual([0, 0, 255]);
    // 不带的时候照旧
    expect(at(base, 30, 30)).toEqual([255, 255, 255]);
    expect(store.get(ids.frame)!.transform).toEqual(translation(20, 20));
  });
});

describe('连续缩放的快速快照与重绘', () => {
  function buildQuickScene() {
    const store = DocStore.create();
    const registry = registerBuiltinNodeTypes(new NodeTypeRegistry());
    const geometry = new GeometryCache(ck, store, registry);
    store.transact('scene', (tx) => {
      const board = tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [200, 100],
          fill: solid(rgba(0, 0, 1)),
          deck: null,
        }),
      );
      tx.create(
        createNode('rect', {
          parent: board.id,
          index: 'a0',
          seq: 1,
          transform: translation(50, 25),
          size: [100, 50],
          cornerRadius: 0,
          fill: solid(rgba(1, 0, 0)),
          stroke: null,
        }),
      );
    });
    return { store, registry, geometry };
  }

  it('软件后端在 quick: false → quick: true → 超出倍率 → resize → quick: false 切换时画面始终有效且不黑屏', () => {
    const { store, registry, geometry } = buildQuickScene();
    let latest: Uint8ClampedArray | null = null;
    class FakeCanvas {
      width = 0;
      height = 0;
      getContext() {
        return {
          createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
          putImageData: (img: { data: Uint8ClampedArray }) => {
            latest = img.data.slice();
          },
        };
      }
    }
    vi.stubGlobal('HTMLCanvasElement', FakeCanvas);
    vi.stubGlobal('WebGLRenderingContext', class {});
    vi.stubGlobal(
      'ImageData',
      class {
        constructor(
          public data: Uint8ClampedArray,
          public width: number,
          public height: number,
        ) {}
      },
    );
    let now = 0;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
      now += 20;
      return now;
    });
    const el = new FakeCanvas() as unknown as HTMLCanvasElement;
    const renderer = new Renderer(ck, el, store, registry, geometry, new ImageCache(ck, new AssetStore()));
    try {
      renderer.resize(200, 100, 1);
      const base = { background: rgba(0.5, 0.5, 0.5), roots: [store.root.id] };
      const pixelAt = (x: number, y: number, w = 200) => {
        const i = (y * w + x) * 4;
        return [latest![i]!, latest![i + 1]!, latest![i + 2]!];
      };

      renderer.render({ x: 0, y: 0, zoom: 1 }, { ...base, quick: false });
      expect(pixelAt(100, 50)).toEqual([255, 0, 0]);
      expect(pixelAt(20, 20)).toEqual([0, 0, 255]);

      // 连续缩放中（2 倍）走快速缩放快照
      renderer.render({ x: -100, y: -50, zoom: 2 }, { ...base, quick: true });
      expect(renderer.stats.quick).toBe(true);
      expect(pixelAt(100, 50)).toEqual([255, 0, 0]);

      // 超出 4 倍回退完整重绘，不黑屏
      renderer.render({ x: -500, y: -250, zoom: 6 }, { ...base, quick: true });
      expect(renderer.stats.quick).toBeUndefined();
      expect(pixelAt(100, 50)).toEqual([255, 0, 0]);

      // 视口尺寸变化并停下清晰重绘
      renderer.resize(240, 120, 1);
      renderer.render({ x: 0, y: 0, zoom: 1 }, { ...base, quick: false });
      expect(pixelAt(100, 50, 240)).toEqual([255, 0, 0]);
    } finally {
      renderer.dispose();
      nowSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('WebGL 后端开启 preserveDrawingBuffer，且快速缩放改用离屏 RenderTarget 生成快照、绝不对主画布截快照', () => {
    const { store, registry, geometry } = buildQuickScene();
    let onScreen: ReturnType<CanvasKit['MakeSurface']> = null;
    let onScreenSnapshotSpy: ReturnType<typeof vi.spyOn> | null = null;
    let renderTargetCreated = 0;
    let glOpts: Record<string, unknown> | undefined;

    const fakeCk = Object.create(ck) as CanvasKit;
    fakeCk.GetWebGLContext = ((_el: HTMLCanvasElement, opts?: Record<string, unknown>) => {
      glOpts = opts;
      return 1 as unknown as number;
    }) as CanvasKit['GetWebGLContext'];
    fakeCk.MakeWebGLContext = (() => ({ delete() {} })) as unknown as CanvasKit['MakeWebGLContext'];
    fakeCk.MakeOnScreenGLSurface = ((_gr: unknown, w: number, h: number) => {
      onScreen = ck.MakeSurface(w, h);
      if (onScreen) onScreenSnapshotSpy = vi.spyOn(onScreen, 'makeImageSnapshot');
      return onScreen;
    }) as unknown as CanvasKit['MakeOnScreenGLSurface'];
    fakeCk.MakeRenderTarget = ((_gr: unknown, w: number, h: number) => {
      renderTargetCreated += 1;
      return ck.MakeSurface(w, h);
    }) as unknown as CanvasKit['MakeRenderTarget'];

    let now = 0;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => {
      now += 20;
      return now;
    });
    const el = { width: 0, height: 0 } as HTMLCanvasElement;
    const renderer = new Renderer(fakeCk, el, store, registry, geometry, new ImageCache(ck, new AssetStore()));
    try {
      renderer.resize(200, 100, 1);
      expect(renderer.backend).toBe('webgl');
      expect(glOpts?.preserveDrawingBuffer).toBe(1);

      const base = { background: rgba(0.5, 0.5, 0.5), roots: [store.root.id] };
      // 第一帧普通重绘（记录 >12ms 耗时，但不对主画布调 makeImageSnapshot）
      renderer.render({ x: 0, y: 0, zoom: 1 }, { ...base, quick: false });
      expect(onScreenSnapshotSpy).not.toHaveBeenCalled();

      // 进入连续缩放：通过离屏 RenderTarget 生成快照并贴到主画布
      renderer.render({ x: 0, y: 0, zoom: 1.2 }, { ...base, quick: true });
      expect(renderTargetCreated).toBe(1);
      expect(onScreenSnapshotSpy).not.toHaveBeenCalled();

      // 再滚一格：直接复用快照
      renderer.render({ x: -20, y: -10, zoom: 1.4 }, { ...base, quick: true });
      expect(renderer.stats.quick).toBe(true);
      expect(renderTargetCreated).toBe(1);
      expect(onScreenSnapshotSpy).not.toHaveBeenCalled();

      // 读主画布中心像素，确认矩形红色准确显示（非全黑）
      const px = onScreen!.getCanvas().readPixels(100, 50, {
        width: 1,
        height: 1,
        colorType: ck.ColorType.RGBA_8888,
        alphaType: ck.AlphaType.Unpremul,
        colorSpace: ck.ColorSpace.SRGB,
      })!;
      expect([px[0], px[1], px[2]]).toEqual([255, 0, 0]);

      // 停下清晰重绘后像素依然完整
      renderer.render({ x: -20, y: -10, zoom: 1.4 }, { ...base, quick: false });
      expect(onScreenSnapshotSpy).not.toHaveBeenCalled();
      const settledPx = onScreen!.getCanvas().readPixels(100, 50, {
        width: 1,
        height: 1,
        colorType: ck.ColorType.RGBA_8888,
        alphaType: ck.AlphaType.Unpremul,
        colorSpace: ck.ColorSpace.SRGB,
      })!;
      expect([settledPx[0], settledPx[1], settledPx[2]]).toEqual([255, 0, 0]);
    } finally {
      renderer.dispose();
      nowSpy.mockRestore();
    }
  });
});

describe('图层缩略图选项（forceVisible / useDrawnBounds）', () => {
  const corner = (x: number, y: number) => ({ x, y, inX: x, inY: y, outX: x, outY: y, handle: 'corner' as const });

  it('隐藏节点默认全透明，传 forceVisible 时照常画出；水平直线传 useDrawnBounds 能画出描边', () => {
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
      const hidden = tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          visible: false,
          size: [40, 40],
          cornerRadius: 0,
          fill: solid(rgba(1, 0, 0)),
          stroke: null,
        }),
      );
      const line = tx.create(
        createNode('path', {
          parent: store.root.id,
          index: 'a1',
          seq: 1,
          size: [40, 0],
          subpaths: [{ closed: false, anchors: [corner(0, 0), corner(40, 0)] }],
          fillRule: 'nonzero',
          fill: null,
          stroke: { color: rgba(0, 1, 0), width: 4 },
        }),
      );
      return { hidden: hidden.id, line: line.id };
    });

    try {
      const defaultHidden = renderer.renderToBitmap(ids.hidden, 40, 40)!;
      const centerIdx = (20 * defaultHidden.width + 20) * 4;
      expect(defaultHidden.data[centerIdx + 3]).toBe(0);

      const forcedHidden = renderer.renderToBitmap(ids.hidden, 40, 40, { forceVisible: true })!;
      expect([
        forcedHidden.data[centerIdx],
        forcedHidden.data[centerIdx + 1],
        forcedHidden.data[centerIdx + 2],
        forcedHidden.data[centerIdx + 3],
      ]).toEqual([255, 0, 0, 255]);

      expect(renderer.renderToBitmap(ids.line, 40, 40)).toBeNull();
      const lineThumb = renderer.renderToBitmap(ids.line, 40, 40, { useDrawnBounds: true })!;
      expect(lineThumb.width).toBeGreaterThan(0);
      expect(lineThumb.height).toBeGreaterThan(0);
      const mid = (Math.floor(lineThumb.height / 2) * lineThumb.width + Math.floor(lineThumb.width / 2)) * 4;
      expect(lineThumb.data[mid + 1]).toBeGreaterThan(200);
      expect(lineThumb.data[mid + 3]).toBeGreaterThan(200);
    } finally {
      renderer.dispose();
    }
  });
});
