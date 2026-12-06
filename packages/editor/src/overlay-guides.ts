import {
  DEFAULT_CONSTRAINTS,
  applyToPoint,
  constraintGuides,
  containerStripeBands,
  squareGridLines,
  toCssColor,
  transformRect,
  worldTransform,
  type Rect,
} from '@shiba/core';
import { drawLinkHandle } from './prototype-handles';
import type { Editor } from './editor';
import { RULER_SIZE, rulerStep } from './guides';
import { rulerUnitSize } from './types';
import { measureBetween, type SpacingMark } from './snap';

/**
 * 覆盖层上和对齐有关的东西：像素格、辅助线、智能参考线和等间距标记、按住 Alt 测距、标尺。
 * 全部画在屏幕坐标里（CSS 像素）
 */

const LABEL_FONT = '11px system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
const SNAP_COLOR = '#e8338a';
const GUIDE_COLOR = '#0ea5e9';
/** 放大到这个倍数以上画像素格 */
const PIXEL_GRID_ZOOM = 8;

/** 数字的写法：整数不带小数，别的保留一位 */
export function formatNumber(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** 一个带底色的小标签，中心在 (x, y) */
export function drawPill(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, fill: string): void {
  ctx.save();
  ctx.font = LABEL_FONT;
  const width = ctx.measureText(text).width + 8;
  const height = 16;
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.roundRect(Math.round(x - width / 2), Math.round(y - height / 2), width, height, 3);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, Math.round(x), Math.round(y) + 0.5);
  ctx.restore();
}

export function drawPixelGrid(ctx: CanvasRenderingContext2D, editor: Editor): void {
  const zoom = editor.camera.zoom;
  if (!editor.view.pixelGrid || zoom < PIXEL_GRID_ZOOM) return;
  const { width, height } = editor.viewport;
  const topLeft = editor.screenToWorld(0, 0);
  const bottomRight = editor.screenToWorld(width, height);
  ctx.save();
  ctx.strokeStyle = 'rgba(128, 128, 128, 0.22)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = Math.floor(topLeft.x); x <= bottomRight.x; x++) {
    const sx = Math.round(editor.worldToScreen(x, 0).x) + 0.5;
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, height);
  }
  for (let y = Math.floor(topLeft.y); y <= bottomRight.y; y++) {
    const sy = Math.round(editor.worldToScreen(0, y).y) + 0.5;
    ctx.moveTo(0, sy);
    ctx.lineTo(width, sy);
  }
  ctx.stroke();
  ctx.restore();
}

/**
 * 画框和画板上的版面网格：列和行画成半透明的色带，方格画成细线，都裁在容器里面。
 * 容器转过角度时网格跟着转（直接把容器的变换叠到画布上画）
 */
export function drawLayoutGrids(ctx: CanvasRenderingContext2D, editor: Editor): void {
  if (!editor.view.layoutGrids) return;
  const { zoom, x: camX, y: camY } = editor.camera;
  for (const { node, world, grids } of editor.layoutGridContainers()) {
    const [w, h] = node.size;
    ctx.save();
    // 本地坐标 → 屏幕坐标：相机乘上容器的世界变换
    ctx.transform(
      zoom * world[0],
      zoom * world[1],
      zoom * world[2],
      zoom * world[3],
      zoom * world[4] + camX,
      zoom * world[5] + camY,
    );
    const scale = Math.hypot(zoom * world[0], zoom * world[1]) || 1;
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.clip();
    for (const grid of grids) {
      const { r, g, b, a } = grid.color;
      const rgb = `${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}`;
      if (grid.type === 'grid') {
        // 方格太密时（屏幕上不到 4 像素）不画
        if (grid.size * scale < 4) continue;
        // 细线比色带淡得看不清，透明度放大一些
        ctx.strokeStyle = `rgba(${rgb}, ${Math.min(1, a * 3)})`;
        ctx.lineWidth = 1 / scale;
        ctx.beginPath();
        for (const x of squareGridLines(grid.size, w)) {
          ctx.moveTo(x, 0);
          ctx.lineTo(x, h);
        }
        for (const y of squareGridLines(grid.size, h)) {
          ctx.moveTo(0, y);
          ctx.lineTo(w, y);
        }
        ctx.stroke();
        continue;
      }
      ctx.fillStyle = `rgba(${rgb}, ${a})`;
      const columns = grid.type === 'columns';
      // 自动布局的画框：网格铺在内边距里面
      const padding = node.type === 'frame' && node.layout ? node.layout.padding : undefined;
      for (const band of containerStripeBands(grid, node.size, padding)) {
        if (columns) ctx.fillRect(band.start, 0, band.size, h);
        else ctx.fillRect(0, band.start, w, band.size);
      }
    }
    ctx.restore();
  }
}

