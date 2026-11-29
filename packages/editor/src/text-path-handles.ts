import {
  applyToPoint,
  invert,
  isInstanceCopy,
  worldTransform,
  type Matrix,
  type Point,
  type TextNode,
  type TextPath,
} from '@shiba/core';
import { TextPathPlacer } from '@shiba/renderer';
import type { Editor } from './editor';

/**
 * 沿路径排列的文字在画布上的起点控件（Illustrator 的做法）：第一个字的起点处一根垂直于路径、朝字的上方的短线，
 * 头上一个小圆。拖它沿着路径挪起点；拖到路径的另一边把字翻过去（从终点往起点读、站到另一边）。
 * 选中一段沿路径排列的文字、用选择工具时才有；一次拖动是一步撤销
 */

export interface TextPathHandle {
  node: TextNode;
  world: Matrix;
  /** 起点和控件头上的小圆（屏幕坐标） */
  base: Point;
  tip: Point;
}

/** 控件的长度，屏幕像素 */
const LENGTH = 22;
const HIT = 6;
/** 拖到路径另一边超过这么多屏幕像素才翻过去，免得沿着路径拖的时候手一抖就翻 */
const FLIP_DISTANCE = 10;

export function textPathHandle(editor: Editor): TextPathHandle | null {
  const state = editor.getState();
  // 看着时间轴上的某个时刻时不显示（同圆角控件）
  if (state.tool !== 'select' || state.fillEditing || state.textEditing || state.animationTime) return null;
  const nodes = editor.selectedNodes();
  const node = nodes.length === 1 ? nodes[0] : undefined;
  if (node?.type !== 'text' || !node.onPath || node.locked || isInstanceCopy(node)) return null;
  const placer = new TextPathPlacer(editor.ck, node.onPath);
  const start = placer.start();
  placer.dispose();
  if (!start) return null;
  const world = worldTransform(editor.store, node.id);
  const toScreen = (x: number, y: number): Point => {
    const [wx, wy] = applyToPoint(world, x, y);
    return editor.worldToScreen(wx, wy);
  };
  const base = toScreen(start.x, start.y);
  // 朝字的上方：屏幕上量出方向，长度按屏幕像素固定
  const ahead = toScreen(start.x + start.upX, start.y + start.upY);
  const dx = ahead.x - base.x;
  const dy = ahead.y - base.y;
  const len = Math.hypot(dx, dy) || 1;
  return { node, world, base, tip: { x: base.x + (dx / len) * LENGTH, y: base.y + (dy / len) * LENGTH } };
}

/** 点在控件上（短线附近或头上的小圆里） */
export function hitTextPathHandle(editor: Editor, x: number, y: number): TextPathHandle | null {
  const handle = textPathHandle(editor);
  if (!handle) return null;
  const { base, tip } = handle;
  const vx = tip.x - base.x;
  const vy = tip.y - base.y;
  const t = Math.max(0, Math.min(1, ((x - base.x) * vx + (y - base.y) * vy) / (vx * vx + vy * vy || 1)));
  const d = Math.hypot(x - (base.x + vx * t), y - (base.y + vy * t));
  return d <= HIT ? handle : null;
}

/**
 * 拖起点控件：鼠标（世界坐标）落到路径上最近的点，起点挪到那里；鼠标在路径的另一边（离路径超过一点）时翻过去。
 * 返回新的 onPath（不用改时 null）
 * @param original 按下时的 onPath，翻不翻按它来判断
 */
export function textPathFromDrag(
  editor: Editor,
  handle: TextPathHandle,
  original: TextPath,
  point: Point,
): TextPath | null {
  const inverse = invert(handle.world);
  if (!inverse) return null;
  const [lx, ly] = applyToPoint(inverse, point.x, point.y);
  const placer = new TextPathPlacer(editor.ck, { ...original, flip: false });
  const near = placer.nearest(lx, ly);
  const { length, closed } = placer;
  placer.dispose();
  if (!near || length <= 0) return null;
  // 字站在哪一边：没翻过时在法线的反方向（side < 0），翻过时在法线那边
  const scale = Math.sqrt(Math.abs(handle.world[0] * handle.world[3] - handle.world[1] * handle.world[2]));
  const threshold = FLIP_DISTANCE / Math.max(1e-6, scale * editor.camera.zoom);
  const wasFlipped = original.flip === true;
  const across = wasFlipped ? near.side < -threshold : near.side > threshold;
  const flip = across ? !wasFlipped : wasFlipped;
  // 起点按读的方向量：翻过时从终点往前量
  let offset = flip ? length - near.distance : near.distance;
  if (closed) offset = ((offset % length) + length) % length;
  offset = Math.round(offset * 100) / 100;
  const out: TextPath = { subpaths: original.subpaths };
  if (offset !== 0) out.offset = offset;
  if (flip) out.flip = true;
  return out;
}

/**
 * 把字翻到路径的另一边，第一行的正中还在路径上原来的位置（按路径本来的方向量：中点在 c 处，翻过来以后
 * 从终点量是 length − c）。闭合的路径换算到一圈以内
 */
export function flippedTextPath(editor: Editor, node: TextNode): TextPath | null {
  if (!node.onPath) return null;
  const placer = new TextPathPlacer(editor.ck, node.onPath);
  const { length, closed } = placer;
  placer.dispose();
  if (length <= 0) return null;
  const width = editor.textLayouts.get({ ...node, onPath: undefined }).lines[0]?.width ?? 0;
  const flip = node.onPath.flip !== true;
  // 中点在读的方向上离起点多远 → 按路径本来的方向 → 翻过来以后按读的方向
  const center = (node.onPath.offset ?? 0) + width / 2;
  const along = flip ? center : length - center;
  let offset = (flip ? length - along : along) - width / 2;
  if (closed) offset = ((offset % length) + length) % length;
  offset = Math.round(offset * 100) / 100;
  const out: TextPath = { subpaths: node.onPath.subpaths };
  if (offset !== 0) out.offset = offset;
  if (flip) out.flip = true;
  return out;
}

/** 画控件：起点到小圆一根线，白底上叠强调色，深浅背景上都看得清 */
export function drawTextPathHandle(ctx: CanvasRenderingContext2D, editor: Editor): void {
  const handle = textPathHandle(editor);
  if (!handle) return;
  const { base, tip } = handle;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(base.x, base.y);
  ctx.lineTo(tip.x, tip.y);
  ctx.lineWidth = 3.5;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
  ctx.stroke();
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = editor.theme.accent;
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(tip.x, tip.y, 4, 0, Math.PI * 2);
  ctx.fillStyle = editor.theme.handleFill;
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}
