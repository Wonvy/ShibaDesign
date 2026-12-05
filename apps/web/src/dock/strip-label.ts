import { useSyncExternalStore } from 'react';

/**
 * 收起的停靠区那条细边上显示什么：大图标（默认，细边 40 像素宽）、小图标（icon，细边 28 像素），或者面板的名字（左右两边竖着写）。
 * 在细边上右键切换（菜单 dock.strip），记在浏览器里
 */
export type StripLabel = 'icon' | 'large' | 'text';

/** 没选过时用的：大图标（以前默认是小图标） */
export const DEFAULT_STRIP_LABEL: StripLabel = 'large';

const KEY = 'shiba.dockStrip';
const listeners = new Set<() => void>();

/**
 * 读记在浏览器里的选择。默认改成大图标以后，自己选过小图标、只显示文字的照旧；
 * 以前没动过的没记（只有换了才记），所以会换成大图标
 */
export function parseStripLabel(saved: string | null): StripLabel {
  return saved === 'icon' || saved === 'large' || saved === 'text' ? saved : DEFAULT_STRIP_LABEL;
}

function load(): StripLabel {
  try {
    return parseStripLabel(localStorage.getItem(KEY));
  } catch {
    return DEFAULT_STRIP_LABEL;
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
