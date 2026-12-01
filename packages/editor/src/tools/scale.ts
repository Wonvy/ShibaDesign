import { topLevelOnly, type NodeId, type Point, type Rect, type SceneNode } from '@shiba/core';
import type { Editor } from '../editor';
import { drawPill, formatNumber } from '../overlay-guides';
import { captureOriginals, handleCursor, textBoxOf, type Handle } from '../resize';
import { scaleUniform } from '../scale';
import type { Tool } from './tool';

const MIN_SCALE = 0.01;

const xy = (p: Point): [number, number] => [p.x, p.y];

interface Drag {
  pivot: Point;
  start: number;
  /** 从控制柄拖的：按指针在"中心 → 控制柄"这条线上的投影算比例（不是到中心的距离），见 onPointerDown */
  axis: Point | null;
  from: Rect;
  ids: NodeId[];
  originals: Map<NodeId, SceneNode>;
  key: string;
  at: Point;
  k: number;
}

/** 缩放中心的标记：一个小十字加圆圈，屏幕像素 */
const MARK = 6;

/** Alt 单击定下的缩放中心，和定下时的选择（选择变了就作废）。属性面板里输入比例时也用它（见 scaleOrigin） */
const origins = new WeakMap<Editor, { point: Point; selection: string }>();

/** 缩放工具上 Alt 单击定下的缩放中心；没定过、或者选择已经变了时是 null（用选区中心） */
export function scaleOrigin(editor: Editor): Point | null {
  const origin = origins.get(editor);
  return origin && origin.selection === editor.selection.join(',') ? origin.point : null;
}

/** 控制柄在选区框上的位置：四个角，或者两个角的中点。corners 依次是左上、右上、右下、左下 */
function handlePoint(corners: readonly Point[], handle: Handle): Point {
  const at = (i: number) => corners[i]!;
  const mid = (i: number, j: number) => ({ x: (at(i).x + at(j).x) / 2, y: (at(i).y + at(j).y) / 2 });
  switch (handle) {
    case 'nw':
      return at(0);
    case 'ne':
      return at(1);
    case 'se':
      return at(2);
    case 'sw':
      return at(3);
    case 'n':
      return mid(0, 1);
    case 'e':
      return mid(1, 2);
    case 's':
      return mid(2, 3);
    case 'w':
      return mid(3, 0);
  }
}

const OPPOSITE: Record<Handle, Handle> = { nw: 'se', n: 's', ne: 'sw', e: 'w', se: 'nw', s: 'n', sw: 'ne', w: 'e' };

/**
 * 从控制柄拖的时候按多少比例缩放：指针在"缩放中心 → 控制柄"这条线上的投影，除以控制柄原来离中心的距离。
 * 拖边上的控制柄时只看垂直于这条边的方向，拖角上的看对角线方向，都是等比的
 */
export function handleScale(pivot: Point, handle: Point, pointer: Point): number {
  const ax = handle.x - pivot.x;
  const ay = handle.y - pivot.y;
  const length2 = ax * ax + ay * ay;
  if (length2 < 1e-12) return 1;
  return ((pointer.x - pivot.x) * ax + (pointer.y - pivot.y) * ay) / length2;
}

/**
 * 缩放工具（K）：在画布上按住拖动，选中的对象等比缩放，描边、圆角、字号跟着按比例变。
 * 缩放中心默认是选区中心，按住 Alt 单击可以换一个中心（换了选择就回到选区中心）。拖动时显示百分比，Esc 取消。
 * 拖选区的控制柄也是等比缩放：中心是对面的角（边），按住 Alt 时是选区中心
 */
