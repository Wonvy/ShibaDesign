import {
  applyToPoint,
  getEffect,
  invert,
  motionPathEnds,
  pathAngles,
  sampleMotionPath,
  transformRect,
  worldTransform,
  type Matrix,
  type NodeId,
  type Point,
  type Subpath,
} from '@shiba/core';
import { animationTargetOf, slideTransformOf } from './commands/animation';
import type { Editor } from './editor';
import { anchorKey, deleteAnchors, segmentAt, splitSegment, toggleSmooth } from './path-edit';

/**
 * 在画布上显示和修改动作路径。选中一个有动作路径的对象时，它的每条路径画成虚线，起点绿色、终点红色，
 * 锚点和曲线的控制柄可以拖动。路径存在幻灯片的动画列表里，坐标是相对对象中心的位移（见 core 的 animation.ts），
 * 这里负责换算到屏幕上：对象中心 + 前面几条路径挪过的距离 + 路径上的点，再经过幻灯片的变换和相机。
 */

/** 一条要显示的动作路径 */
export interface MotionPathView {
  slideId: NodeId;
  animationId: string;
  target: NodeId;
  path: Subpath;
  /** 路径的原点（幻灯片坐标）：对象中心，加上同一个对象前面的动作路径挪过的距离 */
  origin: Point;
  /** 幻灯片坐标 → 世界坐标 */
  toWorld: Matrix;
}

/** 锚点本身，或者它进来、出去的控制柄 */
export type MotionPart = 'anchor' | 'in' | 'out';

/** 屏幕上的一个手柄 */
export interface MotionHandle {
  view: MotionPathView;
  index: number;
  part: MotionPart;
  screen: Point;
}

const HANDLE_HIT = 8;

/** 对象在幻灯片上的中心，和编译演示稿时算外框的方法一样（compile.ts）；编组、画框里的对象乘上外面几层的变换 */
export function layerCenter(editor: Editor, id: NodeId): Point | null {
  const node = editor.store.get(id);
  const toSlide = node ? slideTransformOf(editor.store, id) : null;
  if (!node || !toSlide) return null;
  const box = transformRect(toSlide, editor.geometry.localBounds(node));
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
}

/** 这些对象（所在幻灯片上对应的图层）的动作路径，按动画列表的顺序 */
export function motionPathsOf(editor: Editor, ids: readonly NodeId[]): MotionPathView[] {
  const { store } = editor;
  const out: MotionPathView[] = [];
  const done = new Set<NodeId>();
  for (const id of ids) {
    const found = animationTargetOf(store, id);
    if (!found || done.has(found.target.id)) continue;
    done.add(found.target.id);
    const center = layerCenter(editor, found.target.id);
    if (!center) continue;
    const toWorld = worldTransform(store, found.slide.id);
    let origin = center;
    for (const animation of found.slide.deck?.animations ?? []) {
      if (animation.target !== found.target.id || !animation.path) continue;
      if (getEffect(animation.effect)?.kind !== 'motion') continue;
      out.push({
        slideId: found.slide.id,
        animationId: animation.id,
        target: found.target.id,
        path: animation.path,
        origin,
        toWorld,
      });
      const { end } = motionPathEnds(animation.path);
      origin = { x: origin.x + end.x, y: origin.y + end.y };
    }
  }
  return out;
}

/**
 * 给这个图层新加一条动作路径时，路径从哪里出发（幻灯片坐标）：对象中心，加上它已有的动作路径挪过的距离
 */
export function motionOrigin(editor: Editor, layerId: NodeId): Point | null {
  const center = layerCenter(editor, layerId);
  if (!center) return null;
  const views = motionPathsOf(editor, [layerId]);
  const last = views[views.length - 1];
  if (!last) return center;
  const { end } = motionPathEnds(last.path);
  return { x: last.origin.x + end.x, y: last.origin.y + end.y };
}

/** 现在要不要在画布上显示动作路径：用选择工具、没在调整填充、没在编辑文字 */
function showing(editor: Editor): boolean {
  const state = editor.getState();
  // 看着时间轴上的某个时刻时不显示（路径从对象本身的中心算，和画出来的样子对不上）
  return (
    state.tool === 'select' &&
    !state.fillEditing &&
    !state.textEditing &&
    !state.animationTime &&
    state.selection.length > 0
  );
}

/** 路径上的点（相对原点）→ 屏幕坐标 */
function toScreen(editor: Editor, view: MotionPathView, x: number, y: number): Point {
  const [wx, wy] = applyToPoint(view.toWorld, view.origin.x + x, view.origin.y + y);
  return editor.worldToScreen(wx, wy);
}

