import type { ZoneId } from './layout';

/**
 * 收起的停靠区（图标条）弹出面板的状态：哪个面板钉住了、鼠标停着临时在看哪个。纯函数，在 Node 里测。
 *
 * 两种打开方式：
 * - **点一下图标**：那个图标高亮，面板固定显示（pinned）——鼠标挪开、在画布上点别处都不收，
 *   再点一下这个图标（或者按 Esc、点面板上的 ×）才收。
 * - **鼠标停在图标上**：临时看一眼（peek），挪开就收回去。钉住了一个面板的时候，停到别的图标上
 *   临时换成它，鼠标挪开又回到钉住的那个（钉住的不会被看一眼就换掉）。
 *
 * 什么时候等、等多久（弹出和收回的延时）在界面那边（DockHost.tsx），这里只管"该显示哪个"。
 */

export interface PeekState {
  /** 钉住的面板（点图标点出来的）；没有时 null */
  pinned: string | null;
  /** 鼠标停着临时在看的面板；没有时 null */
  peek: string | null;
}

export const NO_PEEK: PeekState = { pinned: null, peek: null };

/**
 * 停靠区收成图标条时的初始状态：
 * - 浏览器里记过上次钉住的是哪个（含明确关掉过，记为 null）时按记的来；
 * - 首次启动没记过时，右栏默认钉住"属性"（点开状态），避免刚打开不知道怎么调属性。
 */
export function initialPeek(zone: ZoneId, tabs: readonly string[], saved?: string | null): PeekState {
  if (saved !== undefined) {
    return saved && tabs.includes(saved) ? { pinned: saved, peek: null } : NO_PEEK;
  }
  if (zone === 'right' && tabs.includes('properties')) return { pinned: 'properties', peek: null };
  return NO_PEEK;
}

/** 现在该显示哪个面板：临时看的优先，没有就是钉住的；面板已经不在这个停靠区里时当没有 */
export function shownPanel(state: PeekState, tabs: readonly string[]): string | null {
  for (const tab of [state.peek, state.pinned]) {
    if (tab && tabs.includes(tab)) return tab;
  }
  return null;
}

/** 鼠标停到一个图标上：停到钉住的那个就回到它（不再临时看别的），别的就临时看它 */
export function hoverPanel(state: PeekState, tab: string): PeekState {
  if (state.pinned === tab) return state.peek === null ? state : { ...state, peek: null };
  return state.peek === tab ? state : { ...state, peek: tab };
}

/** 鼠标离开图标条和面板：钉住了就回到钉住的那个，没钉住就收起来 */
export function leavePanels(state: PeekState): PeekState {
  if (!state.pinned) return NO_PEEK;
  return state.peek === null ? state : { ...state, peek: null };
}

/** 点一下图标：钉住它；再点一下钉住的那个就收起来 */
export function clickPanel(state: PeekState, tab: string): PeekState {
  if (state.pinned === tab) return NO_PEEK;
  return { pinned: tab, peek: null };
}

/** 在面板里点过（打字、开下拉菜单、拖滑块）：把现在看的这个钉住 */
export function keepPanel(state: PeekState, tabs: readonly string[]): PeekState {
  const shown = shownPanel(state, tabs);
  if (!shown || state.pinned === shown) return state.peek === null ? state : { ...state, peek: null };
  return { pinned: shown, peek: null };
}

/** 在面板和图标条外面点了一下（比如画布）：钉住的照样留着，只是临时看的那个收回去 */
export function pointerOutside(state: PeekState): PeekState {
  if (!state.pinned) return NO_PEEK;
  return state.peek === null ? state : { ...state, peek: null };
}
