import { describe, expect, it } from 'vitest';
import {
  MAX_TABS,
  nextActiveAfterClose,
  nextTabId,
  parsePersistedTabs,
  reorderTabs,
  shouldReuseTab,
  tabDocumentKey,
  tabDraftFolder,
} from '../src/tabs/state';

describe('多标签纯状态逻辑', () => {
  it('nextTabId 返回未使用的最小正整数', () => {
    expect(nextTabId([])).toBe(1);
    expect(nextTabId([1])).toBe(2);
    expect(nextTabId([1, 3, 4])).toBe(2);
    expect(nextTabId([2, 3])).toBe(1);
  });

  it('草稿路径和文档键与原有 1 号标签兼容', () => {
    expect(tabDraftFolder('', 1)).toBe('draft');
    expect(tabDraftFolder('2', 1)).toBe('draft-2');
    expect(tabDraftFolder('', 2)).toBe('draft-t2');
    expect(tabDraftFolder('2', 3)).toBe('draft-2-t3');

    expect(tabDocumentKey('', 1)).toBe('document');
    expect(tabDocumentKey('2', 1)).toBe('document-2');
    expect(tabDocumentKey('', 2)).toBe('document-t2');
    expect(tabDocumentKey('2', 3)).toBe('document-2-t3');
  });

  it('parsePersistedTabs 过滤非法输入、去重并限制上限', () => {
    expect(parsePersistedTabs(null)).toBeNull();
    expect(parsePersistedTabs({})).toBeNull();
    expect(parsePersistedTabs({ tabs: [] })).toBeNull();

    const parsed = parsePersistedTabs({
      activeId: 99,
      tabs: [
        { id: 0, name: null },
        { id: 1, name: '' },
        { id: 2, name: '海报.shiba' },
        { id: 2, name: '重复.shiba' },
        { id: 3, name: null },
        { id: 4, name: 'x'.repeat(401) },
      ],
    });
    expect(parsed).toEqual({
      activeId: 2,
      tabs: [
        { id: 2, name: '海报.shiba' },
        { id: 3, name: null },
      ],
    });

    const tooMany = Array.from({ length: MAX_TABS + 5 }, (_, i) => ({ id: i + 1, name: null }));
    const capped = parsePersistedTabs({ tabs: tooMany, activeId: 5 });
    expect(capped?.tabs).toHaveLength(MAX_TABS);
    expect(capped?.activeId).toBe(5);
  });

  it('reorderTabs 支持向前和向后拖动排序', () => {
    const list = [{ id: 1 }, { id: 2 }, { id: 3 }];
    expect(reorderTabs(list, 1, 3).map((t) => t.id)).toEqual([2, 3, 1]);
    expect(reorderTabs(list, 3, 1).map((t) => t.id)).toEqual([3, 1, 2]);
    expect(reorderTabs(list, 2, 2).map((t) => t.id)).toEqual([1, 2, 3]);
    expect(reorderTabs(list, 9, 1).map((t) => t.id)).toEqual([1, 2, 3]);
  });

  it('nextActiveAfterClose 关当前标签优先切右邻，否则切左邻', () => {
    const list = [{ id: 1 }, { id: 2 }, { id: 3 }];
    expect(nextActiveAfterClose(list, 2, 2)).toBe(3);
    expect(nextActiveAfterClose(list, 3, 3)).toBe(2);
    expect(nextActiveAfterClose(list, 1, 3)).toBe(1);
    expect(nextActiveAfterClose([{ id: 1 }], 1, 1)).toBeNull();
  });

  it('shouldReuseTab 仅在初始空白且未改动时复用', () => {
    expect(shouldReuseTab({ name: null, dirty: false, untouched: true })).toBe(true);
    expect(shouldReuseTab({ name: null, dirty: false, untouched: false })).toBe(false);
    expect(shouldReuseTab({ name: 'a.shiba', dirty: false, untouched: true })).toBe(false);
    expect(shouldReuseTab({ name: null, dirty: true, untouched: true })).toBe(false);
  });
});
