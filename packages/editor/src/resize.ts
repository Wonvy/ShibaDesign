import {
  DEFAULT_CONSTRAINTS,
  applyToPoint,
  around,
  componentContentBox,
  constrainAxis,
  constrainAxisInBands,
  containerStripeBands,
  descendants,
  hasLiveAppearance,
  invert,
  multiply,
  parentWorldTransform,
  rotation,
  scaling,
  transformRect,
  translation,
  unionRects,
  type DocStore,
  type Matrix,
  type NodeId,
  type Point,
  type Rect,
  type SceneNode,
  type StripeGrid,
  type TextNode,
  type Transaction,
} from '@shiba/core';

/**
 * 缩放、旋转、翻转的几何运算。都在调用方的事务里执行。
 *
 * 缩放和旋转在拖动过程中每一帧都从"拖动开始时记下的原始状态"重新计算，
 * 而不是在上一帧的结果上累加，这样不会积累误差，拖回原处就是原样。
 */

export const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
export type Handle = (typeof HANDLES)[number];

const MIN_SIZE = 1;

/**
 * 画框、画板改大小时里面的东西怎么办：
 * constraints 按各自的约束跟着变（默认靠左靠上，也就是不动）；
 * fixed 都不动（拖控制柄时按住 ⌘）；
 * scale 像编组一样整体按比例缩放（等比缩放工具 K）
 */
export type ContentMode = 'constraints' | 'fixed' | 'scale';

/** 控制柄在外接矩形上的位置，结果是 0–1 的比例 */
export function handleAnchor(handle: Handle): Point {
  return {
    x: handle.includes('w') ? 0 : handle.includes('e') ? 1 : 0.5,
    y: handle.includes('n') ? 0 : handle.includes('s') ? 1 : 0.5,
  };
}

/**
 * 控制柄对应的鼠标指针。
 * @param frameAngle 选区框的旋转角（弧度）：框转了，指针的方向也要跟着转
 */
export function handleCursor(handle: Handle, frameAngle = 0): string {
  const anchor = handleAnchor(handle);
  const direction = Math.atan2(anchor.y - 0.5, anchor.x - 0.5) + frameAngle;
  // 指针只有四种方向，每种覆盖 45°，而且正反方向用同一个
  const step = Math.round(direction / (Math.PI / 4));
  return ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'][((step % 4) + 4) % 4]!;
}

/**
 * 拖控制柄改大小：从 start 变成什么样。keepAspect 时按住比例（只对四个角），fromCenter 时中心不动。
 * flip 为 true 时可以拖过对边：返回的盒子宽（高）是负的，表示翻过去了——x 是原来左边到的位置，x + w 是原来右边到的位置
 * （y、h 同理），调用方据此把对象镜像（见 resizeLocal、resizeInWorld）。flip 为 false 时在对边处停住
 */
export function resizeBounds(
  start: Rect,
  handle: Handle,
  pointer: Point,
  keepAspect: boolean,
  fromCenter = false,
  flip = false,
): Rect {
  if (fromCenter) return resizeFromCenter(start, handle, pointer, keepAspect, flip);
  // 每个方向：不动的那条边，和被拖的边到它的距离（按控制柄的方向算，拖过对边时是负的）
  const horizontal = handle.includes('e') ? 'e' : handle.includes('w') ? 'w' : null;
  const vertical = handle.includes('s') ? 's' : handle.includes('n') ? 'n' : null;
  const clampExtent = (extent: number): number =>
    flip ? (Math.abs(extent) < MIN_SIZE ? (extent < 0 ? -MIN_SIZE : MIN_SIZE) : extent) : Math.max(MIN_SIZE, extent);
  let ex = start.w;
  let ey = start.h;
  if (horizontal === 'e') ex = clampExtent(pointer.x - start.x);
  if (horizontal === 'w') ex = clampExtent(start.x + start.w - pointer.x);
  if (vertical === 's') ey = clampExtent(pointer.y - start.y);
  if (vertical === 'n') ey = clampExtent(start.y + start.h - pointer.y);

  if (keepAspect && horizontal && vertical && start.w > 0 && start.h > 0) {
    const scale = Math.max(Math.abs(ex) / start.w, Math.abs(ey) / start.h);
    ex = Math.sign(ex) * start.w * scale;
    ey = Math.sign(ey) * start.h * scale;
  }
  // 拖右边时左边不动；拖左边时右边不动（原来的左边到了 右边 - ex）
  const x = horizontal === 'w' ? start.x + start.w - ex : start.x;
  const y = vertical === 'n' ? start.y + start.h - ey : start.y;
  return { x, y, w: ex, h: ey };
}

