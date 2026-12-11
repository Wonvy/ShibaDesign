import {
  applyToPoint,
  breaksComponentRules,
  canRoundAnchor,
  hasBoxCorners,
  invert,
  isInstanceCopy,
  multiply,
  rectCornerRadii,
  rotationOf,
  solid,
  topLevelOnly,
  translated,
  worldTransform,
  type Color,
  type DocStore,
  type NodeId,
  type NodePatch,
  type Point,
  type Rect,
  type SceneNode,
  type TextNode,
  type Transaction,
} from '@shiba/core';
import type { AlignPreview } from '../align-preview';
import { hasAutoLayout } from '../auto-layout';
import type { Editor } from '../editor';
import { translateNode } from '../ops';
import { captureOriginals, resizeLocal, rotateNodes, textBoxOf } from '../resize';
import { anchorCoords, type AnchorPoint } from '../types';
import type { Command } from './command';

/**
 * 调整命令：统一宽度/高度/大小（支持九宫格参考点与 Shift 保持比例）、统一旋转、
 * 交换位置（支持九宫格参考点）、交换文本、统一圆角（支持按比例换算）。
 */

/** 统一哪一边：宽、高，还是宽高都统一 */
export type MatchAxis = 'width' | 'height' | 'both';

export interface MatchSizeArgs {
  axis: MatchAxis;
  /** 九宫格参考点；省略时取 editor.view.transformOrigin */
  origin?: AnchorPoint;
  /** 按住 Shift：统一宽或高时保持各自宽高比 */
  keepAspect?: boolean;
}

export type MatchSizeCommandArg = MatchAxis | MatchSizeArgs;

export interface SwapPositionArgs {
  /** 按哪一个九宫格参考点交换坐标；省略时用正中心 'mc' */
  origin?: AnchorPoint;
  /** 同时交换两个对象的大小；省略时取 editor.view.swapSize（默认关闭） */
  swapSize?: boolean;
}

export interface MatchRotationArgs {
  origin?: AnchorPoint;
}

export interface MatchCornerArgs {
  /** 按住 Shift：按最小边比例换算圆角，保持大小不同矩形的视觉圆角一致 */
  proportional?: boolean;
}

export interface StepBlendArgs {
  /** 九宫格参考点（缩放和旋转时的固定锚点）；省略时取 editor.view.transformOrigin */
  origin?: AnchorPoint;
  /** 按住 Shift：同时把中间对象的位置沿首尾连线等步分布 */
  includePosition?: boolean;
}

/** 能改的对象：选区里最外层的、没锁的 */
function movable(editor: Editor): SceneNode[] {
  return topLevelOnly(editor.store, editor.selection)
    .map((id) => editor.store.get(id))
    .filter((node): node is SceneNode => node !== undefined && !node.locked);
}

/** 对象在画布上的实际宽高：本地的宽高乘上变换里的缩放（组件实例整体缩放过时也对），和属性栏里显示的一样 */
function actualSize(editor: Editor, node: SceneNode): { w: number; h: number; sx: number; sy: number } {
  const box = editor.geometry.localBounds(node);
  const m = worldTransform(editor.store, node.id);
  const sx = Math.hypot(m[0], m[1]) || 1;
  const sy = Math.hypot(m[2], m[3]) || 1;
  return { w: box.w * sx, h: box.h * sy, sx, sy };
}

/**
 * 以谁为准：
 * 1. 设了对齐基准（keyObject）时是它；
 * 2. 参照模式是"后选"时是最后一个选中的；
 * 3. 其余模式（选择范围、先选、画板、参考线）是第一个选中的。
 */
function referenceOf(editor: Editor, nodes: readonly SceneNode[]): SceneNode | null {
  const key = editor.keyObject ? nodes.find((n) => n.id === editor.keyObject) : undefined;
  if (key) return key;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  if (editor.view.alignReference === 'last') {
    for (let i = editor.selection.length - 1; i >= 0; i--) {
      const node = byId.get(editor.selection[i]!);
      if (node) return node;
    }
  } else {
    for (const id of editor.selection) {
      const node = byId.get(id);
      if (node) return node;
    }
  }
  return nodes[0] ?? null;
}

/** 按九宫格参考点固定锚点缩放（本地坐标系下，旋转对象也保持锚点不动） */
export function resizeAroundOrigin(
  tx: Transaction,
  store: DocStore,
  originals: ReadonlyMap<NodeId, SceneNode>,
  id: NodeId,
  box: Rect,
  newW: number,
  newH: number,
  origin: AnchorPoint,
): void {
  const { x: ax, y: ay } = anchorCoords(origin);
  resizeLocal(tx, store, originals, id, box, {
    x: box.x + (box.w - newW) * ax,
    y: box.y + (box.h - newH) * ay,
    w: newW,
    h: newH,
  });
}