/**
 * 原型的连线：选中的对象（不管哪种触发方式）跳到另一页、弹出一个画板，而那一页（画板）在画布上看得见时，
 * 从对象右边画一条弯曲的箭头连到那一页的左边
 */
export function drawPrototypeLinks(ctx: CanvasRenderingContext2D, editor: Editor): void {
  if (editor.viewMode !== 'canvas') return;
  drawLinkHandle(ctx, editor);
  const pairs = editor
    .selectedNodes()
    .flatMap((node) =>
      (node.interactions ?? []).flatMap((interaction) =>
        interaction.action.type === 'navigate' || interaction.action.type === 'overlay'
          ? [{ node, target: interaction.action.target }]
          : [],
      ),
    );
  for (const { node, target: targetId } of pairs) {
    const target = editor.store.get(targetId);
    if (!target || !target.visible) continue;
    const from = editor.geometry.worldBounds(node);
    const to = editor.geometry.worldBounds(target);
    const a = editor.worldToScreen(from.x + from.w, from.y + from.h / 2);
    const b = editor.worldToScreen(to.x, to.y + Math.min(to.h / 2, 60 * (1 / editor.camera.zoom)));
    const bend = Math.max(40, Math.abs(b.x - a.x) / 2);
    ctx.save();
    ctx.strokeStyle = editor.theme.accent;
    ctx.fillStyle = editor.theme.accent;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(a.x, a.y, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.bezierCurveTo(a.x + bend, a.y, b.x - bend, b.y, b.x - 6, b.y);
    ctx.stroke();
    // 箭头
    ctx.beginPath();
    ctx.moveTo(b.x, b.y);
    ctx.lineTo(b.x - 9, b.y - 5);
    ctx.lineTo(b.x - 9, b.y + 5);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
}

export function drawGuides(ctx: CanvasRenderingContext2D, editor: Editor): void {
  if (!editor.view.guides) return;
  const color = editor.theme.guide ?? GUIDE_COLOR;
  const { width, height } = editor.viewport;
  const selected = editor.guides.selection;
  const line = (axis: 'x' | 'y', value: number, range: Rect | null, highlight: boolean): void => {
    ctx.strokeStyle = highlight ? (editor.theme.snap ?? SNAP_COLOR) : color;
    ctx.beginPath();
    if (axis === 'x') {
      const x = Math.round(editor.worldToScreen(value, 0).x) + 0.5;
      const from = range ? editor.worldToScreen(0, range.y).y : 0;
      const to = range ? editor.worldToScreen(0, range.y + range.h).y : height;
      ctx.moveTo(x, from);
      ctx.lineTo(x, to);
    } else {
      const y = Math.round(editor.worldToScreen(0, value).y) + 0.5;
      const from = range ? editor.worldToScreen(range.x, 0).x : 0;
      const to = range ? editor.worldToScreen(range.x + range.w, 0).x : width;
      ctx.moveTo(from, y);
      ctx.lineTo(to, y);
    }
    ctx.stroke();
  };
  ctx.save();
  ctx.lineWidth = 1;
  for (const guide of editor.worldGuides()) {
    const isSelected = selected?.id === guide.id && selected.container === guide.container;
    line(guide.axis, guide.value, guide.range, isSelected);
  }
  const pending = editor.guides.pending;
  if (pending) line(pending.axis, pending.value, null, false);
  ctx.restore();
}

/** 一段距离：两头带短横的线，中间一个数字 */
function drawSpan(ctx: CanvasRenderingContext2D, editor: Editor, mark: SpacingMark, color: string): void {
  const a = mark.axis === 'x' ? editor.worldToScreen(mark.start, mark.at) : editor.worldToScreen(mark.at, mark.start);
  const b = mark.axis === 'x' ? editor.worldToScreen(mark.end, mark.at) : editor.worldToScreen(mark.at, mark.end);
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  ctx.lineTo(b.x, b.y);
  const tick = 4;
  if (mark.axis === 'x') {
    ctx.moveTo(a.x, a.y - tick);
    ctx.lineTo(a.x, a.y + tick);
    ctx.moveTo(b.x, b.y - tick);
    ctx.lineTo(b.x, b.y + tick);
  } else {
    ctx.moveTo(a.x - tick, a.y);
    ctx.lineTo(a.x + tick, a.y);
    ctx.moveTo(b.x - tick, b.y);
    ctx.lineTo(b.x + tick, b.y);
  }
  ctx.stroke();
  ctx.restore();
  drawPill(ctx, formatNumber(Math.abs(mark.end - mark.start)), (a.x + b.x) / 2, (a.y + b.y) / 2, color);
}

/** 拖动时的智能参考线（两头画小叉）和等间距标记 */
/** 一次最多给几个选中的对象画约束线，再多就乱了 */
const MAX_CONSTRAINT_NODES = 20;

/**
 * 选中对象的约束线（线怎么画见 core 的 constraintGuides）：从对象连到它靠着的容器边，一眼看出容器改大小时它怎么跟着变。
 * 只画直接放在画框里的对象，和放在画板里、自己设过约束的对象（画板里的东西大多是默认的靠左靠上，全画出来太乱）；
 * 自动布局管着位置的不画。拖动中、编辑文字时、在画布上调整填充时不画
 */
export function drawConstraints(ctx: CanvasRenderingContext2D, editor: Editor): void {
  const state = editor.getState();
  if (state.tool !== 'select' || state.textEditing || editor.fillEditing || editor.pointerDown) return;
  const nodes = editor.selectedNodes();
  if (nodes.length === 0 || nodes.length > MAX_CONSTRAINT_NODES) return;
  const { store } = editor;
  ctx.save();
  ctx.strokeStyle = editor.theme.accent;
  ctx.lineWidth = 1;
  for (const node of nodes) {
    const parent = node.parent ? store.get(node.parent) : undefined;
    if (!parent || node.type === 'artboard') continue;
    if (parent.type === 'artboard' ? !node.constraints : parent.type !== 'frame') continue;
    if (parent.type === 'frame' && parent.layout && !node.layoutIgnore) continue;
    const box = transformRect(node.transform, editor.geometry.localBounds(node));
    const world = worldTransform(store, parent.id);
    const screen = (p: { x: number; y: number }) => {
      const [x, y] = applyToPoint(world, p.x, p.y);
      return editor.worldToScreen(x, y);
    };
    for (const guide of constraintGuides(box, parent.size, node.constraints ?? DEFAULT_CONSTRAINTS)) {
      const a = screen(guide.from);
      const b = screen(guide.to);
      ctx.setLineDash(guide.style === 'dashed' ? [4, 3] : guide.style === 'dotted' ? [1, 3] : []);
      ctx.lineWidth = guide.style === 'tick' ? 1.5 : 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(a.x) + 0.5, Math.round(a.y) + 0.5);
      ctx.lineTo(Math.round(b.x) + 0.5, Math.round(b.y) + 0.5);
      ctx.stroke();
    }
  }
  ctx.restore();
}

export function drawSnapFeedback(ctx: CanvasRenderingContext2D, editor: Editor): void {
  const feedback = editor.snapFeedback;
  if (!feedback) return;
  const color = editor.theme.snap ?? SNAP_COLOR;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  for (const line of feedback.lines) {
    const a = line.axis === 'x' ? editor.worldToScreen(line.at, line.from) : editor.worldToScreen(line.from, line.at);
    const b = line.axis === 'x' ? editor.worldToScreen(line.at, line.to) : editor.worldToScreen(line.to, line.at);
    const ax = Math.round(a.x) + 0.5;
    const ay = Math.round(a.y) + 0.5;
    const bx = Math.round(b.x) + 0.5;
    const by = Math.round(b.y) + 0.5;
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(bx, by);
    const cross = 3;
    for (const [x, y] of [
      [ax, ay],
      [bx, by],
    ] as const) {
      ctx.moveTo(x - cross, y - cross);
      ctx.lineTo(x + cross, y + cross);
      ctx.moveTo(x + cross, y - cross);
      ctx.lineTo(x - cross, y + cross);
    }
    ctx.stroke();
  }
  // 点吸附对上的点：画一个空心的小方块
  for (const p of feedback.points ?? []) {
    const at = editor.worldToScreen(p.x, p.y);
    const r = 4;
    ctx.strokeRect(Math.round(at.x - r) + 0.5, Math.round(at.y - r) + 0.5, r * 2, r * 2);
  }
  ctx.restore();
  for (const mark of feedback.spacing) drawSpan(ctx, editor, mark, color);
}

/**
 * 按住 Alt 测距：选中的对象到鼠标下的对象（没有时到所在的画板）上下左右的距离，目标用虚线框出来
 */
export function drawMeasure(ctx: CanvasRenderingContext2D, editor: Editor): void {
  if (!editor.measuring) return;
  const from = editor.selectionBounds();
  if (!from) return;
  const hover = editor.hover ? editor.store.get(editor.hover) : undefined;
  let target: Rect | null = null;
  if (hover && !editor.selection.includes(hover.id)) target = editor.geometry.worldBounds(hover);
  else {
    const first = editor.selectedNodes()[0];
    let board = first?.parent ? editor.store.get(first.parent) : undefined;
    while (board && board.type !== 'artboard') board = board.parent ? editor.store.get(board.parent) : undefined;
    if (board) target = editor.geometry.worldBounds(board);
  }
  if (!target) return;
  const color = editor.theme.snap ?? SNAP_COLOR;
  const a = editor.worldToScreen(target.x, target.y);
  const b = editor.worldToScreen(target.x + target.w, target.y + target.h);
  ctx.save();
  ctx.strokeStyle = color;
  ctx.setLineDash([4, 3]);
  ctx.lineWidth = 1;
  ctx.strokeRect(Math.round(a.x) + 0.5, Math.round(a.y) + 0.5, Math.round(b.x - a.x), Math.round(b.y - a.y));
  ctx.restore();
  for (const mark of measureBetween(from, target)) drawSpan(ctx, editor, mark, color);
}

/** 上边和左边的标尺：刻度、数字，选中对象的范围用浅色标出来 */
export function drawRulers(ctx: CanvasRenderingContext2D, editor: Editor): void {
  if (!editor.view.rulers) return;
  const { width, height } = editor.viewport;
  const zoom = editor.camera.zoom;
  const fill = editor.theme.rulerFill ?? toCssColor(editor.theme.background);
  const lineColor = editor.theme.rulerLine ?? editor.theme.label;
  const text = editor.theme.label;
  const origin = editor.guides.origin();
  // 刻度按标尺的单位排：一个单位 unit 个文档单位，间隔按"屏幕上一个单位多少像素"挑
  const unit = rulerUnitSize(editor.view.rulerUnit);
  const step = rulerStep(zoom * unit);
  const major = step.major * unit;
  const minor = step.minor * unit;
  const selection = editor.selectionBounds();

  ctx.save();
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, width, RULER_SIZE);
  ctx.fillRect(0, 0, RULER_SIZE, height);

  // 选中对象的范围
  if (selection) {
    ctx.fillStyle = editor.theme.accent;
    ctx.globalAlpha = 0.18;
    const a = editor.worldToScreen(selection.x, selection.y);
    const b = editor.worldToScreen(selection.x + selection.w, selection.y + selection.h);
    ctx.fillRect(Math.max(RULER_SIZE, a.x), 0, b.x - Math.max(RULER_SIZE, a.x), RULER_SIZE);
    ctx.fillRect(0, Math.max(RULER_SIZE, a.y), RULER_SIZE, b.y - Math.max(RULER_SIZE, a.y));
    ctx.globalAlpha = 1;
  }

  ctx.strokeStyle = lineColor;
  ctx.fillStyle = text;
  ctx.font = LABEL_FONT;
  ctx.lineWidth = 1;
  ctx.beginPath();
  // 上边：x 方向
  const left = editor.screenToWorld(RULER_SIZE, 0).x - origin.x;
  const right = editor.screenToWorld(width, 0).x - origin.x;
  for (let v = Math.floor(left / minor) * minor; v <= right; v += minor) {
    const x = Math.round(editor.worldToScreen(v + origin.x, 0).x) + 0.5;
    if (x < RULER_SIZE) continue;
    const isMajor = Math.abs(v / major - Math.round(v / major)) < 1e-6;
    ctx.moveTo(x, isMajor ? 0 : RULER_SIZE - 5);
    ctx.lineTo(x, RULER_SIZE);
    if (isMajor) ctx.fillText(formatNumber(v / unit), x + 3, 10);
  }
  // 左边：y 方向，数字竖着写
  const top = editor.screenToWorld(0, RULER_SIZE).y - origin.y;
  const bottom = editor.screenToWorld(0, height).y - origin.y;
  for (let v = Math.floor(top / minor) * minor; v <= bottom; v += minor) {
    const y = Math.round(editor.worldToScreen(0, v + origin.y).y) + 0.5;
    if (y < RULER_SIZE) continue;
    const isMajor = Math.abs(v / major - Math.round(v / major)) < 1e-6;
    ctx.moveTo(isMajor ? 0 : RULER_SIZE - 5, y);
    ctx.lineTo(RULER_SIZE, y);
    if (isMajor) {
      ctx.save();
      ctx.translate(10, y + 3);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(formatNumber(v / unit), 0, 0);
      ctx.restore();
    }
  }
  // 标尺和画布之间的分隔线
  ctx.moveTo(RULER_SIZE, RULER_SIZE + 0.5);
  ctx.lineTo(width, RULER_SIZE + 0.5);
  ctx.moveTo(RULER_SIZE + 0.5, RULER_SIZE);
  ctx.lineTo(RULER_SIZE + 0.5, height);
  ctx.stroke();
  // 左上角的空白
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, RULER_SIZE, RULER_SIZE);
  ctx.restore();
}

