import {
  hasBoxCorners,
  isInstanceCopy,
  isShadow,
  type AutoLayout,
  type LayoutLimits,
  type NodeId,
  type NodePatch,
  type ParagraphOverride,
  type Point,
  type Rect,
  type SceneNode,
  type Stroke,
  type Transaction,
  type DocStore,
  type Effect,
} from '@shiba/core';
import { resizeInWorld } from './resize';

/**
 * 等比缩放（缩放工具 K）：和普通的缩放不同，描边粗细、圆角、字号、字距、段距、虚线也按同一个比例变，
 * 整体放大一倍时看起来就是放大了一倍（做 UI 时常用）。几何照常用 resizeInWorld 改，
 * 参数都从拖动开始时的原样乘比例，拖动中不会越乘越大
 */

/** 把一个节点的参数乘上 k（原样取 original 的，几何已经改过的取 current） */
export function scaledParams(current: SceneNode, original: SceneNode, k: number, scaleLayout = true): NodePatch | null {
  const patch: Record<string, unknown> = {};
  if ('stroke' in original && original.stroke) patch.stroke = scaleStroke(original.stroke, k);
  if (original.effects) patch.effects = original.effects.map((e) => scaleEffect(e, k));
  if (hasBoxCorners(original)) {
    patch.cornerRadius = original.cornerRadius * k;
    if (original.cornerRadii) patch.cornerRadii = original.cornerRadii.map((r) => r * k);
  }
  if (original.type === 'polygon') patch.cornerRadius = original.cornerRadius * k;
  if (scaleLayout && original.type === 'frame' && original.layout) {
    patch.layout = scaleAutoLayout(original.layout, k);
  }
  if (scaleLayout && original.layoutLimits) {
    patch.layoutLimits = scaleLayoutLimits(original.layoutLimits, k);
  }
  if (original.type === 'path' && current.type === 'path') {
    patch.subpaths = current.subpaths.map((s, si) => ({
      closed: s.closed,
      anchors: s.anchors.map((a, i) => {
        const r = original.subpaths[si]?.anchors[i]?.radius;
        return r ? { ...a, radius: r * k } : a;
      }),
    }));
  }
  if (original.type === 'text') {
    patch.style = {
      ...original.style,
      fontSize: original.style.fontSize * k,
      letterSpacing: original.style.letterSpacing * k,
    };
    if (original.spans) {
      patch.spans = original.spans.map((span) => ({
        ...span,
        style: {
          ...span.style,
          ...(span.style.fontSize !== undefined ? { fontSize: span.style.fontSize * k } : {}),
          ...(span.style.letterSpacing !== undefined ? { letterSpacing: span.style.letterSpacing * k } : {}),
        },
      }));
    }
    if (original.paragraphs) patch.paragraphs = original.paragraphs.map((p) => (p ? scaleParagraph(p, k) : p));
  }
  return Object.keys(patch).length > 0 ? (patch as NodePatch) : null;
}

/** 阴影的偏移、模糊、扩展，模糊的半径都按比例变 */
function scaleEffect(effect: Effect, k: number): Effect {
  if (isShadow(effect)) {
    return { ...effect, x: effect.x * k, y: effect.y * k, blur: effect.blur * k, spread: effect.spread * k };
  }
  return { ...effect, radius: effect.radius * k };
}

function scaleStroke(stroke: Stroke, k: number): Stroke {
  return {
    ...stroke,
    width: stroke.width * k,
    ...(stroke.dash ? { dash: stroke.dash.map((d) => d * k) } : {}),
    ...(stroke.dashOffset ? { dashOffset: stroke.dashOffset * k } : {}),
  };
}

function scaleParagraph(p: ParagraphOverride, k: number): ParagraphOverride {
  const out: ParagraphOverride = { ...p };
  for (const key of ['spaceBefore', 'spaceAfter', 'indent', 'indentRight', 'firstLine'] as const) {
    if (p[key] !== undefined) out[key] = p[key]! * k;
  }
  return out;
}

function scaleAutoLayout(layout: AutoLayout, k: number): AutoLayout {
  const [top, right, bottom, left] = layout.padding;
  return {
    ...layout,
    gap: layout.gap * k,
    padding: [top * k, right * k, bottom * k, left * k],
    ...(layout.rowGap !== undefined ? { rowGap: layout.rowGap * k } : {}),
  };
}

function scaleLayoutLimits(limits: LayoutLimits, k: number): LayoutLimits {
  return {
    ...(limits.minW !== undefined ? { minW: limits.minW * k } : {}),
    ...(limits.maxW !== undefined ? { maxW: limits.maxW * k } : {}),
    ...(limits.minH !== undefined ? { minH: limits.minH * k } : {}),
    ...(limits.maxH !== undefined ? { maxH: limits.maxH * k } : {}),
  };
}

/**
 * 把一组节点以 pivot 为中心等比缩放 k 倍（几何和参数一起）。originals 来自 captureOriginals。
 * byConstraints：画框、画板里面的东西不整体缩放，按约束跟着变（`resizeInWorld` 的 constraints），
 * 它们自己的描边、圆角、字号也不缩放；画框、画板本身和编组里的东西照常按比例变
 */
export function scaleUniform(
  tx: Transaction,
  store: DocStore,
  originals: ReadonlyMap<NodeId, SceneNode>,
  ids: readonly NodeId[],
  from: Rect,
  pivot: Point,
  k: number,
  byConstraints = false,
): void {
  const to = {
    x: pivot.x + (from.x - pivot.x) * k,
    y: pivot.y + (from.y - pivot.y) * k,
    w: from.w * k,
    h: from.h * k,
  };
  resizeInWorld(tx, store, originals, ids, from, to, byConstraints ? 'constraints' : 'scale');
  const roots = new Set(ids);
  /** 按约束时：在选中的对象里、隔着一层画框或画板的东西不缩放参数 */
  const insideContainer = (id: NodeId): boolean => {
    if (roots.has(id)) return false;
    for (let node = store.get(id); node?.parent;) {
      const parent = store.get(node.parent);
      if (!parent) return false;
      if (parent.type === 'frame' || parent.type === 'artboard') return true;
      if (roots.has(parent.id)) return false;
      node = parent;
    }
    return false;
  };
  for (const [id, original] of originals) {
    // 组件实例副本由实例的 transform 或组件同步控制，跳过避免重复缩放和误记覆盖
    if (isInstanceCopy(original)) continue;
    if (byConstraints && insideContainer(id)) continue;
    const current = tx.get(id);
    if (!current) continue;
    const patch = scaledParams(current, original, k, !byConstraints);
    if (patch) tx.update(id, patch);
  }
}