/** 某个节点的外接框上指定九宫格参考点的世界坐标 */
export function worldAnchorOf(editor: Editor, node: SceneNode, origin: AnchorPoint): Point {
  const bounds = editor.geometry.worldBounds(node);
  const { x: ax, y: ay } = anchorCoords(origin);
  return { x: bounds.x + bounds.w * ax, y: bounds.y + bounds.h * ay };
}

/** 某个节点本地盒子上九宫格参考点映射到世界坐标（旋转对象用它作旋转轴更自然） */
function localAnchorInWorld(editor: Editor, node: SceneNode, origin: AnchorPoint): Point {
  const box = editor.geometry.localBounds(node);
  const { x: ax, y: ay } = anchorCoords(origin);
  const m = worldTransform(editor.store, node.id);
  const [x, y] = applyToPoint(m, box.x + box.w * ax, box.y + box.h * ay);
  return { x, y };
}

function normalizeMatchSizeArg(editor: Editor, arg?: MatchSizeCommandArg): Required<MatchSizeArgs> {
  // 传纯字符串时保持历史行为（左上角不动），方便已有调用与测试；传对象时默认按视图九宫格参考点
  if (!arg || typeof arg === 'string') {
    return { axis: arg ?? 'both', origin: 'tl', keepAspect: false };
  }
  return {
    axis: arg.axis,
    origin: arg.origin ?? editor.view.transformOrigin,
    keepAspect: Boolean(arg.keepAspect),
  };
}

/**
 * 统一宽度、高度、大小：别的对象改成和基准一样宽（高），在自己的方向上改（转过角度的也是），
 * 指定的九宫格参考点在画布上不动；keepAspect 为 true 时按各自宽高比联动另一边。
 */
export const matchSize: Command<MatchSizeCommandArg> = {
  id: 'arrange.matchSize',
  enabled: (editor) => movable(editor).length >= 2,
  run(editor, rawArg) {
    const { axis, origin, keepAspect } = normalizeMatchSizeArg(editor, rawArg);
    const nodes = movable(editor);
    const reference = referenceOf(editor, nodes);
    if (!reference || nodes.length < 2) return;
    const target = actualSize(editor, reference);
    const others = nodes.filter((n) => n.id !== reference.id);
    const { store } = editor;
    const originals = captureOriginals(
      store,
      others.map((n) => n.id),
      textBoxOf(editor.textLayouts),
    );
    store.transact('match size', (tx) => {
      for (const node of others) {
        const box = editor.geometry.localBounds(node);
        const own = actualSize(editor, node);
        let w = box.w;
        let h = box.h;
        if (axis === 'width') {
          w = target.w / own.sx;
          if (keepAspect && box.w > 0) h = box.h * (w / box.w);
        } else if (axis === 'height') {
          h = target.h / own.sy;
          if (keepAspect && box.h > 0) w = box.w * (h / box.h);
        } else {
          w = target.w / own.sx;
          h = target.h / own.sy;
        }
        if (!(w > 0) || !(h > 0) || (Math.abs(w - box.w) < 1e-6 && Math.abs(h - box.h) < 1e-6)) continue;
        resizeAroundOrigin(tx, store, originals, node.id, box, w, h, origin);
      }
    });
    store.sealHistory();
  },
};

/** 规整弧度差到 (-π, π]，走最短旋转路径 */
function shortestAngleDiff(delta: number): number {
  let d = delta % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d <= -Math.PI) d += Math.PI * 2;
  return d;
}

/** 统一旋转：把所有选中可旋转对象的旋转角度统一为参照对象的角度 */
export const matchRotation: Command<MatchRotationArgs | undefined> = {
  id: 'arrange.matchRotation',
  enabled: (editor) => movable(editor).filter((n) => n.type !== 'artboard').length >= 2,
  run(editor, args) {
    const nodes = movable(editor).filter((n) => n.type !== 'artboard');
    const reference = referenceOf(editor, nodes);
    if (!reference || nodes.length < 2) return;
    const { store } = editor;
    const origin = args?.origin ?? editor.view.transformOrigin;
    const refAngle = rotationOf(worldTransform(store, reference.id));
    const others = nodes.filter((n) => n.id !== reference.id);
    const originals = captureOriginals(
      store,
      others.map((n) => n.id),
    );
    store.transact('match rotation', (tx) => {
      for (const node of others) {
        const current = rotationOf(worldTransform(store, node.id));
        const diff = shortestAngleDiff(refAngle - current);
        if (Math.abs(diff) < 1e-6) continue;
        const pivot = localAnchorInWorld(editor, node, origin);
        rotateNodes(tx, store, originals, [node.id], pivot, diff);
      }
    });
    store.sealHistory();
  },
};

