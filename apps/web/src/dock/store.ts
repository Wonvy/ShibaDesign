import { useSyncExternalStore } from 'react';
import {
  DEFAULT_LAYOUT,
  addRightTabs,
  clampFloating,
  normalize,
  openTab,
  setHidden,
  setSidebarsHidden,
  toggleTab,
  activateTab,
  type DockLayout,
} from './layout';
import { getDockPanel, isKnownPanel } from './registry';

/**
 * 当前的面板布局。放在模块里（命令、菜单不在组件里也能改），每次改了存进浏览器
 */
const KEY = 'shiba.dock';
const TEXT_TAB_MIGRATED_KEY = 'shiba.dock.vTextTab';

let layout: DockLayout | null = null;
const listeners = new Set<() => void>();

function viewport(): { width: number; height: number } {
  return typeof window === 'undefined'
    ? { width: 1400, height: 900 }
    : { width: window.innerWidth, height: window.innerHeight };
}

function load(): DockLayout {
  let raw: unknown = null;
  try {
    const text = localStorage.getItem(KEY);
    raw = text ? JSON.parse(text) : null;
  } catch {
    raw = null;
  }
  let normalized = normalize(raw, { has: isKnownPanel }, viewport());
  // 为曾存过旧版右栏布局的用户一次性补入独立的“文本”选项卡（用户之后可自由移动/关闭）
  try {
    if (
      raw &&
      isKnownPanel('text') &&
      !localStorage.getItem(TEXT_TAB_MIGRATED_KEY) &&
      !['left', 'right', 'bottom'].some((z) =>
        normalized.zones[z as 'left' | 'right' | 'bottom'].groups.some((g) => g.tabs.includes('text')),
      ) &&
      !normalized.floating.some((w) => w.tabs.includes('text'))
    ) {
      const rightGroups = normalized.zones.right.groups;
      const target = rightGroups.find((g) => g.tabs.includes('properties')) ?? rightGroups[0];
      if (target) {
        const at = target.tabs.indexOf('properties');
        const nextTabs = [...target.tabs];
        nextTabs.splice(at >= 0 ? at + 1 : nextTabs.length, 0, 'text');
        normalized = {
          ...normalized,
          zones: {
            ...normalized.zones,
            right: {
              ...normalized.zones.right,
              groups: rightGroups.map((g) => (g === target ? { ...g, tabs: nextTabs } : g)),
            },
          },
        };
      } else {
        normalized = openTab(normalized, 'text', { zone: 'right' });
      }
      localStorage.setItem(TEXT_TAB_MIGRATED_KEY, '1');
      localStorage.setItem(KEY, JSON.stringify(normalized));
    } else if (raw) {
      localStorage.setItem(TEXT_TAB_MIGRATED_KEY, '1');
    }
  } catch {
    // 隐私模式等忽略
  }
  return addNewRightTabs(raw, normalized);
}

/** 2026-12 加的右栏选项卡（动画、图标、图片）补过没有 */
const RIGHT_TABS_MIGRATED_KEY = 'shiba.dock.rightTabs2';
/** 2026-12 把图片调整单独放到右栏选项卡里，给存过布局的用户一次性补上 */
const IMAGE_TAB_MIGRATED_KEY = 'shiba.dock.imageTab';
/** 2026-12 默认把"动画"放到"代码（检查）"前面，给仍处于旧默认顺序的布局一次性调整 */
const ANIM_ORDER_MIGRATED_KEY = 'shiba.dock.animBeforeInspect';
/** 收起停靠区图标条上钉住的面板（按停靠区记），重置布局时一起清掉 */
export const STRIP_PINNED_KEY = 'shiba.dock.stripPinned';

/**
 * 存过布局的用户：一次性把右栏新加的选项卡（动画、图标、图片、图片调整）补上（addRightTabs）。补过一次以后用户关掉了也不再补。
 * 两边收不收起是用户自己的，不改（新的默认是两边都收成图标条，重置布局能看到）
 */
function addNewRightTabs(raw: unknown, layout: DockLayout): DockLayout {
  let next = layout;
  try {
    if (raw && !localStorage.getItem(RIGHT_TABS_MIGRATED_KEY)) {
      localStorage.setItem(RIGHT_TABS_MIGRATED_KEY, '1');
      next = addRightTabs(
        next,
        ['inspector:animation', 'icons', 'photos'].filter((tab) => isKnownPanel(tab)),
      );
    }
    if (raw && !localStorage.getItem(IMAGE_TAB_MIGRATED_KEY)) {
      localStorage.setItem(IMAGE_TAB_MIGRATED_KEY, '1');
      next = addRightTabs(
        next,
        ['image'].filter((tab) => isKnownPanel(tab)),
      );
    }
    if (raw && !localStorage.getItem(ANIM_ORDER_MIGRATED_KEY)) {
      localStorage.setItem(ANIM_ORDER_MIGRATED_KEY, '1');
      const groups = next.zones.right.groups;
      const target = groups.find((g) => g.tabs.includes('inspector:animation') && g.tabs.includes('inspect'));
      if (target) {
        const animIdx = target.tabs.indexOf('inspector:animation');
        const propIdx = target.tabs.indexOf('properties');
        // 仅当"动画"还在旧默认位置（紧跟在属性后面）时挪到"检查（代码）"前面
        if (propIdx >= 0 && animIdx === propIdx + 1) {
          const tabs = target.tabs.filter((t) => t !== 'inspector:animation');
          const inspectIdx = tabs.indexOf('inspect');
          tabs.splice(inspectIdx >= 0 ? inspectIdx : tabs.length, 0, 'inspector:animation');
          next = {
            ...next,
            zones: {
              ...next.zones,
              right: {
                ...next.zones.right,
                groups: groups.map((g) => (g === target ? { ...g, tabs } : g)),
              },
            },
          };
        }
      }
    }
  } catch {
    return next;
  }
  if (next !== layout) save(next);
  return next;
}

