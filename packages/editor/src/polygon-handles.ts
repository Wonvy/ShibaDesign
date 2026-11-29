import {
  MAX_SIDES,
  MIN_SIDES,
  applyToPoint,
  invert,
  isInstanceCopy,
  polygonPoints,
  worldTransform,
  type Matrix,
  type Point,
  type PolygonNode,
} from '@shiba/core';
import type { Editor } from './editor';

/**
 * 多边形、星形在画布上的两个控件（Illustrator 的做法）：
 * - 边数：顶上那个顶点上方的一个小方块，写着边数（角数），左右拖改边数，每 16 屏幕像素一条；
 * - 内径（只有星形）：第一个内顶点上的小菱形，拖到离中心多远，内径就是多少（按外框的内切椭圆换算）。
 * 选中一个多边形或星形、它在屏幕上够大时才有；用选择工具拖，一次拖动是一步撤销
 */

export type PolygonHandleKind = 'sides' | 'inner';

export interface PolygonHandle {
  kind: PolygonHandleKind;
  node: PolygonNode;
  world: Matrix;
  /** 屏幕坐标 */
  at: Point;
}

/** 屏幕上的短边小于这个就不出控件，免得挡住形状 */
const MIN_SCREEN_SIZE = 40;
/** 边数控件在顶点上方多远，屏幕像素 */
const SIDES_OFFSET = 18;
const HIT = 7;
/** 左右拖多少屏幕像素改一条边 */
export const SIDES_STEP = 16;

/** 选中的那个多边形、星形的控件；不止选了一个、锁着、实例里的、太小时没有 */
export function polygonHandles(editor: Editor): PolygonHandle[] {
  // 看着时间轴上的某个时刻时不显示（同圆角控件）
  if (editor.getState().tool !== 'select' || editor.fillEditing || editor.animationTime) return [];
  const nodes = editor.selectedNodes();
  const node = nodes.length === 1 ? nodes[0] : undefined;
  if (node?.type !== 'polygon' || node.locked || isInstanceCopy(node)) return [];
  const world = worldTransform(editor.store, node.id);
  const scale = Math.sqrt(Math.abs(world[0] * world[3] - world[1] * world[2])) * editor.camera.zoom;
  const [w, h] = node.size;
  if (Math.min(w, h) * scale < MIN_SCREEN_SIZE) return [];
  const points = polygonPoints(w, h, node.sides, node.innerRatio);
  const toScreen = (p: Point): Point => {
    const [x, y] = applyToPoint(world, p.x, p.y);
    return editor.worldToScreen(x, y);
  };
  const top = toScreen(points[0]!);
  const center = toScreen({ x: w / 2, y: h / 2 });
  // 顶点上方：沿"中心 → 顶点"的方向再往外一点（转过角度的也朝外）
  const dx = top.x - center.x;
  const dy = top.y - center.y;
  const len = Math.hypot(dx, dy) || 1;
  const out: PolygonHandle[] = [
    { kind: 'sides', node, world, at: { x: top.x + (dx / len) * SIDES_OFFSET, y: top.y + (dy / len) * SIDES_OFFSET } },
  ];
  if (node.innerRatio !== undefined) out.push({ kind: 'inner', node, world, at: toScreen(points[1]!) });
  return out;
}

export function hitPolygonHandle(editor: Editor, x: number, y: number): PolygonHandle | null {
  for (const handle of polygonHandles(editor)) {
    if (Math.abs(handle.at.x - x) <= HIT && Math.abs(handle.at.y - y) <= HIT) return handle;
  }
  return null;
}

/** 拖边数控件：按下时的边数加上左右挪了几格 */
export function sidesFromDrag(start: number, dx: number): number {
  return Math.max(MIN_SIDES, Math.min(MAX_SIDES, start + Math.round(dx / SIDES_STEP)));
}

/** 拖内径控件：鼠标（世界坐标）到中心的距离按外框的内切椭圆换算成内径，夹在 0.05 到 1 */
export function innerRatioAt(node: PolygonNode, world: Matrix, point: Point): number | null {
  const inverse = invert(world);
  if (!inverse) return null;
  const [lx, ly] = applyToPoint(inverse, point.x, point.y);
  const [w, h] = node.size;
  if (w <= 0 || h <= 0) return null;
  const r = Math.hypot((lx - w / 2) / (w / 2), (ly - h / 2) / (h / 2));
  return Math.round(Math.max(0.05, Math.min(1, r)) * 1000) / 1000;
}

/** 画控件：边数是写着数字的小方块，内径是小菱形 */
export function drawPolygonHandles(ctx: CanvasRenderingContext2D, editor: Editor): void {
  const handles = polygonHandles(editor);
  if (handles.length === 0) return;
  ctx.save();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = editor.theme.accent;
  ctx.fillStyle = editor.theme.handleFill;
  for (const handle of handles) {
    const { x, y } = handle.at;
    ctx.beginPath();
    if (handle.kind === 'inner') {
      ctx.moveTo(x, y - 5);
      ctx.lineTo(x + 5, y);
      ctx.lineTo(x, y + 5);
      ctx.lineTo(x - 5, y);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      continue;
    }
    ctx.roundRect(x - 8, y - 7, 16, 14, 3);
    ctx.fill();
    ctx.stroke();
    ctx.save();
    ctx.fillStyle = editor.theme.accent;
    ctx.font = '600 10px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(handle.node.sides), x, y + 0.5);
    ctx.restore();
  }
  ctx.restore();
}