/**
 * 交换位置：选中两个对象，按九宫格选定的参考点坐标互换位置（默认中心对调）。
 * - swapSize 为 true（或 editor.view.swapSize 打开）时，同时互换两个对象的画布实际宽高；
 * - 两个都在同一个自动布局画框里时，位置由布局决定，换的是它们在布局里的先后；
 * - 两个分属不同父级容器（例如各自的画框、画板或蒙版组）时，连同父级与层序一起互换，
 *   否则平移到对方位置后会因超出原容器裁剪框而看不见。
 */
export const swapPosition: Command<SwapPositionArgs | undefined> = {
  id: 'arrange.swapPosition',
  enabled: (editor) => movable(editor).length === 2,
  run(editor, args) {
    const nodes = movable(editor);
    if (nodes.length !== 2) return;
    const [a, b] = nodes as [SceneNode, SceneNode];
    const { store } = editor;
    const origin = args?.origin ?? 'mc';
    const includeSize = args?.swapSize ?? editor.view.swapSize;
    const boxA = includeSize ? editor.geometry.localBounds(a) : null;
    const boxB = includeSize ? editor.geometry.localBounds(b) : null;
    const sizeA = includeSize ? actualSize(editor, a) : null;
    const sizeB = includeSize ? actualSize(editor, b) : null;
    const originals = includeSize ? captureOriginals(store, [a.id, b.id], textBoxOf(editor.textLayouts)) : null;

    const applySwappedSizes = (tx: Transaction): void => {
      if (!includeSize || !boxA || !boxB || !sizeA || !sizeB || !originals) return;
      const wA = sizeB.w / sizeA.sx;
      const hA = sizeB.h / sizeA.sy;
      if (wA > 0 && hA > 0 && (Math.abs(wA - boxA.w) >= 1e-6 || Math.abs(hA - boxA.h) >= 1e-6)) {
        resizeAroundOrigin(tx, store, originals, a.id, boxA, wA, hA, origin);
      }
      const wB = sizeA.w / sizeB.sx;
      const hB = sizeA.h / sizeB.sy;
      if (wB > 0 && hB > 0 && (Math.abs(wB - boxB.w) >= 1e-6 || Math.abs(hB - boxB.h) >= 1e-6)) {
        resizeAroundOrigin(tx, store, originals, b.id, boxB, wB, hB, origin);
      }
    };

    const parent = a.parent && a.parent === b.parent ? store.get(a.parent) : undefined;
    if (parent && hasAutoLayout(parent)) {
      store.transact('swap position', (tx) => {
        applySwappedSizes(tx);
        tx.update(a.id, { index: b.index });
        tx.update(b.id, { index: a.index });
      });
      store.sealHistory();
      return;
    }

    const pa = worldAnchorOf(editor, a, origin);
    const pb = worldAnchorOf(editor, b, origin);
    const canSwapParent =
      a.parent !== null &&
      b.parent !== null &&
      a.parent !== b.parent &&
      a.type !== 'artboard' &&
      b.type !== 'artboard' &&
      !isInstanceCopy(a) &&
      !isInstanceCopy(b) &&
      !breaksComponentRules(store, [a.id], b.parent) &&
      !breaksComponentRules(store, [b.id], a.parent);

    if (canSwapParent) {
      const invParentB = invert(worldTransform(store, b.parent!));
      const invParentA = invert(worldTransform(store, a.parent!));
      if (invParentA && invParentB) {
        store.transact('swap position', (tx) => {
          applySwappedSizes(tx);
          // 缩放后再读取当前锚点位置，确保旋转或文本重排后的参考点仍精准落到对方原参考点
          const afterPa = includeSize ? worldAnchorOf(editor, tx.get(a.id)!, origin) : pa;
          const afterPb = includeSize ? worldAnchorOf(editor, tx.get(b.id)!, origin) : pb;
          const localA = multiply(
            invParentB,
            translated(worldTransform(store, a.id), pb.x - afterPa.x, pb.y - afterPa.y),
          );
          const localB = multiply(
            invParentA,
            translated(worldTransform(store, b.id), pa.x - afterPb.x, pa.y - afterPb.y),
          );
          tx.update(a.id, { parent: b.parent, index: b.index, transform: localA });
          tx.update(b.id, { parent: a.parent, index: a.index, transform: localB });
        });
        store.sealHistory();
        return;
      }
    }

    store.transact('swap position', (tx) => {
      applySwappedSizes(tx);
      const afterPa = includeSize ? worldAnchorOf(editor, tx.get(a.id)!, origin) : pa;
      const afterPb = includeSize ? worldAnchorOf(editor, tx.get(b.id)!, origin) : pb;
      translateNode(tx, store, a.id, pb.x - afterPa.x, pb.y - afterPa.y);
      translateNode(tx, store, b.id, pa.x - afterPb.x, pa.y - afterPb.y);
    });
    store.sealHistory();
  },
};

