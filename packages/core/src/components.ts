import {
  NUMBER_TARGET_FIELD,
  boundValues,
  isComponentSet,
  propScope,
  variantsOf,
  type BoundValues,
  type PropScope,
} from './component-props';
import { DEFAULT_CONSTRAINTS, constrainAxis } from './constraints';
import { multiply, scaling, translation } from './matrix';
import { createId, type GroupNode, type Matrix, type NodeId, type SceneNode } from './model';
import { transformRect, unionRects, type Rect } from './rect';
import type { DocStore, Patch, Transaction } from './store';
import { descendants, isDescendantOf } from './tree';
import { NUMBER_TARGETS, numberTargetPatch, readNumberTarget, type NumberTarget } from './variables';

/**
 * 组件与实例。
 *
 * 主组件是一个带 `component` 标记的编组，子节点就是组件的内容；实例是一个带 `instanceOf` 的编组，
 * 子节点是主组件内容的真实副本，每个副本用 `source` 记着它对应主组件里的哪个节点。
 * 因为副本是普通节点，渲染、导出 PDF / SVG / 网页、命中、选中、文字编辑都不用认识组件。
 *
 * 同步由整理器 `syncComponents` 维护（每次事务结束前执行，见 store.ts），和引起它的修改是同一步撤销：
 * - 主组件里有东西改了：它的每个实例照着改。实例里没有的副本补上，主组件里删掉的副本删掉，顺序跟主组件一样。
 * - 用户直接改了实例里的副本（换颜色、改文字、隐藏）：把改了的属性名记进副本的 `overrides`，
 *   以后同步时这些属性保留自己的值。改回和主组件一样时自动去掉。
 * - 实例自己（根节点）的位置、大小、不透明度、名字都是它自己的，不跟主组件走；只有蒙版的方式跟着主组件。
 *
 * 实例改大小时整体缩放：缩放写进实例根节点的变换矩阵，描边、圆角、字号跟着按比例变，
 * 副本的几何始终和主组件一样，所以缩放过的实例照样同步（见 editor 的 resize.ts）。
 * 也可以按约束改大小（实例的 instanceBox）：同步时副本先照主组件抄，再按主组件里每个对象的约束摆进实例的框里
 * （relayoutInstance），所以主组件改了几何也照样跟着变；用户自己挪过的副本（transform 是覆盖）不动。
 *
 * 嵌套：主组件里可以放别的组件的实例。实例里的副本也可以是嵌套实例的副本，它的子节点对应
 * 主组件里那个嵌套实例的子节点。同步一层一层传下去：A 改了 → 主组件 M 里 A 的实例跟着改 → M 变了 → M 的实例跟着改。
 * 只有最外层的实例（没有 source 的）直接照它的主组件同步，嵌套在实例里的实例靠外层传下来。
 * 嵌套的实例换了主组件（instanceOf 记成一项覆盖）：它里面照换上的那个主组件同步，那个主组件改了也直接跟着改。
 *
 * 规则：主组件不能放进主组件里，主组件里不能（直接或间接）出现它自己的实例；实例里的结构不能改
 * （不能往里加、删、编组、调层序），这些由编辑器的命令检查，打开文件时由 validate.ts 检查。
 */

/** 节点是主组件 */
export function isComponent(node: SceneNode | undefined | null): node is GroupNode & { component: true } {
  return node?.type === 'group' && node.component === true;
}

/** 节点是组件实例的根（包括嵌套在别的实例里的） */
export function isInstance(node: SceneNode | undefined | null): node is GroupNode & { instanceOf: NodeId } {
  return node?.type === 'group' && typeof node.instanceOf === 'string';
}

/** 节点是实例里的副本：内容由主组件决定，只能改属性，不能改结构 */
export function isInstanceCopy(node: SceneNode | undefined | null): boolean {
  return node?.source !== undefined;
}

type Reader = Pick<DocStore, 'get'>;

/** 节点所在的主组件；自己是主组件时返回自己 */
export function componentOf(store: Reader, id: NodeId | null): GroupNode | null {
  let node = id === null ? undefined : store.get(id);
  // 有环的数据走不完，设个上限
  for (let guard = 0; node && guard < 10_000; guard++) {
    if (isComponent(node)) return node;
    node = node.parent ? store.get(node.parent) : undefined;
  }
  return null;
}

/** 节点所在的最外层实例；自己是最外层实例时返回自己，不在实例里返回 null */
export function outerInstanceOf(store: Reader, id: NodeId): GroupNode | null {
  let node = store.get(id);
  for (let guard = 0; node && guard < 10_000; guard++) {
    if (isInstance(node) && node.source === undefined) return node;
    node = node.parent ? store.get(node.parent) : undefined;
  }
  return null;
}

/** 文档里的所有主组件，按树的先序 */
export function components(store: DocStore): GroupNode[] {
  return [store.root, ...descendants(store, store.root.id)].filter(isComponent);
}

/** 某个主组件的所有最外层实例 */
export function instancesOf(store: DocStore, componentId: NodeId): GroupNode[] {
  return store.instanceIds(componentId).flatMap((id) => {
    const node = store.get(id);
    return isInstance(node) && node.source === undefined ? [node] : [];
  });
}

// ───────────── 副本 ─────────────

/** 副本自己的字段：不跟主组件走（index 也是从主组件抄的，但单独处理） */
const LOCAL_KEYS: ReadonlySet<string> = new Set(['id', 'parent', 'lineageId', 'seq', 'source', 'overrides']);

/**
 * 要一起覆盖的属性：文字和它的字符样式、段落样式、保真外观都按字的位置记，
 * 改了文字却照搬主组件的区间会对不上，所以改了其中一项就当四项都改了
 */
const OVERRIDE_GROUPS: readonly (readonly string[])[] = [['text', 'spans', 'paragraphs', 'appearance']];

