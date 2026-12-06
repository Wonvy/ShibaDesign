import {
  applyToPoint,
  hasShapeStyle,
  invert,
  worldTransform,
  type NodeId,
  type Point,
  type SceneNode,
  type Subpath,
} from '@shiba/core';
import { pathGeometry } from '@shiba/renderer';
import type { Editor } from '../editor';
import {
  anchorKey,
  constrain45,
  hasHandle,
  isSmooth,
  moveAnchors,
  moveHandle,
  normalizePath,
  parseKey,
  pullHandles,
  reshapeSegment,
  retractHandle,
  segmentAt,
  setAnchorCorner,
} from '../path-edit';
import type { PointerInfo } from '../types';
import { ANCHOR_POINT_CURSOR, PATH_RESHAPE_CURSOR } from './cursors';
import type { Tool } from './tool';

/** 点中锚点、控制柄、线段的范围，屏幕像素 */
const HIT = 6;
const ANCHOR_SIZE = 7;
const DRAG_THRESHOLD = 3;

export type AnchorHit =
  | { kind: 'handle'; key: string; which: 'in' | 'out' }
  | { kind: 'anchor'; key: string }
  | { kind: 'segment'; sub: number; index: number; t: number };

type Drag =
  | {
      kind: 'anchor';
      nodeId: NodeId;
      key: string;
      downX: number;
      downY: number;
      dragged: boolean;
      broken: boolean;
      spaceDelta: Point;
      lastLocal: Point;
      original: readonly Subpath[];
      mergeKey: string;
    }
  | {
      kind: 'handle';
      nodeId: NodeId;
      key: string;
      which: 'in' | 'out';
      downX: number;
      downY: number;
      dragged: boolean;
      original: readonly Subpath[];
      mergeKey: string;
    }
  | {
      kind: 'segment';
      nodeId: NodeId;
      sub: number;
      index: number;
      t: number;
      downX: number;
      downY: number;
      startLocal: Point;
      dragged: boolean;
      original: readonly Subpath[];
      mergeKey: string;
    };

/** 能改锚点的对象：钢笔路径、沿路径排列的文字，以及拖动时可转路径的基本形状 */
export function isAnchorEditable(node: SceneNode | undefined): node is SceneNode {
  if (!node || node.locked) return false;
  if (node.type === 'text' && node.onPath) return true;
  return hasShapeStyle(node) && node.type !== 'boolean';
}

/** 读取对象的本地锚点（钢笔路径、沿路径文字直接读，基本形状按轮廓换算预览） */
export function subpathsOf(editor: Editor, n: SceneNode): readonly Subpath[] {
  if (n.type === 'path') return n.subpaths;
  if (n.type === 'text' && n.onPath) return n.onPath.subpaths;
  const geometry = pathGeometry(editor.ck, editor.geometry.outlineOf(n));
  if (!geometry) return [];
  const { box } = geometry;
  return geometry.subpaths.map((s) => ({
    closed: s.closed,
    anchors: s.anchors.map((a) => ({
      x: a.x + box.x,
      y: a.y + box.y,
      inX: a.inX + box.x,
      inY: a.inY + box.y,
      outX: a.outX + box.x,
      outY: a.outY + box.y,
    })),
  }));
}

function toScreenFn(editor: Editor, n: SceneNode) {
  const m = worldTransform(editor.store, n.id);
  return (x: number, y: number): Point => {
    const [wx, wy] = applyToPoint(m, x, y);
    return editor.worldToScreen(wx, wy);
  };
}

function toLocalPoint(editor: Editor, n: SceneNode, world: Point): Point | null {
  const inverse = invert(worldTransform(editor.store, n.id));
  if (!inverse) return null;
  const [x, y] = applyToPoint(inverse, world.x, world.y);
  return { x, y };
}