/** 两个文本 */
function twoTexts(editor: Editor): [TextNode, TextNode] | null {
  const nodes = movable(editor);
  if (nodes.length !== 2 || nodes.some((n) => n.type !== 'text')) return null;
  return nodes as [TextNode, TextNode];
}

/**
 * 交换文本：选中两个文本框，互换里面的字（连同单独设了样式的字、每段的段落样式）。
 * 文本框自己的位置、大小、默认样式、颜色不动。从 PDF 带来的保真外观只对原来的字有效，换了字就不用了
 */
export const swapText: Command = {
  id: 'arrange.swapText',
  enabled: (editor) => twoTexts(editor) !== null,
  run(editor) {
    const pair = twoTexts(editor);
    if (!pair) return;
    const [a, b] = pair;
    // 整个换掉节点：没有的字段真的去掉（update 是合并，给 undefined 会留下一个空的键）
    const withTextOf = (node: TextNode, from: TextNode): TextNode => {
      const { spans: _spans, paragraphs: _paragraphs, appearance: _appearance, ...rest } = node;
      return {
        ...rest,
        text: from.text,
        ...(from.spans ? { spans: from.spans } : {}),
        ...(from.paragraphs ? { paragraphs: from.paragraphs } : {}),
      };
    };
    editor.store.transact('swap text', (tx) => {
      tx.replace(withTextOf(a, b));
      tx.replace(withTextOf(b, a));
    });
    editor.store.sealHistory();
  },
};

/** 节点是否支持圆角 */
function isCornerNode(node: SceneNode): boolean {
  if (hasBoxCorners(node) || node.type === 'polygon') return true;
  if (node.type === 'path') return node.subpaths.some((s) => s.anchors.some((_, i) => canRoundAnchor(s, i)));
  return false;
}

/** 读取节点的主圆角半径 */
function mainCornerRadius(node: SceneNode): number {
  if (hasBoxCorners(node)) {
    if (node.cornerRadii) return node.cornerRadii[0];
    return node.cornerRadius;
  }
  if (node.type === 'polygon') return node.cornerRadius;
  if (node.type === 'path') {
    for (const s of node.subpaths) {
      const i = s.anchors.findIndex((_, k) => canRoundAnchor(s, k));
      if (i >= 0) return s.anchors[i]!.radius ?? 0;
    }
  }
  return 0;
}

function cornerPatchFrom(reference: SceneNode, target: SceneNode, proportional: boolean): NodePatch | null {
  if (!isCornerNode(reference) || !isCornerNode(target)) return null;
  const refMin = Math.min(reference.size[0], reference.size[1]);
  const targetMin = Math.min(target.size[0], target.size[1]);
  const scaleRadius = (r: number): number => {
    if (!proportional || !(refMin > 0) || !(targetMin > 0)) return r;
    const ratio = Math.min(0.5, Math.max(0, r / refMin));
    return Math.round(ratio * targetMin * 100) / 100;
  };
  const style = 'cornerStyle' in reference ? reference.cornerStyle : undefined;
  const smoothing = 'cornerSmoothing' in reference ? reference.cornerSmoothing : undefined;

  if (hasBoxCorners(target)) {
    if (hasBoxCorners(reference) && reference.cornerRadii) {
      const [a, b, c, d] = rectCornerRadii(reference);
      const next: [number, number, number, number] = [scaleRadius(a), scaleRadius(b), scaleRadius(c), scaleRadius(d)];
      return {
        cornerRadius: next[0],
        cornerRadii: next,
        cornerStyle: style,
        cornerSmoothing: smoothing,
      };
    }
    return {
      cornerRadius: scaleRadius(mainCornerRadius(reference)),
      cornerRadii: undefined,
      cornerStyle: style,
      cornerSmoothing: smoothing,
    };
  }
  if (target.type === 'polygon') {
    return {
      cornerRadius: scaleRadius(mainCornerRadius(reference)),
      cornerStyle: style,
      cornerSmoothing: smoothing,
    };
  }
  if (target.type === 'path') {
    const r = scaleRadius(mainCornerRadius(reference));
    return {
      subpaths: target.subpaths.map((s) => ({
        closed: s.closed,
        anchors: s.anchors.map((a, i) => {
          if (!canRoundAnchor(s, i)) return a;
          const { radius: _old, ...rest } = a;
          return r > 0 ? { ...rest, radius: r } : rest;
        }),
      })),
      cornerStyle: style,
      cornerSmoothing: smoothing,
    };
  }
  return null;
}

