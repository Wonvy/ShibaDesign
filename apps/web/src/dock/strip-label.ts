import { useSyncExternalStore } from 'react';

/**
 * 收起的停靠区那条细边上显示什么：小图标（默认）、大图标（细边宽一些），或者面板的名字（左右两边竖着写）。
 * 在细边上右键切换（菜单 dock.strip），记在浏览器里
 */
export type StripLabel = 'icon' | 'large' | 'text';

const KEY = 'shiba.dockStrip';
const listeners = new Set<() => void>();

function load(): StripLabel {
  try {
    const saved = localStorage.getItem(KEY);
    return saved === 'text' || saved === 'large' ? saved : 'icon';
  } catch {
    return 'icon';
  }
}

let current: StripLabel = load();

export function getStripLabel(): StripLabel {
  return current;
}

export function setStripLabel(next: StripLabel): void {
  if (next === current) return;
  current = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // 存不了就只在这次打开里记着
  }
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useStripLabel(): StripLabel {
  return useSyncExternalStore(subscribe, getStripLabel);
}
