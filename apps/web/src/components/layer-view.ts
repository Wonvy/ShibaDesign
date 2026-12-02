import type { SceneNode } from '@shiba/core';

export const LAYER_VIEW_MODES = ['compact', 'thumb-sm', 'thumb-lg'] as const;
export type LayerViewMode = (typeof LAYER_VIEW_MODES)[number];
export const LAYER_VIEW_STORAGE_KEY = 'shiba.layers.view';

const DEFAULT_STORAGE = (): Storage | null => (typeof localStorage !== 'undefined' ? localStorage : null);

/** 读取上次选的图层面板视图；没有或值不认识时退回紧凑列表 */
export function loadLayerViewMode(storage: Pick<Storage, 'getItem'> | null = DEFAULT_STORAGE()): LayerViewMode {
  try {
    const raw = storage?.getItem(LAYER_VIEW_STORAGE_KEY);
    return (LAYER_VIEW_MODES as readonly string[]).includes(raw ?? '') ? (raw as LayerViewMode) : 'compact';
  } catch {
    return 'compact';
  }
}

/** 记住图层面板视图偏好 */
export function saveLayerViewMode(
  mode: LayerViewMode,
  storage: Pick<Storage, 'setItem'> | null = DEFAULT_STORAGE(),
): void {
  try {
    storage?.setItem(LAYER_VIEW_STORAGE_KEY, mode);
  } catch {
    // 隐私模式下存不了，只在这次打开里有效
  }
}

/** 缩略图框在界面上的边长（CSS 像素）；紧凑列表为 0 */
export function layerThumbCssSize(mode: LayerViewMode): number {
  switch (mode) {
    case 'thumb-sm':
      return 30;
    case 'thumb-lg':
      return 46;
    case 'compact':
      return 0;
  }
}

/** 实际光栅化缩略图用的像素边长（按设备像素比放大，上限 2 倍） */
export function layerThumbPixelSize(mode: LayerViewMode, dpr = 1): number {
  const css = layerThumbCssSize(mode);
  if (css <= 0) return 0;
  const scale = Math.min(2, Math.max(1, Number.isFinite(dpr) && dpr > 0 ? dpr : 1));
  return Math.round(css * scale);
}

/** 图层内容受后代影响的容器节点（任一节点变化时都要重画缩略图） */
export function isThumbContainer(node: SceneNode): boolean {
  return node.type === 'artboard' || node.type === 'frame' || node.type === 'group' || node.type === 'boolean';
}

/** 有缩略图预览时，右下角显示微型类型角标的节点（画板、画框、编组/组件、文字） */
export function shouldShowThumbBadge(node: SceneNode): boolean {
  return node.type === 'text' || node.type === 'artboard' || node.type === 'frame' || node.type === 'group';
}

/** 叶子节点只和自身独立缩略图有关的字段；忽略名字、显隐、锁定、位置平移、层序、约束、布局项和交互 */
const LEAF_SKIP = new Set([
  'name',
  'visible',
  'locked',
  'index',
  'parent',
  'lineageId',
  'seq',
  'constraints',
  'interactions',
  'layoutSizing',
  'layoutIgnore',
  'layoutLimits',
]);

/**
 * 为非容器叶子节点生成只与视觉外观相关的缓存键。
 * 在画布上拖动位置、改名、开关显隐或锁定时不变，避免无谓重画缩略图。
 */
export function leafThumbKey(node: SceneNode): string {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (LEAF_SKIP.has(k) || v === undefined) continue;
    if (k === 'transform' && Array.isArray(v)) {
      out.transform = [v[0], v[1], v[2], v[3]];
      continue;
    }
    out[k] = v;
  }
  return JSON.stringify(out);
}
