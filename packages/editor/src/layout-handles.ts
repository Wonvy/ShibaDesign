import {
  applyToPoint,
  invert,
  transformRect,
  worldTransform,
  wraps,
  type AutoLayout,
  type FrameNode,
  type NodeId,
  type Point,
  type Rect,
} from '@shiba/core';
import { layoutOrder } from './auto-layout';
import type { Editor } from './editor';
import { drawPill } from './overlay-guides';

/**
 * 在画布上直接调自动布局的间距和内边距（Figma 的做法）：选中一个自动布局画框时，每个间距、每条内边距的正中有一根
 * 短短的粉色拖柄；鼠标停在拖柄上时那一块区域填成粉色，旁边写着数值。拖间距的拖柄改间距；拖内边距的拖柄改那一边，
 * 按住 Alt 对边一起改，按住 Shift 四边一起改。拖柄只占很小一块，画框里别的地方照常是移动画框
 */

type LayoutFrame = FrameNode & { layout: AutoLayout };

export type LayoutHandle =
  | { kind: 'gap'; frame: NodeId; index: number; region: Rect; center: Point; axis: 'x' | 'y' }
  | { kind: 'padding'; frame: NodeId; side: 0 | 1 | 2 | 3; region: Rect; center: Point; axis: 'x' | 'y' };

/** 拖柄的半长、点中的范围，屏幕像素 */
const HANDLE_HALF = 6;
const HIT_ALONG = 10;
const HIT_ACROSS = 5;
/** 画框在屏幕上的短边小于这个时不显示 */
const MIN_SCREEN_SIZE = 48;
const PINK = '#e8338a';

/** 鼠标停在哪个拖柄上（画的时候把那一块填成粉色） */
const hovered = new WeakMap<Editor, LayoutHandle | null>();

function sameHandle(a: LayoutHandle | null | undefined, b: LayoutHandle | null | undefined): boolean {
  if (!a || !b) return a === b;
  if (a.kind !== b.kind || a.frame !== b.frame) return false;
  return a.kind === 'gap' ? a.index === (b as typeof a).index : a.side === (b as typeof a).side;
}

export function setHoveredLayoutHandle(editor: Editor, handle: LayoutHandle | null): void {
  if (sameHandle(hovered.get(editor), handle)) return;
  hovered.set(editor, handle);
  editor.requestRender();
}

/** 现在选中的、能在画布上调的自动布局画框 */
export function layoutFrameOf(editor: Editor): LayoutFrame | null {
  // 看着时间轴上的某个时刻时不显示（同圆角控件）
  if (editor.getState().tool !== 'select' || editor.fillEditing || editor.animationTime) return null;
  const nodes = editor.selectedNodes();
  const node = nodes.length === 1 ? nodes[0]! : null;
  if (node?.type !== 'frame' || !node.layout || node.locked) return null;
  const m = worldTransform(editor.store, node.id);
  const scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) * editor.camera.zoom;
  if (Math.min(node.size[0], node.size[1]) * scale < MIN_SCREEN_SIZE) return null;
  return node as LayoutFrame;
}

/** 画框的每个拖柄，区域和中心都是画框自己的坐标 */
export function layoutHandles(editor: Editor): LayoutHandle[] {
  const frame = layoutFrameOf(editor);
  if (!frame) return [];
  const { layout } = frame;
  const [w, h] = frame.size;
  const [pt, pr, pb, pl] = layout.padding;
  const out: LayoutHandle[] = [];
  // 两端对齐时间距是算出来的，换行时间距有两种，这两种情况只调内边距
  if (layout.justify !== 'spaceBetween' && !wraps(layout)) {
    const horizontal = layout.direction === 'horizontal';
    const boxes = layoutOrder(editor.store, frame.id).map((c) =>
      transformRect(c.transform, editor.geometry.localBounds(c)),
    );
    for (let i = 1; i < boxes.length; i++) {
      const a = boxes[i - 1]!;
      const b = boxes[i]!;
      const region = horizontal
        ? { x: a.x + a.w, y: pt, w: Math.max(0, b.x - a.x - a.w), h: Math.max(0, h - pt - pb) }
        : { x: pl, y: a.y + a.h, w: Math.max(0, w - pl - pr), h: Math.max(0, b.y - a.y - a.h) };
      const center = { x: region.x + region.w / 2, y: region.y + region.h / 2 };
      out.push({ kind: 'gap', frame: frame.id, index: i - 1, region, center, axis: horizontal ? 'x' : 'y' });
    }
  }
  const pads: [0 | 1 | 2 | 3, Rect, 'x' | 'y'][] = [
    [0, { x: 0, y: 0, w, h: pt }, 'y'],
    [1, { x: w - pr, y: 0, w: pr, h }, 'x'],
    [2, { x: 0, y: h - pb, w, h: pb }, 'y'],
    [3, { x: 0, y: 0, w: pl, h }, 'x'],
  ];
  for (const [side, region, axis] of pads) {
    out.push({
      kind: 'padding',
      frame: frame.id,
      side,
      region,
      center: { x: region.x + region.w / 2, y: region.y + region.h / 2 },
      axis,
    });
  }
  return out;
}