function expandOverrides(list: readonly string[] | undefined): Set<string> {
  const out = new Set(list ?? []);
  for (const group of OVERRIDE_GROUPS) {
    if (group.some((key) => out.has(key))) for (const key of group) out.add(key);
  }
  return out;
}

/** 两个字段值是否相同（深比较；undefined 等于没有） */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const other = b as unknown[];
    return a.length === other.length && a.every((v, i) => sameValue(v, other[i]));
  }
  const x = a as Record<string, unknown>;
  const y = b as Record<string, unknown>;
  for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
    if (!sameValue(x[key], y[key])) return false;
  }
  return true;
}

/** 由父节点的血缘和主组件节点的 id 算出副本的血缘：同一个实例复制出来的几份里，后来补上的副本血缘也相同，平滑切换配得上 */
function deriveLineage(parentLineage: string, sourceId: NodeId): string {
  const key = `${parentLineage}/${sourceId}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9747b28c;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
  }
  return ((h1 >>> 0).toString(36) + (h2 >>> 0).toString(36)).padStart(12, '0').slice(-12);
}

/** 照主组件的一个节点（连同后代）做副本，挂到 parentId 下面。返回新节点，第一个是副本的根 */
function copySubtree(store: DocStore, main: SceneNode, parentId: NodeId, parentLineage: string): SceneNode[] {
  const out: SceneNode[] = [];
  const visit = (node: SceneNode, parent: NodeId, lineage: string): void => {
    const copy = { ...node } as Record<string, unknown>;
    delete copy.overrides;
    copy.id = createId();
    copy.parent = parent;
    copy.source = node.id;
    copy.lineageId = deriveLineage(lineage, node.id);
    const created = copy as unknown as SceneNode;
    out.push(created);
    for (const child of store.children(node.id)) visit(child, created.id, created.lineageId);
  };
  visit(main, parentId, parentLineage);
  return out;
}

/**
 * 按主组件的节点更新一个副本：除了副本自己的字段和覆盖了的属性，其余照抄主组件。
 * 类型变了（比如主组件里的矩形轮廓化成了路径）就不保留覆盖。绑定到组件属性的（bound，见 component-props.ts）
 * 按实例的取值改：显示隐藏、文字（文字和主组件的不一样时，按字的位置记的区间样式、保真外观不能照搬，去掉）、
 * 嵌套实例换成的组件、数值。返回是否改了
 */
function syncCopy(tx: Transaction, copy: SceneNode, main: SceneNode, bound: BoundValues | null = null): boolean {
  const sameType = copy.type === main.type;
  const overridden = sameType ? expandOverrides(copy.overrides) : new Set<string>();
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(main)) {
    if (!LOCAL_KEYS.has(key) && value !== undefined) next[key] = value;
  }
  next.id = copy.id;
  next.parent = copy.parent;
  next.lineageId = copy.lineageId;
  next.seq = copy.seq;
  next.source = main.id;
  next.index = main.index;
  if (sameType && copy.overrides?.length) next.overrides = copy.overrides;
  const own = copy as unknown as Record<string, unknown>;
  for (const key of overridden) {
    if (own[key] !== undefined) next[key] = own[key];
    else delete next[key];
  }
  if (bound?.visible !== undefined && !overridden.has('visible')) next.visible = bound.visible;
  if (bound?.text !== undefined && !overridden.has('text') && bound.text !== next.text) {
    next.text = bound.text;
    delete next.spans;
    delete next.appearance;
  }
  // 换组件属性：嵌套的实例换成取值的那个组件（里面的东西由 syncChildren 照它同步）
  if (bound?.instanceOf !== undefined && !overridden.has('instanceOf') && tx.get(bound.instanceOf)?.type === 'group') {
    next.instanceOf = bound.instanceOf;
  }
  // 数字属性：那几项数值照取值改（那个字段自己被覆盖了的不动）
  for (const [target, value] of Object.entries(bound?.numbers ?? {}) as [NumberTarget, number][]) {
    if (overridden.has(NUMBER_TARGET_FIELD[target])) continue;
    const patch = numberTargetPatch(next as unknown as SceneNode, target, value);
    if (patch) Object.assign(next, patch);
  }
  if (sameValue(own, next)) return false;
  tx.replace(next as unknown as SceneNode);
  return true;
}

/**
 * 让 copyParent 的子节点和 mainParent 的子节点一一对应。scopes 是一路上的实例的组件属性（外层在前），
 * 绑定到属性的副本按它们改；碰到嵌套的实例再加一层。返回是否改了
 */
function syncChildren(
  tx: Transaction,
  store: DocStore,
  copyParentId: NodeId,
  mainParentId: NodeId,
  scopes: readonly PropScope[] = [],
): boolean {
  const copyParent = tx.get(copyParentId);
  if (!copyParent) return false;
  let changed = false;
  const mains = store.children(mainParentId);
  const mainIds = new Set(mains.map((m) => m.id));
  const bySource = new Map<NodeId, SceneNode>();
  for (const copy of [...store.children(copyParentId)]) {
    if (copy.source === undefined) continue; // 不是从主组件来的（按规则不该有），留着不动，免得丢东西
    if (!mainIds.has(copy.source) || bySource.has(copy.source)) {
      // 主组件里已经删掉了；或者同一个节点有两份副本，只留一份
      tx.remove(copy.id);
      changed = true;
    } else {
      bySource.set(copy.source, copy);
    }
  }
  for (const main of mains) {
    let copy = bySource.get(main.id);
    if (!copy) {
      const created = copySubtree(store, main, copyParentId, copyParent.lineageId);
      for (const node of created) tx.create(node);
      changed = true;
      // 新抄的副本也要按组件属性改（下面照常同步一遍）
      if (scopes.length === 0 && !hasProps(tx, created)) continue;
      copy = created[0]!;
    }
    if (syncCopy(tx, copy, main, boundValues(main, scopes))) changed = true;
    // 嵌套的实例换过主组件：里面照换上的主组件同步；它自己的组件属性加一层
    const swapped = swappedComponent(tx, copy.id);
    if (syncChildren(tx, store, copy.id, swapped?.id ?? main.id, nestedScopes(tx, copy.id, scopes))) changed = true;
  }
  return changed;
}

/** 新抄的这些副本里有没有嵌套的、主组件有属性的实例 */
function hasProps(tx: Transaction, created: readonly SceneNode[]): boolean {
  return created.some((node) => isInstance(node) && propScope(tx, node, node.instanceOf) !== null);
}

/** copyId 是嵌套的实例时，在 scopes 后面加上它自己的组件属性 */
function nestedScopes(tx: Transaction, copyId: NodeId, scopes: readonly PropScope[]): readonly PropScope[] {
  const node = tx.get(copyId);
  if (!isInstance(node)) return scopes;
  const scope = propScope(tx, node, node.instanceOf);
  return scope ? [...scopes, scope] : scopes;
}

/** 节点外面一路上的实例的组件属性（外层在前），不含它自己 */
function scopesAbove(tx: Transaction, id: NodeId): PropScope[] {
  const out: PropScope[] = [];
  let node = tx.get(id);
  node = node?.parent ? tx.get(node.parent) : undefined;
  for (let guard = 0; node && guard < 10_000; guard++) {
    if (isInstance(node)) {
      const scope = propScope(tx, node, node.instanceOf);
      if (scope) out.unshift(scope);
      if (node.source === undefined) break;
    }
    node = node.parent ? tx.get(node.parent) : undefined;
  }
  return out;
}

/**
 * 重新同步实例（最外层的或者嵌套的副本）里面的东西：组件属性的值改了、重置以后用
 */
function resyncInside(tx: Transaction, store: DocStore, id: NodeId): boolean {
  const node = tx.get(id);
  if (!isInstance(node)) return false;
  if (node.source === undefined) {
    const main = tx.get(node.instanceOf);
    return isComponent(main) ? syncInstance(tx, store, node, main) : false;
  }
  const swapped = swappedComponent(tx, id);
  return syncChildren(tx, store, id, swapped?.id ?? node.source, [...scopesAbove(tx, id), ...nestedScopes(tx, id, [])]);
}

/**
 * 嵌套在实例里、换过主组件的实例（instanceOf 是覆盖，或者按换组件属性换的，和主组件里那个嵌套实例的不一样）：
 * 换上的那个主组件；别的返回 null
 */
function swappedComponent(store: Reader, id: NodeId): GroupNode | null {
  const node = store.get(id);
  if (!isInstance(node) || node.source === undefined) return null;
  const source = store.get(node.source);
  if (!node.overrides?.includes('instanceOf') && isInstance(source) && source.instanceOf === node.instanceOf) {
    return null;
  }
  const main = store.get(node.instanceOf);
  return isComponent(main) ? main : null;
}

/** 把一个最外层实例照它的主组件同步一遍。返回是否改了 */
function syncInstance(tx: Transaction, store: DocStore, instance: GroupNode, main: GroupNode): boolean {
  let changed = false;
  if (instance.mask !== main.mask) {
    const next = { ...instance } as Record<string, unknown>;
    if (main.mask) next.mask = main.mask;
    else delete next.mask;
    tx.replace(next as unknown as SceneNode);
    changed = true;
  }
  const scope = propScope(tx, instance, main.id);
  if (syncChildren(tx, store, instance.id, main.id, scope ? [scope] : [])) changed = true;
  // 按约束改大小的实例：副本照主组件抄完以后，再按约束摆进实例的框里
  if (instance.instanceBox && relayoutInstance(tx, store, instance.id)) changed = true;
  return changed;
}

// ───────────── 按约束改大小的实例 ─────────────

/** 节点在父坐标里的外接框：编组、布尔组是里面看得见的东西合起来的范围，别的是自己的盒子（和编辑器 resize.ts 一样） */
function nodeBox(store: Reader & Pick<DocStore, 'children'>, node: SceneNode): Rect {
  if (node.type === 'group' || node.type === 'boolean') {
    const inner = store
      .children(node.id)
      .filter((c) => c.visible)
      .map((c) => nodeBox(store, c));
    return transformRect(node.transform, unionRects(inner) ?? { x: 0, y: 0, w: 0, h: 0 });
  }
  return transformRect(node.transform, { x: 0, y: 0, w: node.size[0], h: node.size[1] });
}

/** 主组件内容的外框（主组件自己的坐标里）；没有看得见的内容时 null */
export function componentContentBox(store: DocStore, mainId: NodeId): Rect | null {
  return unionRects(
    store
      .children(mainId)
      .filter((c) => c.visible)
      .map((c) => nodeBox(store, c)),
  );
}

/**
 * 把主组件里的一个节点（外接框 box）摆进新的框 target：改位置，能改大小的改大小（矩形、椭圆、多边形、画框、
 * 横排文本的宽度），别的（路径、编组……）把缩放写进变换。返回要写到副本上的几何字段
 */
function fitInto(main: SceneNode, box: Rect, target: Rect): Record<string, unknown> {
  const sx = box.w > 0 ? target.w / box.w : 1;
  const sy = box.h > 0 ? target.h / box.h : 1;
  const t = main.transform;
  const moved: Matrix = [t[0], t[1], t[2], t[3], target.x + (t[4] - box.x) * sx, target.y + (t[5] - box.y) * sy];
  const [w, h] = main.size;
  // 大小没变时也带上大小：上一次拉宽过、这次改回原样的，要回到主组件里的大小
  switch (main.type) {
    case 'rect':
    case 'ellipse':
    case 'polygon':
    case 'frame':
      return { transform: moved, size: [w * sx, h * sy] };
    case 'text':
      // 横着拉宽文本框是改折行的宽度，字号不变；高度由排版决定
      if (!main.vertical && !main.onPath && sx !== 1) return { transform: moved, size: [w * sx, h], sizing: 'fixed' };
      return { transform: moved, size: main.size, sizing: main.sizing };
    default:
      return { transform: sx === 1 && sy === 1 ? moved : multiply(moved, scaling(sx, sy)) };
  }
}

/**
 * 嵌套在实例里、也按约束改大小的实例（副本的 source 是主组件里那个带 instanceBox 的实例）：它的框在父坐标里的位置
 * （frame），以及它里面的东西是按哪个框摆的（origin 是框的左上角、size 是框的大小，都在它自己的坐标里）。
 * 换过主组件的按换上的那个主组件的内容外框摆（副本照它同步，是它原来的样子）。不是这种时返回 null
 */
function nestedInstanceBox(
  tx: Transaction,
  store: DocStore,
  source: SceneNode,
  copyId: NodeId,
): { frame: Rect; origin: { x: number; y: number }; size: [number, number] } | null {
  if (!isInstance(source) || !source.instanceBox) return null;
  const base = componentContentBox(store, source.instanceOf);
  if (!base) return null;
  const [w, h] = source.instanceBox;
  const frame = transformRect(source.transform, { x: base.x, y: base.y, w, h });
  const swapped = swappedComponent(tx, copyId);
  if (swapped) {
    const own = componentContentBox(store, swapped.id);
    if (!own || own.w <= 0 || own.h <= 0) return null;
    return { frame, origin: { x: own.x, y: own.y }, size: [own.w, own.h] };
  }
  return { frame, origin: { x: base.x, y: base.y }, size: [w, h] };
}

/**
 * 按约束摆实例里的东西：主组件内容外框 → 实例的框（左上角对齐），每个直接子副本按主组件里那个节点的约束算出新的位置和大小；
 * 副本是画框、大小变了时，画框里的东西再按它们自己的约束跟着变；副本是也按约束改大小的嵌套实例时，改它的框
 * （instanceBox），里面的东西再按它们的约束摆进去（以前整体缩放）。整体缩放的嵌套实例要改大小时也一样按约束摆里面的东西
 * （不写 instanceBox），约束是"按比例"的照旧整体缩放。用户自己挪过的（transform 是覆盖）不动。返回是否改了
 */
export function relayoutInstance(tx: Transaction, store: DocStore, instanceId: NodeId): boolean {
  const instance = tx.get(instanceId);
  if (!isInstance(instance) || !instance.instanceBox) return false;
  const main = tx.get(instance.instanceOf);
  if (!isComponent(main)) return false;
  const base = componentContentBox(store, main.id);
  if (!base || base.w <= 0 || base.h <= 0) return false;
  const [w, h] = instance.instanceBox;
  let changed = false;
  const place = (
    copyParent: NodeId,
    oldSize: readonly [number, number],
    newSize: readonly [number, number],
    origin: { x: number; y: number },
  ): void => {
    for (const copy of store.children(copyParent)) {
      const source = copy.source ? tx.get(copy.source) : undefined;
      if (!source || copy.overrides?.includes('transform')) continue;
      // 也按约束改大小的嵌套实例：按它的框摆，改框的大小，里面的东西再按约束摆
      const nested = copy.overrides?.includes('instanceBox') ? null : nestedInstanceBox(tx, store, source, copy.id);
      if (nested) {
        const c = source.constraints ?? DEFAULT_CONSTRAINTS;
        const { frame } = nested;
        const hx = constrainAxis(c.h, frame.x - origin.x, frame.w, oldSize[0], newSize[0]);
        const vy = constrainAxis(c.v, frame.y - origin.y, frame.h, oldSize[1], newSize[1]);
        const t = source.transform;
        const sx = Math.hypot(t[0], t[1]) || 1;
        const sy = Math.hypot(t[2], t[3]) || 1;
        const size: [number, number] = [Math.max(1e-6, hx.length / sx), Math.max(1e-6, vy.length / sy)];
        // 框的左上角（它自己坐标里的 origin）落到算出来的位置上
        const [lx, ly] = [
          t[0] * nested.origin.x + t[2] * nested.origin.y,
          t[1] * nested.origin.x + t[3] * nested.origin.y,
        ];
        const patch = {
          transform: [t[0], t[1], t[2], t[3], origin.x + hx.start - lx, origin.y + vy.start - ly] as Matrix,
          instanceBox: size,
        };
        const own = tx.get(copy.id) as unknown as Record<string, unknown>;
        if (Object.entries(patch).some(([key, value]) => !sameValue(own[key], value))) {
          tx.update(copy.id, patch);
          changed = true;
        }
        place(copy.id, nested.size, size, nested.origin);
        continue;
      }
      const box = nodeBox(store, source);
      const c = source.constraints ?? DEFAULT_CONSTRAINTS;
      const hx = constrainAxis(c.h, box.x - origin.x, box.w, oldSize[0], newSize[0]);
      const vy = constrainAxis(c.v, box.y - origin.y, box.h, oldSize[1], newSize[1]);
      const target = { x: origin.x + hx.start, y: origin.y + vy.start, w: hx.length, h: vy.length };
      // 整体缩放的嵌套实例（主组件里那个实例没设按约束）：像画框一样，挪到新的范围、里面的东西按各自的约束摆，
      // 不再整体拉伸（按钮里的字、图标不变形）；大小没变时也摆一遍（从拉宽了改回原样时，里面的东西要回去）。
      // 约束是"按比例"的照旧整体缩放（图标这类本来就该跟着缩放）
      if (isInstance(source) && c.h !== 'scale' && c.v !== 'scale' && !copy.overrides?.includes('instanceOf')) {
        const inner = unionRects(
          store
            .children(source.id)
            .filter((n) => n.visible)
            .map((n) => nodeBox(store, n)),
        );
        if (inner && inner.w > 0 && inner.h > 0) {
          const t = source.transform;
          const sx = Math.hypot(t[0], t[1]) || 1;
          const sy = Math.hypot(t[2], t[3]) || 1;
          const [lx, ly] = [t[0] * inner.x + t[2] * inner.y, t[1] * inner.x + t[3] * inner.y];
          const transform: Matrix = [t[0], t[1], t[2], t[3], target.x - lx, target.y - ly];
          if (!sameValue(tx.get(copy.id)!.transform, transform)) {
            tx.update(copy.id, { transform });
            changed = true;
          }
          place(copy.id, [inner.w, inner.h], [target.w / sx, target.h / sy], { x: inner.x, y: inner.y });
          continue;
        }
      }
      const patch = fitInto(source, box, target);
      const current = tx.get(copy.id)!;
      const own = current as unknown as Record<string, unknown>;
      if (Object.entries(patch).some(([key, value]) => !sameValue(own[key], value))) {
        tx.update(copy.id, patch);
        changed = true;
      }
      // 画框：里面的东西按它们自己的约束跟着变（画框的坐标原点是它自己的左上角）。大小和主组件里一样时也摆一遍：
      // 从拉宽了改回原样时，里面的东西要回到原来的位置（以前不摆，留在拉宽时的样子）
      const after = tx.get(copy.id)!;
      if ((source.type === 'frame' || source.type === 'artboard') && after.type === source.type) {
        place(copy.id, source.size, after.size, { x: 0, y: 0 });
      }
    }
  };
  place(instance.id, [base.w, base.h], [w, h], { x: base.x, y: base.y });
  return changed;
}

/**
 * 换实例改大小的方式：整体缩放 → 按约束时，把变换里的缩放换成框的大小（看起来不变）；反过来把框的大小换回缩放。
 * 都保持内容左上角在画面上的位置不动。返回要写到实例根节点上的字段
 */
export function instanceResizeModePatch(
  store: DocStore,
  instance: GroupNode,
  mode: 'scale' | 'constraints',
): Record<string, unknown> | null {
  if (!instance.instanceOf) return null;
  const base = componentContentBox(store, instance.instanceOf);
  if (!base || base.w <= 0 || base.h <= 0) return null;
  const m = instance.transform;
  const at = (matrix: Matrix): [number, number] => [
    matrix[0] * base.x + matrix[2] * base.y + matrix[4],
    matrix[1] * base.x + matrix[3] * base.y + matrix[5],
  ];
  const [ox, oy] = at(m);
  if (mode === 'constraints') {
    if (instance.instanceBox) return null;
    const sx = Math.hypot(m[0], m[1]) || 1;
    const sy = Math.hypot(m[2], m[3]) || 1;
    const unscaled = multiply(m, scaling(1 / sx, 1 / sy));
    const [nx, ny] = at(unscaled);
    return {
      transform: multiply(translation(ox - nx, oy - ny), unscaled),
      instanceBox: [base.w * sx, base.h * sy],
    };
  }
  if (!instance.instanceBox) return null;
  const sx = instance.instanceBox[0] / base.w;
  const sy = instance.instanceBox[1] / base.h;
  const scaled = multiply(m, scaling(sx, sy));
  const [nx, ny] = at(scaled);
  return { transform: multiply(translation(ox - nx, oy - ny), scaled), instanceBox: undefined };
}

/** 用户直接改了副本：哪些属性改得和主组件不一样了，记进 overrides；改回一样的去掉 */
function updatedOverrides(
  before: SceneNode,
  after: SceneNode,
  main: SceneNode,
  skip: ReadonlySet<string> = new Set(),
): readonly string[] | undefined {
  const set = new Set(after.overrides ?? []);
  const b = before as unknown as Record<string, unknown>;
  const a = after as unknown as Record<string, unknown>;
  const m = main as unknown as Record<string, unknown>;
  let changed = false;
  for (const key of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (LOCAL_KEYS.has(key) || key === 'index' || key === 'type' || skip.has(key) || sameValue(b[key], a[key])) {
      continue;
    }
    if (sameValue(a[key], m[key])) changed = set.delete(key) || changed;
    else if (!set.has(key)) {
      set.add(key);
      changed = true;
    }
  }
  if (!changed) return after.overrides;
  return set.size > 0 ? [...set].sort() : undefined;
}

/**
 * 在实例里直接改了绑定到组件属性的文字、显示隐藏：把新的值记成那个属性在实例上的值（往外找定义了这个属性的那一层实例；
 * 那一层是嵌套的副本时 propValues 记成它的覆盖）。返回这次不用记覆盖的属性名
 */
function toPropValues(tx: Transaction, before: SceneNode, after: SceneNode, main: SceneNode): Set<string> {
  const skip = new Set<string>();
  const refs = main.propRefs;
  if (!refs) return skip;
  // 照属性现在的值本来就该是这样（重置、换变体时同步出来的）：不是用户改的属性值，也不算覆盖
  const expected = boundValues(main, scopesAbove(tx, after.id));
  const textGroup = ['text', 'spans', 'paragraphs', 'appearance'];
  const changes: [string, string, boolean | string | number][] = [];
  if (refs.visible && before.visible !== after.visible) {
    if (after.visible === (expected?.visible ?? main.visible)) skip.add('visible');
    else changes.push(['visible', refs.visible, after.visible]);
  }
  if (refs.text && before.type === 'text' && after.type === 'text' && before.text !== after.text) {
    if (after.text === (expected?.text ?? (main.type === 'text' ? main.text : undefined))) {
      for (const k of textGroup) skip.add(k);
    } else changes.push(['text', refs.text, after.text]);
  }
  // 嵌套的实例换了组件（深选进去换的）：记成换组件属性的值
  if (refs.swap && isInstance(before) && isInstance(after) && before.instanceOf !== after.instanceOf) {
    const mainOf = isInstance(main) ? main.instanceOf : undefined;
    if (after.instanceOf === (expected?.instanceOf ?? mainOf)) skip.add('instanceOf');
    else changes.push(['instanceOf', refs.swap, after.instanceOf]);
  }
  // 改了绑定到数字属性的数值：记成属性的值
  for (const target of NUMBER_TARGETS) {
    const propId = refs.numbers?.[target];
    if (!propId) continue;
    const was = readNumberTarget(before, target);
    const now = readNumberTarget(after, target);
    if (now === null || was === now) continue;
    const field = NUMBER_TARGET_FIELD[target];
    if (now === (expected?.numbers?.[target] ?? readNumberTarget(main, target))) skip.add(field);
    else changes.push([field, propId, now]);
  }
  for (const [key, propId, value] of changes) {
    let up = after.parent ? tx.get(after.parent) : undefined;
    for (let guard = 0; up && guard < 10_000; guard++) {
      if (isInstance(up) && propScope(tx, up, up.instanceOf)?.defs.get(propId)) break;
      up = up.parent ? tx.get(up.parent) : undefined;
    }
    if (!isInstance(up)) continue;
    tx.update(up.id, { propValues: { ...up.propValues, [propId]: value } });
    if (up.source !== undefined && !up.overrides?.includes('propValues')) {
      setOverrides(tx, tx.get(up.id)!, [...(up.overrides ?? []), 'propValues'].sort());
    }
    skip.add(key);
    // 文字跟着属性走：打字时一起变的区间样式、段落、保真外观也不算覆盖
    if (key === 'text') for (const k of textGroup) skip.add(k);
  }
  return skip;
}

function setOverrides(tx: Transaction, node: SceneNode, overrides: readonly string[] | undefined): void {
  const next = { ...node } as Record<string, unknown>;
  if (overrides) next.overrides = overrides;
  else delete next.overrides;
  tx.replace(next as unknown as SceneNode);
}

/** 整理器：见文件开头的说明 */
export function syncComponents(tx: Transaction, store: DocStore, userPatches: readonly Patch[]): void {
  // 用户直接改了实例里的副本：记下覆盖。改的是绑定到组件属性的文字、显示隐藏时，改的是那个属性的值，不记覆盖
  for (const patch of userPatches) {
    const after = tx.get(patch.id);
    if (!after?.source || !patch.before || patch.before.source !== after.source) continue;
    const main = tx.get(after.source);
    if (!main) continue;
    const skip = toPropValues(tx, patch.before, after, main);
    const overrides = updatedOverrides(patch.before, after, main, skip);
    if (overrides !== after.overrides) setOverrides(tx, after, overrides);
  }

  // 哪些主组件里有东西变了；哪些实例刚换了主组件
  const dirty: NodeId[] = [];
  const queued = new Set<NodeId>();
  const enqueue = (id: NodeId): void => {
    if (queued.has(id)) return;
    queued.add(id);
    dirty.push(id);
  };
  const retarget: GroupNode[] = [];
  const relayout: NodeId[] = [];
  const reprops: NodeId[] = [];
  for (const patch of [...tx.patches.values()]) {
    if (patch.before === patch.after) continue;
    const start = patch.after ? patch.id : (patch.before?.parent ?? null);
    const main = componentOf(tx, start);
    if (main) enqueue(main.id);
    const after = patch.after;
    // 实例的组件属性的值改了：里面照着改
    if (isInstance(after) && patch.before?.type === 'group' && !sameValue(patch.before.propValues, after.propValues)) {
      reprops.push(after.id);
    }
    // 变体集的组件属性改了：集里的每个变体都算改了
    if (
      isComponentSet(after) &&
      !sameValue(patch.before?.type === 'frame' ? patch.before.componentProps : undefined, after.componentProps)
    ) {
      for (const variant of variantsOf(store, after.id)) enqueue(variant.id);
    }
    // 换了主组件的实例；新放的实例也同步一遍（组件属性的默认值和主组件里的不一样时要照默认值显示）
    if (isInstance(after) && after.source === undefined && (!patch.before || !sameRef(patch.before, after))) {
      retarget.push(after);
    }
    // 按约束改大小的实例换了框的大小（或者刚换成按约束）：重新摆一遍
    if (
      isInstance(after) &&
      after.source === undefined &&
      after.instanceBox &&
      (patch.before?.type !== 'group' || !sameValue(patch.before.instanceBox, after.instanceBox))
    ) {
      relayout.push(after.id);
    }
  }
  for (const id of relayout) relayoutInstance(tx, store, id);
  for (const id of reprops) {
    // 实例本身在另一个主组件里：那个主组件也就变了（上面已经算进去了）
    resyncInside(tx, store, id);
  }
  if (dirty.length === 0 && retarget.length === 0) return;

  // 每个主组件的最外层实例：存储里有随改随更新的索引（store.instanceIds），不用每次扫一遍所有节点。
  // 同步只会在实例里面加副本，加出来的都带 source，所以这张表在整个过程中都有效

  const afterSync = (instanceId: NodeId): void => {
    // 实例本身在另一个主组件里：那个主组件也变了，它的实例也要同步
    const outer = componentOf(tx, instanceId);
    if (outer) enqueue(outer.id);
  };

  for (const instance of retarget) {
    const current = tx.get(instance.id);
    const main = isInstance(current) ? tx.get(current.instanceOf) : undefined;
    if (isInstance(current) && isComponent(main) && syncInstance(tx, store, current, main)) afterSync(current.id);
  }

  // 有环的数据（打开文件时会拦住，这里再兜个底）不会无限同步下去
  let budget = 100_000;
  for (let i = 0; i < dirty.length && budget > 0; i++) {
    const main = tx.get(dirty[i]!);
    if (!isComponent(main)) continue;
    for (const id of store.instanceIds(main.id)) {
      budget -= 1;
      const instance = tx.get(id);
      if (!isInstance(instance) || instance.instanceOf !== main.id) continue;
      // 嵌套在别的实例里、换成了这个主组件的：直接照它同步里面
      if (instance.source !== undefined) {
        if (swappedComponent(tx, id)?.id === main.id && resyncInside(tx, store, id)) afterSync(id);
        continue;
      }
      // 主组件里放着自己的实例（按规则不会有）：跳过，免得越长越大
      if (isDescendantOf(store, id, main.id)) continue;
      if (syncInstance(tx, store, instance, main)) afterSync(id);
    }
  }
}

/** 实例根节点的 instanceOf 或 mask 有没有变：变了要重新同步 */
function sameRef(before: SceneNode, after: GroupNode): boolean {
  return before.type === 'group' && before.instanceOf === after.instanceOf;
}

// ───────────── 新建、分离、重置 ─────────────

export interface InstancePlacement {
  parent: NodeId;
  index: string;
  transform: Matrix;
  seq: number;
}

/**
 * 做一个组件实例：根节点照抄主组件的外观（不透明度、混合模式、蒙版），子节点是主组件内容的副本。
 * 返回要创建的节点，第一个是实例的根。名字不抄：界面上没起名的实例显示主组件的名字
 */
export function instanceNodes(store: DocStore, componentId: NodeId, place: InstancePlacement): SceneNode[] {
  const main = store.require(componentId);
  if (!isComponent(main)) throw new Error(`${componentId} 不是主组件`);
  const root = { ...main } as Record<string, unknown>;
  delete root.component;
  delete root.name;
  delete root.source;
  delete root.overrides;
  delete root.variant;
  delete root.componentProps;
  delete root.propValues;
  Object.assign(root, {
    id: createId(),
    lineageId: createId(),
    parent: place.parent,
    index: place.index,
    transform: place.transform,
    seq: place.seq,
    instanceOf: main.id,
  });
  const instance = root as unknown as GroupNode;
  const out: SceneNode[] = [instance];
  for (const child of store.children(main.id)) out.push(...copySubtree(store, child, instance.id, instance.lineageId));
  return out;
}

/**
 * 沿着 source 往上找，直到找到组件 componentId 里面的那个节点。一路上每一层的覆盖合在一起
 * （主组件 M 里嵌套的实例改过的文字，分离 M 的实例以后要继续保留）。找不到时返回 null
 */
function resolveSource(
  store: DocStore,
  node: SceneNode,
  componentId: NodeId,
): { source: NodeId; overrides: readonly string[] | undefined } | null {
  const overrides = new Set(node.overrides ?? []);
  let source = node.source;
  for (let guard = 0; source !== undefined && guard < 1000; guard++) {
    if (isDescendantOf(store, source, componentId)) {
      return { source, overrides: overrides.size > 0 ? [...overrides].sort() : undefined };
    }
    const next = store.get(source);
    if (!next) return null;
    for (const key of next.overrides ?? []) overrides.add(key);
    source = next.source;
  }
  return null;
}

/**
 * 分离实例：变成普通编组，里面的东西变成普通对象，样子不变，以后不再跟着主组件改。
 * 里面嵌套的实例变成最外层的实例，继续跟着它们自己的主组件；对应不上的嵌套实例一起分离
 */
export function detachInstance(tx: Transaction, store: DocStore, id: NodeId): void {
  const root = tx.get(id);
  if (!isInstance(root)) return;
  const writes = new Map<NodeId, Record<string, unknown>>();
  const plain = (node: SceneNode): Record<string, unknown> => {
    const next = { ...node } as Record<string, unknown>;
    delete next.source;
    delete next.overrides;
    return next;
  };
  const rootNext = plain(root);
  delete rootNext.instanceOf;
  delete rootNext.propValues;
  writes.set(root.id, rootNext);

  /** 在 nearest 这个嵌套实例里面（nearest 为 null 表示直接在被分离的实例里） */
  const visit = (parentId: NodeId, nearest: (GroupNode & { instanceOf: NodeId }) | null): void => {
    for (const child of store.children(parentId)) {
      if (!nearest) {
        // 直接在被分离的实例里：变成普通对象；嵌套的实例变成最外层的实例
        const next = plain(child);
        if (isInstance(child)) {
          const resolvable = descendants(store, child.id).every((d) => resolveSource(store, d, child.instanceOf));
          if (!resolvable) delete next.instanceOf;
          writes.set(child.id, next);
          visit(child.id, resolvable ? child : null);
        } else {
          writes.set(child.id, next);
          visit(child.id, null);
        }
        continue;
      }
      // 在嵌套实例里：改成直接对应那个实例的主组件
      const resolved = resolveSource(store, child, nearest.instanceOf);
      if (resolved) {
        const next = { ...child } as Record<string, unknown>;
        next.source = resolved.source;
        if (resolved.overrides) next.overrides = resolved.overrides;
        else delete next.overrides;
        writes.set(child.id, next);
      }
      visit(child.id, nearest);
    }
  };
  visit(root.id, null);
  for (const next of writes.values()) tx.replace(next as unknown as SceneNode);
}

/**
 * 节点在兄弟里的"位置名"：起了名字的按名字；没起名字的按类型加它是同类型里没起名的第几个。
 * 换主组件时靠它把新旧两个组件里对应的节点对上（Figma 也是按图层名对）
 */
function slotKey(siblings: readonly SceneNode[], node: SceneNode): string {
  if (node.name) return `n:${node.name}`;
  const same = siblings.filter((s) => !s.name && s.type === node.type);
  return `t:${node.type}#${same.indexOf(node)}`;
}