/** 命中节点上的控制柄、锚点或线段（控制柄 > 锚点 > 线段，和 Illustrator 一致） */
export function hitAnchorTarget(editor: Editor, n: SceneNode, e: PointerInfo): AnchorHit | null {
  if (!isAnchorEditable(n)) return null;
  const subpaths = subpathsOf(editor, n);
  const screen = toScreenFn(editor, n);

  for (let s = 0; s < subpaths.length; s++) {
    const anchors = subpaths[s]!.anchors;
    for (let i = 0; i < anchors.length; i++) {
      const a = anchors[i]!;
      const key = anchorKey(s, i);
      for (const which of ['out', 'in'] as const) {
        if (!hasHandle(a, which)) continue;
        const p = which === 'in' ? screen(a.inX, a.inY) : screen(a.outX, a.outY);
        if (Math.hypot(p.x - e.x, p.y - e.y) <= HIT) return { kind: 'handle', key, which };
      }
    }
  }

  for (let s = 0; s < subpaths.length; s++) {
    const anchors = subpaths[s]!.anchors;
    for (let i = 0; i < anchors.length; i++) {
      const p = screen(anchors[i]!.x, anchors[i]!.y);
      if (Math.hypot(p.x - e.x, p.y - e.y) <= HIT) return { kind: 'anchor', key: anchorKey(s, i) };
    }
  }

  const local = toLocalPoint(editor, n, e.world);
  if (!local) return null;
  const world = worldTransform(editor.store, n.id);
  const scale = Math.sqrt(Math.abs(world[0] * world[3] - world[1] * world[2])) * editor.camera.zoom;
  if (scale <= 1e-6) return null;
  const seg = segmentAt(subpaths, local, HIT / scale);
  return seg ? { kind: 'segment', ...seg } : null;
}

/**
 * 可复用的 Illustrator 锚点工具编辑会话：
 * 独立的锚点工具（Shift+C）和钢笔工具按住 Alt 临时切锚点工具共用同一套逻辑：
 * - 单击平滑锚点 → 转尖角（收回两根控制柄）
 * - 按住锚点拖动 → 拉出一对对称新控制柄（按住 Shift 锁 45°，按住 Alt 冻结入柄只拉出柄，按住空格挪动锚点）
 * - 单击控制柄端点 → 收回这一根控制柄（另一根不动）
 * - 按住控制柄端点拖动 → 独立移动该控制柄（默认断开对称，按住 Shift 锁 45°）
 * - 按住直线段或曲线段拖动 → 直接把线段拉弯重塑（按住 Shift 垂直对称拉成圆弧）
 */
export interface AnchorPointSession {
  readonly activeDrag: boolean;
  readonly activeKey: string | null;
  cursorFor(editor: Editor, node: SceneNode, e: PointerInfo): string;
  begin(editor: Editor, node: SceneNode, e: PointerInfo): boolean;
  move(editor: Editor, e: PointerInfo): boolean;
  end(editor: Editor): boolean;
  cancel(editor: Editor): void;
  reset(): void;
  drawHandlesOverlay(ctx: CanvasRenderingContext2D, editor: Editor, node: SceneNode, showAllHandles: boolean): void;
}

