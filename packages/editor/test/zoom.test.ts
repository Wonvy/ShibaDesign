import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CanvasKit } from '@shiba/renderer';
import { reprojectMatrix } from '@shiba/renderer';
import { gestureZoom, wheelZoom, WHEEL_ZOOM_STEP } from '../src/input';
import { canvasKit, scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('滚轮缩放', () => {
  it('触控板捏合（量小而密）按量直接缩放；鼠标滚轮按格数算，每格 1.2 倍，平滑过渡', () => {
    expect(wheelZoom({ deltaY: -3, deltaMode: 0 })).toEqual({ factor: Math.exp(0.03), smooth: false });
    expect(wheelZoom({ deltaY: 0, deltaMode: 0 }).factor).toBe(1);
    // 一格 100 像素（Chrome、Edge）、3 行（Firefox）：都是一格
    expect(wheelZoom({ deltaY: -100, deltaMode: 0 })).toEqual({ factor: WHEEL_ZOOM_STEP, smooth: true });
    expect(wheelZoom({ deltaY: 100, deltaMode: 0 }).factor).toBeCloseTo(1 / WHEEL_ZOOM_STEP, 10);
    expect(wheelZoom({ deltaY: -3, deltaMode: 1 }).factor).toBeCloseTo(WHEEL_ZOOM_STEP, 10);
    // 甩得很快时一次最多算 4 格
    expect(wheelZoom({ deltaY: -1000, deltaMode: 0 }).factor).toBeCloseTo(WHEEL_ZOOM_STEP ** 4, 10);
    // 以前的公式一格就是 e 倍（2.72）
    expect(wheelZoom({ deltaY: -100, deltaMode: 0 }).factor).toBeLessThan(1.3);
  });

  it('平滑缩放：几帧里走到目标，鼠标下的那一点不动；连续几格目标叠上去', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const s = scene(ck);
    const { editor } = s;
    editor.camera = { zoom: 1, x: 0, y: 0 };
    const anchor = editor.screenToWorld(300, 200);
    editor.smoothZoomAt(300, 200, 1.2);
    editor.smoothZoomAt(300, 200, 1.2);
    let now = performance.now();
    const zooms: number[] = [];
    for (let i = 0; i < 40 && frames.length > 0; i++) {
      now += 16;
      frames.shift()!(now);
      zooms.push(editor.camera.zoom);
    }
    // 一帧一帧变大，不是一下跳过去；最后停在 1.44
    expect(zooms[0]).toBeGreaterThan(1);
    expect(zooms[0]).toBeLessThan(1.3);
    for (let i = 1; i < zooms.length; i++) expect(zooms[i]!).toBeGreaterThanOrEqual(zooms[i - 1]!);
    expect(editor.camera.zoom).toBeCloseTo(1.44, 9);
    expect(frames).toHaveLength(0);
    const after = editor.screenToWorld(300, 200);
    expect(after.x).toBeCloseTo(anchor.x, 6);
    expect(after.y).toBeCloseTo(anchor.y, 6);
    // 没挂载画布时缩放比例的状态直接更新
    expect(editor.getState().zoom).toBeCloseTo(1.44, 9);
  });

  it('平滑缩放中途直接缩放（捏合、按钮）或者缩放到合适大小：动画停下，不再改相机', () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => frames.splice(0));
    const s = scene(ck);
    const { editor } = s;
    editor.camera = { zoom: 1, x: 0, y: 0 };
    editor.smoothZoomAt(0, 0, 2);
    editor.zoomAt(0, 0, 0.5);
    expect(editor.camera.zoom).toBe(0.5);
    expect(frames).toHaveLength(0);
  });
});

describe('Safari 的捏合手势', () => {
  it('按和上一个事件的比例缩放，比例不正常时不动，一下最多 4 倍', () => {
    expect(gestureZoom(1, 1.5)).toBeCloseTo(1.5, 9);
    // 累计比例从 1.5 到 1.2：缩小到 0.8
    expect(gestureZoom(1.5, 1.2)).toBeCloseTo(0.8, 9);
    expect(gestureZoom(1, undefined)).toBe(1);
    expect(gestureZoom(1, 0)).toBe(1);
    expect(gestureZoom(1, Number.NaN)).toBe(1);
    expect(gestureZoom(0, 2)).toBe(1);
    expect(gestureZoom(1, 100)).toBe(4);
    expect(gestureZoom(1, 0.001)).toBe(0.25);
  });
});