/** 世界坐标 → 某条路径自己的坐标（相对原点）。换算不了时返回 null */
export function toPathPoint(view: MotionPathView, world: Point): Point | null {
  const inverse = invert(view.toWorld);
  if (!inverse) return null;
  const [x, y] = applyToPoint(inverse, world.x, world.y);
  return { x: x - view.origin.x, y: y - view.origin.y };
}

const hasHandle = (a: { x: number; y: number }, hx: number, hy: number): boolean =>
  Math.abs(hx - a.x) > 1e-6 || Math.abs(hy - a.y) > 1e-6;

/** 选中对象的动作路径上所有手柄的屏幕位置。控制柄排在锚点前面，重叠时先点中控制柄 */
export function motionHandles(editor: Editor): MotionHandle[] {
  if (!showing(editor)) return [];
  const out: MotionHandle[] = [];
  for (const view of motionPathsOf(editor, editor.selection)) {
    view.path.anchors.forEach((a, index) => {
      if (hasHandle(a, a.inX, a.inY))
        out.push({ view, index, part: 'in', screen: toScreen(editor, view, a.inX, a.inY) });
      if (hasHandle(a, a.outX, a.outY))
        out.push({ view, index, part: 'out', screen: toScreen(editor, view, a.outX, a.outY) });
    });
    view.path.anchors.forEach((a, index) => {
      out.push({ view, index, part: 'anchor', screen: toScreen(editor, view, a.x, a.y) });
    });
  }
  return out;
}

/** 屏幕上的某个点点中了哪个手柄；后画的路径在上面，先找它的 */
export function hitMotionHandle(editor: Editor, x: number, y: number): MotionHandle | null {
  const handles = motionHandles(editor);
  for (let i = handles.length - 1; i >= 0; i--) {
    const h = handles[i]!;
    if (Math.hypot(h.screen.x - x, h.screen.y - y) <= HANDLE_HIT) return h;
  }
  return null;
}

/**
 * 拖动之后的路径。拖锚点：锚点连同它的两根控制柄一起挪；拖控制柄：只挪这一根，
 * 开始拖时两根控制柄是对称的（平滑的锚点），另一根跟着反向转，保持平滑
 * @param to 拖到的位置，路径自己的坐标
 */
export function dragMotionPoint(original: Subpath, index: number, part: MotionPart, to: Point): Subpath {
  const anchors = original.anchors.map((a, i) => {
    if (i !== index) return a;
    if (part === 'anchor') {
      const dx = to.x - a.x;
      const dy = to.y - a.y;
      return { x: to.x, y: to.y, inX: a.inX + dx, inY: a.inY + dy, outX: a.outX + dx, outY: a.outY + dy };
    }
    const symmetric =
      Math.abs(a.inX + a.outX - 2 * a.x) < 1e-6 &&
      Math.abs(a.inY + a.outY - 2 * a.y) < 1e-6 &&
      hasHandle(a, a.inX, a.inY);
    if (part === 'out') {
      return symmetric
        ? { ...a, outX: to.x, outY: to.y, inX: 2 * a.x - to.x, inY: 2 * a.y - to.y }
        : { ...a, outX: to.x, outY: to.y };
    }
    return symmetric
      ? { ...a, inX: to.x, inY: to.y, outX: 2 * a.x - to.x, outY: 2 * a.y - to.y }
      : { ...a, inX: to.x, inY: to.y };
  });
  return { closed: original.closed, anchors };
}

/** 点中路径的线（不是手柄）时离线多远算点中，屏幕像素 */
const SEGMENT_HIT = 6;

/** 屏幕上的点落在哪条动作路径的哪一段上；后画的路径在上面，先找它的 */
export function hitMotionSegment(
  editor: Editor,
  x: number,
  y: number,
): { view: MotionPathView; index: number; t: number } | null {
  if (!showing(editor)) return null;
  const views = motionPathsOf(editor, editor.selection);
  const world = editor.screenToWorld(x, y);
  for (let i = views.length - 1; i >= 0; i--) {
    const view = views[i]!;
    const p = toPathPoint(view, world);
    if (!p) continue;
    const scale = Math.sqrt(Math.abs(view.toWorld[0] * view.toWorld[3] - view.toWorld[1] * view.toWorld[2])) || 1;
    const hit = segmentAt([view.path], p, SEGMENT_HIT / (editor.camera.zoom * scale));
    if (hit) return { view, index: hit.index, t: hit.t };
  }
  return null;
}

