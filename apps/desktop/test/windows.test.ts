import { describe, expect, it } from 'vitest';
import { cascade, nextWindowId, openTarget, parseWindowList, windowUrl } from '../src/windows';

describe('多窗口', () => {
  it('新窗口的编号是没在用的最小的', () => {
    expect(nextWindowId([])).toBe(1);
    expect(nextWindowId([1])).toBe(2);
    expect(nextWindowId([1, 3])).toBe(2);
    expect(nextWindowId([2, 3])).toBe(1);
  });

  it('上次开着的窗口：读不懂的当作只有第一个，去掉重复和不像编号的，最多 20 个', () => {
    expect(parseWindowList(null)).toEqual([1]);
    expect(parseWindowList([])).toEqual([1]);
    expect(parseWindowList([3, 1, 3, 'x', -1, 2.5, 1000])).toEqual([1, 3]);
    expect(parseWindowList(Array.from({ length: 40 }, (_, i) => i + 1))).toHaveLength(20);
  });

  it('第一个窗口的网址和以前一样，别的带上编号', () => {
    expect(windowUrl('app://shiba/', 1)).toBe('app://shiba/');
    expect(windowUrl('app://shiba/', 3)).toBe('app://shiba/?window=3');
    expect(windowUrl('http://localhost:5173/', 2)).toBe('http://localhost:5173/?window=2');
  });

  it('系统交来的文件：前面的窗口没有没保存的修改就在它里面开，有的话开新窗口', () => {
    expect(openTarget({ dirty: false })).toBe('focused');
    expect(openTarget({ dirty: true })).toBe('new');
    expect(openTarget(null)).toBe('new');
  });

  it('新窗口往右下错开，出了屏幕就回到左上', () => {
    const area = { x: 0, y: 0, width: 1000, height: 800 };
    expect(cascade({ x: 100, y: 100, width: 600, height: 400 }, area)).toEqual({
      x: 128,
      y: 128,
      width: 600,
      height: 400,
    });
    expect(cascade({ x: 390, y: 390, width: 600, height: 400 }, area)).toEqual({ x: 0, y: 0, width: 600, height: 400 });
  });
});