/** 一棵子树里每个节点的路径（由位置名连起来），根本身不算 */
function slotPaths(store: DocStore, rootId: NodeId): Map<NodeId, string> {
  const out = new Map<NodeId, string>();
  const visit = (parentId: NodeId, prefix: string): void => {
    const kids = store.children(parentId);
    for (const kid of kids) {
      const path = `${prefix}/${slotKey(kids, kid)}`;
      out.set(kid.id, path);
      visit(kid.id, path);
    }
  };
  visit(rootId, '');
  return out;
}

/**
 * 能不能把这个实例换成 componentId 的实例：目标是别的主组件，而且不会让主组件用到它自己。
 * 嵌套在实例里的实例也能换（换成的主组件不能是外层实例的主组件或者用到它的，免得自己套自己）
 */
export function canSwapInstance(store: DocStore, id: NodeId, componentId: NodeId): boolean {
  const node = store.get(id);
  if (!isInstance(node) || node.instanceOf === componentId) return false;
  if (node.source !== undefined) {
    const outer = outerInstanceOf(store, id);
    const outerMain = outer?.instanceOf;
    if (outerMain && (outerMain === componentId || componentsUsedBy(store, [componentId]).has(outerMain))) {
      return false;
    }
  }
  if (!isComponent(store.get(componentId))) return false;
  const host = componentOf(store, node.parent);
  return !host || (host.id !== componentId && !componentsUsedBy(store, [componentId]).has(host.id));
}

