import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CanvasKit } from '@shiba/renderer';
import { wheelZoom, WHEEL_ZOOM_STEP } from '../src/input';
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
