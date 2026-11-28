import {
  applyToPoint,
  applyToVector,
  breaksComponentRules,
  invert,
  isInstanceCopy,
  keysBetween,
  multiply,
  parentWorldTransform,
  rectCenter,
  rgba,
  translated,
  worldTransform,
  type Color,
  type DocStore,
  type NodeId,
  type Point,
  type Rect,
  type SceneNode,
  type Transaction,
} from '@shiba/core';
import { flowSequence, hasAutoLayout, layoutInsertion, layoutOrder } from './auto-layout';
import type { Editor } from './editor';

/** 工具和命令共用的文档操作。都在调用方的事务里执行 */

export const DEFAULT_FILL: Color = rgba(0.851, 0.851, 0.851);
export const DEFAULT_STROKE: Color = rgba(0.1, 0.1, 0.1);

/** 把节点在世界坐标里平移 (dx, dy)，以节点当前状态为起点 */
export function translateNode(tx: Transaction, store: DocStore, id: NodeId, dx: number, dy: number): void {
  const node = tx.get(id);
  if (!node || (dx === 0 && dy === 0)) return;
  const inverse = invert(parentWorldTransform(store, node));
  if (!inverse) return;
  const [lx, ly] = applyToVector(inverse, dx, dy);
  tx.update(id, { transform: translated(node.transform, lx, ly) });
}

/** 以拖动开始时记下的原始状态为起点平移，拖动过程中不累积误差 */
export function translateFromOriginals(
  tx: Transaction,
  store: DocStore,
  originals: ReadonlyMap<NodeId, SceneNode>,
  dx: number,
  dy: number,
): void {
  for (const [id, original] of originals) {
    if (!tx.get(id)) continue;
    const inverse = invert(parentWorldTransform(store, original));
    if (!inverse) continue;
    const [lx, ly] = applyToVector(inverse, dx, dy);
    tx.update(id, { transform: translated(original.transform, lx, ly) });
  }
}

/**
 * 拖动结束后按位置重新归属：对象的中心落在哪个画框里就放进那个画框（最里层的），否则落在哪个画板里
 * 就成为那个画板的子节点，落在所有画板之外就归页面。幻灯片视图里只在这一页和它里面的画框之间换。
 */
export function reparentByPosition(editor: Editor, tx: Transaction, ids: Iterable<NodeId>): void {
  const { store } = editor;
  const list = [...ids];
  // 拖动的画框不能放进自己里面
  const moving = new Set(list);
  // 好几个一起拖进（或在里面拖动）自动布局画框：按它们整体的中心定一个位置，按原来的先后挨着插进去
  const grouped = placeIntoLayoutTogether(editor, tx, list, moving);
  for (const id of list) {
    if (grouped.has(id)) continue;
    const node = tx.get(id);
    if (!node || node.type === 'artboard' || !node.parent || isInstanceCopy(node)) continue;
    // 只管直接放在画板、画框或页面上的对象。编组（包括蒙版组）、布尔组里的成员挪动以后还留在组里，
    // 否则在组里拖一下成员，它就被拽出组、蒙版也遮不住它了
    const parent = tx.get(node.parent);
    if (parent?.type !== 'artboard' && parent?.type !== 'page' && parent?.type !== 'frame') continue;
    const center = rectCenter(editor.geometry.worldBounds(node));
    const target = editor.containerAt(center, moving);
    // 放进自动布局画框：按位置排在两个子对象之间（在同一个画框里拖就是调整顺序）
    const slot = !node.layoutIgnore ? layoutInsertion(editor, target.id, center, moving) : null;
    if (target.id === node.parent) {
      if (slot && !sameSlot(store, node, slot, moving)) tx.update(id, { index: slot.index });
      continue;
    }
    if (breaksComponentRules(store, [id], target.id)) continue;
    const inverse = invert(worldTransform(store, target.id));
    if (!inverse) continue;
    tx.update(id, {
      parent: target.id,
      index: slot?.index ?? store.indexOnTop(target.id),
      transform: multiply(inverse, worldTransform(store, id)),
    });
  }
}