/** 按住 Alt 缩放：中心不动，拖动的边和对边一起往外或往里（flip 时同样可以拖过中心翻过去） */
function resizeFromCenter(start: Rect, handle: Handle, pointer: Point, keepAspect: boolean, flip: boolean): Rect {
  const cx = start.x + start.w / 2;
  const cy = start.y + start.h / 2;
  const clampHalf = (half: number): number =>
    flip
      ? Math.abs(half) < MIN_SIZE / 2
        ? (half < 0 ? -MIN_SIZE : MIN_SIZE) / 2
        : half
      : Math.max(MIN_SIZE / 2, half);
  let halfW = start.w / 2;
  let halfH = start.h / 2;
  if (handle.includes('e')) halfW = clampHalf(pointer.x - cx);
  if (handle.includes('w')) halfW = clampHalf(cx - pointer.x);
  if (handle.includes('s')) halfH = clampHalf(pointer.y - cy);
  if (handle.includes('n')) halfH = clampHalf(cy - pointer.y);
  if (keepAspect && handle.length === 2 && start.w > 0 && start.h > 0) {
    const scale = Math.max(Math.abs(halfW) / (start.w / 2), Math.abs(halfH) / (start.h / 2));
    halfW = Math.sign(halfW) * (start.w / 2) * scale;
    halfH = Math.sign(halfH) * (start.h / 2) * scale;
  }
  return { x: cx - halfW, y: cy - halfH, w: halfW * 2, h: halfH * 2 };
}

/** 宽高是负的（拖过对边了）时，换成正的盒子，并说明哪个方向翻了 */
function normalizeBox(box: Rect): { box: Rect; flipX: boolean; flipY: boolean } {
  const flipX = box.w < 0;
  const flipY = box.h < 0;
  return {
    box: {
      x: flipX ? box.x + box.w : box.x,
      y: flipY ? box.y + box.h : box.y,
      w: Math.abs(box.w),
      h: Math.abs(box.h),
    },
    flipX,
    flipY,
  };
}

/**
 * 改大小时文本的实际大小（交给 captureOriginals）：按原文件字形显示的用文档里记的范围，
 * 否则用排版结果，竖排时连高度一起
 */
export function textBoxOf(layouts: {
  get(node: TextNode): { width: number; height: number };
}): (node: TextNode) => number | { width: number; height: number } {
  return (node) =>
    hasLiveAppearance(node) ? node.size[0] : node.vertical ? layouts.get(node) : layouts.get(node).width;
}

/**
 * 变换开始时记下的原始状态：选中的节点，以及编组、布尔组、画框、画板内部的所有后代
 * （画框和画板改大小时里面的东西按约束跟着变，也要从原样算）。
 * 自动宽度的文本在文档里不存宽度，所以要靠 textWidth 把排版出来的实际宽度补上；
 * 竖排的文本要连高度（一列的长度）一起补上，这时 textWidth 返回排版出来的宽和高。
 */