/** 统一圆角：默认直接统一半径与样式；proportional 为 true 时按各自最小边比例换算保持视觉圆角一致 */
export const matchCornerRadius: Command<MatchCornerArgs | undefined> = {
  id: 'arrange.matchCornerRadius',
  enabled(editor) {
    const nodes = movable(editor);
    const ref = referenceOf(editor, nodes);
    if (!ref || !isCornerNode(ref)) return false;
    return nodes.some((n) => n.id !== ref.id && isCornerNode(n));
  },
  run(editor, args) {
    const nodes = movable(editor);
    const ref = referenceOf(editor, nodes);
    if (!ref || !isCornerNode(ref)) return;
    const proportional = Boolean(args?.proportional);
    const others = nodes.filter((n) => n.id !== ref.id);
    editor.store.transact('match corner', (tx) => {
      for (const target of others) {
        const patch = cornerPatchFrom(ref, target, proportional);
        if (patch) tx.update(target.id, patch);
      }
    });
    editor.store.sealHistory();
  },
};

interface BlendItem {
  node: SceneNode;
  box: Rect;
  size: { w: number; h: number; sx: number; sy: number };
  angle: number;
  anchor: Point;
  rotatable: boolean;
  corner: number | null;
  opacity: number | null;
  color: Color | null;
}

interface BlendStepTarget {
  item: BlendItem;
  targetW: number;
  targetH: number;
  targetAngle: number;
  targetAnchor: Point;
  targetCorner: number | null;
  targetOpacity: number | null;
  targetColor: Color | null;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function colorsDiffer(a: Color, b: Color): boolean {
  return (
    Math.abs(a.r - b.r) > 0.003 ||
    Math.abs(a.g - b.g) > 0.003 ||
    Math.abs(a.b - b.b) > 0.003 ||
    Math.abs(a.a - b.a) > 0.003
  );
}

/**
 * 给递进过渡排序：
 * 1. 对象在画布上有明显空间跨度时，按主轴方向（横排从左到右、竖排从上到下）排列，符合框选直觉；
 * 2. 对象基本同心叠放时，按选择顺序排列（便于制作同心旋转/缩放几何图形）。
 */
function orderedForBlend(editor: Editor, nodes: readonly SceneNode[]): SceneNode[] {
  const selOrder = new Map(editor.selection.map((id, i) => [id, i]));
  const items = nodes.map((node) => {
    const b = editor.geometry.worldBounds(node);
    return { node, cx: b.x + b.w / 2, cy: b.y + b.h / 2, order: selOrder.get(node.id) ?? 0 };
  });
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const it of items) {
    if (it.cx < minX) minX = it.cx;
    if (it.cx > maxX) maxX = it.cx;
    if (it.cy < minY) minY = it.cy;
    if (it.cy > maxY) maxY = it.cy;
  }
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  if (Math.max(spanX, spanY) > 1) {
    if (spanX >= spanY) {
      items.sort((a, b) => a.cx - b.cx || a.cy - b.cy || a.order - b.order);
    } else {
      items.sort((a, b) => a.cy - b.cy || a.cx - b.cx || a.order - b.order);
    }
  } else {
    items.sort((a, b) => a.order - b.order);
  }
  return items.map((it) => it.node);
}

/**
 * 计算每个对象的递进目标（参考 Illustrator 混合 / 递进）：
 * - 首尾对象在尺寸、旋转、圆角、不透明度、纯色填充（或 Shift 位置）上任一项不同时，严格以首→尾等步插值；
 * - 若首尾完全相同但组内存在尺寸或旋转差异，则按组内最小到最大从小到大等步递进；
 * - 若所有对象完全一模一样，自动生成 0.5× → 1.5× 的从小到大尺寸阶梯，保证点下即有直观递进效果。
 */
