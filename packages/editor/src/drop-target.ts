import {
  ancestors,
  descendants,
  isComponent,
  isInstance,
  isInstanceCopy,
  rectContainsPoint,
  type DocStore,
  type Point,
  type Rect,
  type SceneNode,
} from '@shiba/core';
import { canHoldImage } from './commands/image';
import type { Editor } from './editor';

/** 节点自身或者任一祖先是否被锁定 */
function isLockedInTree(store: DocStore, node: SceneNode): boolean {
  if (node.locked) return true;
  return ancestors(store, node.id).some((a) => a.locked);
}

/** 带一点容差的点在矩形内判定（方便瞄准细线图标） */
function containsWithPadding(rect: Rect, point: Point, padding: number): boolean {
  return rectContainsPoint(
    { x: rect.x - padding, y: rect.y - padding, w: rect.w + padding * 2, h: rect.h + padding * 2 },
    point.x,
    point.y,
  );
}

/**
 * 拖入图片时鼠标下面的目标形状：能用图片作填充（矩形、椭圆、多边形、路径、布尔运算、画框，
 * 也包括已经是图片填充的形状——松手就替换图片）且没被锁定时返回它；拖到画板空白处、文字等返回 null（直接插入新图片）
 */
export function photoDropTarget(editor: Editor, world: Point): SceneNode | null {
  const hit = editor.pickDeep(world);
  if (!hit || !hit.visible || isLockedInTree(editor.store, hit)) return null;
  return canHoldImage(hit) ? hit : null;
}

const SHAPE_TYPES = new Set(['rect', 'ellipse', 'polygon', 'path', 'boolean']);

/**
 * 某个节点能否作为"拖入图标替换"的目标：
 * - 普通矢量图形（路径、矩形、椭圆、多边形、布尔运算），但图片填充的矩形默认不当成图标替掉；
 * - 纯矢量图形组成的编组（在线 SVG 图标导入后就是这种编组），不含文字、画框、画板、图片或组件/实例；
 * - 不碰画板、画框、文字、组件/实例及其副本，以及锁定的对象。
 */
export function canReplaceWithIcon(store: DocStore, node: SceneNode): boolean {
  if (!node.visible || isLockedInTree(store, node)) return false;
  if (isComponent(node) || isInstance(node) || isInstanceCopy(node)) return false;
  if (SHAPE_TYPES.has(node.type)) {
    if ('fill' in node && node.fill?.type === 'image') return false;
    return true;
  }
  if (node.type === 'group') {
    const kids = descendants(store, node.id).filter((d) => d.visible);
    if (kids.length === 0) return false;
    return kids.every((d) => {
      if (isComponent(d) || isInstance(d) || isInstanceCopy(d)) return false;
      if (d.type === 'group') return true;
      if (!SHAPE_TYPES.has(d.type)) return false;
      if ('fill' in d && d.fill?.type === 'image') return false;
      return true;
    });
  }
  return false;
}

/** 当前选区中可以用图片填充或替换图片的图形节点（选中图形后双击图片时替换它们） */
export function selectedPhotoTargets(editor: Editor): SceneNode[] {
  return editor
    .selectedNodes()
    .filter((node) => node.visible && !isLockedInTree(editor.store, node) && canHoldImage(node));
}

/** 当前选区中可以用图标替换的图形节点（选中图形后双击图标时替换它们） */
export function selectedIconTargets(editor: Editor): SceneNode[] {
  return editor.selectedNodes().filter((node) => canReplaceWithIcon(editor.store, node));
}

/** 节点是不是一个"空心路径"或"纯图形图标组"（用于鼠标指在空心图标正中间空白处时兜底命中） */
function isHollowOrIconGroup(node: SceneNode): boolean {
  if (node.type === 'group') return true;
  return node.type === 'path' && !node.fill && node.stroke !== null;
}

/**
 * 拖入图标时鼠标下面的替换目标：
 * 1. 先看当前已经选中的可替换图形（落在它的包围盒内就命中——空心图标正中间也能稳稳命中，也符合"拖入所选图形则替换"）；
 * 2. 再看鼠标直接命中的当前层级节点（editor.pick）；若外层是含文字/画框的大编组，再往里看一层是不是图标；
 * 3. 还没命中时，在当前容器里按从上往下的层序检查包围盒（兜底命中未选中的空心线条图标或图标组中心空白处）。
 */
export function iconDropTarget(editor: Editor, world: Point): SceneNode | null {
  const { store } = editor;
  const pad = 4 / editor.camera.zoom;

  // 1. 优先命中已选中的可替换图形（按选区从后往前检查）
  const selected = editor.selectedNodes();
  for (let i = selected.length - 1; i >= 0; i--) {
    const node = selected[i]!;
    if (!canReplaceWithIcon(store, node)) continue;
    if (containsWithPadding(editor.geometry.worldBounds(node), world, pad)) return node;
  }

  // 2. 鼠标直接命中的当前层级对象
  const picked = editor.pick(world).node;
  if (picked) {
    if (canReplaceWithIcon(store, picked)) return picked;
    // 外层是不可替换的容器（如画框或含文字的大编组）：再深查一次最里层是不是可替换图形/图标组
    const deep = editor.pickDeep(world);
    if (deep) {
      // 若最里层属于某个纯图形图标组（比如大编组里嵌了一个 SVG 图标组），优先替换最外层的纯图形图标组
      const chain = [deep, ...ancestors(store, deep.id)];
      let best: SceneNode | null = null;
      for (const candidate of chain) {
        if (candidate.id === picked.id) break;
        if (canReplaceWithIcon(store, candidate)) best = candidate;
        else break;
      }
      if (best) return best;
    }
  }

  // 3. 兜底：鼠标停在未选中的空心线条图标（或图标组）中间空白处
  const container = editor.containerAt(world);
  const children = store.children(container.id);
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i]!;
    if (!isHollowOrIconGroup(child) || !canReplaceWithIcon(store, child)) continue;
    if (containsWithPadding(editor.geometry.worldBounds(child), world, pad)) return child;
  }

  return null;
}
