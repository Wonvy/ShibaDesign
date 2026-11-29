import {
  MAX_SIDES,
  MIN_SIDES,
  createNode,
  nextSeq,
  rectFromPoints,
  rgba,
  solid,
  translation,
  type NodeId,
  type Point,
  type Rect,
  type SceneNode,
} from '@shiba/core';
import { newArtboard } from '../commands/artboard';
import type { Editor } from '../editor';
import { DEFAULT_FILL, localOrigin } from '../ops';
import { snapPoint, type SnapTargets } from '../snap';
import type { PointerInfo } from '../types';
import type { Tool } from './tool';

const DRAG_THRESHOLD = 3;
const DEFAULT_SIZE = 100;

interface Drag {
  start: Point;
  x: number;
  y: number;
  containerId: NodeId;
  nodeId: NodeId | null;
  key: string;
  /** 上一次的鼠标位置，按住空格挪动形状时用 */
  last: Point;
  /** 吸附的候选，按下时收集 */
  targets: SnapTargets;
}

/** 鼠标位置吸附到附近的边和中线（按着 ⌘ 时不吸），顺便设好要画的参考线 */
function snapped(editor: Editor, targets: SnapTargets, e: PointerInfo): Point {
  if (!editor.snapping || e.mod) {
    editor.setSnapFeedback(null);
    return e.world;
  }
  const hit = snapPoint(targets, e.world, { threshold: editor.snapThreshold, pixels: editor.view.snapPixels });
  editor.setSnapFeedback({ lines: hit.lines, spacing: [] });
  return hit.point;
}

/**
 * 拖出来的矩形。按住 Shift 是正方形，按住 Alt 以起点为中心往外画（两个一起是以起点为中心的正方形）
 */
export function dragRect(start: Point, current: Point, square: boolean, fromCenter: boolean): Rect {
  let dx = current.x - start.x;
  let dy = current.y - start.y;
  if (square) {
    const side = Math.max(Math.abs(dx), Math.abs(dy));
    dx = Math.sign(dx || 1) * side;
    dy = Math.sign(dy || 1) * side;
  }
  if (fromCenter) return rectFromPoints(start.x - dx, start.y - dy, start.x + dx, start.y + dy);
  return rectFromPoints(start.x, start.y, start.x + dx, start.y + dy);
}

/**
 * 形状工具：拖出一个矩形、椭圆、多边形、星形或画框；单击不拖动时创建默认大小。
 * 按住 Shift 约束为正方形或正圆，按住 Alt 从中心画，拖动中按住空格挪动正在画的形状。
 * 画框工具（F）在画板里（或者画框里）画的是画框，在所有画板外面（画布视图）画的是新画板
 */
export type ShapeKind = 'rect' | 'ellipse' | 'polygon' | 'star' | 'frame';

/** 新画的星形内顶点到中心的距离是外顶点的几倍（黄金比例附近，像常见的五角星） */
const STAR_RATIO = 0.382;

export function createShapeTool(kind: ShapeKind): Tool {
  let drag: Drag | null = null;
  /** 多边形、星形：画的时候按上下方向键改过的边数（角数），下次画还是它（Illustrator 的习惯） */
  let sides = kind === 'star' ? 5 : 3;

  const build = (editor: Editor, containerId: NodeId, rect: Rect): SceneNode => {
    const { store } = editor;
    const origin = localOrigin(store, containerId, rect);
    if (kind === 'frame') {
      if (containerId === store.root.id) return newArtboard(editor, { ...origin, size: [rect.w, rect.h] });
      return createNode('frame', {
        parent: containerId,
        index: store.indexOnTop(containerId),
        seq: nextSeq(store, 'frame'),
        transform: translation(origin.x, origin.y),
        size: [rect.w, rect.h],
        fill: solid(rgba(1, 1, 1)),
        stroke: null,
        cornerRadius: 0,
        clip: true,
      });
    }
    const common = {
      parent: containerId,
      index: store.indexOnTop(containerId),
      seq: nextSeq(store, kind === 'star' ? 'polygon' : kind),
      transform: translation(origin.x, origin.y),
      size: [rect.w, rect.h] as const,
      fill: solid(DEFAULT_FILL),
      stroke: null,
    };
    if (kind === 'rect') return createNode('rect', { ...common, cornerRadius: 0 });
    if (kind === 'polygon') return createNode('polygon', { ...common, sides, cornerRadius: 0 });
    if (kind === 'star') return createNode('polygon', { ...common, sides, innerRatio: STAR_RATIO, cornerRadius: 0 });
    return createNode('ellipse', common);
  };

  return {
    id: kind,
    cursor: 'crosshair',
    dragHint: () => (drag ? 'draw' : null),

    onDeactivate() {
      drag = null;
    },

    // 画多边形、星形的时候按 ↑ ↓ 加减一条边（一个角），和这次画是同一步撤销
    onKeyDown(event, editor) {
      if ((kind !== 'polygon' && kind !== 'star') || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) {
        return false;
      }
      if (!drag) return false;
      sides = Math.max(MIN_SIDES, Math.min(MAX_SIDES, sides + (event.key === 'ArrowUp' ? 1 : -1)));
      const id = drag.nodeId;
      if (id) editor.store.transact('create', (tx) => tx.update(id, { sides }), { mergeKey: drag.key });
      return true;
    },

    onCancel(editor) {
      // 已经画出来的形状撤掉，像没画过一样
      if (drag?.nodeId) editor.store.abandon(drag.key);
      drag = null;
      editor.setSnapFeedback(null);
    },

    onPointerDown(e, editor) {
      const targets = editor.snapTargets([]);
      const start = snapped(editor, targets, e);
      editor.setSnapFeedback(null);
      drag = {
        start,
        x: e.x,
        y: e.y,
        containerId: editor.containerAt(e.world).id,
        nodeId: null,
        key: editor.newMergeKey('create'),
        last: e.world,
        targets,
      };
    },

    onPointerMove(e, editor) {
      if (!e.down || !drag) return;
      const current = drag;
      if (!current.nodeId && Math.hypot(e.x - current.x, e.y - current.y) < DRAG_THRESHOLD) return;

      if (e.space) {
        current.start = {
          x: current.start.x + e.world.x - current.last.x,
          y: current.start.y + e.world.y - current.last.y,
        };
      }
      current.last = e.world;
      const rect = dragRect(current.start, snapped(editor, current.targets, e), e.shift, e.alt);

      editor.store.transact(
        'create',
        (tx) => {
          if (!current.nodeId) {
            current.nodeId = tx.create(build(editor, current.containerId, rect)).id;
          } else {
            const origin = localOrigin(editor.store, current.containerId, rect);
            tx.update(current.nodeId, { transform: translation(origin.x, origin.y), size: [rect.w, rect.h] });
          }
        },
        { mergeKey: current.key },
      );
    },

    onPointerUp(_e, editor) {
      const finished = drag;
      drag = null;
      editor.setSnapFeedback(null);
      if (!finished) return;
      let id = finished.nodeId;
      if (!id) {
        const rect: Rect = {
          x: finished.start.x - DEFAULT_SIZE / 2,
          y: finished.start.y - DEFAULT_SIZE / 2,
          w: DEFAULT_SIZE,
          h: DEFAULT_SIZE,
        };
        id = editor.store.transact('create', (tx) => tx.create(build(editor, finished.containerId, rect)).id);
      }
      editor.store.sealHistory();
      editor.select([id]);
      if (!editor.toolLocked) editor.setTool('select');
    },
  };
}
