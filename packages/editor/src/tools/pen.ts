import {
  IDENTITY,
  applyToPoint,
  createNode,
  invert,
  nextSeq,
  solid,
  translation,
  worldTransform,
  type Anchor,
  type NodeId,
  type PathNode,
  type SceneNode,
} from '@shiba/core';
import { buildPath } from '@shiba/renderer';
import type { Editor } from '../editor';
import { DEFAULT_FILL, DEFAULT_STROKE } from '../ops';
import { anchorKey, deleteAnchors, normalizePath, reverseSubpath, segmentAt, splitSegment } from '../path-edit';
import type { PointerInfo } from '../types';
import { createAnchorPointSession, hitAnchorTarget, isAnchorEditable } from './anchor-point';
import {
  ANCHOR_POINT_CURSOR,
  PATH_RESHAPE_CURSOR,
  PEN_ADD_CURSOR,
  PEN_CONTINUE_CURSOR,
  PEN_REMOVE_CURSOR,
} from './cursors';
import { createPathDrawingTool } from './path-drawing';
import type { Tool } from './tool';

export { PEN_ADD_CURSOR, PEN_REMOVE_CURSOR };

/** 钢笔停在选中路径的锚点、线段上多近算点中，屏幕像素 */
const EDIT_HIT = 6;

type ExistingAction =
  | { kind: 'continue'; sub: number; end: 'start' | 'end' }
  | { kind: 'delete'; key: string }
  | { kind: 'add'; sub: number; index: number; t: number };

interface Continuing {
  nodeId: NodeId;
  subpathIndex: number;
  snapshot: readonly Anchor[];
}

function selectedEditable(editor: Editor): SceneNode | undefined {
  const nodes = editor.selectedNodes();
  const node = nodes.length === 1 ? nodes[0] : undefined;
  return isAnchorEditable(node) ? node : undefined;
}

function selectedPath(editor: Editor): PathNode | undefined {
  const node = selectedEditable(editor);
  return node?.type === 'path' ? node : undefined;
}

/** 钢笔在选中的路径上：停在开放路径端点是续画，停在其余锚点是删锚点，停在线段上是加锚点 */
function editTarget(editor: Editor, e: PointerInfo): { node: PathNode; action: ExistingAction } | null {
  const node = selectedPath(editor);
  if (!node) return null;
  const world = worldTransform(editor.store, node.id);
  const inverse = invert(world);
  if (!inverse) return null;
  for (let s = 0; s < node.subpaths.length; s++) {
    const sub = node.subpaths[s]!;
    const anchors = sub.anchors;
    for (let i = 0; i < anchors.length; i++) {
      const [wx, wy] = applyToPoint(world, anchors[i]!.x, anchors[i]!.y);
      const p = editor.worldToScreen(wx, wy);
      if (Math.hypot(p.x - e.x, p.y - e.y) <= EDIT_HIT) {
        if (!sub.closed && anchors.length >= 2 && (i === 0 || i === anchors.length - 1)) {
          return { node, action: { kind: 'continue', sub: s, end: i === 0 ? 'start' : 'end' } };
        }
        return { node, action: { kind: 'delete', key: anchorKey(s, i) } };
      }
    }
  }
  const [lx, ly] = applyToPoint(inverse, e.world.x, e.world.y);
  const scale = Math.sqrt(Math.abs(world[0] * world[3] - world[1] * world[2])) * editor.camera.zoom;
  if (scale <= 1e-6) return null;
  const hit = segmentAt(node.subpaths, { x: lx, y: ly }, EDIT_HIT / scale);
  return hit ? { node, action: { kind: 'add', ...hit } } : null;
}