export function createScaleTool(): Tool {
  let drag: Drag | null = null;

  const pivotOf = (editor: Editor, from: Rect): Point =>
    scaleOrigin(editor) ?? { x: from.x + from.w / 2, y: from.y + from.h / 2 };

  return {
    id: 'scale',
    cursor: 'nwse-resize',

    onDeactivate(editor) {
      drag = null;
      origins.delete(editor);
    },

    onCancel(editor) {
      if (drag) editor.store.abandon(drag.key);
      drag = null;
    },

    onPointerDown(e, editor) {
      const from = editor.selectionBounds();
      if (!from) return;
      const { store } = editor;
      const ids = topLevelOnly(store, editor.selection).filter((id) => {
        const node = store.get(id);
        return node !== undefined && !node.locked;
      });
      if (ids.length === 0) return;
      // 按在选区的控制柄上：对面的角（边）不动，按住 Alt 时中心不动
      const hit = editor.overlayLayer?.hitHandle(e.x, e.y);
      const frame = hit?.kind === 'resize' ? editor.selectionFrame() : null;
      let pivot: Point;
      let axis: Point | null = null;
      if (hit?.kind === 'resize' && frame) {
        axis = handlePoint(frame.corners, hit.handle);
        pivot = e.alt
          ? { x: from.x + from.w / 2, y: from.y + from.h / 2 }
          : handlePoint(frame.corners, OPPOSITE[hit.handle]);
      } else {
        if (e.alt) {
          origins.set(editor, { point: e.world, selection: editor.selection.join(',') });
          editor.requestRender();
          return;
        }
        pivot = pivotOf(editor, from);
      }
      const start = Math.hypot(e.world.x - pivot.x, e.world.y - pivot.y);
      if (start < 1e-6) return;
      const textWidth = textBoxOf(editor.textLayouts);
      drag = {
        pivot,
        start,
        axis,
        from,
        ids,
        originals: captureOriginals(store, ids, textWidth),
        key: editor.newMergeKey('scale'),
        at: { x: e.x, y: e.y },
        k: 1,
      };
    },

    onPointerMove(e, editor) {
      if (!e.down) {
        // 指到控制柄上时换成控制柄的指针，提示可以从这里拖
        const hit = editor.selection.length > 0 ? editor.overlayLayer?.hitHandle(e.x, e.y) : null;
        editor.setCursor(
          hit?.kind === 'resize' ? handleCursor(hit.handle, editor.overlayLayer?.frameAngle() ?? 0) : 'nwse-resize',
        );
        return;
      }
      if (!drag) return;
      const current = drag;
      const k = Math.max(
        MIN_SCALE,
        current.axis
          ? handleScale(current.pivot, current.axis, e.world)
          : Math.hypot(e.world.x - current.pivot.x, e.world.y - current.pivot.y) / current.start,
      );
      current.k = k;
      current.at = { x: e.x, y: e.y };
      const { store } = editor;
      store.transact(
        'scale',
        (tx) =>
          scaleUniform(
            tx,
            store,
            current.originals,
            current.ids,
            current.from,
            current.pivot,
            k,
            editor.view.scaleByConstraints,
          ),
        { mergeKey: current.key },
      );
    },

    onPointerUp(_e, editor) {
      if (drag) editor.store.sealHistory();
      drag = null;
    },

    drawOverlay(ctx, editor) {
      const from = drag?.from ?? editor.selectionBounds();
      if (from) {
        const p = editor.worldToScreen(...xy(drag?.pivot ?? pivotOf(editor, from)));
        ctx.save();
        ctx.strokeStyle = editor.theme.accent;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(p.x, p.y, MARK / 2, 0, Math.PI * 2);
        ctx.moveTo(p.x - MARK, p.y);
        ctx.lineTo(p.x + MARK, p.y);
        ctx.moveTo(p.x, p.y - MARK);
        ctx.lineTo(p.x, p.y + MARK);
        ctx.stroke();
        ctx.restore();
      }
      if (!drag) return;
      drawPill(ctx, `${formatNumber(drag.k * 100)}%`, drag.at.x + 24, drag.at.y + 18, editor.theme.accent);
    },
  };
}