function computeStepBlendPlan(
  editor: Editor,
  nodes: readonly SceneNode[],
  origin: AnchorPoint,
  includePosition: boolean,
): BlendStepTarget[] {
  const ordered = orderedForBlend(editor, nodes);
  const n = ordered.length;
  if (n < 3) return [];

  const items: BlendItem[] = ordered.map((node) => {
    const box = editor.geometry.localBounds(node);
    const size = actualSize(editor, node);
    const angle = rotationOf(worldTransform(editor.store, node.id));
    const anchor = localAnchorInWorld(editor, node, origin);
    const color = 'fill' in node && node.fill?.type === 'solid' && node.type !== 'artboard' ? node.fill.color : null;
    return {
      node,
      box,
      size,
      angle,
      anchor,
      rotatable: node.type !== 'artboard',
      corner: isCornerNode(node) ? mainCornerRadius(node) : null,
      opacity: node.type !== 'artboard' ? node.opacity : null,
      color,
    };
  });

  const first = items[0]!;
  const last = items[n - 1]!;
  const allRotatable = items.every((it) => it.rotatable);

  const endSizeDiff = Math.abs(last.size.w - first.size.w) > 0.5 || Math.abs(last.size.h - first.size.h) > 0.5;
  const endAngleDelta = allRotatable ? shortestAngleDiff(last.angle - first.angle) : 0;
  const endAngleDiff = Math.abs(endAngleDelta) > 1e-3;
  const endCornerDiff = first.corner !== null && last.corner !== null && Math.abs(last.corner - first.corner) > 0.1;
  const endOpacityDiff =
    first.opacity !== null && last.opacity !== null && Math.abs(last.opacity - first.opacity) > 0.005;
  const endColorDiff = first.color !== null && last.color !== null && colorsDiffer(first.color, last.color);
  const hasAttrDiff = endSizeDiff || endAngleDiff || endCornerDiff || endOpacityDiff || endColorDiff;

  // 若首尾无属性差异，检查组内是否有尺寸/旋转差异；完全一致时做 0.5× → 1.5× 默认尺寸阶梯
  let startW = first.size.w;
  let endW = last.size.w;
  let startH = first.size.h;
  let endH = last.size.h;
  let blendSize = endSizeDiff;

  let startAngle = first.angle;
  let angleDelta = endAngleDelta;
  let blendAngle = endAngleDiff;

  if (!hasAttrDiff) {
    const ws = items.map((it) => it.size.w);
    const hs = items.map((it) => it.size.h);
    const minW = Math.min(...ws);
    const maxW = Math.max(...ws);
    const minH = Math.min(...hs);
    const maxH = Math.max(...hs);
    const groupSizeDiff = maxW - minW > 0.5 || maxH - minH > 0.5;

    const angles = items.map((it) => it.angle);
    const minA = Math.min(...angles);
    const maxA = Math.max(...angles);
    const groupAngleDiff = allRotatable && maxA - minA > 1e-3;

    if (groupSizeDiff) {
      startW = minW;
      endW = maxW;
      startH = minH;
      endH = maxH;
      blendSize = true;
    }
    if (groupAngleDiff) {
      startAngle = minA;
      angleDelta = maxA - minA;
      blendAngle = true;
    }
    if (!groupSizeDiff && !groupAngleDiff) {
      // 全部对象完全一致：按 0.5× → 1.5× 从小到大等步缩放
      startW = first.size.w * 0.5;
      endW = first.size.w * 1.5;
      startH = first.size.h * 0.5;
      endH = first.size.h * 1.5;
      blendSize = first.size.w > 0 || first.size.h > 0;
    }
  }

  const tidy = (v: number): number => Math.round(v * 1000) / 1000;
  return items.map((item, i) => {
    const t = i / (n - 1);
    const targetW = blendSize && item.size.w > 0 ? Math.max(1, tidy(lerp(startW, endW, t))) : item.size.w;
    const targetH = blendSize && item.size.h > 0 ? Math.max(1, tidy(lerp(startH, endH, t))) : item.size.h;
    const targetAngle = blendAngle ? startAngle + angleDelta * t : item.angle;
    const targetAnchor = includePosition
      ? { x: lerp(first.anchor.x, last.anchor.x, t), y: lerp(first.anchor.y, last.anchor.y, t) }
      : item.anchor;
    const targetCorner =
      endCornerDiff && item.corner !== null && first.corner !== null && last.corner !== null
        ? Math.max(0, Math.round(lerp(first.corner, last.corner, t) * 100) / 100)
        : null;
    const targetOpacity =
      endOpacityDiff && item.opacity !== null && first.opacity !== null && last.opacity !== null
        ? Math.max(0, Math.min(1, Math.round(lerp(first.opacity, last.opacity, t) * 1000) / 1000))
        : null;
    const targetColor =
      endColorDiff && item.color !== null && first.color !== null && last.color !== null
        ? {
            r: lerp(first.color.r, last.color.r, t),
            g: lerp(first.color.g, last.color.g, t),
            b: lerp(first.color.b, last.color.b, t),
            a: lerp(first.color.a, last.color.a, t),
          }
        : null;
    return {
      item,
      targetW,
      targetH,
      targetAngle,
      targetAnchor,
      targetCorner,
      targetOpacity,
      targetColor,
    };
  });
}

/**
 * 递进过渡（参考 Illustrator 混合）：
 * 选中至少 3 个对象，按顺序在尺寸、旋转、圆角、不透明度与纯色填充之间等步递进过渡；
 * 缩放与旋转均围绕左侧九宫格选定的参考点进行；按住 Shift 时同时将位置沿首尾连线等步过渡。
 */
