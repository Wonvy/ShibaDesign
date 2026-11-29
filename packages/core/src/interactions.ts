import { TRANSITION_EFFECTS, type SlideTransition } from './animation';
import type { NodeId } from './model';

/**
 * 原型的交互：点（或者鼠标移上去、按下、拖动）一个对象时跳到另一页（另一个屏幕）、回到上一个看过的页、
 * 在新窗口打开一个网址、在当前页上面弹出另一个画板（弹窗，叠层）、关掉弹窗，
 * 或者在鼠标停在上面、按住的时候换成另一个对象的样子（悬停状态、按下状态）。
 * 跳页、弹窗可以指定过渡效果。演示模式和导出的网页里点着玩；编辑时不起作用。跳页的目标必须是一页幻灯片（播放器只播幻灯片），
 * 弹窗可以是任何画板（包括不在幻灯片里的）
 */

/**
 * 触发方式：click 点击；hover 鼠标移上去；press 按下（不等松开）；drag 按住拖动（拖出一小段距离时）。
 * 一个对象每种触发方式最多一条
 */
export const INTERACTION_TRIGGERS = ['click', 'hover', 'press', 'drag'] as const;
export type InteractionTrigger = (typeof INTERACTION_TRIGGERS)[number];

/** 弹窗摆在当前页的哪里：居中，或者贴着上下左右的边（另一个方向居中） */
export const OVERLAY_POSITIONS = ['center', 'top', 'bottom', 'left', 'right'] as const;
export type OverlayPosition = (typeof OVERLAY_POSITIONS)[number];

export type InteractionAction =
  | { type: 'navigate'; target: NodeId }
  | { type: 'back' }
  | { type: 'url'; url: string }
  | {
      type: 'overlay';
      /** 弹出来的画板 */
      target: NodeId;
      /** 省略是居中 */
      position?: OverlayPosition;
      /** 点弹窗外面时关掉，省略是 true */
      closeOutside?: boolean;
      /** 弹窗后面压一层半透明的黑，省略是 true */
      dim?: boolean;
    }
  /** 关掉最上面的弹窗 */
  | { type: 'close' }
  /**
   * 鼠标停在上面（hover）、按住（press）的时候换成 target 的样子，移开、松开时换回来。
   * target 可以是画布上任何一个对象（比如画板外面摆着的"悬停时的按钮"），对齐到这个对象的左上角。只配 hover、press
   */
  | { type: 'swap'; target: NodeId };

export const INTERACTION_ACTIONS = ['navigate', 'back', 'url', 'overlay', 'close', 'swap'] as const;

/** 网址最长多少个字符 */
export const MAX_LINK_URL = 2048;

/**
 * 打开链接能用的网址：http、https、mailto、tel，不超过 2048 个字符。文件是不可信的输入，
 * javascript:、data: 这类能在网页里执行代码的一律不认
 */
export function isSafeLinkUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_LINK_URL) return false;
  try {
    return ['http:', 'https:', 'mailto:', 'tel:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** 输入框里填的网址整理一下：去掉两头的空白，没写协议的当成 https（填 example.com 也能用）。不能用时返回 null */
export function normalizeLinkUrl(input: string): string | null {
  const text = input.trim();
  if (!text) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
  return isSafeLinkUrl(withScheme) ? withScheme : null;
}

export interface Interaction {
  trigger: InteractionTrigger;
  action: InteractionAction;
  /** 过渡效果（跳页、弹窗）；省略时跳页用目标页自己的切换效果，弹窗淡入 */
  transition?: SlideTransition;
}

export const MAX_INTERACTIONS = 8;

/** 换样子（swap）只配鼠标停留、按住这两种有"结束"的触发方式 */
export function actionFitsTrigger(action: InteractionAction['type'], trigger: InteractionTrigger): boolean {
  return action !== 'swap' || trigger === 'hover' || trigger === 'press';
}

export function isInteractionList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length > MAX_INTERACTIONS) return false;
  const triggers = new Set<unknown>();
  return value.every((item) => {
    if (typeof item !== 'object' || item === null) return false;
    const i = item as Record<string, unknown>;
    if (!(INTERACTION_TRIGGERS as readonly unknown[]).includes(i.trigger) || triggers.has(i.trigger)) return false;
    triggers.add(i.trigger);
    const action = i.action as Record<string, unknown> | undefined;
    if (typeof action !== 'object' || action === null) return false;
    if (action.type === 'navigate' || action.type === 'swap') {
      if (typeof action.target !== 'string') return false;
    } else if (action.type === 'overlay') {
      if (typeof action.target !== 'string') return false;
      if (action.position !== undefined && !(OVERLAY_POSITIONS as readonly unknown[]).includes(action.position)) {
        return false;
      }
      if (action.closeOutside !== undefined && typeof action.closeOutside !== 'boolean') return false;
      if (action.dim !== undefined && typeof action.dim !== 'boolean') return false;
    } else if (action.type === 'url') {
      if (!isSafeLinkUrl(action.url)) return false;
    } else if (action.type !== 'back' && action.type !== 'close') return false;
    if (!actionFitsTrigger(action.type, i.trigger as InteractionTrigger)) return false;
    if (i.transition === undefined) return true;
    const t = i.transition as Record<string, unknown>;
    return (
      typeof t === 'object' &&
      t !== null &&
      (TRANSITION_EFFECTS as readonly unknown[]).includes(t.effect) &&
      typeof t.duration === 'number' &&
      Number.isFinite(t.duration) &&
      t.duration >= 0 &&
      (t.direction === undefined || ['left', 'right', 'top', 'bottom'].includes(t.direction as string))
    );
  });
}

/** 一个对象某种触发方式的交互；没有时返回 null */
export function interactionFor(
  node: { interactions?: readonly Interaction[] },
  trigger: InteractionTrigger,
): Interaction | null {
  return node.interactions?.find((i) => i.trigger === trigger) ?? null;
}

/**
 * 换掉（next 为 null 时去掉）一个对象某种触发方式的交互，别的触发方式的不动，按触发方式的固定顺序排。
 * 返回新的交互列表，没有交互了时返回 undefined（节点上就不留这个字段）
 */
export function withInteraction(
  node: { interactions?: readonly Interaction[] },
  trigger: InteractionTrigger,
  next: Interaction | null,
): Interaction[] | undefined {
  const others = (node.interactions ?? []).filter((i) => i.trigger !== trigger);
  const list = next ? [...others, { ...next, trigger }] : others;
  list.sort((a, b) => INTERACTION_TRIGGERS.indexOf(a.trigger) - INTERACTION_TRIGGERS.indexOf(b.trigger));
  return list.length > 0 ? list : undefined;
}

/** 一个对象点击时做什么（第一条点击交互）；没有时返回 null */
export function clickInteraction(node: { interactions?: readonly Interaction[] }): Interaction | null {
  return interactionFor(node, 'click');
}

/**
 * 把一个对象的点击交互改成跳到 target（保留原来的过渡效果）；target 为 null 时去掉点击交互。
 * 返回新的交互列表，没有交互了时返回 undefined（节点上就不留这个字段）
 */
export function withClickNavigate(
  node: { interactions?: readonly Interaction[] },
  target: NodeId | null,
): Interaction[] | undefined {
  const others = (node.interactions ?? []).filter((i) => i.trigger !== 'click');
  if (target === null) return others.length > 0 ? others : undefined;
  const old = clickInteraction(node);
  const next: Interaction = {
    trigger: 'click',
    action: { type: 'navigate', target },
    ...(old?.transition ? { transition: old.transition } : {}),
  };
  return [next, ...others];
}