describe('连续缩放时用上一帧的画面凑合', () => {
  it('上一帧的像素换到新相机下的位置：世界里同一个点在两帧里落在对应的地方', () => {
    const from = { x: 40, y: -10, zoom: 1.5 };
    const to = { x: -25, y: 30, zoom: 2.4 };
    const dpr = 2;
    const m = reprojectMatrix(from, to, dpr);
    for (const [wx, wy] of [
      [0, 0],
      [100, 50],
      [-30, 220],
    ] as const) {
      const before = [dpr * (from.x + wx * from.zoom), dpr * (from.y + wy * from.zoom)] as const;
      const after = [dpr * (to.x + wx * to.zoom), dpr * (to.y + wy * to.zoom)] as const;
      expect(m[0]! * before[0] + m[1]! * before[1] + m[2]!).toBeCloseTo(after[0], 9);
      expect(m[3]! * before[0] + m[4]! * before[1] + m[5]!).toBeCloseTo(after[1], 9);
    }
  });

  it('捏合缩放算连续缩放：停下 150 毫秒以后再请求一帧画清楚', () => {
    vi.useFakeTimers();
    try {
      const s = scene(ck);
      const { editor } = s;
      const rendered = vi.spyOn(editor, 'requestRender');
      editor.zoomAt(0, 0, 1.1, true);
      editor.zoomAt(0, 0, 1.1, true);
      const before = rendered.mock.calls.length;
      vi.advanceTimersByTime(100);
      expect(rendered.mock.calls.length).toBe(before);
      vi.advanceTimersByTime(100);
      expect(rendered.mock.calls.length).toBe(before + 1);
      // 按钮、快捷键的缩放不算连续缩放，不用补一帧
      editor.zoomAt(0, 0, 1.1);
      const after = rendered.mock.calls.length;
      vi.advanceTimersByTime(500);
      expect(rendered.mock.calls.length).toBe(after);
    } finally {
      vi.useRealTimers();
    }
  });

  it('连续平移（panBy）停下 150 毫秒以后也会补一帧高清；静止调用 panBy(0, 0) 不触发补帧', () => {
    vi.useFakeTimers();
    try {
      const s = scene(ck);
      const { editor } = s;
      const rendered = vi.spyOn(editor, 'requestRender');
      editor.panBy(0, 0);
      vi.advanceTimersByTime(300);
      expect(rendered.mock.calls.length).toBe(0);

      editor.panBy(24, -12);
      editor.panBy(18, 6);
      const before = rendered.mock.calls.length;
      vi.advanceTimersByTime(100);
      expect(rendered.mock.calls.length).toBe(before);
      vi.advanceTimersByTime(100);
      expect(rendered.mock.calls.length).toBe(before + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('大图异步升档（非首次出图）只重画主画布，不递增 resourceEpoch 避免触发侧栏缩略图重画', async () => {
    const s = scene(ck);
    const { editor } = s;
    const surface = ck.MakeSurface(2000, 1000)!;
    const img = surface.makeImageSnapshot();
    const png = img.encodeToBytes()!.slice();
    img.delete();
    surface.delete();
    const meta = await editor.assets.add(png, { mime: 'image/png', width: 2000, height: 1000 });

    const pending = new Map<number, () => void>();
    editor.images.decoder = (_bytes, maxSide) =>
      new Promise((resolve) => {
        pending.set(maxSide, () => {
          const w = Math.min(2000, maxSide);
          const h = Math.round(w / 2);
          resolve({ width: w, height: h, pixels: new Uint8Array(w * h * 4).fill(255) });
        });
      });

    const epochBefore = editor.getState().resourceEpoch;
    editor.images.getForDisplay(meta.id, 2000);
    // 512 预览档首次到位：resourceEpoch 加一（通知面板刷缩略图）
    pending.get(512)!();
    await new Promise((r) => setTimeout(r, 0));
    expect(editor.getState().resourceEpoch).toBe(epochBefore + 1);

    // 2000 高清档随后到位：已有画面，只刷主画布，不动 resourceEpoch
    pending.get(2000)!();
    await new Promise((r) => setTimeout(r, 0));
    expect(editor.getState().resourceEpoch).toBe(epochBefore + 1);
  });
});