export function createAnchorPointSession(): AnchorPointSession {
  let drag: Drag | null = null;
  let grouped: string | null = null;
  let converted = false;
  let lastActiveKey: string | null = null;

  const ensurePath = (editor: Editor, nodeId: NodeId): { node: SceneNode; subpaths: readonly Subpath[] } | null => {
    const n = editor.store.get(nodeId);
    if (!n) return null;
    if (n.type === 'path') return { node: n, subpaths: n.subpaths };
    if (n.type === 'text' && n.onPath) return { node: n, subpaths: n.onPath.subpaths };
    if (!converted) {
      editor.select([n.id]);
      grouped = editor.store.beginGroup();
      editor.commands.run('path.flatten');
      converted = true;
      const flat = editor.store.get(n.id);
      if (flat?.type === 'path') editor.notice('convertedToPath');
      return flat?.type === 'path' ? { node: flat, subpaths: flat.subpaths } : null;
    }
    const flat = editor.store.get(n.id);
    return flat?.type === 'path' ? { node: flat, subpaths: flat.subpaths } : null;
  };

  const endGroup = (editor: Editor): void => {
    if (grouped) {
      grouped = null;
      editor.store.endGroup();
      editor.store.sealHistory();
    }
    converted = false;
  };

  const write = (editor: Editor, nodeId: NodeId, subpaths: readonly Subpath[], mergeKey: string): void => {
    const n = editor.store.get(nodeId);
    if (!n) return;
    editor.store.transact(
      'edit anchors',
      (tx) => {
        if (n.type === 'text' && n.onPath) tx.update(n.id, { onPath: { ...n.onPath, subpaths } });
        else tx.update(n.id, { subpaths });
      },
      { mergeKey },
    );
  };

  const finish = (editor: Editor, nodeId: NodeId, mergeKey: string): void => {
    const n = editor.store.get(nodeId);
    if (n?.type !== 'path') {
      editor.store.sealHistory();
      return;
    }
    const normalized = normalizePath(editor, n, n.subpaths);
    editor.store.transact('edit anchors', (tx) => tx.update(n.id, normalized), { mergeKey });
    editor.store.sealHistory();
  };

  return {
    get activeDrag(): boolean {
      return drag !== null;
    },

    get activeKey(): string | null {
      return lastActiveKey;
    },

    cursorFor(editor, node, e) {
      const hit = hitAnchorTarget(editor, node, e);
      return hit?.kind === 'segment' ? PATH_RESHAPE_CURSOR : ANCHOR_POINT_CURSOR;
    },

    begin(editor, node, e) {
      const hit = hitAnchorTarget(editor, node, e);
      if (!hit) return false;
      const original = subpathsOf(editor, node);
      const local = toLocalPoint(editor, node, e.world);
      if (!local) return false;
      converted = false;
      grouped = null;

      if (hit.kind === 'handle') {
        lastActiveKey = hit.key;
        drag = {
          kind: 'handle',
          nodeId: node.id,
          key: hit.key,
          which: hit.which,
          downX: e.x,
          downY: e.y,
          dragged: false,
          original,
          mergeKey: editor.newMergeKey('anchor-handle'),
        };
        return true;
      }

      if (hit.kind === 'anchor') {
        lastActiveKey = hit.key;
        drag = {
          kind: 'anchor',
          nodeId: node.id,
          key: hit.key,
          downX: e.x,
          downY: e.y,
          dragged: false,
          broken: false,
          spaceDelta: { x: 0, y: 0 },
          lastLocal: local,
          original,
          mergeKey: editor.newMergeKey('anchor-convert'),
        };
        return true;
      }

      drag = {
        kind: 'segment',
        nodeId: node.id,
        sub: hit.sub,
        index: hit.index,
        t: hit.t,
        downX: e.x,
        downY: e.y,
        startLocal: local,
        dragged: false,
        original,
        mergeKey: editor.newMergeKey('anchor-reshape'),
      };
      return true;
    },

    move(editor, e) {
      if (!drag || !e.down) return false;
      const n = editor.store.get(drag.nodeId);
      if (!n) return true;
      const moved = Math.hypot(e.x - drag.downX, e.y - drag.downY) >= DRAG_THRESHOLD;
      if (!drag.dragged && !moved) return true;

      const path = ensurePath(editor, drag.nodeId);
      if (!path) return true;
      if (!drag.dragged) {
        drag.dragged = true;
        // 首次转为路径后以新路径坐标为准（通常与预览一致）
        if (converted) drag.original = path.subpaths;
      }

      const local = toLocalPoint(editor, path.node, e.world);
      if (!local) return true;

      if (drag.kind === 'handle') {
        const [s, i] = parseKey(drag.key);
        const a = drag.original[s]?.anchors[i];
        if (!a) return true;
        const target = e.shift ? constrain45(a, local) : local;
        // 锚点工具拖控制柄默认断开对称，只动这一根
        write(editor, drag.nodeId, moveHandle(drag.original, drag.key, drag.which, target, true), drag.mergeKey);
        return true;
      }

      if (drag.kind === 'anchor') {
        const [s, i] = parseKey(drag.key);
        const origA = drag.original[s]?.anchors[i];
        if (!origA) return true;

        if (e.space) {
          drag.spaceDelta = {
            x: drag.spaceDelta.x + local.x - drag.lastLocal.x,
            y: drag.spaceDelta.y + local.y - drag.lastLocal.y,
          };
          drag.lastLocal = local;
          const shifted = moveAnchors(drag.original, new Set([drag.key]), drag.spaceDelta.x, drag.spaceDelta.y);
          const curA = shifted[s]!.anchors[i]!;
          const handle = e.shift ? constrain45(curA, local) : local;
          write(editor, drag.nodeId, pullHandles(shifted, drag.key, handle, { breakIn: drag.broken }), drag.mergeKey);
          return true;
        }

        drag.lastLocal = local;
        const base =
          drag.spaceDelta.x !== 0 || drag.spaceDelta.y !== 0
            ? moveAnchors(drag.original, new Set([drag.key]), drag.spaceDelta.x, drag.spaceDelta.y)
            : drag.original;
        const curA = base[s]!.anchors[i]!;
        const handle = e.shift ? constrain45(curA, local) : local;
        if (e.alt) {
          // 拖动中途按下 Alt：冻结当前 in 手柄，只动 out
          if (!drag.broken) {
            drag.broken = true;
            const live = subpathsOf(editor, path.node);
            const liveA = live[s]?.anchors[i];
            if (liveA) {
              const delta = drag.spaceDelta;
              drag.original = drag.original.map((sub, si) =>
                si !== s
                  ? sub
                  : {
                      ...sub,
                      anchors: sub.anchors.map((anc, ai) =>
                        ai !== i ? anc : { ...anc, inX: liveA.inX - delta.x, inY: liveA.inY - delta.y },
                      ),
                    },
              );
            }
          }
        }
        const source =
          drag.spaceDelta.x !== 0 || drag.spaceDelta.y !== 0
            ? moveAnchors(drag.original, new Set([drag.key]), drag.spaceDelta.x, drag.spaceDelta.y)
            : drag.original;
        write(editor, drag.nodeId, pullHandles(source, drag.key, handle, { breakIn: drag.broken }), drag.mergeKey);
        return true;
      }

      if (drag.kind === 'segment') {
        const delta = { x: local.x - drag.startLocal.x, y: local.y - drag.startLocal.y };
        write(
          editor,
          drag.nodeId,
          reshapeSegment(drag.original, drag.sub, drag.index, drag.t, delta, {
            symmetric: e.shift,
            mouse: local,
            keepSmooth: false,
          }),
          drag.mergeKey,
        );
        return true;
      }

      return true;
    },

    end(editor) {
      if (!drag) return false;
      const finished = drag;
      drag = null;

      if (!finished.dragged) {
        if (finished.kind === 'anchor') {
          // 单击平滑锚点 → 转尖角（去掉两根控制柄）；本身已是尖角则不改
          const [s, i] = parseKey(finished.key);
          const a = finished.original[s]?.anchors[i];
          if (a && isSmooth(a)) {
            const path = ensurePath(editor, finished.nodeId);
            if (path) {
              write(editor, finished.nodeId, setAnchorCorner(path.subpaths, finished.key), finished.mergeKey);
              finish(editor, finished.nodeId, finished.mergeKey);
              endGroup(editor);
            }
          }
        } else if (finished.kind === 'handle') {
          // 单击控制柄端点 → 只收回这一根控制柄，另一根保留
          const path = ensurePath(editor, finished.nodeId);
          if (path) {
            write(
              editor,
              finished.nodeId,
              retractHandle(path.subpaths, finished.key, finished.which),
              finished.mergeKey,
            );
            finish(editor, finished.nodeId, finished.mergeKey);
            endGroup(editor);
          }
        }
        editor.requestRender();
        return true;
      }

      finish(editor, finished.nodeId, finished.mergeKey);
      endGroup(editor);
      editor.requestRender();
      return true;
    },

    cancel(editor) {
      if (!drag) return;
      const cancelled = drag;
      drag = null;
      if (grouped) {
        editor.store.abandon(grouped);
        endGroup(editor);
      } else if (cancelled.dragged) {
        editor.store.abandon(cancelled.mergeKey);
      }
      converted = false;
      editor.requestRender();
    },

    reset() {
      drag = null;
      grouped = null;
      converted = false;
      lastActiveKey = null;
    },

    drawHandlesOverlay(ctx, editor, node, showAllHandles) {
      if (!isAnchorEditable(node)) return;
      const subpaths = subpathsOf(editor, node);
      const screen = toScreenFn(editor, node);
      ctx.save();
      ctx.strokeStyle = editor.theme.accent;
      ctx.lineWidth = 1;

      // 路径轮廓
      ctx.beginPath();
      for (const s of subpaths) {
        const first = s.anchors[0];
        if (!first) continue;
        const p0 = screen(first.x, first.y);
        ctx.moveTo(p0.x, p0.y);
        const count = s.closed ? s.anchors.length : s.anchors.length - 1;
        for (let i = 0; i < count; i++) {
          const a = s.anchors[i]!;
          const b = s.anchors[(i + 1) % s.anchors.length]!;
          const c1 = screen(a.outX, a.outY);
          const c2 = screen(b.inX, b.inY);
          const p = screen(b.x, b.y);
          ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, p.x, p.y);
        }
        if (s.closed) ctx.closePath();
      }
      ctx.stroke();

      // 控制柄（只画非零控制柄）
      if (showAllHandles) {
        subpaths.forEach((s, si) =>
          s.anchors.forEach((a, i) => {
            const key = anchorKey(si, i);
            const p = screen(a.x, a.y);
            const emphasized = key === lastActiveKey || (drag?.kind === 'segment' && drag.sub === si);
            ctx.globalAlpha = emphasized ? 1 : 0.72;
            for (const which of ['in', 'out'] as const) {
              if (!hasHandle(a, which)) continue;
              const h = which === 'in' ? screen(a.inX, a.inY) : screen(a.outX, a.outY);
              ctx.beginPath();
              ctx.moveTo(p.x, p.y);
              ctx.lineTo(h.x, h.y);
              ctx.stroke();
              ctx.beginPath();
              ctx.arc(h.x, h.y, 3.5, 0, Math.PI * 2);
              ctx.fillStyle = editor.theme.handleFill;
              ctx.fill();
              ctx.stroke();
            }
          }),
        );
        ctx.globalAlpha = 1;
      }

      // 锚点：当前活跃的实心，其余空心
      subpaths.forEach((s, si) =>
        s.anchors.forEach((a, i) => {
          const p = screen(a.x, a.y);
          const on = anchorKey(si, i) === lastActiveKey;
          ctx.fillStyle = on ? editor.theme.accent : editor.theme.handleFill;
          ctx.fillRect(p.x - ANCHOR_SIZE / 2, p.y - ANCHOR_SIZE / 2, ANCHOR_SIZE, ANCHOR_SIZE);
          ctx.strokeRect(p.x - ANCHOR_SIZE / 2 + 0.5, p.y - ANCHOR_SIZE / 2 + 0.5, ANCHOR_SIZE - 1, ANCHOR_SIZE - 1);
        }),
      );
      ctx.restore();
    },
  };
}

