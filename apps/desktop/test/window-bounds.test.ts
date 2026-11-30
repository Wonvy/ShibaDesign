import { describe, expect, it } from 'vitest';
import { DEFAULT_SIZE, parseWindowState, restoreWindow } from '../src/window-bounds';

const laptop = { x: 0, y: 25, width: 1512, height: 944 };
const external = { x: 1512, y: 0, width: 2560, height: 1440 };

describe('记住窗口的位置', () => {
  it('读存下来的内容', () => {
    expect(parseWindowState({ x: 100.4, y: 50, width: 1200, height: 800, maximized: true })).toEqual({
      x: 100,
      y: 50,
      width: 1200,
      height: 800,
      maximized: true,
    });
    expect(parseWindowState({ x: 0, y: 0, width: 1200, height: 800 })?.maximized).toBe(false);
  });

  it('读不懂、太小、大得离谱的当作没有', () => {
    expect(parseWindowState(null)).toBeNull();
    expect(parseWindowState('x')).toBeNull();
    expect(parseWindowState({ x: 0, y: 0, width: 1200 })).toBeNull();
    expect(parseWindowState({ x: '0', y: 0, width: 1200, height: 800 })).toBeNull();
    expect(parseWindowState({ x: Number.NaN, y: 0, width: 1200, height: 800 })).toBeNull();
    expect(parseWindowState({ x: 0, y: 0, width: 300, height: 200 })).toBeNull();
    expect(parseWindowState({ x: 0, y: 0, width: 1e9, height: 800 })).toBeNull();
  });

  it('第一次打开用默认的大小，位置让系统定', () => {
    expect(restoreWindow(null, [laptop])).toEqual({ bounds: DEFAULT_SIZE, maximized: false });
  });

  it('上次的位置还在屏幕里时照旧', () => {
    const saved = { x: 120, y: 80, width: 1200, height: 800, maximized: false };
    expect(restoreWindow(saved, [laptop]).bounds).toEqual({ x: 120, y: 80, width: 1200, height: 800 });
    const onExternal = { x: 1700, y: 100, width: 1800, height: 1100, maximized: true };
    expect(restoreWindow(onExternal, [laptop, external])).toEqual({
      bounds: { x: 1700, y: 100, width: 1800, height: 1100 },
      maximized: true,
    });
  });

  it('上次在外接显示器上、现在拔掉了：只留大小，位置让系统定', () => {
    const saved = { x: 2000, y: 200, width: 1300, height: 820, maximized: false };
    expect(restoreWindow(saved, [laptop])).toEqual({ bounds: { width: 1300, height: 820 }, maximized: false });
  });

  it('比屏幕大的缩到屏幕那么大，标题栏不跑到屏幕上边外面', () => {
    const saved = { x: -40, y: -300, width: 2400, height: 1300, maximized: false };
    const { bounds } = restoreWindow(saved, [laptop]);
    expect(bounds.width).toBe(laptop.width);
    expect(bounds.height).toBe(laptop.height);
    expect(bounds.y).toBe(laptop.y);
    expect(bounds.x).toBe(-40);
  });

  it('只露出一条边的不算还在屏幕里', () => {
    const saved = { x: 1500, y: 100, width: 1200, height: 800, maximized: false };
    expect(restoreWindow(saved, [laptop]).bounds).toEqual({ width: 1200, height: 800 });
  });
});