/**
 * 给实例换主组件：里面的副本全部换成新主组件的副本；原来的覆盖尽量保留：
 * 按位置名（见 slotKey）一层层对上的、类型也一样的节点，把覆盖了的属性搬到新的副本上。对不上的覆盖丢掉。
 * 实例自己的变换、名字、不透明度不变；新内容在新主组件坐标里的位置可能和旧的不同，要原地换的话由调用方挪实例
 * （编辑器的 component.swap 按内容的左上角对齐）。返回是否换了
 */
export function swapInstance(tx: Transaction, store: DocStore, id: NodeId, componentId: NodeId): boolean {
  if (!canSwapInstance(store, id, componentId)) return false;
  const root = tx.get(id) as GroupNode & { instanceOf: NodeId };
  const main = tx.get(componentId) as GroupNode;

  // 记下旧副本上的覆盖
  const saved = new Map<string, { type: string; overrides: readonly string[]; node: SceneNode }>();
  for (const [nodeId, path] of slotPaths(store, root.id)) {
    const node = store.get(nodeId);
    if (node?.overrides?.length) saved.set(path, { type: node.type, overrides: node.overrides, node });
  }

  for (const child of [...store.children(root.id)]) tx.remove(child.id);
  const paths = slotPaths(store, main.id);
  for (const child of store.children(main.id)) {
    for (const copy of copySubtree(store, child, root.id, root.lineageId)) {
      const old = saved.get(paths.get(copy.source!) ?? '');
      if (old && old.type === copy.type) {
        const own = copy as unknown as Record<string, unknown>;
        const from = old.node as unknown as Record<string, unknown>;
        for (const key of expandOverrides(old.overrides)) {
          if (from[key] !== undefined) own[key] = from[key];
          else delete own[key];
        }
        own.overrides = old.overrides;
      }
      tx.create(copy);
    }
  }
  const next = { ...root, instanceOf: componentId } as Record<string, unknown>;
  if (main.mask) next.mask = main.mask;
  else delete next.mask;
  tx.replace(next as unknown as SceneNode);
  return true;
}

