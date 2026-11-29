import {
  distributeWithGap,
  evenRow,
  isInstanceCopy,
  topLevelOnly,
  type Axis,
  type Box,
  type NodeId,
  type Point,
  type Rect,
  type SceneNode,
} from '@shiba/core';
import type { Editor } from './editor';
import { drawPill } from './overlay-guides';

/**
 * 选区的间距拖柄（Figma 选中好几个对象时的做法）：选中的几个对象沿横向或纵向等间距排成一排时，每个空隙的正中有一根
 * 短短的粉色拖柄；停在上面时所有空隙填成粉色、旁边写着间距。拖它一起改所有的间距：最前面的对象不动，后面的依次挪开。
 * 样子和自动布局画框的间距拖柄（layout-handles.ts）一样，只是改的是对象的位置，不是画框的设置
 */

export interface SpacingGap {
  /** 空隙的范围（世界坐标） */
  region: Rect;
  center: Point;
}

export interface SelectionSpacing {
  axis: Axis;
  /** 排好顺序的对象外框（世界坐标），id 是节点 id */
  order: Box[];
  gap: number;
  gaps: SpacingGap[];
}

/** 拖柄的半长、点中的范围，屏幕像素 */
const HANDLE_HALF = 6;
const HIT_ALONG = 10;
const HIT_ACROSS = 5;
/** 选中的对象太多时不找（每次画、每次移动鼠标都要算一遍） */
const MAX_OBJECTS = 200;
const PINK = '#e8338a';

/** 鼠标是不是停在拖柄上（画的时候把空隙填成粉色） */
const hovered = new WeakMap<Editor, boolean>();

export function setHoveredSpacingHandle(editor: Editor, on: boolean): void {
  if ((hovered.get(editor) ?? false) === on) return;
  hovered.set(editor, on);
  editor.requestRender();
}

/** 能挪的对象：没锁、不是实例里的副本（位置跟着主组件）、不在自动布局画框的排列里（位置由画框排） */
function movable(editor: Editor, node: SceneNode): boolean {
  if (node.locked || isInstanceCopy(node)) return false;
  const parent = node.parent ? editor.store.get(node.parent) : undefined;
  return !(parent?.type === 'frame' && parent.layout && node.visible && !node.layoutIgnore);
}

/** 现在的选区是不是等间距排成一排；是的话返回顺序、间距和每个空隙 */
export function selectionSpacing(editor: Editor): SelectionSpacing | null {
  const state = editor.getState();
  // 看着时间轴上的某个时刻时不显示（同圆角控件）
  if (state.tool !== 'select' || state.fillEditing || state.textEditing || state.animationTime) return null;
  const ids = topLevelOnly(editor.store, editor.selection);
  if (ids.length < 2 || ids.length > MAX_OBJECTS) return null;
  const boxes: Box[] = [];
  for (const id of ids) {
    const node = editor.store.get(id);
    if (!node || !movable(editor, node)) return null;
    boxes.push({ id, ...editor.geometry.worldBounds(node) });
  }
  const row = evenRow(boxes);
  if (!row) return null;
  const gaps: SpacingGap[] = [];
  for (let i = 1; i < row.order.length; i++) {
    const region = gapRegion(row.order[i - 1]!, row.order[i]!, row.axis);
    gaps.push({ region, center: { x: region.x + region.w / 2, y: region.y + region.h / 2 } });
  }
  return { ...row, gaps };
}

/**
 * 两个相邻对象之间的空隙：沿排列方向是两者之间那一段，另一个方向是两者重叠的那一段；
 * 不重叠时（错开排的）是两个中心之间
 */
function gapRegion(a: Rect, b: Rect, axis: Axis): Rect {
  const across = (r: Rect): [number, number] => (axis === 'x' ? [r.y, r.y + r.h] : [r.x, r.x + r.w]);
  const [a0, a1] = across(a);
  const [b0, b1] = across(b);
  let lo = Math.max(a0, b0);
  let hi = Math.min(a1, b1);
  if (hi <= lo) {
    lo = Math.min((a0 + a1) / 2, (b0 + b1) / 2);
    hi = Math.max((a0 + a1) / 2, (b0 + b1) / 2);
  }
  if (axis === 'x') {
    const x = a.x + a.w;
    return { x, y: lo, w: Math.max(0, b.x - x), h: hi - lo };
  }
  const y = a.y + a.h;
  return { x: lo, y, w: hi - lo, h: Math.max(0, b.y - y) };
}

/** 屏幕上的这一点是不是落在某个拖柄上 */
export function hitSpacingHandle(editor: Editor, x: number, y: number): SelectionSpacing | null {
  const spacing = selectionSpacing(editor);
  if (!spacing) return null;
  const zoom = editor.camera.zoom || 1;
  for (const gap of spacing.gaps) {
    const c = editor.worldToScreen(gap.center.x, gap.center.y);
    const thickness = (spacing.axis === 'x' ? gap.region.w : gap.region.h) * zoom;
    const along = spacing.axis === 'x' ? x - c.x : y - c.y;
    const across = spacing.axis === 'x' ? y - c.y : x - c.x;
    if (Math.abs(along) <= Math.max(HIT_ACROSS, thickness / 2) && Math.abs(across) <= HIT_ALONG) return spacing;
  }
  return null;
}

/**
 * 间距改成 gap 时每个对象该在的位移（相对拖之前），按 id。最前面的对象不动。间距取整，不小于 0
 */
export function spacingDeltas(spacing: SelectionSpacing, gap: number): Map<NodeId, number> {
  const next = Math.max(0, Math.round(gap));
  const out = new Map<NodeId, number>();
  for (const d of distributeWithGap(spacing.order, spacing.axis, next, spacing.order[0]!.id)) {
    out.set(d.id, spacing.axis === 'x' ? d.dx : d.dy);
  }
  return out;
}

/** 画拖柄：每个空隙一根短粉线；停着或者正在拖时所有空隙填成粉色，旁边写间距 */
export function drawSpacingHandles(ctx: CanvasRenderingContext2D, editor: Editor, dragging: boolean): void {
  const spacing = selectionSpacing(editor);
  if (!spacing) return;
  const color = editor.theme.snap ?? PINK;
  const on = dragging || (hovered.get(editor) ?? false);
  ctx.save();
  for (const gap of spacing.gaps) {
    if (on) {
      const { x, y, w, h } = gap.region;
      const p0 = editor.worldToScreen(x, y);
      const p1 = editor.worldToScreen(x + w, y + h);
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = color;
      ctx.fillRect(p0.x, p0.y, p1.x - p0.x, p1.y - p0.y);
      ctx.globalAlpha = 1;
    }
    const c = editor.worldToScreen(gap.center.x, gap.center.y);
    ctx.strokeStyle = color;
    ctx.lineWidth = on ? 3 : 2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    if (spacing.axis === 'x') {
      ctx.moveTo(c.x, c.y - HANDLE_HALF);
      ctx.lineTo(c.x, c.y + HANDLE_HALF);
    } else {
      ctx.moveTo(c.x - HANDLE_HALF, c.y);
      ctx.lineTo(c.x + HANDLE_HALF, c.y);
    }
    ctx.stroke();
  }
  if (on) {
    const first = spacing.gaps[0]!;
    const c = editor.worldToScreen(first.center.x, first.center.y);
    drawPill(ctx, String(Math.round(spacing.gap * 100) / 100), c.x + 14, c.y - 14, color);
  }
  ctx.restore();
}
