import {
  align,
  artboardOf,
  distribute,
  distributeWithGap,
  isInstanceCopy,
  keyBetween,
  sortByZOrder,
  topLevelOnly,
  transformRect,
  unionRects,
  worldTransform,
  type AlignMode,
  type Axis,
  type Box,
  type Delta,
  type DistributeMode,
  type NodeId,
  type Rect,
  type SceneNode,
} from '@shiba/core';
import type { AlignGuideLine, AlignPreview } from '../align-preview';
import type { Editor } from '../editor';
import { translateNode } from '../ops';
import { captureOriginals, resizeInWorld, resizeLocal, textBoxOf } from '../resize';
import type { AlignReference } from '../types';
import type { Command } from './command';

/** 支持六向标准对齐以及中心（水平+垂直同时居中） */
export type AlignTargetMode = AlignMode | 'center';

export interface AlignArgs {
  mode: AlignTargetMode;
  /** 显式指定参照对象；省略时取 editor.view.alignReference */
  reference?: AlignReference;
  /** 按住 Shift：整体偏移模式，保持选中对象之间的相对位置不变 */
  shift?: boolean;
  /** 按住 Ctrl/⌘：延伸对齐模式（仅 left/right/top/bottom），对边不动、目标边拉伸至参照边 */
  stretch?: boolean;
}

export type AlignCommandArg = AlignTargetMode | AlignArgs;

interface ResolvedAlignArgs {
  mode: AlignTargetMode;
  reference?: AlignReference;
  shift: boolean;
  stretch: boolean;
}

interface ResolvedReference {
  rect: Rect;
  /** 参照是选区里的某个节点（对齐基准 / 先选 / 后选）时记录 id，Shift/Ctrl 模式下它本身不动 */
  anchorId?: NodeId;
  /** 高亮显示的参照框（选择范围自身或参考线时不额外画参照框） */
  highlightBox?: Rect;
  /** 参考线模式下，各轴是否有可用的参考线 */
  hasGuideX?: boolean;
  hasGuideY?: boolean;
}

function normalizeAlignArg(arg: AlignCommandArg | undefined): ResolvedAlignArgs | null {
  if (!arg) return null;
  if (typeof arg === 'string') return { mode: arg, shift: false, stretch: false };
  return {
    mode: arg.mode,
    reference: arg.reference,
    shift: Boolean(arg.shift),
    stretch: Boolean(arg.stretch),
  };
}

function targets(editor: Editor): SceneNode[] {
  return topLevelOnly(editor.store, editor.selection).map((id) => editor.store.require(id));
}

function movableTargets(editor: Editor): SceneNode[] {
  return targets(editor).filter((n) => !n.locked);
}

/**
 * 对齐、分布用的外框（世界坐标）：默认是几何外框；视图选项"按视觉边界"打开时是画出来的范围，
 * 描边、投影、模糊都算，粗描边的两个形状对齐时看得见的边缘才对得齐
 */
export function alignBoxesOf(editor: Editor, nodes: readonly SceneNode[]): Box[] {
  return nodes.map((node) => ({
    id: node.id,
    ...(editor.view.alignVisual
      ? transformRect(worldTransform(editor.store, node.id), editor.geometry.drawnBounds(node))
      : editor.geometry.worldBounds(node)),
  }));
}

/** 对象所在的画框或画板（往上找最近的一个） */
function containerOf(editor: Editor, node: SceneNode): SceneNode | null {
  for (let parent = node.parent ? editor.store.get(node.parent) : undefined; parent;) {
    if (parent.type === 'frame' || parent.type === 'artboard') return parent;
    parent = parent.parent ? editor.store.get(parent.parent) : undefined;
  }
  return artboardOf(editor.store, node.id);
}

/** 选区里节点共同所在的容器（画框或画板）；不在同一个画框里时退回到共同所在的画板 */
function sharedContainer(editor: Editor, nodes: readonly SceneNode[]): SceneNode | null {
  const first = nodes[0];
  if (!first || nodes.some((n) => n.type === 'artboard')) return null;
  const direct = containerOf(editor, first);
  if (direct && nodes.every((n) => containerOf(editor, n)?.id === direct.id)) return direct;
  const board = artboardOf(editor.store, first.id);
  if (board && nodes.every((n) => artboardOf(editor.store, n.id)?.id === board.id)) return board;
  return null;
}