export const stepBlend: Command<StepBlendArgs | undefined> = {
  id: 'arrange.stepBlend',
  enabled: (editor) => movable(editor).length >= 3,
  run(editor, args) {
    const nodes = movable(editor);
    if (nodes.length < 3) return;
    const origin = args?.origin ?? editor.view.transformOrigin;
    const includePosition = Boolean(args?.includePosition);
    const plan = computeStepBlendPlan(editor, nodes, origin, includePosition);
    if (plan.length < 3) return;

    const { store } = editor;
    const originals = captureOriginals(
      store,
      plan.map((p) => p.item.node.id),
      textBoxOf(editor.textLayouts),
    );

    store.transact('step blend', (tx) => {
      for (const step of plan) {
        const { item } = step;
        const id = item.node.id;
        // 1. 围绕九宫格参考点缩放到目标宽高（锚点世界坐标不动）
        const localW = item.size.sx > 0 ? step.targetW / item.size.sx : item.box.w;
        const localH = item.size.sy > 0 ? step.targetH / item.size.sy : item.box.h;
        if (
          localW > 0 &&
          localH > 0 &&
          (Math.abs(localW - item.box.w) > 1e-4 || Math.abs(localH - item.box.h) > 1e-4)
        ) {
          resizeAroundOrigin(tx, store, originals, id, item.box, localW, localH, origin);
        }

        // 2. 围绕同一个九宫格参考点旋转到目标角度
        const angleDiff = shortestAngleDiff(step.targetAngle - item.angle);
        if (item.rotatable && Math.abs(angleDiff) > 1e-5) {
          const current = tx.get(id);
          if (current) {
            const rotOriginals = new Map<NodeId, SceneNode>([[id, current]]);
            rotateNodes(tx, store, rotOriginals, [id], item.anchor, angleDiff);
          }
        }

        // 3. 若开启了位置等步过渡，将锚点挪到首尾连线上的等分点
        if (includePosition) {
          const dx = step.targetAnchor.x - item.anchor.x;
          const dy = step.targetAnchor.y - item.anchor.y;
          if (Math.abs(dx) > 1e-4 || Math.abs(dy) > 1e-4) {
            translateNode(tx, store, id, dx, dy);
          }
        }

        // 4. 外观插值：圆角、不透明度、纯色填充
        const patch: Record<string, unknown> = {};
        if (step.targetCorner !== null) {
          const current = tx.get(id);
          if (current && hasBoxCorners(current)) {
            patch.cornerRadius = step.targetCorner;
            patch.cornerRadii = undefined;
          } else if (current?.type === 'polygon') {
            patch.cornerRadius = step.targetCorner;
          } else if (current?.type === 'path') {
            const r = step.targetCorner;
            patch.subpaths = current.subpaths.map((s) => ({
              closed: s.closed,
              anchors: s.anchors.map((a, idx) => {
                if (!canRoundAnchor(s, idx)) return a;
                const { radius: _old, ...rest } = a;
                return r > 0 ? { ...rest, radius: r } : rest;
              }),
            }));
          }
        }
        if (step.targetOpacity !== null) patch.opacity = step.targetOpacity;
        if (step.targetColor !== null) patch.fill = solid(step.targetColor);
        if (Object.keys(patch).length > 0) tx.update(id, patch as NodePatch);
      }
    });
    store.sealHistory();
  },
};

/** 悬停递进过渡按钮时：预览每个对象递进缩放/旋转/位移后的外框与首尾锚点 */
export function previewStepBlend(editor: Editor, args?: StepBlendArgs): AlignPreview | null {
  const nodes = movable(editor);
  if (nodes.length < 3) return null;
  const origin = args?.origin ?? editor.view.transformOrigin;
  const includePosition = Boolean(args?.includePosition);
  const plan = computeStepBlendPlan(editor, nodes, origin, includePosition);
  if (plan.length < 3) return null;

  const { x: ax, y: ay } = anchorCoords(origin);
  const ghostBoxes: Rect[] = [];
  for (const step of plan) {
    const w = step.targetW;
    const h = step.targetH;
    // 用旋转后的四顶点外接框近似展示目标范围
    const cos = Math.cos(step.targetAngle);
    const sin = Math.sin(step.targetAngle);
    const corners: [number, number][] = [
      [-w * ax, -h * ay],
      [w * (1 - ax), -h * ay],
      [w * (1 - ax), h * (1 - ay)],
      [-w * ax, h * (1 - ay)],
    ];
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [lx, ly] of corners) {
      const wx = step.targetAnchor.x + lx * cos - ly * sin;
      const wy = step.targetAnchor.y + lx * sin + ly * cos;
      if (wx < minX) minX = wx;
      if (wx > maxX) maxX = wx;
      if (wy < minY) minY = wy;
      if (wy > maxY) maxY = wy;
    }
    ghostBoxes.push({ x: minX, y: minY, w: maxX - minX, h: maxY - minY });
  }
  const firstAnchor = plan[0]!.item.anchor;
  const lastAnchor = plan[plan.length - 1]!.item.anchor;
  return {
    tone: 'adjust',
    lines: [],
    ghostBoxes,
    anchorPoints: [firstAnchor, lastAnchor],
    ...(includePosition ? { swapLine: { a: firstAnchor, b: lastAnchor } } : {}),
  };
}

