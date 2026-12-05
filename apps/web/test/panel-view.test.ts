import { beforeEach, describe, expect, it } from 'vitest';
import {
  ICON_CELL,
  ICON_PER_PAGE,
  PANEL_SIZES,
  PHOTO_COLUMNS,
  clampPage,
  loadPanelSizes,
  pageCount,
  pageSlice,
  panelSize,
  parsePanelSize,
  savePanelSize,
} from '../src/ui/panel-view';

function fakeStorage(): Pick<Storage, 'getItem' | 'setItem'> {
  const data = new Map<string, string>();
  return { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

describe('浏览面板的显示大小', () => {
  let storage: Pick<Storage, 'getItem' | 'setItem'>;
  beforeEach(() => {
    storage = fakeStorage();
  });

  it('三档，每档的格子大小和一页多少个都写了，越大一页越少', () => {
    expect(PANEL_SIZES).toEqual(['small', 'medium', 'large']);
    for (const size of PANEL_SIZES) {
      expect(ICON_CELL[size]).toBeGreaterThan(0);
      expect(PHOTO_COLUMNS[size]).toBeGreaterThan(0);
      expect(ICON_PER_PAGE[size]).toBeGreaterThan(0);
    }
    expect(ICON_CELL.small).toBeLessThan(ICON_CELL.large);
    expect(PHOTO_COLUMNS.small).toBeGreaterThan(PHOTO_COLUMNS.large);
    expect(ICON_PER_PAGE.small).toBeGreaterThan(ICON_PER_PAGE.large);
  });

  it('每个面板各记各的，存坏了当默认', () => {
    expect(panelSize('icons', storage)).toBe('medium');
    savePanelSize('icons', 'large', storage);
    savePanelSize('photos', 'small', storage);
    expect(panelSize('icons', storage)).toBe('large');
    expect(panelSize('photos', storage)).toBe('small');
    expect(panelSize('没存过', storage)).toBe('medium');
    storage.setItem('shiba.panelView', 'not json');
    expect(loadPanelSizes(storage)).toEqual({});
    storage.setItem('shiba.panelView', '{"icons": "巨大"}');
    expect(panelSize('icons', storage)).toBe('medium');
    expect(parsePanelSize('small')).toBe('small');
    expect(parsePanelSize(5)).toBe('medium');
  });
});

describe('翻页', () => {
  it('算总页数、夹页码、切出一页', () => {
    expect(pageCount(0, 20)).toBe(0);
    expect(pageCount(20, 20)).toBe(1);
    expect(pageCount(21, 20)).toBe(2);
    expect(pageCount(-3, 20)).toBe(0);
    expect(clampPage(0, 3)).toBe(1);
    expect(clampPage(9, 3)).toBe(3);
    expect(clampPage(2, 3)).toBe(2);
    // 一个都没有时还是第 1 页
    expect(clampPage(2, 0)).toBe(1);
    expect(clampPage(NaN, 3)).toBe(1);
    const items = Array.from({ length: 25 }, (_, i) => i);
    expect(pageSlice(items, 1, 10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(pageSlice(items, 3, 10)).toEqual([20, 21, 22, 23, 24]);
    // 页码超出去时按最后一页
    expect(pageSlice(items, 9, 10)).toEqual([20, 21, 22, 23, 24]);
    expect(pageSlice([], 1, 10)).toEqual([]);
  });
});