/**
 * 独立的锚点工具（Shift+C，Illustrator 的 Anchor Point Tool）：
 * 单击锚点转尖角，按住锚点拖出对称控制柄，单击控制柄收回单根，拖动控制柄独立断开调整，
 * 拖动直线段或曲线段直接拉弯重塑（按住 Shift 垂直对称拉成圆弧）
 */
export function createAnchorPointTool(): Tool {
  const session = createAnchorPointSession();
  let target: NodeId | null = null;

  const node = (editor: Editor): SceneNode | undefined => {
    if (target && !editor.selection.includes(target)) target = null;
    if (!target) {
      const selected = editor.selectedNodes();
      if (selected.length === 1 && isAnchorEditable(selected[0])) target = selected[0]!.id;
    }
    return target ? editor.store.get(target) : undefined;
  };

  return {
    id: 'anchor',
    cursor: ANCHOR_POINT_CURSOR,
    dragHint: () => (session.activeDrag ? 'anchor' : null),

    onActivate(editor) {
      session.reset();
      target = null;
      node(editor);
      editor.requestRender();
    },

    onDeactivate() {
      session.reset();
      target = null;
    },

    onPointerDown(e, editor) {
      const n = node(editor);
      if (n && session.begin(editor, n, e)) {
        editor.requestRender();
        return;
      }
      // 没点中当前路径的锚点/控制柄/线段：深选点到的另一个可编辑对象，方便直接改它
      const deep = editor.pickDeep(e.world);
      if (deep && isAnchorEditable(deep)) {
        editor.select([deep.id]);
        target = deep.id;
        session.reset();
        session.begin(editor, deep, e);
        editor.requestRender();
        return;
      }
      if (!deep) {
        target = null;
        session.reset();
        editor.clearSelection();
      }
    },

    onPointerMove(e, editor) {
      if (e.down && session.activeDrag) {
        session.move(editor, e);
        return;
      }
      const n = node(editor);
      editor.setCursor(n ? session.cursorFor(editor, n, e) : ANCHOR_POINT_CURSOR);
    },

    onPointerUp(_e, editor) {
      session.end(editor);
    },

    onCancel(editor) {
      session.cancel(editor);
    },

    onKeyDown(event, editor) {
      if (event.key === 'Escape' || event.key === 'Enter') {
        editor.setTool('select');
        return true;
      }
      return false;
    },

    drawOverlay(ctx, editor) {
      const n = node(editor);
      if (!n) return;
      session.drawHandlesOverlay(ctx, editor, n, true);
    },
  };
}