/** 悬停九宫格参考点时：在画布上标出选中对象对应的锚点坐标 */
export function previewAnchorOrigin(editor: Editor, origin: AnchorPoint): AlignPreview | null {
  const nodes = movable(editor);
  if (nodes.length === 0) return null;
  const anchorPoints = nodes.map((n) => worldAnchorOf(editor, n, origin));
  const ref = nodes.length >= 2 ? referenceOf(editor, nodes) : nodes[0]!;
  const refPoint = ref ? worldAnchorOf(editor, ref, origin) : anchorPoints[0]!;
  const coordOrigin = editor.guides.origin();
  return {
    tone: 'adjust',
    lines: [],
    ghostBoxes: [],
    referenceBox: ref && nodes.length >= 2 ? editor.geometry.worldBounds(ref) : undefined,
    anchorPoints,
    centerLabel: {
      at: refPoint,
      x: refPoint.x - coordOrigin.x,
      y: refPoint.y - coordOrigin.y,
    },
  };
}

/** 悬停统一宽/高/大小按钮时：预览以九宫格参考点缩放后的外框与锚点 */
export function previewMatchSize(editor: Editor, arg: MatchSizeArgs): AlignPreview | null {
  const nodes = movable(editor);
  const ref = referenceOf(editor, nodes);
  if (!ref || nodes.length < 2) return null;
  const origin = arg.origin ?? editor.view.transformOrigin;
  const { x: ax, y: ay } = anchorCoords(origin);
  const target = actualSize(editor, ref);
  const ghostBoxes: Rect[] = [];
  const anchorPoints: Point[] = [];
  for (const node of nodes) {
    const b = editor.geometry.worldBounds(node);
    const anchor = { x: b.x + b.w * ax, y: b.y + b.h * ay };
    anchorPoints.push(anchor);
    if (node.id === ref.id) continue;
    let w = b.w;
    let h = b.h;
    if (arg.axis === 'width') {
      w = target.w;
      if (arg.keepAspect && b.w > 0) h = b.h * (w / b.w);
    } else if (arg.axis === 'height') {
      h = target.h;
      if (arg.keepAspect && b.h > 0) w = b.w * (h / b.h);
    } else {
      w = target.w;
      h = target.h;
    }
    ghostBoxes.push({ x: anchor.x - w * ax, y: anchor.y - h * ay, w, h });
  }
  return {
    tone: 'adjust',
    lines: [],
    ghostBoxes,
    referenceBox: editor.geometry.worldBounds(ref),
    anchorPoints,
  };
}

/** 悬停交换位置按钮时：预览两个对象按九宫格参考点互换后的外框（勾选同时交换大小时预览互换后的尺寸）和双向连线 */
export function previewSwapPosition(editor: Editor, origin?: AnchorPoint, swapSize?: boolean): AlignPreview | null {
  const nodes = movable(editor);
  if (nodes.length !== 2) return null;
  const [a, b] = nodes as [SceneNode, SceneNode];
  const anchor = origin ?? editor.view.transformOrigin;
  const includeSize = swapSize ?? editor.view.swapSize;
  const ba = editor.geometry.worldBounds(a);
  const bb = editor.geometry.worldBounds(b);
  const pa = worldAnchorOf(editor, a, anchor);
  const pb = worldAnchorOf(editor, b, anchor);
  const dx = pb.x - pa.x;
  const dy = pb.y - pa.y;
  const { x: ax, y: ay } = anchorCoords(anchor);
  return {
    tone: 'adjust',
    lines: [],
    ghostBoxes: includeSize
      ? [
          { x: pb.x - bb.w * ax, y: pb.y - bb.h * ay, w: bb.w, h: bb.h },
          { x: pa.x - ba.w * ax, y: pa.y - ba.h * ay, w: ba.w, h: ba.h },
        ]
      : [
          { x: ba.x + dx, y: ba.y + dy, w: ba.w, h: ba.h },
          { x: bb.x - dx, y: bb.y - dy, w: bb.w, h: bb.h },
        ],
    anchorPoints: [pa, pb],
    swapLine: { a: pa, b: pb },
  };
}

/** 测试用：基准是谁 */
export function matchReference(editor: Editor): NodeId | null {
  return referenceOf(editor, movable(editor))?.id ?? null;
}