/** 在第 index 段的 t 处加一个锚点（形状不变） */
export function addMotionAnchor(path: Subpath, index: number, t: number): Subpath {
  return splitSegment([path], 0, index, t)[0]!;
}

/** 删掉一个锚点；只剩两个锚点时不删，返回 null */
export function deleteMotionAnchor(path: Subpath, index: number): Subpath | null {
  if (path.anchors.length <= 2) return null;
  return deleteAnchors([path], new Set([anchorKey(0, index)]))[0] ?? null;
}

/** 锚点在尖角和平滑之间切换（平滑时按前后锚点的方向拉出对称的控制柄） */
export function toggleMotionAnchor(path: Subpath, index: number): Subpath {
  return toggleSmooth([path], anchorKey(0, index))[0]!;
}

/** 整条路径挪动 (dx, dy)（路径自己的坐标）。起点也跟着挪：播放时对象先跳到路径的起点 */
export function moveMotionPath(path: Subpath, dx: number, dy: number): Subpath {
  return {
    closed: path.closed,
    anchors: path.anchors.map((a) => ({
      ...a,
      x: a.x + dx,
      y: a.y + dy,
      inX: a.inX + dx,
      inY: a.inY + dy,
      outX: a.outX + dx,
      outY: a.outY + dy,
    })),
  };
}

/**
 * 按住 Shift 拖：方向吸到 45° 的倍数。拖锚点时相对前一个锚点（起点相对后一个），拖控制柄时相对它的锚点
 */
export function constrainMotionPoint(path: Subpath, index: number, part: MotionPart, to: Point): Point {
  const anchors = path.anchors;
  const a = anchors[index];
  if (!a) return to;
  let base: Point = a;
  if (part === 'anchor') {
    const other = anchors[index > 0 ? index - 1 : index + 1] ?? (path.closed ? anchors[anchors.length - 1] : undefined);
    if (!other || other === a) return to;
    base = other;
  }
  const dx = to.x - base.x;
  const dy = to.y - base.y;
  const length = Math.hypot(dx, dy);
  if (length < 1e-9) return to;
  const step = Math.PI / 4;
  const angle = Math.round(Math.atan2(dy, dx) / step) * step;
  // 投影到吸到的方向上，长度按鼠标在这个方向上的分量
  const ux = Math.cos(angle);
  const uy = Math.sin(angle);
  const along = dx * ux + dy * uy;
  return { x: base.x + ux * along, y: base.y + uy * along };
}

/**
 * 动画播完时对象停在哪里（PPT 的做法）：最后一条动作路径的终点，转过的角度按沿路径转向算
 * （最后一条转向的路径从起点到终点转过的角度）。返回幻灯片坐标里的位移和角度（度）
 */
export function motionEndPose(
  views: readonly MotionPathView[],
  animations: readonly { id: string; orient?: boolean }[],
): {
  dx: number;
  dy: number;
  angle: number;
} | null {
  const last = views[views.length - 1];
  if (!last) return null;
  const first = views[0]!;
  const { end } = motionPathEnds(last.path);
  let angle = 0;
  for (const view of views) {
    const animation = animations.find((a) => a.id === view.animationId);
    if (!animation?.orient) continue;
    const angles = pathAngles(sampleMotionPath(view.path));
    angle = (angles[angles.length - 1] ?? 0) - (angles[0] ?? 0);
  }
  return { dx: last.origin.x + end.x - first.origin.x, dy: last.origin.y + end.y - first.origin.y, angle };
}

