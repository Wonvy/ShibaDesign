import { worldTransform, type NodeId, type SceneNode, type TextNode } from '@shiba/core';
import type { Editor } from './editor';

/**
 * 版式的占位框（BaseNode.placeholder，PPT 的"单击此处添加标题"）：只在编辑时的画布上画，不进渲染器，
 * 所以导出、演示、缩略图里都没有。
 * - 文本：文字是空的、没在编辑它时，在文本框里第一行的位置用灰字写提示，按对齐方式摆，超出文本框的宽度截掉；
 * - 图形（图片占位框）：还没放图片时，在中间画一个图片的小图标和提示（双击选一张图片，见选择工具）。
 */

/** 文档里所有占位框的 id：按文档版本缓存，拖动、平移画布时不用每帧把所有节点扫一遍 */
let cache: { store: unknown; version: number; ids: NodeId[] } | null = null;

function placeholderIds(editor: Editor): NodeId[] {
  const { store } = editor;
  if (cache?.store !== store || cache.version !== store.version) {
    const ids: NodeId[] = [];
    for (const node of store.all()) if (node.placeholder) ids.push(node.id);
    cache = { store, version: store.version, ids };
  }
  return cache.ids;
}

/** 这个占位框现在要不要显示提示：文本是空的，图形还没放图片；自己和外面几层都看得见 */
export function showsPlaceholder(editor: Editor, node: SceneNode): boolean {
  if (!node.placeholder || !node.visible) return false;
  if (node.type === 'text') return node.text === '' && editor.getState().textEditing?.nodeId !== node.id;
  return !('fill' in node && node.fill?.type === 'image');
}

/** 图片占位框：双击它时选一张图片（界面层设 imagePlaceholderHandler） */
export function isImagePlaceholder(node: SceneNode | null | undefined): boolean {
  return !!node && !!node.placeholder && node.type !== 'text' && !('fill' in node && node.fill?.type === 'image');
}

export function drawPlaceholders(ctx: CanvasRenderingContext2D, editor: Editor): void {
  const ids = placeholderIds(editor);
  if (ids.length === 0) return;
  const { store, camera } = editor;
  ctx.save();
  ctx.fillStyle = editor.theme.label;
  ctx.strokeStyle = editor.theme.label;
  for (const id of ids) {
    const node = store.get(id);
    if (!node || !showsPlaceholder(editor, node)) continue;
    // 外面几层看不见的不画
    let up = node.parent ? store.get(node.parent) : undefined;
    let hidden = false;
    while (up) {
      if (!up.visible) hidden = true;
      up = up.parent ? store.get(up.parent) : undefined;
    }
    if (hidden) continue;
    const world = worldTransform(store, id);
    const bounds = editor.geometry.localBounds(node);
    ctx.save();
    // 本地坐标 → 屏幕：相机 × 世界变换
    ctx.transform(camera.zoom, 0, 0, camera.zoom, camera.x, camera.y);
    ctx.transform(...world);
    ctx.beginPath();
    ctx.rect(bounds.x, bounds.y, bounds.w, bounds.h);
    ctx.clip();
    if (node.type === 'text') drawTextHint(ctx, node, bounds);
    else drawImageHint(ctx, editor, node, world, bounds);
    ctx.restore();
  }
  ctx.restore();
}

function drawTextHint(
  ctx: CanvasRenderingContext2D,
  node: TextNode,
  bounds: { x: number; y: number; w: number; h: number },
): void {
  const { style } = node;
  const size = style.fontSize;
  // 列表的空段：提示往右让出项目符号的位置
  const indent = node.paragraphs?.[0]?.list ? size * 1.8 : 0;
  ctx.globalAlpha = 0.55;
  ctx.font = `${style.italic ? 'italic ' : ''}${style.fontWeight} ${size}px "${style.fontFamily.latin}", "${style.fontFamily.cjk}", system-ui, sans-serif`;
  ctx.textBaseline = 'middle';
  const y = bounds.y + (size * style.lineHeight) / 2;
  const align = node.align === 'center' ? 'center' : node.align === 'right' ? 'right' : 'left';
  ctx.textAlign = align;
  const x = align === 'center' ? bounds.x + bounds.w / 2 : align === 'right' ? bounds.x + bounds.w : bounds.x + indent;
  ctx.fillText(node.placeholder!, x, y, Math.max(1, bounds.w - indent));
}

function drawImageHint(
  ctx: CanvasRenderingContext2D,
  editor: Editor,
  node: SceneNode,
  world: readonly number[],
  bounds: { x: number; y: number; w: number; h: number },
): void {
  // 字和图标按屏幕像素画：换算到本地坐标里
  const scale = editor.camera.zoom * Math.sqrt(Math.abs(world[0]! * world[3]! - world[1]! * world[2]!) || 1);
  const px = 1 / scale;
  if (bounds.w * scale < 80 || bounds.h * scale < 50) return;
  const cx = bounds.x + bounds.w / 2;
  const cy = bounds.y + bounds.h / 2;
  ctx.globalAlpha = 0.7;
  ctx.lineWidth = 1.5 * px;
  // 图片的小图标：一个圆角框、一座山、一个太阳
  const w = 28 * px;
  const h = 22 * px;
  const top = cy - h - 6 * px;
  ctx.beginPath();
  ctx.roundRect(cx - w / 2, top, w, h, 3 * px);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(cx - w / 2 + 3 * px, top + h - 4 * px);
  ctx.lineTo(cx - 3 * px, top + h / 2);
  ctx.lineTo(cx + 3 * px, top + h - 7 * px);
  ctx.lineTo(cx + 6 * px, top + h - 10 * px);
  ctx.lineTo(cx + w / 2 - 3 * px, top + h - 4 * px);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx + 6 * px, top + 7 * px, 2.5 * px, 0, Math.PI * 2);
  ctx.fill();
  ctx.font = `${12 * px}px system-ui, -apple-system, "PingFang SC", sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText(node.placeholder!, cx, cy + 4 * px, bounds.w - 12 * px);
}