function save(value: DockLayout): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
  } catch {
    // 存不了就只在这次打开里有效
  }
}

export function getLayout(): DockLayout {
  layout ??= load();
  return layout;
}

export function setLayout(next: DockLayout | ((current: DockLayout) => DockLayout)): void {
  const value = typeof next === 'function' ? next(getLayout()) : next;
  if (value === layout) return;
  layout = value;
  try {
    localStorage.setItem(KEY, JSON.stringify(value));
  } catch {
    // 存不了（隐私模式等）就只在这次打开里有效
  }
  for (const listener of [...listeners]) listener();
}

export function useDockLayout(): DockLayout {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, getLayout);
}

/** 面板第一次打开时浮动在哪里：画布中间偏右 */
function floatPlace(id: string): { x: number; y: number; w: number; h: number } {
  const def = getDockPanel(id);
  const size = def?.floatSize ?? { w: 300, h: 460 };
  const { width, height } = viewport();
  return { x: Math.max(16, width - size.w - 320), y: Math.max(60, Math.min(120, height - size.h - 20)), ...size };
}

function placeOf(
  id: string,
): { zone: 'left' | 'right' | 'bottom' } | { float: { x: number; y: number; w: number; h: number } } {
  const def = getDockPanel(id);
  if (!def || def.defaultPlace === 'float') return { float: floatPlace(id) };
  return def.defaultPlace;
}

/**
 * 打开一个面板并切过去（窗口菜单、⌥ 加数字、属性栏里的"弹出"）。
 * place 传 'float' 时不管它默认放哪儿，一律弹成浮动窗（属性栏那个"弹出"按钮用）
 */
export function showPanel(id: string, place?: 'float'): void {
  setLayout((current) => openTab(current, id, place === 'float' ? { float: floatPlace(id) } : placeOf(id)));
}

/** 打开或关掉一个面板 */
export function togglePanel(id: string): void {
  setLayout((current) => toggleTab(current, id, placeOf(id)));
}

export function focusPanel(id: string): void {
  setLayout((current) => activateTab(current, id));
}

export function toggleHidden(): void {
  setLayout((current) => setHidden(current, !current.hidden));
}

/** Tab 快捷键：快速显示或隐藏左右两边侧栏 */
export function toggleSidebars(): void {
  setLayout((current) => {
    if (current.hidden) return setSidebarsHidden(current, false);
    return setSidebarsHidden(current, !current.sidebarsHidden);
  });
}

export function resetLayout(): void {
  try {
    localStorage.removeItem(STRIP_PINNED_KEY);
  } catch {
    // 隐私模式等忽略
  }
  setLayout(JSON.parse(JSON.stringify(DEFAULT_LAYOUT)) as DockLayout);
}

/** 浏览器窗口变小时把浮动窗挪回来 */
export function clampToViewport(): void {
  setLayout((current) => clampFloating(current, viewport()));
}

// ───────────── 自己存的工作区 ─────────────

/** 自己调好的布局存成的工作区，记在浏览器里，窗口菜单的"工作区"里列出来 */
export interface SavedWorkspace {
  name: string;
  layout: DockLayout;
}

const WORKSPACES_KEY = 'shiba.workspaces';
export const MAX_WORKSPACES = 12;
const MAX_WORKSPACE_NAME = 40;

export function savedWorkspaces(): SavedWorkspace[] {
  try {
    const raw = JSON.parse(localStorage.getItem(WORKSPACES_KEY) ?? '[]') as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((w): w is SavedWorkspace => typeof w?.name === 'string' && typeof w?.layout === 'object' && w.layout)
      .slice(0, MAX_WORKSPACES);
  } catch {
    return [];
  }
}

function writeWorkspaces(list: readonly SavedWorkspace[]): void {
  try {
    localStorage.setItem(WORKSPACES_KEY, JSON.stringify(list));
  } catch {
    // 存不了就算了
  }
}

/** 把现在的布局存成一个工作区；同名的覆盖。名字去掉两头的空白、限制长度；存满时去掉最早的 */
export function saveWorkspace(name: string): void {
  const clean = name.trim().slice(0, MAX_WORKSPACE_NAME);
  if (!clean) return;
  const list = savedWorkspaces().filter((w) => w.name !== clean);
  list.push({ name: clean, layout: { ...getLayout(), hidden: false } });
  writeWorkspaces(list.slice(-MAX_WORKSPACES));
}

export function deleteWorkspace(name: string): void {
  writeWorkspaces(savedWorkspaces().filter((w) => w.name !== name));
}

/** 换成存过的工作区：存的布局按现在认得的面板和窗口大小整理一遍（面板可能改过名、窗口可能变小了） */
export function applyWorkspace(name: string): void {
  const saved = savedWorkspaces().find((w) => w.name === name);
  if (!saved) return;
  setLayout(clampFloating(normalize(saved.layout, { has: isKnownPanel }, viewport()), viewport()));
}