/** 在动作路径的终点画一个半透明的对象轮廓，看得出动画播完时停在哪里 */
function drawEndGhost(ctx: CanvasRenderingContext2D, editor: Editor, views: readonly MotionPathView[]): void {
  const { store } = editor;
  const byTarget = new Map<NodeId, MotionPathView[]>();
  for (const view of views) byTarget.set(view.target, [...(byTarget.get(view.target) ?? []), view]);
  for (const [target, list] of byTarget) {
    const node = store.get(target);
    const slide = store.get(list[0]!.slideId);
    if (!node || slide?.type !== 'artboard') continue;
    const pose = motionEndPose(list, slide.deck?.animations ?? []);
    if (!pose || (Math.abs(pose.dx) < 0.5 && Math.abs(pose.dy) < 0.5 && Math.abs(pose.angle) < 0.5)) continue;
    const center = list[0]!.origin;
    const toWorld = list[0]!.toWorld;
    // 幻灯片坐标里：绕对象中心转过角度，再挪到终点
    const rad = (pose.angle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const slideMove: Matrix = [
      cos,
      sin,
      -sin,
      cos,
      center.x + pose.dx - (cos * center.x - sin * center.y),
      center.y + pose.dy - (sin * center.x + cos * center.y),
    ];
    const local = slideTransformOf(store, target) ?? node.transform;
    const zoom = editor.camera.zoom;
    ctx.save();
    ctx.transform(zoom, 0, 0, zoom, editor.camera.x, editor.camera.y);
    ctx.transform(...toWorld);
    ctx.transform(...slideMove);
    ctx.transform(...local);
    const outline = editor.geometry.outlineOf(node);
    const bounds = editor.geometry.localBounds(node);
    let shape: Path2D;
    if (outline.isEmpty()) {
      shape = new Path2D();
      shape.rect(bounds.x, bounds.y, bounds.w, bounds.h);
    } else shape = new Path2D(outline.toSVGString());
    ctx.globalAlpha = 0.35;
    ctx.fillStyle = editor.theme.accent;
    ctx.fill(shape);
    ctx.globalAlpha = 0.9;
    // 线宽、虚线按屏幕像素，不跟着缩放
    const scale = zoom * Math.sqrt(Math.abs(local[0] * local[3] - local[1] * local[2]) || 1);
    ctx.lineWidth = 1.5 / scale;
    ctx.setLineDash([4 / scale, 3 / scale]);
    ctx.strokeStyle = editor.theme.accent;
    ctx.stroke(shape);
    ctx.restore();
  }
}

/** 把选中对象的动作路径画在覆盖层上 */
export function drawMotionPaths(ctx: CanvasRenderingContext2D, editor: Editor): void {
  if (!showing(editor)) return;
  const views = motionPathsOf(editor, editor.selection);
  if (views.length === 0) return;
  drawEndGhost(ctx, editor, views);
  ctx.save();
  for (const view of views) {
    const { anchors } = view.path;
    const first = anchors[0];
    if (!first) continue;
    const s = (x: number, y: number): Point => toScreen(editor, view, x, y);

    // 路径：白底上叠一条虚线，在深色和浅色的内容上都看得清
    ctx.beginPath();
    const p0 = s(first.x, first.y);
    ctx.moveTo(p0.x, p0.y);
    const segment = (a: (typeof anchors)[number], b: (typeof anchors)[number]): void => {
      const c1 = s(a.outX, a.outY);
      const c2 = s(b.inX, b.inY);
      const p = s(b.x, b.y);
      ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, p.x, p.y);
    };
    for (let i = 1; i < anchors.length; i++) segment(anchors[i - 1]!, anchors[i]!);
    if (view.path.closed && anchors.length > 1) segment(anchors[anchors.length - 1]!, first);
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
    ctx.setLineDash([]);
    ctx.stroke();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = editor.theme.accent;
    ctx.setLineDash([6, 4]);
    ctx.stroke();
    ctx.setLineDash([]);

    // 曲线的控制柄
    ctx.lineWidth = 1;
    for (const a of anchors) {
      const p = s(a.x, a.y);
      for (const [hx, hy] of [
        [a.inX, a.inY],
        [a.outX, a.outY],
      ] as const) {
        if (!hasHandle(a, hx, hy)) continue;
        const h = s(hx, hy);
        ctx.strokeStyle = editor.theme.accent;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(h.x, h.y);
        ctx.stroke();
        ctx.fillStyle = editor.theme.handleFill;
        ctx.beginPath();
        ctx.arc(h.x, h.y, 3, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    // 锚点；起点画成绿色的三角，终点画成红色的方块（闭合路径的终点就是起点）
    ctx.lineWidth = 1.5;
    anchors.forEach((a, i) => {
      const p = s(a.x, a.y);
      const isStart = i === 0;
      const isEnd = !view.path.closed && i === anchors.length - 1;
      ctx.strokeStyle = editor.theme.accent;
      ctx.fillStyle = isStart ? '#30a46c' : isEnd ? '#e5484d' : editor.theme.handleFill;
      ctx.beginPath();
      if (isStart) {
        ctx.moveTo(p.x - 5, p.y - 6);
        ctx.lineTo(p.x + 7, p.y);
        ctx.lineTo(p.x - 5, p.y + 6);
        ctx.closePath();
      } else {
        ctx.rect(p.x - 4, p.y - 4, 8, 8);
      }
      ctx.fill();
      ctx.stroke();
    });
  }
  ctx.restore();
}