/** 按真实选择顺序找第一个或最后一个在 boxes 里的对象 */
function pickedByOrder(editor: Editor, boxes: readonly Box[], which: 'first' | 'last'): Box | null {
  const byId = new Map(boxes.map((b) => [b.id, b]));
  if (which === 'first') {
    for (const id of editor.selection) {
      const box = byId.get(id);
      if (box) return box;
    }
  } else {
    for (let i = editor.selection.length - 1; i >= 0; i--) {
      const box = byId.get(editor.selection[i]!);
      if (box) return box;
    }
  }
  return (which === 'first' ? boxes[0] : boxes.at(-1)) ?? null;
}

/** 在当前画板和页面的参考线里找距离 target 最近的参考线位置 */
function nearestGuide(editor: Editor, nodes: readonly SceneNode[], axis: 'x' | 'y', target: number): number | null {
  const board = nodes[0] ? artboardOf(editor.store, nodes[0].id) : null;
  const sameBoard = board !== null && nodes.every((n) => artboardOf(editor.store, n.id)?.id === board.id);
  const candidates = editor.worldGuides().filter((g) => {
    if (g.axis !== axis) return false;
    if (!sameBoard) return true;
    return g.range === null || g.container === board.id;
  });
  let best: { value: number; dist: number } | null = null;
  for (const g of candidates) {
    const dist = Math.abs(g.value - target);
    if (!best || dist < best.dist) best = { value: g.value, dist };
  }
  return best ? best.value : null;
}

/** 当前生效的参照模式 */
export function effectiveAlignReference(editor: Editor, override?: AlignReference): AlignReference {
  if (override) return override;
  if (editor.view.alignReference) return editor.view.alignReference;
  return editor.view.alignToContainer ? 'container' : 'selection';
}

function resolveAlignReference(
  editor: Editor,
  nodes: readonly SceneNode[],
  boxes: readonly Box[],
  mode: AlignTargetMode,
  refOverride: AlignReference | undefined,
  shift: boolean,
): ResolvedReference | null {
  if (nodes.length === 0 || boxes.length === 0) return null;
  const refMode = effectiveAlignReference(editor, refOverride);

  // 设了对齐基准（⌥ 单击）且未显式指定别的参照时，多选始终以它为准（它自己不动）
  const key = !refOverride && editor.keyObject ? boxes.find((b) => b.id === editor.keyObject) : undefined;
  if (key && nodes.length > 1) return { rect: key, anchorId: key.id, highlightBox: key };

  if (refMode === 'guide') {
    const sel = unionRects(boxes);
    if (!sel) return null;
    const targetX = mode === 'left' ? sel.x : mode === 'right' ? sel.x + sel.w : sel.x + sel.w / 2;
    const targetY = mode === 'top' ? sel.y : mode === 'bottom' ? sel.y + sel.h : sel.y + sel.h / 2;
    const needX = mode === 'left' || mode === 'right' || mode === 'hcenter' || mode === 'center';
    const needY = mode === 'top' || mode === 'bottom' || mode === 'vcenter' || mode === 'center';
    const gx = needX ? nearestGuide(editor, nodes, 'x', targetX) : null;
    const gy = needY ? nearestGuide(editor, nodes, 'y', targetY) : null;
    if (mode === 'center' ? gx === null && gy === null : (needX && gx === null) || (needY && gy === null)) {
      return null;
    }
    return {
      rect: { x: gx ?? sel.x, y: gy ?? sel.y, w: 0, h: 0 },
      hasGuideX: gx !== null,
      hasGuideY: gy !== null,
    };
  }

  if (refMode === 'first' && nodes.length > 1) {
    const first = pickedByOrder(editor, boxes, 'first');
    return first ? { rect: first, anchorId: first.id, highlightBox: first } : null;
  }

  if (refMode === 'last' && nodes.length > 1) {
    const last = pickedByOrder(editor, boxes, 'last');
    return last ? { rect: last, anchorId: last.id, highlightBox: last } : null;
  }

  // Shift 整体偏移在"选择范围"模式下，以所在画框/画板为参照整体平移（否则选区对齐自身外框位移为 0）
  if (refMode === 'container' || nodes.length === 1 || (shift && refMode === 'selection')) {
    const container = sharedContainer(editor, nodes);
    if (container) {
      const rect = editor.geometry.worldBounds(container);
      return { rect, highlightBox: rect };
    }
    if (nodes.length === 1 || shift) return null;
  }

  const sel = unionRects(boxes);
  return sel ? { rect: sel } : null;
}

