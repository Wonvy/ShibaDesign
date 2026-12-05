import { describe, expect, it } from 'vitest';
import {
  CENTER_SNAP,
  DEFAULT_PLACEMENT,
  EDGE_SNAP,
  GRIP_INSET,
  TOOLBAR_MARGIN,
  clampToArea,
  parsePlacement,
  placementForKey,
  placementOrigin,
  placementSide,
  sizeOnEdge,
  snapPlacement,
  type Point,
  type ToolbarPlacement,
} from '../src/components/toolbar-placement';

/** 画布 1000 × 600，工具栏横着 400 × 48 */
const area = { w: 1000, h: 600 };
const bar = { w: 400, h: 48 };
const vbar = { w: 48, h: 400 };

/** 横着拖：手柄在左头，左上角 origin */
function dropH(origin: Point): ToolbarPlacement {
  return snapPlacement(origin, bar, { x: origin.x + GRIP_INSET, y: origin.y + bar.h / 2 }, area, bar);
}

const offsetOf = (p: ToolbarPlacement): number => (p.edge === 'free' ? NaN : p.offset);

describe('拖动工具栏，松手时放在哪', () => {
  it('离哪条边很近就贴哪条', () => {
    expect(dropH({ x: 300, y: 5 }).edge).toBe('top');
    expect(dropH({ x: 300, y: 600 - 48 - 10 }).edge).toBe('bottom');
    expect(dropH({ x: 3, y: 250 }).edge).toBe('left');
    expect(dropH({ x: 1000 - 400 - 2, y: 250 }).edge).toBe('right');
  });

  it('离边都不近：停在松手的地方，手柄还在指针下面', () => {
    const p = dropH({ x: 200, y: 200 });
    expect(p.edge).toBe('free');
    const origin = placementOrigin(p, area, bar);
    expect(origin.x).toBeCloseTo(200, 0);
    expect(origin.y).toBeCloseTo(200, 0);
  });

  it('吸过去的距离：离边 margin + EDGE_SNAP 以内吸，再远一点就不吸', () => {
    const near = TOOLBAR_MARGIN + EDGE_SNAP;
    expect(dropH({ x: 300, y: near }).edge).toBe('top');
    expect(dropH({ x: 300, y: near + 1 }).edge).toBe('free');
  });

  it('贴边时沿边的位置：手柄还在指针下面，靠近正中吸到正中，靠两头到头为止', () => {
    const span = area.w - 2 * TOOLBAR_MARGIN - bar.w;
    // 工具栏在正中时左头在 300
    expect(dropH({ x: 300 + CENTER_SNAP - 1, y: 4 })).toEqual({ edge: 'top', offset: 0.5 });
    expect(dropH({ x: TOOLBAR_MARGIN, y: 4 })).toEqual({ edge: 'top', offset: 0 });
    expect(dropH({ x: 595, y: 2 })).toEqual({ edge: 'top', offset: 1 });
    expect(offsetOf(dropH({ x: TOOLBAR_MARGIN + span * 0.25, y: 4 }))).toBeCloseTo(0.25, 3);
  });

  it('贴左右两边时竖着排：沿边的长度是横着时的宽度', () => {
    expect(sizeOnEdge(bar, 'left')).toEqual(vbar);
    expect(sizeOnEdge(bar, 'top')).toEqual(bar);
    expect(sizeOnEdge(bar, 'free')).toEqual(bar);
    // 竖着时上下能走的范围是 600 - 16 - 400 = 184；手柄在上头
    const p = snapPlacement({ x: 2, y: 100 }, bar, { x: 10, y: TOOLBAR_MARGIN + GRIP_INSET }, area, bar);
    expect(p).toEqual({ edge: 'left', offset: 0 });
  });

  it('竖着的从左边拖到中间：变回横着，手柄在指针下面', () => {
    const p = snapPlacement({ x: 300, y: 100 }, vbar, { x: 324, y: 108 }, area, bar);
    expect(p.edge).toBe('free');
    const origin = placementOrigin(p, area, bar);
    expect(origin.x + GRIP_INSET).toBeCloseTo(324, 0);
    expect(origin.y + bar.h / 2).toBeCloseTo(108, 0);
  });

  it('画布比工具栏还短：贴边时放正中', () => {
    const p = snapPlacement({ x: 0, y: 100 }, bar, { x: 8, y: 124 }, { w: 1000, h: 300 }, bar);
    expect(p).toEqual({ edge: 'left', offset: 0.5 });
  });
});

describe('放好以后在哪', () => {
  it('默认在上边正中，离边 8 像素', () => {
    expect(DEFAULT_PLACEMENT).toEqual({ edge: 'top', offset: 0.5 });
    expect(placementOrigin(DEFAULT_PLACEMENT, area, bar)).toEqual({ x: 300, y: TOOLBAR_MARGIN });
    expect(placementOrigin({ edge: 'bottom', offset: 0.5 }, area, bar)).toEqual({
      x: 300,
      y: 600 - TOOLBAR_MARGIN - 48,
    });
  });

  it('两头离边 margin，竖着的贴在左右两边', () => {
    const m = TOOLBAR_MARGIN;
    expect(placementOrigin({ edge: 'top', offset: 0 }, area, bar)).toEqual({ x: m, y: m });
    expect(placementOrigin({ edge: 'top', offset: 1 }, area, bar)).toEqual({ x: 1000 - m - 400, y: m });
    expect(placementOrigin({ edge: 'right', offset: 0 }, area, bar)).toEqual({ x: 1000 - m - 48, y: m });
    expect(placementOrigin({ edge: 'left', offset: 1 }, area, bar)).toEqual({ x: m, y: 600 - m - 400 });
  });

  it('停在中间的按比例：画布变大变小时跟着走，不出画布', () => {
    const p: ToolbarPlacement = { edge: 'free', x: 1, y: 1 };
    expect(placementOrigin(p, area, bar)).toEqual({ x: 600, y: 552 });
    expect(placementOrigin(p, { w: 500, h: 300 }, bar)).toEqual({ x: 100, y: 252 });
  });

  it('拖动时整个工具栏不出画布', () => {
    expect(clampToArea({ x: -50, y: 700 }, bar, area)).toEqual({ x: 0, y: 552 });
    expect(clampToArea({ x: 900, y: -5 }, bar, area)).toEqual({ x: 600, y: 0 });
  });

  it('弹出的东西往哪边开', () => {
    expect(placementSide({ edge: 'top', offset: 0.5 })).toEqual({ far: false, lower: false });
    expect(placementSide({ edge: 'bottom', offset: 0.8 })).toEqual({ far: true, lower: true });
    expect(placementSide({ edge: 'free', x: 0.7, y: 0.9 })).toEqual({ far: true, lower: true });
  });
});

describe('记在浏览器里的位置', () => {
  it('认得的照用，比例夹到 0 到 1', () => {
    expect(parsePlacement({ edge: 'left', offset: 0.3 })).toEqual({ edge: 'left', offset: 0.3 });
    expect(parsePlacement({ edge: 'top', offset: 7 })).toEqual({ edge: 'top', offset: 1 });
    expect(parsePlacement({ edge: 'free', x: 0.2, y: 1.5 })).toEqual({ edge: 'free', x: 0.2, y: 1 });
  });

  it('坏了的、没有的用默认的位置', () => {
    for (const raw of [
      null,
      'bottom',
      { edge: 'middle', offset: 0.5 },
      { edge: 'top' },
      { edge: 'top', offset: NaN },
      { edge: 'free', x: 0.5 },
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