export function captureOriginals(
  store: DocStore,
  ids: readonly NodeId[],
  textWidth?: (node: TextNode) => number | { width: number; height: number },
): Map<NodeId, SceneNode> {
  const out = new Map<NodeId, SceneNode>();
  const add = (node: SceneNode): void => {
    if (node.type !== 'text' || !textWidth) {
      out.set(node.id, node);
      return;
    }
    const box = textWidth(node);
    const size: [number, number] =
      typeof box === 'number'
        ? [box, node.size[1]]
        : node.vertical
          ? [box.width, box.height]
          : [box.width, node.size[1]];
    out.set(node.id, { ...node, size });
  };
  for (const id of ids) {
    const node = store.get(id);
    if (!node) continue;
    add(node);
    const container =
      node.type === 'group' || node.type === 'boolean' || node.type === 'frame' || node.type === 'artboard';
    if (container) descendants(store, id).forEach(add);
  }
  return out;
}

/**
 * 在节点自己的坐标系里缩放：把它的本地包围盒从 oldBox 变成 newBox。
 * 用于单个对象的控制柄——对象转过角度之后，控制柄也是斜的，拖动是沿对象自己的方向进行的。
 * 对任意旋转角度都是精确的：没被拖动的那一侧在画布上纹丝不动。
 */
export function resizeLocal(
  tx: Transaction,
  store: DocStore,
  originals: ReadonlyMap<NodeId, SceneNode>,
  id: NodeId,
  oldBox: Rect,
  newBox: Rect,
  mode: ContentMode = 'constraints',
): void {
  const orig = originals.get(id);
  if (!orig) return;
  // 拖过对边：先按翻过去之后的正盒子缩放，再在这个盒子里镜像
  const { box, flipX: flippedX, flipY: flippedY } = normalizeBox(newBox);
  // 文本的高度由排版决定，上下方向拖不动；竖排的文本反过来，宽度（列数）由排版决定，左右拖不动；
  // 沿路径排列的文本两个方向都能拖（缩放的是路径）
  const free = orig.type !== 'text' || orig.onPath !== undefined;
  const vertical = orig.type === 'text' && orig.vertical === true && !orig.onPath;
  const target = free ? box : vertical ? { ...box, x: oldBox.x, w: oldBox.w } : { ...box, y: oldBox.y, h: oldBox.h };
  const flipY = flippedY && (free || vertical);
  const flipX = flippedX && !vertical;
  const sx = oldBox.w > 0 ? target.w / oldBox.w : 1;
  const sy = oldBox.h > 0 ? target.h / oldBox.h : 1;
  // 内容相对节点原点缩放后，盒子的左上角会落在 oldBox.x * sx，再平移到 newBox.x
  const dx = target.x - oldBox.x * sx;
  const dy = target.y - oldBox.y * sy;
  const mirror =
    flipX || flipY
      ? around(scaling(flipX ? -1 : 1, flipY ? -1 : 1), target.x + target.w / 2, target.y + target.h / 2)
      : null;
  const local = translation(dx, dy);
  tx.update(id, { transform: multiply(orig.transform, mirror ? multiply(mirror, local) : local) });
  scaleContent(tx, store, originals, id, sx, sy, mode);
}

/**
 * 在世界坐标里缩放：把一组节点的整体外接矩形从 from 变成 to。
 * 用于多选。没有旋转的对象结果是精确的；
 * 转过角度的对象无法在不变形的前提下做非等比缩放，所以按它自己的方向近似换算宽高。
 */
export function resizeInWorld(
  tx: Transaction,
  store: DocStore,
  originals: ReadonlyMap<NodeId, SceneNode>,
  ids: readonly NodeId[],
  from: Rect,
  signedTo: Rect,
  mode: ContentMode = 'constraints',
): void {
  // 拖过对边：先按翻过去之后的正盒子缩放，最后整组在这个盒子里镜像
  const { box, flipX, flipY } = normalizeBox(signedTo);
  const to = box;
  const sx = from.w > 0 ? to.w / from.w : 1;
  const sy = from.h > 0 ? to.h / from.h : 1;
  for (const id of ids) {
    const orig = originals.get(id);
    if (!orig) continue;
    const parentWorld = parentWorldTransform(store, orig);
    const inverse = invert(parentWorld);
    if (!inverse) continue;
    const world = multiply(parentWorld, orig.transform);
    const [px, py] = applyToPoint(inverse, to.x + (world[4] - from.x) * sx, to.y + (world[5] - from.y) * sy);
    const t = orig.transform;
    tx.update(id, { transform: [t[0], t[1], t[2], t[3], px, py] });
    const [fx, fy] = localFactors(world, sx, sy);
    scaleContent(tx, store, originals, id, fx, fy, mode);
  }
  if (flipX || flipY) {
    const current = new Map(ids.flatMap((id) => (tx.get(id) ? [[id, tx.get(id)!] as const] : [])));
    const mirror = around(scaling(flipX ? -1 : 1, flipY ? -1 : 1), to.x + to.w / 2, to.y + to.h / 2);
    applyInWorld(tx, store, current, ids, mirror);
  }
}

