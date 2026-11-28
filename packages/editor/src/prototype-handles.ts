import { artboardOf, artboards, rectContainsPoint, type ArtboardNode, type Point, type SceneNode } from '@shiba/core';
import type { Editor } from './editor';

/**
 * 原型的拖线连接（Figma 的做法）：画布视图里选中一个对象时，它右边外面有一个小圆点。按住它拖到另一页幻灯片上松手，
 * 这个对象点击时就跳到那一页（保留原来的过渡效果）；拖到空白处松手，去掉点击交互。属性面板"原型"分区里的下拉做的是同一件事。
 */

/** 圆点离选区右边多远、多大、点中的范围，屏幕像素 */
const OFFSET = 18;
const RADIUS = 5;
const HIT = 8;

/** 现在显示不显示连线的圆点；显示的话返回对象和圆点在屏幕上的位置 */
export function linkHandle(editor: Editor): { node: SceneNode; at: Point } | null {
  if (editor.viewMode !== 'canvas' || editor.getState().tool !== 'select' || editor.fillEditing) return null;
  const nodes = editor.selectedNodes();
  if (nodes.length !== 1) return null;
  const node = nodes[0]!;
  if (node.type === 'artboard' || node.type === 'page' || node.locked) return null;
  // 得有别的幻灯片可以连
  const own = artboardOf(editor.store, node.id)?.id;
  if (!artboards(editor.store).some((b) => b.deck && b.id !== own)) return null;
  const box = editor.geometry.worldBounds(node);
  const p = editor.worldToScreen(box.x + box.w, box.y + box.h / 2);
  return { node, at: { x: p.x + OFFSET, y: p.y } };
}

/** 屏幕上的这一点是不是落在连线的圆点上；是的话返回对象 */
export function hitLinkHandle(editor: Editor, x: number, y: number): SceneNode | null {
  const handle = linkHandle(editor);
  return handle && Math.hypot(x - handle.at.x, y - handle.at.y) <= HIT ? handle.node : null;
}

/** 拖到这里松手会连到哪一页：鼠标下面的幻灯片（不是对象自己所在的那一页），从上往下找 */
export function linkTargetAt(editor: Editor, world: Point, node: SceneNode): ArtboardNode | null {
  const own = artboardOf(editor.store, node.id)?.id;
  const boards = artboards(editor.store);
  for (let i = boards.length - 1; i >= 0; i--) {
    const board = boards[i]!;
    if (!board.deck || !board.visible || board.id === own) continue;
    if (rectContainsPoint(editor.geometry.worldBounds(board), world.x, world.y)) return board;
  }
  return null;
}

/** 画圆点：白底主题色描边，中间一个小加号 */
export function drawLinkHandle(ctx: CanvasRenderingContext2D, editor: Editor): void {
  const handle = linkHandle(editor);
  if (!handle) return;
  const { x, y } = handle.at;
  ctx.save();
  ctx.fillStyle = editor.theme.handleFill;
  ctx.strokeStyle = editor.theme.accent;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(x, y, RADIUS, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x - 2.5, y);
  ctx.lineTo(x + 2.5, y);
  ctx.moveTo(x, y - 2.5);
  ctx.lineTo(x, y + 2.5);
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
}

/** 拖动中：从圆点到鼠标画一条弯曲的线；鼠标下面有能连的页时把那一页描出来 */
export function drawLinkDrag(
  ctx: CanvasRenderingContext2D,
  editor: Editor,
  from: Point,
  to: Point,
  target: ArtboardNode | null,
): void {
  ctx.save();
  ctx.strokeStyle = editor.theme.accent;
  ctx.fillStyle = editor.theme.accent;
  ctx.lineWidth = 2;
  if (target) {
    const box = editor.geometry.worldBounds(target);
    const a = editor.worldToScreen(box.x, box.y);
    const b = editor.worldToScreen(box.x + box.w, box.y + box.h);
    ctx.strokeRect(a.x, a.y, b.x - a.x, b.y - a.y);
  }
  const bend = Math.max(30, Math.abs(to.x - from.x) / 2);
  ctx.beginPath();
  ctx.moveTo(from.x, from.y);
  ctx.bezierCurveTo(from.x + bend, from.y, to.x - bend, to.y, to.x, to.y);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(to.x, to.y, 3, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}
