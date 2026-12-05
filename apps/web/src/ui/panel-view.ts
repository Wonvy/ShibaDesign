import { useCallback, useState } from 'react';

/**
 * 浏览类面板（图标、图片）的视图设置和翻页。纯函数加一个小钩子，在 Node 里测。
 *
 * - **显示大小**：格子画多大。图标是每格的边长，图片是一行放几列。记在浏览器里，每个面板各记各的。
 * - **翻页**：这些面板里东西很多（图标二十多万个），一页一页翻，不往下堆。页码从 1 开始。
 */

export const PANEL_SIZES = ['small', 'medium', 'large'] as const;
export type PanelSize = (typeof PANEL_SIZES)[number];

/** 图标面板每格的边长（像素） */
export const ICON_CELL: Record<PanelSize, number> = { small: 26, medium: 34, large: 46 };
/** 图片面板一行几列 */
export const PHOTO_COLUMNS: Record<PanelSize, number> = { small: 3, medium: 2, large: 1 };
/** 图标面板一页多少个：格子越大一页越少，翻一页的手感差不多 */
export const ICON_PER_PAGE: Record<PanelSize, number> = { small: 144, medium: 96, large: 60 };

const STORAGE = 'shiba.panelView';

export function parsePanelSize(value: unknown): PanelSize {
  return PANEL_SIZES.includes(value as PanelSize) ? (value as PanelSize) : 'medium';
}

/** 存着的设置：面板名 → 显示大小。存坏了当默认 */
export function loadPanelSizes(storage: Pick<Storage, 'getItem'> | null = safeStorage()): Record<string, PanelSize> {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(STORAGE) ?? 'null');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, PanelSize> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (PANEL_SIZES.includes(value as PanelSize)) out[key] = value as PanelSize;
    }
    return out;
  } catch {
    return {};
  }
}

export function panelSize(key: string, storage?: Pick<Storage, 'getItem'> | null): PanelSize {
  return loadPanelSizes(storage)[key] ?? 'medium';
}

export function savePanelSize(
  key: string,
  size: PanelSize,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeStorage(),
): void {
  try {
    storage?.setItem(STORAGE, JSON.stringify({ ...loadPanelSizes(storage), [key]: size }));
  } catch {
    // 存不了（隐私模式）：这次打开里还能用
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** 一个面板的显示大小，改了就记住 */
export function usePanelSize(key: string): [PanelSize, (size: PanelSize) => void] {
  const [size, set] = useState<PanelSize>(() => panelSize(key));
  const change = useCallback(
    (next: PanelSize) => {
      set(next);
      savePanelSize(key, next);
    },
    [key],
  );
  return [size, change];
}

// ───────────── 翻页 ─────────────

/** 一共几页（一个都没有时 0 页） */
export function pageCount(total: number, perPage: number): number {
  if (!Number.isFinite(total) || total <= 0 || perPage <= 0) return 0;
  return Math.ceil(total / perPage);
}

/** 把页码夹在 1 和总页数之间（没有东西时是 1） */
export function clampPage(page: number, pages: number): number {
  if (!Number.isFinite(page)) return 1;
  return Math.max(1, Math.min(Math.max(1, pages), Math.floor(page)));
}

/** 这一页是哪几个 */
export function pageSlice<T>(items: readonly T[], page: number, perPage: number): T[] {
  const start = (clampPage(page, pageCount(items.length, perPage)) - 1) * perPage;
  return items.slice(start, start + perPage);
}