/** 把一组节点绕世界坐标里的一个点旋转。画板不能旋转，会被跳过 */
export function rotateNodes(
  tx: Transaction,
  store: DocStore,
  originals: ReadonlyMap<NodeId, SceneNode>,
  ids: readonly NodeId[],
  pivot: Point,
  radians: number,
): void {
  applyInWorld(tx, store, originals, ids, around(rotation(radians), pivot.x, pivot.y));
}

/** 把一组节点以世界坐标里的一个点为中心做水平或垂直翻转 */
export function flipNodes(
  tx: Transaction,
  store: DocStore,
  ids: readonly NodeId[],
  axis: 'horizontal' | 'vertical',
  pivot: Point,
): void {
  const originals = new Map(ids.flatMap((id) => (store.get(id) ? [[id, store.get(id)!] as const] : [])));
  const mirror = axis === 'horizontal' ? scaling(-1, 1) : scaling(1, -1);
  applyInWorld(tx, store, originals, ids, around(mirror, pivot.x, pivot.y));
}

/** 给节点叠加一个世界坐标里的变换，换算成它在父坐标系里的新变换 */
function applyInWorld(
  tx: Transaction,
  store: DocStore,
  originals: ReadonlyMap<NodeId, SceneNode>,
  ids: readonly NodeId[],
  worldChange: Matrix,
): void {
  for (const id of ids) {
    const orig = originals.get(id);
    if (!orig || orig.type === 'artboard' || orig.type === 'page') continue;
    const parentWorld = parentWorldTransform(store, orig);
    const inverse = invert(parentWorld);
    if (!inverse) continue;
    tx.update(id, { transform: multiply(inverse, multiply(worldChange, multiply(parentWorld, orig.transform))) });
  }
}

/**
 * 把节点的内容相对它自己的原点缩放 (sx, sy)。
 * 只改几何（尺寸、锚点、子节点的位置），不往变换矩阵里塞缩放，这样描边粗细、圆角、字号都不会跟着变形。
 * 组件实例例外，见下面的 group 分支。
 */