/** 按当前标尺单位格式化坐标数值（文档单位不写后缀，毫米/厘米/英寸带单位） */
function formatCoord(editor: Editor, value: number): string {
  const unit = editor.view.rulerUnit;
  const scaled = value / rulerUnitSize(unit);
  const text = formatNumber(scaled);
  return unit === 'document' ? text : `${text} ${unit}`;
}

/** 预览主色：常规对齐用参考线洋红，Shift 整体偏移用紫色，Ctrl 延伸用蓝色，调整/九宫格用琥珀橙 */
function previewColor(editor: Editor, tone: 'align' | 'shift' | 'stretch' | 'adjust'): string {
  switch (tone) {
    case 'shift':
      return '#a855f7';
    case 'stretch':
      return '#3b82f6';
    case 'adjust':
      return '#f59e0b';
    default:
      return editor.theme.snap ?? SNAP_COLOR;
  }
}

/** 在 (x, y) 处沿方向 (ux, uy) 画一个小箭头 */
function drawArrowHead(ctx: CanvasRenderingContext2D, x: number, y: number, ux: number, uy: number, size = 6): void {
  const px = -uy;
  const py = ux;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x - ux * size + px * (size * 0.55), y - uy * size + py * (size * 0.55));
  ctx.lineTo(x - ux * size - px * (size * 0.55), y - uy * size - py * (size * 0.55));
  ctx.closePath();
  ctx.fill();
}

