import {
  applyToPoint,
  invert,
  worldTransform,
  type Anchor,
  type PathNode,
  type Point,
  type Subpath,
} from '@shiba/core';
import { fitCurve } from '../curve-fit';
import type { Editor } from '../editor';
import { normalizePath } from '../path-edit';
import { createPathFromAnchors } from './pen';
import { PENCIL_CURSOR } from './cursors';
import type { Tool } from './tool';

/** 拟合允许偏离多远（屏幕像素）的默认值，可以调（Editor.pencilTolerance） */
export const DEFAULT_PENCIL_TOLERANCE = 2.5;
export const MIN_PENCIL_TOLERANCE = 0.5;
export const MAX_PENCIL_TOLERANCE = 20;
/** 松手时离起点这么近算画了一个闭合的形状；按住 Shift 开始画时离选中路径的端点这么近算接着画，屏幕像素 */
const CLOSE_DISTANCE = 10;

/** 画的一段：手画的点（拟合成曲线），或者按住 Alt 时的一条直线（只记两头） */
type Piece =
  | { kind: 'free'; world: Point[]; screen: Point[] }
  | { kind: 'line'; from: Point; to: Point; screenFrom: Point; screenTo: Point };

const corner = (p: Point): Anchor => ({ x: p.x, y: p.y, inX: p.x, inY: p.y, outX: p.x, outY: p.y });

/**
 * 把画好的几段变成锚点（世界坐标）：手画的拟合成曲线，直线段两头是尖角，接口处的锚点去重。
 * 拟合的容差是世界单位
 */
export function pencilAnchors(pieces: readonly Piece[], tolerance: number): Anchor[] {
  const out: Anchor[] = [];
  const append = (anchors: readonly Anchor[]): void => {
    for (const anchor of anchors) {
      const last = out[out.length - 1];
      if (last && Math.hypot(last.x - anchor.x, last.y - anchor.y) < 1e-6) {
        // 接口：前一段的入控制柄、这一段的出控制柄
        out[out.length - 1] = { ...last, outX: anchor.outX, outY: anchor.outY };
      } else out.push(anchor);
    }
  };
  for (const piece of pieces) {
    if (piece.kind === 'line') {
      append([corner(piece.from), corner(piece.to)]);
      continue;
    }
    if (piece.world.length === 0) continue;
    // 接在直线段后面的手画部分从直线的终点开始
    const start = out[out.length - 1];
    const points = start ? [{ x: start.x, y: start.y }, ...piece.world] : piece.world;
    if (points.length < 2) continue;
    append(points.length === 2 ? [corner(points[0]!), corner(points[1]!)] : fitCurve(points, tolerance, false));
  }
  return out;
}

/**
 * 铅笔（⇧P）：按住拖动手画，松手后把画过的点拟合成平滑的贝塞尔曲线，结果是普通的钢笔路径，之后可以改锚点。
 * 松手时回到起点附近就是闭合的形状（有填充）。
 * - 拟合的容差可以调（Editor.pencilTolerance，屏幕像素，越大越平滑、锚点越少）。
 * - 画的时候按住 Alt：从按下 Alt 的地方到鼠标拉一条直线，松开 Alt 接着手画；直线段两头是尖角。
 * - 选中一条开放的路径，按住 Shift 从它的一头附近开始画：画的接在这条路径上（一步撤销），而不是新的一条
 */