/** 计算水平和/或垂直对齐的偏移量 */
function alignDelta(boxes: readonly Box[], mode: AlignTargetMode, ref: ResolvedReference): Delta[] {
  if (mode === 'center') {
    const hx = ref.hasGuideX === false ? null : align(boxes, 'hcenter', ref.rect);
    const vy = ref.hasGuideY === false ? null : align(boxes, 'vcenter', ref.rect);
    return boxes.map((b, i) => ({
      id: b.id,
      dx: hx?.[i]?.dx ?? 0,
      dy: vy?.[i]?.dy ?? 0,
    }));
  }
  return align(boxes, mode, ref.rect);
}

/** Shift 整体偏移：可移动对象作为一个整体移到参照边/中心，保持相对位置不变 */
function shiftAlignDeltas(boxes: readonly Box[], mode: AlignTargetMode, ref: ResolvedReference): Delta[] {
  const moving = ref.anchorId ? boxes.filter((b) => b.id !== ref.anchorId) : boxes;
  const group = unionRects(moving);
  if (!group) return [];
  const [delta] = alignDelta([{ id: '__group__', ...group }], mode, ref);
  if (!delta) return [];
  return moving.map((b) => ({ id: b.id, dx: delta.dx, dy: delta.dy }));
}

interface StretchPlan {
  id: NodeId;
  from: Rect;
  to: Rect;
}