/**
 * 画布上的对齐与九宫格坐标可视化预览：
 * 悬停对齐/分布/调整按钮或九宫格时，画出目标坐标线、坐标值胶囊、参照框、目标虚线预览框和参考点标记。
 */
export function drawAlignPreview(ctx: CanvasRenderingContext2D, editor: Editor): void {
  const preview = editor.alignPreview;
  if (!preview) return;
  const { width, height } = editor.viewport;
  const color = previewColor(editor, preview.tone);
  const rulerOffset = editor.view.rulers ? RULER_SIZE : 0;

  ctx.save();

  // 1. 参照对象或容器的淡色高亮框
  if (preview.referenceBox) {
    const r = preview.referenceBox;
    const tl = editor.worldToScreen(r.x, r.y);
    const br = editor.worldToScreen(r.x + r.w, r.y + r.h);
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.globalAlpha = 0.06;
    ctx.fillRect(tl.x, tl.y, br.x - tl.x, br.y - tl.y);
    ctx.globalAlpha = 0.55;
    ctx.lineWidth = 1.5;
    ctx.strokeRect(Math.round(tl.x) + 0.5, Math.round(tl.y) + 0.5, Math.round(br.x - tl.x), Math.round(br.y - tl.y));
    ctx.globalAlpha = 1;
  }

  // 2. 对象操作后的目标预览虚线框
  if (preview.ghostBoxes.length > 0) {
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 1.25;
    for (const box of preview.ghostBoxes) {
      const tl = editor.worldToScreen(box.x, box.y);
      const br = editor.worldToScreen(box.x + box.w, box.y + box.h);
      const w = br.x - tl.x;
      const h = br.y - tl.y;
      ctx.save();
      ctx.globalAlpha = 0.1;
      ctx.fillRect(tl.x, tl.y, w, h);
      ctx.globalAlpha = 0.85;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(Math.round(tl.x) + 0.5, Math.round(tl.y) + 0.5, Math.round(w), Math.round(h));
      ctx.restore();
    }
  }

  // 3. 对齐坐标参考线与坐标值胶囊
  const sel = editor.selectionBounds();
  for (const line of preview.lines) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([5, 3]);
    ctx.beginPath();
    if (line.axis === 'x') {
      const x = Math.round(editor.worldToScreen(line.value, 0).x) + 0.5;
      const y1 = line.from !== undefined ? editor.worldToScreen(0, line.from).y : rulerOffset;
      const y2 = line.to !== undefined ? editor.worldToScreen(0, line.to).y : height;
      ctx.moveTo(x, y1);
      ctx.lineTo(x, y2);
      ctx.stroke();
      ctx.restore();
      if (!preview.centerLabel) {
        const anchorY = sel
          ? Math.max(rulerOffset + 14, Math.min(height - 14, editor.worldToScreen(0, sel.y).y - 16))
          : rulerOffset + 16;
        const clampedX = Math.max(rulerOffset + 28, Math.min(width - 28, x));
        drawPill(ctx, `${line.axisLabel} ${formatCoord(editor, line.coord)}`, clampedX, anchorY, color);
      }
    } else {
      const y = Math.round(editor.worldToScreen(0, line.value).y) + 0.5;
      const x1 = line.from !== undefined ? editor.worldToScreen(line.from, 0).x : rulerOffset;
      const x2 = line.to !== undefined ? editor.worldToScreen(line.to, 0).x : width;
      ctx.moveTo(x1, y);
      ctx.lineTo(x2, y);
      ctx.stroke();
      ctx.restore();
      if (!preview.centerLabel) {
        const anchorX = sel
          ? Math.max(rulerOffset + 34, Math.min(width - 34, editor.worldToScreen(sel.x, 0).x - 32))
          : rulerOffset + 36;
        const clampedY = Math.max(rulerOffset + 14, Math.min(height - 14, y));
        drawPill(ctx, `${line.axisLabel} ${formatCoord(editor, line.coord)}`, anchorX, clampedY, color);
      }
    }
  }

  // 4. 交换位置的双向虚线箭头
  if (preview.swapLine) {
    const a = editor.worldToScreen(preview.swapLine.a.x, preview.swapLine.a.y);
    const b = editor.worldToScreen(preview.swapLine.b.x, preview.swapLine.b.y);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    if (len > 4) {
      const ux = dx / len;
      const uy = dy / len;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(a.x + ux * 5, a.y + uy * 5);
      ctx.lineTo(b.x - ux * 5, b.y - uy * 5);
      ctx.stroke();
      ctx.setLineDash([]);
      drawArrowHead(ctx, b.x - ux * 3, b.y - uy * 3, ux, uy, 7);
      drawArrowHead(ctx, a.x + ux * 3, a.y + uy * 3, -ux, -uy, 7);
      ctx.restore();
    }
  }

  // 5. 九宫格参考点标记（与面板九宫格高亮块呼应）
  if (preview.anchorPoints && preview.anchorPoints.length > 0) {
    for (const pt of preview.anchorPoints) {
      const s = editor.worldToScreen(pt.x, pt.y);
      ctx.save();
      ctx.fillStyle = '#ffffff';
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.rect(Math.round(s.x) - 4.5, Math.round(s.y) - 4.5, 9, 9);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = color;
      ctx.fillRect(Math.round(s.x) - 2, Math.round(s.y) - 2, 4, 4);
      ctx.restore();
    }
  }

  // 6. 中心交点准星 + 坐标标签
  if (preview.centerLabel) {
    const s = editor.worldToScreen(preview.centerLabel.at.x, preview.centerLabel.at.y);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(s.x - 6, s.y);
    ctx.lineTo(s.x + 6, s.y);
    ctx.moveTo(s.x, s.y - 6);
    ctx.lineTo(s.x, s.y + 6);
    ctx.stroke();
    ctx.restore();
    const label = `${formatCoord(editor, preview.centerLabel.x)}, ${formatCoord(editor, preview.centerLabel.y)}`;
    const px = Math.max(rulerOffset + 46, Math.min(width - 46, s.x));
    const py = Math.max(rulerOffset + 14, Math.min(height - 14, s.y - 18));
    drawPill(ctx, label, px, py, color);
  }

  ctx.restore();
}