/** 画框坐标里一个单位在屏幕上是多少像素 */
function screenScale(editor: Editor, id: NodeId): number {
  const m = worldTransform(editor.store, id);
  return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) * editor.camera.zoom || 1;
}

/** 屏幕上的点换成画框自己的坐标 */
export function frameLocal(editor: Editor, id: NodeId, world: Point): Point | null {
  const inverse = invert(worldTransform(editor.store, id));
  if (!inverse) return null;
  const [x, y] = applyToPoint(inverse, world.x, world.y);
  return { x, y };
}

/** 屏幕上的这一点落在哪个拖柄上（间距的优先，它们常常挨着内边距） */
export function hitLayoutHandle(editor: Editor, x: number, y: number): LayoutHandle | null {
  const frame = layoutFrameOf(editor);
  if (!frame) return null;
  const local = frameLocal(editor, frame.id, editor.screenToWorld(x, y));
  if (!local) return null;
  const k = screenScale(editor, frame.id);
  for (const handle of layoutHandles(editor)) {
    const thickness = handle.axis === 'x' ? handle.region.w : handle.region.h;
    const along = handle.axis === 'x' ? local.x - handle.center.x : local.y - handle.center.y;
    const across = handle.axis === 'x' ? local.y - handle.center.y : local.x - handle.center.x;
    if (Math.abs(along) <= Math.max(HIT_ACROSS / k, thickness / 2) && Math.abs(across) <= HIT_ALONG / k) return handle;
  }
  return null;
}

/**
 * 拖柄拖了 delta（画框坐标，沿拖柄的方向）之后的自动布局。间距：往后拖变大，可以是负的；内边距：往里拖变大，不小于 0。取整
 * @param both Alt：对边一起改
 * @param all Shift：四边一起改
 */
export function layoutAfterDrag(
  original: AutoLayout,
  handle: LayoutHandle,
  delta: number,
  both: boolean,
  all: boolean,
): AutoLayout {
  // 间距可以拖成负的（互相压着），内边距不小于 0
  if (handle.kind === 'gap') return { ...original, gap: Math.round(original.gap + delta) };
  const inward = handle.side === 0 || handle.side === 3 ? delta : -delta;
  const value = Math.max(0, Math.round(original.padding[handle.side] + inward));
  const padding = [...original.padding] as [number, number, number, number];
  if (all) padding.fill(value);
  else {
    padding[handle.side] = value;
    if (both) padding[(handle.side + 2) % 4] = value;
  }
  return { ...original, padding };
}

/** 画拖柄：每个一根短粉线；停着的（或者正在拖的）那一块填成粉色，旁边写数值 */
export function drawLayoutHandles(ctx: CanvasRenderingContext2D, editor: Editor, active: LayoutHandle | null): void {
  const frame = layoutFrameOf(editor);
  if (!frame) return;
  const m = worldTransform(editor.store, frame.id);
  const screen = (p: Point): Point => {
    const [wx, wy] = applyToPoint(m, p.x, p.y);
    return editor.worldToScreen(wx, wy);
  };
  const color = editor.theme.snap ?? PINK;
  const focus = active ?? hovered.get(editor) ?? null;
  ctx.save();
  for (const handle of layoutHandles(editor)) {
    // 间距：停在任何一个上时所有的间距一起亮（它们是同一个值）
    const on = sameHandle(handle, focus) || (focus?.kind === 'gap' && handle.kind === 'gap');
    if (on) {
      // 区域：画框坐标里的矩形，转到屏幕上画四边形（画框可能转过角度）
      const { x, y, w, h } = handle.region;
      const corners = [
        screen({ x, y }),
        screen({ x: x + w, y }),
        screen({ x: x + w, y: y + h }),
        screen({ x, y: y + h }),
      ];
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = color;
      ctx.beginPath();
      corners.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    // 拖柄：和拖动方向垂直的一小段线
    const k = screenScale(editor, frame.id);
    const half = HANDLE_HALF / k;
    const c = handle.center;
    const a = screen(handle.axis === 'x' ? { x: c.x, y: c.y - half } : { x: c.x - half, y: c.y });
    const b = screen(handle.axis === 'x' ? { x: c.x, y: c.y + half } : { x: c.x + half, y: c.y });
    ctx.strokeStyle = color;
    ctx.lineWidth = on ? 3 : 2;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
  }
  if (focus) {
    const value = focus.kind === 'gap' ? frame.layout.gap : frame.layout.padding[focus.side];
    const p = screen(focus.center);
    drawPill(ctx, String(Math.round(value * 100) / 100), p.x + 14, p.y - 14, color);
  }
  ctx.restore();
}
