import { useSyncExternalStore } from 'react';

/**
 * 中间一栏（画布那一栏，`DockHost` 的 `.dock-center`）在窗口里的左右位置。
 * 标题栏的"画布 / 幻灯片"切换按它放在中间一栏的正上方：左右两栏拖宽拖窄、收起展开、窗口变大变小时跟着走。
 * DockHost 用 ResizeObserver 量出来报到这里，标题栏订阅
 */
export interface CenterColumn {
  left: number;
  width: number;
}

let current: CenterColumn | null = null;
const listeners = new Set<() => void>();

export function setCenterColumn(next: CenterColumn | null): void {
  if (current === next) return;
  if (current && next && current.left === next.left && current.width === next.width) return;
  current = next;
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 中间一栏的位置；还没量到（第一次画之前）时是 null */
export function useCenterColumn(): CenterColumn | null {
  return useSyncExternalStore(subscribe, () => current);
}

/**
 * 切换按钮的中心放在哪（窗口坐标）：中间一栏的正中，但不压到左边的菜单、右边的按钮。
 * 两边之间放不下时贴着左边的菜单放
 */
export function switchCenter(column: CenterColumn, width: number, minLeft: number, maxRight: number): number {
  const half = width / 2;
  const wanted = column.left + column.width / 2;
  return Math.max(minLeft + half, Math.min(maxRight - half, wanted));
}