/** 重置实例：去掉实例（或实例里某个副本，连同它里面的）所有的覆盖，恢复成主组件的样子 */
export function resetOverrides(tx: Transaction, store: DocStore, id: NodeId): void {
  const node = tx.get(id);
  if (!node) return;
  for (const item of [node, ...descendants(store, id)]) {
    if (item.overrides) setOverrides(tx, item, undefined);
  }
  // 组件属性的值也回到默认（最外层实例；嵌套的副本照主组件里的抄回来）
  const reset = tx.get(id)!;
  if (isInstance(reset) && reset.source === undefined && reset.propValues) {
    const next = { ...reset } as Record<string, unknown>;
    delete next.propValues;
    tx.replace(next as unknown as SceneNode);
  }
  const current = tx.get(id)!;
  if (isInstance(current) && current.source === undefined) {
    const main = tx.get(current.instanceOf);
    if (isComponent(main)) syncInstance(tx, store, current, main);
    return;
  }
  if (current.source === undefined) return;
  const main = tx.get(current.source);
  if (!main) return;
  const scopes = scopesAbove(tx, current.id);
  syncCopy(tx, current, main, boundValues(main, scopes));
  if (isInstance(current)) resyncInside(tx, store, current.id);
  else syncChildren(tx, store, current.id, main.id, scopes);
}

