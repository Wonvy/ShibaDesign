import { describe, expect, it } from 'vitest';
import {
  CENTER_SNAP,
  DEFAULT_PLACEMENT,
  GRIP_INSET,
  TOOLBAR_MARGIN,
  clampToArea,
  parsePlacement,
  placementForKey,
  placementOrigin,
  sizeOnEdge,
  snapPlacement,
} from '../src/components/toolbar-placement';

/** 画布 1000 × 600，工具栏横着 400 × 48 */
const area = { w: 1000, h: 600 };
const bar = { w: 400, h: 48 };

describe('拖动工具栏，松手时吸到边上', () => {
  it('手柄（指针）离哪条边最近就贴哪条', () => {
    expect(snapPlacement({ x: 500, y: 560 }, area, bar).edge).toBe('bottom');
    expect(snapPlacement({ x: 500, y: 40 }, area, bar).edge).toBe('top');
    expect(snapPlacement({ x: 30, y: 300 }, area, bar).edge).toBe('left');
    expect(snapPlacement({ x: 970, y: 300 }, area, bar).edge).toBe('right');
  });

  it('沿边的位置：手柄还在指针下面，靠近正中吸到正中，靠两头到头为止', () => {
    // 工具栏在正中时手柄在 300 + 12
    expect(snapPlacement({ x: 300 + GRIP_INSET + CENTER_SNAP - 1, y: 590 }, area, bar)).toEqual({
      edge: 'bottom',
      offset: 0.5,
    });
    // 手柄拖到工具栏左边正好离画布 16 像素的地方：最左
    expect(snapPlacement({ x: 16 + GRIP_INSET, y: 590 }, area, bar)).toEqual({ edge: 'bottom', offset: 0 });
    expect(snapPlacement({ x: 900, y: 590 }, area, bar)).toEqual({ edge: 'bottom', offset: 1 });
    const span = area.w - 2 * TOOLBAR_MARGIN - bar.w;
    const handle = TOOLBAR_MARGIN + GRIP_INSET + span * 0.25;
    expect(snapPlacement({ x: handle, y: 590 }, area, bar).offset).toBeCloseTo(0.25, 3);
  });

  it('长长的工具栏也能拖到左右两边：看的是指针，不是工具栏的中心', () => {
    // 指针离左边 25、离上边 210：以前按中心（离左边至少 200）算会吸到上边
    expect(snapPlacement({ x: 25, y: 210 }, area, bar).edge).toBe('left');
    expect(snapPlacement({ x: 975, y: 400 }, area, bar).edge).toBe('right');
  });

  it('贴在左右两边时竖着排：沿边的长度是横着时的宽度', () => {
    expect(sizeOnEdge(bar, 'left')).toEqual({ w: 48, h: 400 });
    expect(sizeOnEdge(bar, 'top')).toEqual(bar);
    // 竖着时上下能走的范围是 600 - 32 - 400 = 168；手柄在上头
    expect(snapPlacement({ x: 10, y: 16 + GRIP_INSET }, area, bar)).toEqual({ edge: 'left', offset: 0 });
    expect(snapPlacement({ x: 5, y: 590 }, area, bar)).toEqual({ edge: 'left', offset: 1 });
  });

  it('画布比工具栏还短：放正中', () => {
    expect(snapPlacement({ x: 10, y: 100 }, { w: 1000, h: 300 }, bar)).toEqual({ edge: 'left', offset: 0.5 });
  });
});

describe('贴好以后在哪', () => {
  it('默认在上边正中；底部正中是以前的位置', () => {
    expect(DEFAULT_PLACEMENT).toEqual({ edge: 'top', offset: 0.5 });
    expect(placementOrigin(DEFAULT_PLACEMENT, area, bar)).toEqual({ x: 300, y: 16 });
    expect(placementOrigin({ edge: 'bottom', offset: 0.5 }, area, bar)).toEqual({ x: 300, y: 600 - 16 - 48 });
  });

  it('两头离边 16 像素，竖着的贴在左右两边', () => {
    expect(placementOrigin({ edge: 'top', offset: 0 }, area, bar)).toEqual({ x: 16, y: 16 });
    expect(placementOrigin({ edge: 'top', offset: 1 }, area, bar)).toEqual({ x: 1000 - 16 - 400, y: 16 });
    expect(placementOrigin({ edge: 'right', offset: 0 }, area, bar)).toEqual({ x: 1000 - 16 - 48, y: 16 });
    expect(placementOrigin({ edge: 'left', offset: 1 }, area, bar)).toEqual({ x: 16, y: 600 - 16 - 400 });
  });

  it('吸过去再算回来是同一个地方', () => {
    for (const [x, y] of [
      [300, 580],
      [700, 20],
      [15, 250],
      [985, 420],
    ] as const) {
      const placement = snapPlacement({ x, y }, area, bar);
      const origin = placementOrigin(placement, area, bar);
      const size = sizeOnEdge(bar, placement.edge);
      // 贴好以后手柄在哪：横着时在左头、竖着时在上头
      const handle =
        placement.edge === 'left' || placement.edge === 'right'
          ? { x: origin.x + size.w / 2, y: origin.y + GRIP_INSET }
          : { x: origin.x + GRIP_INSET, y: origin.y + size.h / 2 };
      const again = snapPlacement(handle, area, bar);
      expect(again.edge).toBe(placement.edge);
      expect(again.offset).toBeCloseTo(placement.offset, 2);
    }
  });

  it('拖动时整个工具栏不出画布', () => {
    expect(clampToArea({ x: -50, y: 700 }, bar, area)).toEqual({ x: 0, y: 552 });
    expect(clampToArea({ x: 900, y: -5 }, bar, area)).toEqual({ x: 600, y: 0 });
  });
});

describe('记在浏览器里的位置', () => {
  it('认得的照用，比例夹到 0 到 1', () => {
    expect(parsePlacement({ edge: 'left', offset: 0.3 })).toEqual({ edge: 'left', offset: 0.3 });
    expect(parsePlacement({ edge: 'top', offset: 7 })).toEqual({ edge: 'top', offset: 1 });
  });

  it('坏了的、没有的用默认的位置', () => {
    for (const raw of [
      null,
      'bottom',
      { edge: 'middle', offset: 0.5 },
      { edge: 'top' },
      { edge: 'top', offset: NaN },
    ]) {
      expect(parsePlacement(raw)).toEqual(DEFAULT_PLACEMENT);
    }
  });

  it('方向键贴到那一边的正中', () => {
    expect(placementForKey('ArrowLeft')).toEqual({ edge: 'left', offset: 0.5 });
    expect(placementForKey('ArrowUp')).toEqual({ edge: 'top', offset: 0.5 });
    expect(placementForKey('Enter')).toBeNull();
  });
});