/** Ctrl/⌘ 延伸对齐：对边不动，目标边拉伸到参照边 */
function stretchAlignPlans(
  nodes: readonly SceneNode[],
  boxes: readonly Box[],
  mode: AlignTargetMode,
  ref: ResolvedReference,
): StretchPlan[] {
  if (mode !== 'left' && mode !== 'right' && mode !== 'top' && mode !== 'bottom') return [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const plans: StretchPlan[] = [];
  for (const box of boxes) {
    if (ref.anchorId && box.id === ref.anchorId) continue;
    const node = byId.get(box.id);
    if (!node || node.locked) continue;
    let to: Rect | null = null;
    if (mode === 'left') {
      const right = box.x + box.w;
      const w = right - ref.rect.x;
      if (w >= 1 && Math.abs(box.x - ref.rect.x) > 1e-6) to = { x: ref.rect.x, y: box.y, w, h: box.h };
    } else if (mode === 'right') {
      const right = ref.rect.x + ref.rect.w;
      const w = right - box.x;
      if (w >= 1 && Math.abs(box.x + box.w - right) > 1e-6) to = { x: box.x, y: box.y, w, h: box.h };
    } else if (mode === 'top') {
      const bottom = box.y + box.h;
      const h = bottom - ref.rect.y;
      if (h >= 1 && Math.abs(box.y - ref.rect.y) > 1e-6) to = { x: box.x, y: ref.rect.y, w: box.w, h };
    } else if (mode === 'bottom') {
      const bottom = ref.rect.y + ref.rect.h;
      const h = bottom - box.y;
      if (h >= 1 && Math.abs(box.y + box.h - bottom) > 1e-6) to = { x: box.x, y: box.y, w: box.w, h };
    }
    if (to) plans.push({ id: box.id, from: box, to });
  }
  return plans;
}

function applyDeltas(editor: Editor, label: string, deltas: readonly Delta[]): void {
  const { store } = editor;
  const active = deltas.filter((d) => !store.get(d.id)?.locked && (Math.abs(d.dx) > 1e-6 || Math.abs(d.dy) > 1e-6));
  if (active.length === 0) return;
  store.transact(label, (tx) => active.forEach((d) => translateNode(tx, store, d.id, d.dx, d.dy)));
  store.sealHistory();
}

function applyStretchPlans(editor: Editor, plans: readonly StretchPlan[]): void {
  if (plans.length === 0) return;
  const { store } = editor;
  const ids = plans.map((p) => p.id);
  const originals = captureOriginals(store, ids, textBoxOf(editor.textLayouts));
  store.transact('stretch align', (tx) => {
    for (const plan of plans) {
      const node = originals.get(plan.id);
      if (!node) continue;
      // 未旋转的对象走 resizeLocal 更精确，旋转对象走 resizeInWorld
      const m = worldTransform(store, plan.id);
      const axisAligned = Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6 && m[0] > 0 && m[3] > 0;
      if (axisAligned) {
        const box = editor.geometry.localBounds(node);
        const sx = m[0];
        const sy = m[3];
        const dx = (plan.to.x - plan.from.x) / sx;
        const dy = (plan.to.y - plan.from.y) / sy;
        const dw = (plan.to.w - plan.from.w) / sx;
        const dh = (plan.to.h - plan.from.h) / sy;
        resizeLocal(tx, store, originals, plan.id, box, {
          x: box.x + dx,
          y: box.y + dy,
          w: Math.max(1, box.w + dw),
          h: Math.max(1, box.h + dh),
        });
      } else {
        resizeInWorld(tx, store, originals, [plan.id], plan.from, plan.to);
      }
    }
  });
  store.sealHistory();
}

/** 判断直接选择工具里能否按锚点对齐 */
function canAnchorAlign(editor: Editor, args: ResolvedAlignArgs): boolean {
  if (args.shift || args.stretch) return false;
  if (args.mode === 'center') {
    return editor.commands.canRun('anchor.align', 'hcenter') && editor.commands.canRun('anchor.align', 'vcenter');
  }
  return editor.commands.canRun('anchor.align', args.mode);
}

/**
 * 计算对齐预览数据（画布覆盖层坐标可视化用）：
 * 返回目标坐标参考线（含相对当前画板的坐标数值）、参照框和对象变换后的虚线预览框。
 */
export function previewAlign(editor: Editor, arg: AlignCommandArg): AlignPreview | null {
  const args = normalizeAlignArg(arg);
  if (!args) return null;
  const nodes = movableTargets(editor);
  if (nodes.length === 0) return null;
  const boxes = alignBoxesOf(editor, nodes);
  const ref = resolveAlignReference(editor, nodes, boxes, args.mode, args.reference, args.shift);
  if (!ref) return null;
  if (args.stretch && args.mode !== 'left' && args.mode !== 'right' && args.mode !== 'top' && args.mode !== 'bottom') {
    return null;
  }

  const origin = editor.guides.origin();
  const lines: AlignGuideLine[] = [];
  let centerLabel: AlignPreview['centerLabel'];
  const addX = (x: number): void => {
    lines.push({ axis: 'x', value: x, coord: x - origin.x, axisLabel: 'X' });
  };
  const addY = (y: number): void => {
    lines.push({ axis: 'y', value: y, coord: y - origin.y, axisLabel: 'Y' });
  };

  switch (args.mode) {
    case 'left':
      addX(ref.rect.x);
      break;
    case 'right':
      addX(ref.rect.x + ref.rect.w);
      break;
    case 'hcenter':
      addX(ref.rect.x + ref.rect.w / 2);
      break;
    case 'top':
      addY(ref.rect.y);
      break;
    case 'bottom':
      addY(ref.rect.y + ref.rect.h);
      break;
    case 'vcenter':
      addY(ref.rect.y + ref.rect.h / 2);
      break;
    case 'center': {
      const cx = ref.rect.x + ref.rect.w / 2;
      const cy = ref.rect.y + ref.rect.h / 2;
      if (ref.hasGuideX !== false) addX(cx);
      if (ref.hasGuideY !== false) addY(cy);
      if (ref.hasGuideX !== false && ref.hasGuideY !== false) {
        centerLabel = { at: { x: cx, y: cy }, x: cx - origin.x, y: cy - origin.y };
      }
      break;
    }
  }

  let ghostBoxes: Rect[] = [];
  if (args.stretch) {
    const plans = stretchAlignPlans(nodes, boxes, args.mode, ref);
    ghostBoxes = plans.map((p) => p.to);
  } else {
    const deltas = args.shift ? shiftAlignDeltas(boxes, args.mode, ref) : alignDelta(boxes, args.mode, ref);
    const byId = new Map(deltas.map((d) => [d.id, d]));
    ghostBoxes = boxes
      .map((b) => {
        const d = byId.get(b.id);
        return d && (Math.abs(d.dx) > 1e-4 || Math.abs(d.dy) > 1e-4)
          ? { x: b.x + d.dx, y: b.y + d.dy, w: b.w, h: b.h }
          : null;
      })
      .filter((r): r is Rect => r !== null);
  }

  return {
    tone: args.stretch ? 'stretch' : args.shift ? 'shift' : 'align',
    lines,
    ghostBoxes,
    referenceBox: ref.highlightBox,
    centerLabel,
  };
}

/** 计算等间距分布预览（画布覆盖层坐标可视化用） */
export function previewDistribute(editor: Editor, mode: DistributeMode): AlignPreview | null {
  const nodes = movableTargets(editor);
  if (nodes.length < 3) return null;
  const boxes = alignBoxesOf(editor, nodes);
  const deltas = distribute(boxes, mode);
  const byId = new Map(deltas.map((d) => [d.id, d]));
  const ghostBoxes: Rect[] = [];
  for (const b of boxes) {
    const d = byId.get(b.id);
    if (d && (Math.abs(d.dx) > 1e-4 || Math.abs(d.dy) > 1e-4)) {
      ghostBoxes.push({ x: b.x + d.dx, y: b.y + d.dy, w: b.w, h: b.h });
    }
  }
  const union = unionRects(boxes);
  const origin = editor.guides.origin();
  const lines: AlignGuideLine[] = [];
  if (union) {
    if (mode === 'hspacing' || mode === 'hcenters') {
      lines.push(
        { axis: 'x', value: union.x, from: union.y, to: union.y + union.h, coord: union.x - origin.x, axisLabel: 'X' },
        {
          axis: 'x',
          value: union.x + union.w,
          from: union.y,
          to: union.y + union.h,
          coord: union.x + union.w - origin.x,
          axisLabel: 'X',
        },
      );
    } else {
      lines.push(
        { axis: 'y', value: union.y, from: union.x, to: union.x + union.w, coord: union.y - origin.y, axisLabel: 'Y' },
        {
          axis: 'y',
          value: union.y + union.h,
          from: union.x,
          to: union.x + union.w,
          coord: union.y + union.h - origin.y,
          axisLabel: 'Y',
        },
      );
    }
  }
  return { tone: 'align', lines, ghostBoxes };
}

/**
 * 对齐。直接选择工具里选中了两个以上的锚点时对齐的是这几个锚点（anchor.align，见 tools/direct-select.ts），
 * 别的时候对齐选中的对象；支持 5 种参照对象、居中、Shift 整体偏移与 Ctrl 延伸对齐
 */
export const alignSelection: Command<AlignCommandArg> = {
  id: 'arrange.align',
  enabled(editor, raw) {
    const args = normalizeAlignArg(raw);
    if (!args) return false;
    if (canAnchorAlign(editor, args)) return true;
    const nodes = targets(editor);
    const boxes = alignBoxesOf(editor, nodes);
    const ref = resolveAlignReference(editor, nodes, boxes, args.mode, args.reference, args.shift);
    if (!ref) return false;
    if (args.stretch) {
      return args.mode === 'left' || args.mode === 'right' || args.mode === 'top' || args.mode === 'bottom';
    }
    return true;
  },
  run(editor, raw) {
    const args = normalizeAlignArg(raw);
    if (!args) return;
    if (canAnchorAlign(editor, args)) {
      if (args.mode === 'center') {
        editor.store.beginGroup();
        editor.commands.run('anchor.align', 'hcenter');
        editor.commands.run('anchor.align', 'vcenter');
        editor.store.endGroup();
      } else {
        editor.commands.run('anchor.align', args.mode);
      }
      return;
    }
    const nodes = targets(editor);
    const boxes = alignBoxesOf(editor, nodes);
    const ref = resolveAlignReference(editor, nodes, boxes, args.mode, args.reference, args.shift);
    if (!ref) return;
    if (args.stretch) {
      applyStretchPlans(editor, stretchAlignPlans(nodes, boxes, args.mode, ref));
      return;
    }
    const deltas = args.shift ? shiftAlignDeltas(boxes, args.mode, ref) : alignDelta(boxes, args.mode, ref);
    applyDeltas(editor, 'align', deltas);
  },
};

/**
 * 设或取消对齐基准。参数是要设成基准的对象（得在选区里）；已经是基准时取消；给 null 取消
 */
export const keyObjectCommand: Command<NodeId | null> = {
  id: 'arrange.keyObject',
  enabled: (editor, id) => (id === null ? editor.keyObject !== null : editor.selection.length > 1),
  run(editor, id) {
    const target = id ?? null;
    editor.setKeyObject(target === editor.keyObject ? null : target);
  },
};

export const distributeSelection: Command<DistributeMode> = {
  id: 'arrange.distribute',
  enabled: (editor) => targets(editor).length >= 3,
  run(editor, mode) {
    applyDeltas(editor, 'distribute', distribute(alignBoxesOf(editor, targets(editor)), mode));
  },
};

/** 按固定间距分布的参数：方向和间距（文档单位） */
export interface DistributeGapArgs {
  axis: Axis;
  gap: number;
}

/**
 * 按固定间距分布（Illustrator 的"分布间距"）：相邻对象之间的空隙都等于给的间距。设了对齐基准时它不动，
 * 否则最左（最上）的那个不动。两个对象也能用
 */
export const distributeGapSelection: Command<DistributeGapArgs> = {
  id: 'arrange.distributeGap',
  enabled: (editor, args) => targets(editor).length >= 2 && (!args || Number.isFinite(args.gap)),
  run(editor, args) {
    if (!args || !Number.isFinite(args.gap)) return;
    const boxes = alignBoxesOf(editor, targets(editor));
    applyDeltas(editor, 'distribute', distributeWithGap(boxes, args.axis, args.gap, editor.keyObject));
  },
};

export type OrderMode = 'front' | 'forward' | 'backward' | 'back';

/** 能调层序的对象：画板以外的；实例里的副本不行，它们的顺序跟着主组件 */
const orderable = (node: SceneNode): boolean => node.type !== 'artboard' && !isInstanceCopy(node);

export const orderSelection: Command<OrderMode> = {
  id: 'arrange.order',
  enabled: (editor) => targets(editor).some(orderable),
  run(editor, mode) {
    const { store } = editor;
    const selected = new Set(editor.selection);
    const ordered = sortByZOrder(
      store,
      targets(editor)
        .filter(orderable)
        .map((n) => n.id),
    );
    // 往上移时从最上面的开始处理，往下移时从最下面的开始，保持选中对象之间的相对顺序
    const queue = mode === 'front' || mode === 'backward' ? ordered : [...ordered].reverse();

    store.transact('order', (tx) => {
      for (const { id } of queue) {
        const node = tx.get(id);
        if (!node?.parent) continue;
        const siblings = store.children(node.parent);
        const i = siblings.findIndex((s) => s.id === id);
        let index: string | null = null;
        if (mode === 'front') {
          if (i < siblings.length - 1) index = keyBetween(siblings.at(-1)!.index, null);
        } else if (mode === 'back') {
          if (i > 0) index = keyBetween(null, siblings[0]!.index);
        } else if (mode === 'forward') {
          const above = siblings[i + 1];
          if (above && !selected.has(above.id)) index = keyBetween(above.index, siblings[i + 2]?.index ?? null);
        } else {
          const below = siblings[i - 1];
          if (below && !selected.has(below.id)) index = keyBetween(siblings[i - 2]?.index ?? null, below.index);
        }
        if (index !== null) tx.update(id, { index });
      }
    });
    store.sealHistory();
  },
};