function scaleContent(
  tx: Transaction,
  store: DocStore,
  originals: ReadonlyMap<NodeId, SceneNode>,
  id: NodeId,
  sx: number,
  sy: number,
  mode: ContentMode,
): void {
  const orig = originals.get(id);
  if (!orig) return;
  const [w, h] = orig.size;
  switch (orig.type) {
    case 'rect':
    case 'ellipse':
    case 'polygon':
      tx.update(id, { size: [w * sx, h * sy] });
      break;
    case 'artboard':
    case 'frame': {
      // 画板、画框改自己的大小；里面的东西按约束跟着变，或者不动，或者整体按比例缩放
      const size: [number, number] = [w * sx, h * sy];
      tx.update(id, { size });
      if (mode === 'fixed') break;
      for (const child of store.children(id)) {
        const c = originals.get(child.id);
        if (!c) continue;
        if (mode === 'scale') {
          const t = c.transform;
          tx.update(child.id, { transform: [t[0], t[1], t[2], t[3], t[4] * sx, t[5] * sy] });
          const [cx, cy] = localFactors(t, sx, sy);
          scaleContent(tx, store, originals, child.id, cx, cy, mode);
        } else {
          constrainChild(tx, store, originals, c, orig.size, size, mode, gridBands(orig, orig.size, size));
        }
      }
      break;
    }
    case 'path':
      tx.update(id, {
        size: [w * sx, h * sy],
        subpaths: orig.subpaths.map((sub) => ({
          closed: sub.closed,
          anchors: sub.anchors.map((a) => ({
            // 圆角半径留着（缩放只改几何，圆角不变形）
            ...a,
            x: a.x * sx,
            y: a.y * sy,
            inX: a.inX * sx,
            inY: a.inY * sy,
            outX: a.outX * sx,
            outY: a.outY * sy,
          })),
        })),
      });
      break;
    case 'text':
      // 沿路径排列：路径跟着缩放，字号不变
      if (orig.onPath) {
        tx.update(id, {
          onPath: {
            ...orig.onPath,
            subpaths: orig.onPath.subpaths.map((sub) => ({
              closed: sub.closed,
              anchors: sub.anchors.map((a) => ({
                ...a,
                x: a.x * sx,
                y: a.y * sy,
                inX: a.inX * sx,
                inY: a.inY * sy,
                outX: a.outX * sx,
                outY: a.outY * sy,
              })),
            })),
          },
        });
        break;
      }
      // 整体等比缩放时自动宽度的文本保留 auto，让排版随缩放后的字号自动撑开，避免亚像素误差导致意外折行
      if (mode === 'scale' && orig.sizing === 'auto') break;
      // 横向拉伸文本框是改折行宽度，字号不变；竖排时上下拉伸是改一列的长度
      if (orig.vertical) {
        if (sy !== 1) tx.update(id, { size: [w, Math.max(1, h * sy)], sizing: 'fixed' });
        else tx.update(id, { size: orig.size, sizing: orig.sizing });
      } else if (sx !== 1) tx.update(id, { size: [Math.max(1, w * sx), h], sizing: 'fixed' });
      else tx.update(id, { size: orig.size, sizing: orig.sizing });
      break;
    case 'group':
      // 按约束改大小的组件实例：改它的框，里面的东西由组件的同步按约束摆（见 core 的 relayoutInstance）。
      // 内容的左上角在自己坐标里不动（框的原点就是主组件内容的左上角），调用方按缩放算的平移要扣回去
      if (orig.instanceOf !== undefined && orig.instanceBox && orig.source === undefined) {
        const base = componentContentBox(store, orig.instanceOf);
        const current = tx.get(id) ?? orig;
        if (base) {
          const [bw, bh] = orig.instanceBox;
          tx.update(id, {
            transform: multiply(current.transform, translation(base.x * (sx - 1), base.y * (sy - 1))),
            instanceBox: [Math.max(1, bw * Math.abs(sx)), Math.max(1, bh * Math.abs(sy))],
          });
        }
        break;
      }
      // 组件实例整体缩放：写进自己的变换矩阵，描边、圆角、字号按比例变，里面的副本和主组件保持一样，照样同步
      if (orig.instanceOf !== undefined) {
        const current = tx.get(id) ?? orig;
        tx.update(id, { transform: multiply(current.transform, scaling(sx, sy)) });
        break;
      }
    // falls through
    case 'boolean':
      for (const child of store.children(id)) {
        const c = originals.get(child.id);
        if (!c) continue;
        const t = c.transform;
        tx.update(child.id, { transform: [t[0], t[1], t[2], t[3], t[4] * sx, t[5] * sy] });
        const [cx, cy] = localFactors(t, sx, sy);
        scaleContent(tx, store, originals, child.id, cx, cy, mode);
      }
      break;
  }
}

/** 节点在父坐标里的外接框，按原样算：编组、布尔组是里面的东西合起来的范围，其余是自己的盒子 */
function boxInParent(store: DocStore, originals: ReadonlyMap<NodeId, SceneNode>, node: SceneNode): Rect {
  if (node.type === 'group' || node.type === 'boolean') {
    const inner = store
      .children(node.id)
      .filter((c) => c.visible)
      .map((c) => boxInParent(store, originals, originals.get(c.id) ?? c));
    return transformRect(node.transform, unionRects(inner) ?? { x: 0, y: 0, w: 0, h: 0 });
  }
  return transformRect(node.transform, { x: 0, y: 0, w: node.size[0], h: node.size[1] });
}