/**
 * 拖好几个参与自动布局的东西时：它们整体（外框的中心）落在哪个自动布局画框里，就全部按原来的先后（`flowSequence`）
 * 挨着插在那个位置，不再各按各的中心散开。整体没落在自动布局画框里时什么都不做，返回空集合，照常一个个按位置放。
 * 返回处理过的对象
 */
function placeIntoLayoutTogether(
  editor: Editor,
  tx: Transaction,
  list: readonly NodeId[],
  moving: ReadonlySet<NodeId>,
): Set<NodeId> {
  const { store } = editor;
  const nodes = list
    .map((id) => tx.get(id))
    .filter((node): node is SceneNode => {
      if (!node || node.type === 'artboard' || !node.parent || isInstanceCopy(node) || node.layoutIgnore) return false;
      const parent = tx.get(node.parent);
      return parent?.type === 'artboard' || parent?.type === 'page' || parent?.type === 'frame';
    });
  if (nodes.length < 2) return new Set();
  const bounds = nodes.map((n) => editor.geometry.worldBounds(n));
  const x0 = Math.min(...bounds.map((b) => b.x));
  const y0 = Math.min(...bounds.map((b) => b.y));
  const x1 = Math.max(...bounds.map((b) => b.x + b.w));
  const y1 = Math.max(...bounds.map((b) => b.y + b.h));
  const center = { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
  const target = editor.containerAt(center, moving);
  if (!hasAutoLayout(target)) return new Set();
  const slot = layoutInsertion(editor, target.id, center, moving);
  if (!slot) return new Set();
  const ordered = flowSequence(editor, target.id, nodes).filter(
    (node) => node.parent === target.id || !breaksComponentRules(store, [node.id], target.id),
  );
  if (ordered.length === 0) return new Set();
  const before = slot.before ? (store.get(slot.before)?.index ?? null) : null;
  const after = slot.after ? (store.get(slot.after)?.index ?? null) : null;
  const firstOnTop = target.type === 'frame' && target.layout?.firstOnTop;
  // 层序索引：平常排在前面的层序也在前；"排在前面的盖在上面"时反过来
  const keys = firstOnTop
    ? keysBetween(after, before, ordered.length).reverse()
    : keysBetween(before, after, ordered.length);
  const inverse = invert(worldTransform(store, target.id));
  if (!inverse) return new Set();
  ordered.forEach((node, i) => {
    if (node.parent === target.id) tx.update(node.id, { index: keys[i]! });
    else {
      tx.update(node.id, {
        parent: target.id,
        index: keys[i]!,
        transform: multiply(inverse, worldTransform(store, node.id)),
      });
    }
  });
  return new Set(ordered.map((n) => n.id));
}

/** 拖完还在原来那两个子对象之间：顺序没变，不用改索引 */
function sameSlot(
  store: DocStore,
  node: SceneNode,
  slot: { before: NodeId | null; after: NodeId | null },
  moving: ReadonlySet<NodeId>,
): boolean {
  const siblings = layoutOrder(store, node.parent!).filter((c) => c.id === node.id || !moving.has(c.id));
  const i = siblings.findIndex((c) => c.id === node.id);
  return (siblings[i - 1]?.id ?? null) === slot.before && (siblings[i + 1]?.id ?? null) === slot.after;
}

/** 世界坐标里的一个矩形，换算成某个容器本地坐标下的左上角 */
export function localOrigin(store: DocStore, containerId: NodeId, rect: Rect): Point {
  const inverse = invert(worldTransform(store, containerId));
  if (!inverse) return { x: rect.x, y: rect.y };
  const [x, y] = applyToPoint(inverse, rect.x, rect.y);
  return { x, y };
}