// ───────────── 规则 ─────────────

/** 这些节点（连同后代）用到的所有组件，包括这些组件里面又用到的 */
function componentsUsedBy(store: DocStore, ids: readonly NodeId[]): Set<NodeId> {
  const used = new Set<NodeId>();
  const queue = [...ids];
  while (queue.length > 0) {
    const id = queue.pop()!;
    const node = store.get(id);
    if (!node) continue;
    for (const item of [node, ...descendants(store, id)]) {
      if (isInstance(item) && !used.has(item.instanceOf)) {
        used.add(item.instanceOf);
        queue.push(item.instanceOf);
      }
    }
  }
  return used;
}

/**
 * 把这些节点放进 containerId 里是否违反组件的规则：
 * 放进主组件里的东西不能含有主组件，也不能（直接或间接）用到这个主组件自己；不能往实例里加东西
 */
export function breaksComponentRules(store: DocStore, ids: readonly NodeId[], containerId: NodeId): boolean {
  const container = store.get(containerId);
  if (!container) return false;
  if (isInstance(container) || isInstanceCopy(container)) return true;
  const host = componentOf(store, containerId);
  if (!host) return false;
  for (const id of ids) {
    const node = store.get(id);
    if (node && [node, ...descendants(store, id)].some(isComponent)) return true;
  }
  return componentsUsedBy(store, ids).has(host.id);
}

/** 能不能把 componentId 的实例放进 containerId */
export function canPlaceInstance(store: DocStore, componentId: NodeId, containerId: NodeId): boolean {
  const container = store.get(containerId);
  if (!container || isInstance(container) || isInstanceCopy(container)) return false;
  const host = componentOf(store, containerId);
  if (!host) return true;
  return host.id !== componentId && !componentsUsedBy(store, [componentId]).has(host.id);
}