/** 容器改大小前后每一列（行）的位置：用看得见的第一个列网格、行网格（自动布局的画框让出内边距）；没有时是 null */
interface GridBands {
  columns: { old: { start: number; size: number }[]; new: { start: number; size: number }[] } | null;
  rows: { old: { start: number; size: number }[]; new: { start: number; size: number }[] } | null;
}

function gridBands(
  container: SceneNode,
  oldSize: readonly [number, number],
  newSize: readonly [number, number],
): GridBands {
  const grids = container.type === 'frame' || container.type === 'artboard' ? (container.layoutGrids ?? []) : [];
  const padding = container.type === 'frame' ? container.layout?.padding : undefined;
  const pick = (type: 'columns' | 'rows') => {
    const grid = grids.find((g): g is StripeGrid => g.type === type && !g.hidden);
    return grid
      ? { old: containerStripeBands(grid, oldSize, padding), new: containerStripeBands(grid, newSize, padding) }
      : null;
  };
  return { columns: pick('columns'), rows: pick('rows') };
}

/**
 * 容器从 oldSize 变成 newSize 时，按子节点的约束挪它、改它的大小（见 core 的 constraints.ts）。
 * 外接框在两个方向上各自按约束算出新的起点和长度，再像多选缩放那样换算到子节点上（转过角度的按自己的方向近似）。
 * 容器有列（行）网格时约束相对对象占着的那几列算（core 的 constrainAxisInBands），拉伸的列变宽，占两列的还是占两列
 */
function constrainChild(
  tx: Transaction,
  store: DocStore,
  originals: ReadonlyMap<NodeId, SceneNode>,
  child: SceneNode,
  oldSize: readonly [number, number],
  newSize: readonly [number, number],
  mode: ContentMode,
  bands?: GridBands,
): void {
  const constraints = child.constraints ?? DEFAULT_CONSTRAINTS;
  // 靠左靠上：不动（有列网格时也一样，列的起点不会因为容器变大而挪）
  if (constraints.h === 'left' && constraints.v === 'top' && !bands?.columns && !bands?.rows) return;
  const box = boxInParent(store, originals, child);
  const h =
    (bands?.columns && constrainAxisInBands(constraints.h, box.x, box.w, bands.columns.old, bands.columns.new)) ??
    constrainAxis(constraints.h, box.x, box.w, oldSize[0], newSize[0]);
  const v =
    (bands?.rows && constrainAxisInBands(constraints.v, box.y, box.h, bands.rows.old, bands.rows.new)) ??
    constrainAxis(constraints.v, box.y, box.h, oldSize[1], newSize[1]);
  const sx = box.w > 0 ? h.length / box.w : 1;
  const sy = box.h > 0 ? v.length / box.h : 1;
  const t = child.transform;
  tx.update(child.id, {
    transform: [t[0], t[1], t[2], t[3], h.start + (t[4] - box.x) * sx, v.start + (t[5] - box.y) * sy],
  });
  if (sx !== 1 || sy !== 1) {
    const [fx, fy] = localFactors(t, sx, sy);
    scaleContent(tx, store, originals, child.id, fx, fy, mode);
  }
}

/**
 * 外层在自己的两个轴上缩放 (sx, sy) 时，一个带旋转的内层对象沿它自己的两个轴各该缩放多少。
 * 没旋转时就是 (sx, sy)；转了 90° 时两个值对调；中间角度按投影折算。
 */
function localFactors(m: Matrix, sx: number, sy: number): [number, number] {
  const lengthX = Math.hypot(m[0], m[1]) || 1;
  const lengthY = Math.hypot(m[2], m[3]) || 1;
  return [Math.hypot(sx * m[0], sy * m[1]) / lengthX, Math.hypot(sx * m[2], sy * m[3]) / lengthY];
}