export function createPencilTool(): Tool {
  let pieces: Piece[] = [];
  /** 接着画的那条路径和哪一头 */
  let extend: { id: string; end: 'start' | 'end' } | null = null;

  const reset = (): void => {
    pieces = [];
    extend = null;
  };

  /** 选中的是一条开放的路径、而且 (x, y) 在它某一头附近时，返回它和那一头 */
  const extendTarget = (editor: Editor, x: number, y: number): { id: string; end: 'start' | 'end' } | null => {
    const nodes = editor.selectedNodes();
    const node = nodes.length === 1 ? nodes[0] : undefined;
    if (node?.type !== 'path' || node.locked || node.subpaths.length !== 1 || node.subpaths[0]!.closed) return null;
    const anchors = node.subpaths[0]!.anchors;
    const m = worldTransform(editor.store, node.id);
    const ends = [
      ['start', anchors[0]],
      ['end', anchors[anchors.length - 1]],
    ] as const;
    for (const [end, anchor] of ends) {
      if (!anchor) continue;
      const [wx, wy] = applyToPoint(m, anchor.x, anchor.y);
      const s = editor.worldToScreen(wx, wy);
      if (Math.hypot(s.x - x, s.y - y) <= CLOSE_DISTANCE) return { id: node.id, end };
    }
    return null;
  };

  /** 接着画：把新画的锚点（世界坐标）接到路径那一头，接在开头时先把路径倒过来。外框重新对齐，一步撤销 */
  const appendTo = (editor: Editor, target: { id: string; end: 'start' | 'end' }, anchors: readonly Anchor[]): void => {
    const node = editor.store.get(target.id) as PathNode | undefined;
    const inverse = node ? invert(worldTransform(editor.store, node.id)) : null;
    if (!node || !inverse) return;
    const local = anchors.map((a): Anchor => {
      const [x, y] = applyToPoint(inverse, a.x, a.y);
      const [inX, inY] = applyToPoint(inverse, a.inX, a.inY);
      const [outX, outY] = applyToPoint(inverse, a.outX, a.outY);
      return { x, y, inX, inY, outX, outY };
    });
    let own = [...node.subpaths[0]!.anchors];
    if (target.end === 'start') {
      own = own.reverse().map((a) => ({ ...a, inX: a.outX, inY: a.outY, outX: a.inX, outY: a.inY }));
    }
    // 新画的第一个锚点就是原来那一头：只接上它的出控制柄
    const joint = own[own.length - 1]!;
    const first = local[0]!;
    own[own.length - 1] = { ...joint, outX: joint.x + first.outX - first.x, outY: joint.y + first.outY - first.y };
    const subpaths: Subpath[] = [{ closed: false, anchors: [...own, ...local.slice(1)] }];
    const normalized = normalizePath(editor, node, subpaths);
    editor.store.transact('pencil', (tx) => tx.update(node.id, normalized));
    editor.store.sealHistory();
  };

  const allScreen = (): Point[] => pieces.flatMap((p) => (p.kind === 'free' ? p.screen : [p.screenFrom, p.screenTo]));

  return {
    id: 'pencil',
    cursor: PENCIL_CURSOR,

    onDeactivate() {
      reset();
    },

    onCancel(editor) {
      reset();
      editor.requestRender();
    },

    onPointerDown(e, editor) {
      reset();
      const target = e.shift ? extendTarget(editor, e.x, e.y) : null;
      let start = e.world;
      let screen = { x: e.x, y: e.y };
      if (target) {
        // 从那一头开始画：第一个点就是那个锚点
        extend = target;
        const node = editor.store.get(target.id) as PathNode;
        const anchors = node.subpaths[0]!.anchors;
        const a = target.end === 'start' ? anchors[0]! : anchors[anchors.length - 1]!;
        const [wx, wy] = applyToPoint(worldTransform(editor.store, node.id), a.x, a.y);
        start = { x: wx, y: wy };
        screen = editor.worldToScreen(wx, wy);
      }
      pieces = [{ kind: 'free', world: [start], screen: [screen] }];
    },

    onPointerMove(e, editor) {
      if (!e.down || pieces.length === 0) return;
      const last = pieces[pieces.length - 1]!;
      const screen = { x: e.x, y: e.y };
      if (e.alt) {
        // 按住 Alt：从按下 Alt 那一刻的位置拉直线
        if (last.kind === 'line') {
          last.to = e.world;
          last.screenTo = screen;
        } else {
          const from = last.world[last.world.length - 1]!;
          const screenFrom = last.screen[last.screen.length - 1]!;
          pieces.push({ kind: 'line', from, to: e.world, screenFrom, screenTo: screen });
        }
      } else if (last.kind === 'line') {
        // 松开 Alt：从直线的终点接着手画
        pieces.push({ kind: 'free', world: [e.world], screen: [screen] });
      } else {
        last.world.push(e.world);
        last.screen.push(screen);
      }
      editor.requestRender();
    },

    onPointerUp(_e, editor) {
      const drawn = pieces;
      const target = extend;
      const screen = allScreen();
      reset();
      const count = drawn.reduce((n, p) => n + (p.kind === 'free' ? p.world.length : 2), 0);
      if (count < 3) {
        editor.requestRender();
        return;
      }
      const tolerance = editor.pencilTolerance / editor.camera.zoom;
      const anchors = pencilAnchors(drawn, tolerance);
      if (anchors.length < 2) return;
      if (target) {
        appendTo(editor, target, anchors);
        editor.requestRender();
        if (!editor.toolLocked) editor.setTool('select');
        return;
      }
      const first = screen[0]!;
      const last = screen[screen.length - 1]!;
      const closed = screen.length > 8 && Math.hypot(first.x - last.x, first.y - last.y) <= CLOSE_DISTANCE;
      // 闭合时整段（只有手画）再按闭合的拟合一遍，首尾接口两边的切线取同一个方向
      const onlyFree = drawn.length === 1 && drawn[0]!.kind === 'free';
      const fitted = closed && onlyFree ? fitCurve((drawn[0] as { world: Point[] }).world, tolerance, true) : anchors;
      if (closed && fitted.length > 2) {
        // 最后一个锚点和第一个重合，把它的入控制柄交给第一个，再去掉它
        const tail = fitted.pop()!;
        fitted[0] = { ...fitted[0]!, inX: tail.inX, inY: tail.inY };
      }
      createPathFromAnchors(editor, fitted, closed);
      if (!editor.toolLocked) editor.setTool('select');
    },

    drawOverlay(ctx, editor) {
      const screen = allScreen();
      if (screen.length < 2) return;
      ctx.save();
      ctx.strokeStyle = editor.theme.accent;
      ctx.lineWidth = 1.5;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.beginPath();
      ctx.moveTo(screen[0]!.x, screen[0]!.y);
      for (const p of screen.slice(1)) ctx.lineTo(p.x, p.y);
      ctx.stroke();
      ctx.restore();
    },
  };
}