function anchorsEqual(a: readonly Anchor[], b: readonly Anchor[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const p = a[i]!;
    const q = b[i]!;
    if (
      Math.hypot(p.x - q.x, p.y - q.y) > 1e-5 ||
      Math.hypot(p.inX - q.inX, p.inY - q.inY) > 1e-5 ||
      Math.hypot(p.outX - q.outX, p.outY - q.outY) > 1e-5
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 钢笔工具（按 Adobe Illustrator 规范）：
 * - 画新路径、闭合路径（支持按住起点拖动与按 Alt 独立调进控制柄）、尾点单击收回出柄 / 按住重拉出柄（见 path-drawing.ts）
 * - 选中路径时：停在开放端点接着画（含按住拉出控制柄），停在其余锚点删锚点，停在线段加锚点
 * - 按住 Alt 临时切换为锚点工具（点击转尖角、拖锚点拉对称手柄、点/拖控制柄独立调整、拖线段直接拉弯）
 */
export function createPenTool(): Tool {
  const anchorSession = createAnchorPointSession();
  let continuing: Continuing | null = null;

  return createPathDrawingTool({
    id: 'pen',
    hoverCursor(editor, e) {
      if (e.alt) {
        const node = selectedEditable(editor);
        if (!node) return null;
        const hit = hitAnchorTarget(editor, node, e);
        if (!hit) return null;
        return hit.kind === 'segment' ? PATH_RESHAPE_CURSOR : ANCHOR_POINT_CURSOR;
      }
      const target = editTarget(editor, e);
      if (!target) return null;
      if (target.action.kind === 'continue') return PEN_CONTINUE_CURSOR;
      return target.action.kind === 'add' ? PEN_ADD_CURSOR : PEN_REMOVE_CURSOR;
    },
    editExisting(editor, e) {
      if (e.alt) {
        const node = selectedEditable(editor);
        if (node && anchorSession.begin(editor, node, e)) return true;
        return false;
      }
      const target = editTarget(editor, e);
      if (!target) return false;
      const { node, action } = target;
      if (action.kind === 'continue') {
        const rawSub = node.subpaths[action.sub];
        if (!rawSub) return false;
        const ordered = action.end === 'start' && rawSub.anchors.length > 1 ? reverseSubpath(rawSub) : rawSub;
        const m = worldTransform(editor.store, node.id);
        const worldAnchors = ordered.anchors.map((a): Anchor => {
          const [x, y] = applyToPoint(m, a.x, a.y);
          const [inX, inY] = applyToPoint(m, a.inX, a.inY);
          const [outX, outY] = applyToPoint(m, a.outX, a.outY);
          return { x, y, inX, inY, outX, outY };
        });
        continuing = {
          nodeId: node.id,
          subpathIndex: action.sub,
          snapshot: worldAnchors.map((a) => ({ ...a })),
        };
        return { anchors: worldAnchors, fixed: 1, pullOut: true };
      }
      const subpaths =
        action.kind === 'add'
          ? splitSegment(node.subpaths, action.sub, action.index, action.t)
          : deleteAnchors(node.subpaths, new Set([action.key]));
      if (subpaths.length === 0) return true;
      const normalized = normalizePath(editor, node, subpaths);
      editor.store.transact(action.kind === 'add' ? 'add anchor' : 'delete anchor', (tx) =>
        tx.update(node.id, normalized),
      );
      editor.store.sealHistory();
      return true;
    },
    onExistingMove(editor, e) {
      return anchorSession.move(editor, e);
    },
    onExistingUp(editor) {
      return anchorSession.end(editor);
    },
    onExistingCancel(editor) {
      anchorSession.cancel(editor);
    },
    drawExistingOverlay(ctx, editor, altHeld) {
      const node = altHeld || anchorSession.activeDrag ? selectedEditable(editor) : selectedPath(editor);
      if (!node) return;
      anchorSession.drawHandlesOverlay(ctx, editor, node, altHeld || anchorSession.activeDrag);
    },
    finish(editor, points, closed) {
      const cont = continuing;
      continuing = null;
      if (cont) {
        const node = editor.store.get(cont.nodeId);
        if (node?.type === 'path' && node.subpaths[cont.subpathIndex]) {
          if (!closed && anchorsEqual(points, cont.snapshot)) return;
          const inverse = invert(worldTransform(editor.store, node.id)) ?? IDENTITY;
          const local = points.map((a): Anchor => {
            const [x, y] = applyToPoint(inverse, a.x, a.y);
            const [inX, inY] = applyToPoint(inverse, a.inX, a.inY);
            const [outX, outY] = applyToPoint(inverse, a.outX, a.outY);
            return { x, y, inX, inY, outX, outY };
          });
          const nextSubpaths = node.subpaths.map((s, si) =>
            si === cont.subpathIndex ? { closed, anchors: local } : s,
          );
          const normalized = normalizePath(editor, node, nextSubpaths);
          editor.store.transact('pen', (tx) => tx.update(node.id, normalized));
          editor.store.sealHistory();
          editor.select([node.id]);
          return;
        }
      }
      createPathFromAnchors(editor, points, closed);
    },
    cancel() {
      continuing = null;
      anchorSession.reset();
    },
  });
}

/**
 * 用一串世界坐标的锚点建一个钢笔路径节点，放进第一个锚点所在的画板（画板外是页面）。
 * 闭合的路径默认有填充，开放的只有描边。钢笔、铅笔共用
 */
export function createPathFromAnchors(editor: Editor, points: readonly Anchor[], closed: boolean): void {
  const first = points[0];
  if (!first) return;
  const container = editor.containerAt({ x: first.x, y: first.y }).id;
  const { store } = editor;
  const inverse = invert(worldTransform(store, container)) ?? IDENTITY;
  const local = points.map((a): Anchor => {
    const [x, y] = applyToPoint(inverse, a.x, a.y);
    const [inX, inY] = applyToPoint(inverse, a.inX, a.inY);
    const [outX, outY] = applyToPoint(inverse, a.outX, a.outY);
    return { x, y, inX, inY, outX, outY };
  });

  // 用真实曲线的紧致边界确定节点的位置和大小，再把锚点平移到节点本地坐标
  const probe = buildPath(editor.ck, [{ closed, anchors: local }], 'nonzero');
  const bounds = probe.computeTightBounds();
  probe.delete();
  const ox = bounds[0]!;
  const oy = bounds[1]!;
  const shifted = local.map((a) => ({
    x: a.x - ox,
    y: a.y - oy,
    inX: a.inX - ox,
    inY: a.inY - oy,
    outX: a.outX - ox,
    outY: a.outY - oy,
  }));

  const node = createNode('path', {
    parent: container,
    index: store.indexOnTop(container),
    seq: nextSeq(store, 'path'),
    transform: translation(ox, oy),
    size: [bounds[2]! - ox, bounds[3]! - oy],
    subpaths: [{ closed, anchors: shifted }],
    fillRule: 'nonzero',
    fill: closed ? solid(DEFAULT_FILL) : null,
    stroke: { color: DEFAULT_STROKE, width: 2 },
  });
  store.transact('pen', (tx) => tx.create(node));
  store.sealHistory();
  editor.select([node.id]);
}
