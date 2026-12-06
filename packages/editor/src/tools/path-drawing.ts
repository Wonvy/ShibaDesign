import type { Anchor, Point } from '@shiba/core';
import type { Editor } from '../editor';
import { constrain45, hasHandle } from '../path-edit';
import { snapPoint, snapToPoints } from '../snap';
import type { PointerInfo } from '../types';
import { ANCHOR_POINT_CURSOR, PEN_CLOSE_CURSOR, PEN_CONVERT_CURSOR, PEN_CURSOR, PEN_START_CURSOR } from './cursors';
import type { Tool } from './tool';

const CLOSE_RADIUS = 8;
const HANDLE_HIT = 7;
const DRAG_THRESHOLD = 3;

/** 从已有开放路径端点接着画时，由 editExisting 返回的续画上下文 */
export interface ContinuedPath {
  /** 要接着画的锚点列表（世界坐标，最后一个是正在继续的端点） */
  anchors: Anchor[];
  /** 退格时至少保留的锚点数（默认 1） */
  fixed?: number;
  /** 按下该端点时进入尾点拖动（按住直接拉出新的出控制柄，单击则直接进入续画） */
  pullOut?: boolean;
}

export interface PathDrawingOptions {
  id: string;
  /**
   * 开始画时就定下来的第一个锚点（世界坐标），比如动作路径从对象中心出发。
   * 不提供或返回 null 时，第一次单击放下第一个锚点
   */
  start?(editor: Editor): Point | null;
  /**
   * 画完了：锚点是世界坐标，至少两个。点回第一个锚点是闭合路径，
   * 按回车、按 Esc、再按 P、换工具是开放路径
   */
  finish(editor: Editor, anchors: Anchor[], closed: boolean): void;
  /** 什么都没画（不到两个锚点）就结束了 */
  cancel?(editor: Editor): void;
  /**
   * 还没开始画的时候按下：
   * - 返回 true：已由已有路径逻辑处理（加/删锚点，或按 Alt 进入锚点工具拖动）
   * - 返回 ContinuedPath：从已有开放路径的端点接着画
   * - 返回 false / null：开始画新路径
   */
  editExisting?(editor: Editor, e: PointerInfo): boolean | ContinuedPath | null;
  /** 已有路径拖动中（例如钢笔按住 Alt 临时切锚点工具）的移动、松手、取消 */
  onExistingMove?(editor: Editor, e: PointerInfo): boolean;
  onExistingUp?(editor: Editor, e: PointerInfo): boolean;
  onExistingCancel?(editor: Editor): void;
  /** 还没开始画时鼠标停在这里的指针样子；null 用默认的钢笔指针 */
  hoverCursor?(editor: Editor, e: PointerInfo): string | null;
  /** 还没开始画时额外画的叠加层（例如选中路径的锚点，按住 Alt 时显示控制柄） */
  drawExistingOverlay?(ctx: CanvasRenderingContext2D, editor: Editor, altHeld: boolean): void;
}

type Drag =
  | {
      kind: 'new';
      downX: number;
      downY: number;
      dragged: boolean;
      broken: boolean;
      lastPointer: Point;
    }
  | {
      kind: 'last';
      downX: number;
      downY: number;
      dragged: boolean;
      origOut: Point;
      /** 从已有开放路径端点刚点下续画时，纯单击保留原出柄只进入续画，不误收回 */
      preserveOnClick: boolean;
    }
  | {
      kind: 'close';
      downX: number;
      downY: number;
      dragged: boolean;
      broken: boolean;
      orig: Anchor;
      lastPointer: Point;
    }
  | {
      kind: 'convert-anchor';
      index: number;
      downX: number;
      downY: number;
      dragged: boolean;
      broken: boolean;
      orig: Anchor;
      lastPointer: Point;
    }
  | {
      kind: 'edit-handle';
      index: number;
      which: 'in' | 'out';
      downX: number;
      downY: number;
      dragged: boolean;
      breakSymmetry: boolean;
      orig: Anchor;
    }
  | {
      kind: 'move-anchor';
      index: number;
      start: Point;
      orig: Anchor;
    };

const corner = (p: Point): Anchor => ({ x: p.x, y: p.y, inX: p.x, inY: p.y, outX: p.x, outY: p.y });
const cloneAnchor = (a: Anchor): Anchor => ({ ...a });

/** 判断某锚点的两根控制柄是否都存在且共线相反（平滑连续） */
function isCollinearSmooth(a: Anchor): boolean {
  const v1x = a.inX - a.x;
  const v1y = a.inY - a.y;
  const v2x = a.outX - a.x;
  const v2y = a.outY - a.y;
  const l1 = Math.hypot(v1x, v1y);
  const l2 = Math.hypot(v2x, v2y);
  if (l1 <= 1e-6 || l2 <= 1e-6) return false;
  const cross = v1x * v2y - v1y * v2x;
  return Math.abs(cross) < 1e-5 * (l1 * l2 + 1) && v1x * v2x + v1y * v2y < 0;
}

/**
 * 按 Adobe Illustrator 钢笔工具规范绘制路径（钢笔工具和画动作路径工具共用）：
 * - 单击放尖角锚点，按住拖动拉出对称曲线控制柄；拖动手柄时按住 Alt 折断对称只动出柄（松开 Alt 不弹回），
 *   按住 Shift 锁定 45° 方向，按住空格整体挪动正在放的锚点及控制柄
 * - 悬停在当前最后一个锚点显示折角角标：单击收回出控制柄（不结束路径，方便切回直线或尖角），
 *   按住拖动从尾点拉出新的出控制柄（保留进控制柄不动）
 * - 悬停在起点显示圆圈角标：单击按原有控制柄闭合路径；按住拖动对称调整闭合点控制柄；
 *   闭合拖动时按住 Alt 恢复并锁定起点的出控制柄、只调进控制柄；按住空格平移起点
 * - 绘制过程中按住 Alt 临时切为锚点工具：悬停已有锚点/控制柄显示折角光标，可点击/拖动转换任意锚点或独立调整/收回控制柄
 * - 绘制过程中按住 Ctrl/⌘ 点击已有锚点或控制柄可临时挪动它们；点空白处则禁用吸附落点
 * - 按回车 / Esc / 再按 P 结束开放路径；退格删除最后一个锚点
 */
export function createPathDrawingTool(options: PathDrawingOptions): Tool {
  let anchors: Anchor[] = [];
  /** 退格能保留的最少锚点数（0 或 1） */
  let fixed = 0;
  let drag: Drag | null = null;
  let existingDragging = false;
  let hover: Point | null = null;
  let hoverShift = false;
  let hoverAlt = false;
  let hoverMod = false;
  /** 正在绘制时临时编辑过的锚点下标，用来决定画哪些锚点的控制柄 */
  let activeIndex: number | null = null;

  const reset = (): void => {
    anchors = [];
    fixed = 0;
    drag = null;
    existingDragging = false;
    hover = null;
    activeIndex = null;
  };

  const begin = (editor: Editor): void => {
    reset();
    const start = options.start?.(editor) ?? null;
    if (start) {
      anchors = [corner(start)];
      fixed = 1;
    }
  };

  const isNear = (editor: Editor, point: Point, e: PointerInfo, radius = CLOSE_RADIUS): boolean => {
    const s = editor.worldToScreen(point.x, point.y);
    return Math.hypot(s.x - e.x, s.y - e.y) <= radius;
  };

  /** 还没落第一点时的默认光标：新建路径带星号 *（Illustrator 样式），已有固定起点（如动作路径）用纯钢笔 */
  const idleCursor = (): string => (fixed === 0 && !options.start ? PEN_START_CURSOR : PEN_CURSOR);

  const end = (editor: Editor, closed: boolean): void => {
    const points = anchors;
    reset();
    if (points.length >= 2) options.finish(editor, points, closed);
    else options.cancel?.(editor);
    editor.setCursor(idleCursor());
  };

  /** 当前画面上可见的控制柄下标集合（末点、上一点、正在编辑/闭合的点，以及按 Alt 时的所有点） */
  const visibleHandleIndices = (): number[] => {
    if (anchors.length === 0) return [];
    if (hoverAlt || hoverMod) return anchors.map((_, i) => i);
    const set = new Set<number>();
    set.add(anchors.length - 1);
    if (anchors.length >= 2) set.add(anchors.length - 2);
    if (activeIndex !== null && activeIndex < anchors.length) set.add(activeIndex);
    if (drag?.kind === 'close') set.add(0);
    if (drag?.kind === 'convert-anchor' || drag?.kind === 'edit-handle' || drag?.kind === 'move-anchor') {
      set.add(drag.index);
    }
    if (hover && anchors.length >= 2) {
      const first = anchors[0]!;
      if (hasHandle(first, 'in') || hasHandle(first, 'out')) set.add(0);
    }
    return [...set];
  };

  /** 命中当前正在绘制的路径上的可见控制柄端点 */
  const hitDrawingHandle = (editor: Editor, e: PointerInfo): { index: number; which: 'in' | 'out' } | null => {
    const indices = visibleHandleIndices();
    for (let k = indices.length - 1; k >= 0; k--) {
      const i = indices[k]!;
      const a = anchors[i];
      if (!a) continue;
      for (const which of ['out', 'in'] as const) {
        if (!hasHandle(a, which)) continue;
        const p = which === 'in' ? { x: a.inX, y: a.inY } : { x: a.outX, y: a.outY };
        if (isNear(editor, p, e, HANDLE_HIT)) return { index: i, which };
      }
    }
    return null;
  };

  /** 命中当前正在绘制的路径上的某个锚点（从后往前找） */
  const hitDrawingAnchor = (editor: Editor, e: PointerInfo): number | null => {
    for (let i = anchors.length - 1; i >= 0; i--) {
      if (isNear(editor, anchors[i]!, e, CLOSE_RADIUS)) return i;
    }
    return null;
  };

  /** 解析当前落点世界坐标（含 Shift 45° 约束与吸附） */
  const resolvePoint = (editor: Editor, e: PointerInfo, last: Anchor | undefined): Point => {
    if (e.shift && last) return constrain45(last, e.world);
    if (editor.snapping && !e.mod) {
      const onPoint = snapToPoints(editor.pointTargets(), e.world, editor.snapThreshold);
      return onPoint
        ? onPoint.point
        : snapPoint(editor.snapTargets([]), e.world, {
            threshold: editor.snapThreshold,
            pixels: editor.view.snapPixels,
          }).point;
    }
    return e.world;
  };

  /** 更新绘制中的悬停光标（实时随位置和 Alt/Ctrl 切换） */
  const updateHoverCursor = (editor: Editor, e: PointerInfo): void => {
    if (anchors.length > fixed) {
      if (e.alt) {
        if (hitDrawingHandle(editor, e) || hitDrawingAnchor(editor, e) !== null) {
          editor.setCursor(ANCHOR_POINT_CURSOR);
          return;
        }
      }
      if (e.mod) {
        if (hitDrawingHandle(editor, e) || hitDrawingAnchor(editor, e) !== null) {
          editor.setCursor('pointer');
          return;
        }
      }
      const first = anchors[0];
      const last = anchors[anchors.length - 1];
      if (first && anchors.length >= 2 && isNear(editor, first, e)) {
        editor.setCursor(PEN_CLOSE_CURSOR);
        return;
      }
      if (last && isNear(editor, last, e)) {
        editor.setCursor(PEN_CONVERT_CURSOR);
        return;
      }
      editor.setCursor(PEN_CURSOR);
      return;
    }
    if (options.hoverCursor) {
      editor.setCursor(options.hoverCursor(editor, e) ?? idleCursor());
    } else {
      editor.setCursor(idleCursor());
    }
  };

  return {
    id: options.id,
    // 笔尖的样子：未开始画时带星号 *，开始画后纯钢笔；按 Caps Lock 换成精确中空十字准星（见 cursors.ts）
    cursor: options.start ? PEN_CURSOR : PEN_START_CURSOR,
    dragHint: () => (drag || existingDragging ? 'pen' : null),

    onActivate(editor) {
      begin(editor);
      editor.requestRender();
    },

    onDeactivate(editor) {
      editor.setSnapFeedback(null);
      if (existingDragging) {
        options.onExistingCancel?.(editor);
        existingDragging = false;
      }
      // 换工具时画到一半的路径照样保存
      if (anchors.length > fixed) end(editor, false);
      else reset();
    },

    onPointerDown(e, editor) {
      hover = e.world;
      hoverShift = e.shift;
      hoverAlt = e.alt;
      hoverMod = e.mod;

      // 还没开始画时：先交给已有路径编辑（加/删锚点、开放路径端点续画、按 Alt 临时切锚点工具）
      if (anchors.length === fixed && options.editExisting) {
        const result = options.editExisting(editor, e);
        if (result === true) {
          existingDragging = true;
          return;
        }
        if (result && typeof result === 'object') {
          anchors = result.anchors.map(cloneAnchor);
          fixed = result.fixed ?? 1;
          activeIndex = anchors.length - 1;
          if (result.pullOut && anchors.length > 0) {
            const tail = anchors[anchors.length - 1]!;
            drag = {
              kind: 'last',
              downX: e.x,
              downY: e.y,
              dragged: false,
              origOut: { x: tail.outX, y: tail.outY },
              preserveOnClick: true,
            };
          }
          editor.setCursor(PEN_CURSOR);
          return;
        }
      }

      const first = anchors[0];
      const last = anchors[anchors.length - 1];

      // 1. 绘制过程中按住 Alt：临时锚点工具（调控制柄、转换锚点、按 Alt 闭合起点）
      if (anchors.length > 0 && e.alt) {
        const hitHandle = hitDrawingHandle(editor, e);
        if (hitHandle) {
          const a = anchors[hitHandle.index]!;
          activeIndex = hitHandle.index;
          drag = {
            kind: 'edit-handle',
            index: hitHandle.index,
            which: hitHandle.which,
            downX: e.x,
            downY: e.y,
            dragged: false,
            breakSymmetry: true,
            orig: cloneAnchor(a),
          };
          editor.setCursor(ANCHOR_POINT_CURSOR);
          return;
        }
        // 按住 Alt 点击起点（≥2 个锚点）：闭合路径并保持起点的 out 控制柄不动，只调 in 控制柄
        if (first && anchors.length >= 2 && isNear(editor, first, e)) {
          activeIndex = 0;
          drag = {
            kind: 'close',
            downX: e.x,
            downY: e.y,
            dragged: false,
            broken: true,
            orig: cloneAnchor(first),
            lastPointer: e.world,
          };
          editor.setCursor(PEN_CLOSE_CURSOR);
          return;
        }
        // 按住 Alt 点击当前最后一个锚点：收回或重新拉出它的出控制柄（不动进控制柄）
        if (last && anchors.length > fixed && isNear(editor, last, e)) {
          activeIndex = anchors.length - 1;
          drag = {
            kind: 'last',
            downX: e.x,
            downY: e.y,
            dragged: false,
            origOut: { x: last.outX, y: last.outY },
            preserveOnClick: false,
          };
          editor.setCursor(ANCHOR_POINT_CURSOR);
          return;
        }
        // 按住 Alt 点击更早的锚点：临时锚点工具（单击转尖角，拖动拉对称控制柄）
        const hitIdx = hitDrawingAnchor(editor, e);
        if (hitIdx !== null) {
          activeIndex = hitIdx;
          drag = {
            kind: 'convert-anchor',
            index: hitIdx,
            downX: e.x,
            downY: e.y,
            dragged: false,
            broken: false,
            orig: cloneAnchor(anchors[hitIdx]!),
            lastPointer: e.world,
          };
          editor.setCursor(ANCHOR_POINT_CURSOR);
          return;
        }
      }

      // 2. 绘制过程中按住 Ctrl/⌘ 且点中已有锚点或控制柄：临时移动锚点 / 联动调整控制柄
      if (anchors.length > 0 && e.mod) {
        const hitHandle = hitDrawingHandle(editor, e);
        if (hitHandle) {
          const a = anchors[hitHandle.index]!;
          activeIndex = hitHandle.index;
          drag = {
            kind: 'edit-handle',
            index: hitHandle.index,
            which: hitHandle.which,
            downX: e.x,
            downY: e.y,
            dragged: false,
            breakSymmetry: false,
            orig: cloneAnchor(a),
          };
          return;
        }
        const hitIdx = hitDrawingAnchor(editor, e);
        if (hitIdx !== null) {
          activeIndex = hitIdx;
          drag = {
            kind: 'move-anchor',
            index: hitIdx,
            start: e.world,
            orig: cloneAnchor(anchors[hitIdx]!),
          };
          return;
        }
      }

      // 3. 点回起点（≥2 个锚点）：进入闭合拖动（单击直接闭合；按住拖动调整闭合点对称手柄；按 Alt 只调进控制柄）
      if (first && anchors.length >= 2 && isNear(editor, first, e)) {
        activeIndex = 0;
        drag = {
          kind: 'close',
          downX: e.x,
          downY: e.y,
          dragged: false,
          broken: false,
          orig: cloneAnchor(first),
          lastPointer: e.world,
        };
        editor.setCursor(PEN_CLOSE_CURSOR);
        return;
      }

      // 4. 点在当前最后一个锚点上（Illustrator 核心行为）：
      //    单击 → 收回出控制柄（不结束路径）；按住拖动 → 拉出新的出控制柄（保留进控制柄不动）
      if (last && anchors.length > fixed && isNear(editor, last, e)) {
        activeIndex = anchors.length - 1;
        drag = {
          kind: 'last',
          downX: e.x,
          downY: e.y,
          dragged: false,
          origOut: { x: last.outX, y: last.outY },
          preserveOnClick: false,
        };
        editor.setCursor(PEN_CONVERT_CURSOR);
        return;
      }

      // 5. 在空白处放新锚点
      const at = resolvePoint(editor, e, last);
      anchors.push(corner(at));
      activeIndex = anchors.length - 1;
      drag = {
        kind: 'new',
        downX: e.x,
        downY: e.y,
        dragged: false,
        broken: e.alt,
        lastPointer: e.world,
      };
      editor.setCursor(PEN_CURSOR);
    },

    onPointerMove(e, editor) {
      hover = e.world;
      hoverShift = e.shift;
      hoverAlt = e.alt;
      hoverMod = e.mod;

      if (existingDragging && e.down) {
        options.onExistingMove?.(editor, e);
        return;
      }

      if (!e.down) {
        updateHoverCursor(editor, e);
        const onPoint =
          editor.snapping && !e.mod ? snapToPoints(editor.pointTargets(), e.world, editor.snapThreshold) : null;
        editor.setSnapFeedback(onPoint ? { lines: [], spacing: [], points: [onPoint.point] } : null);
        // 正在画或选中了路径（按 Alt 显示控制柄）时重画叠加层
        editor.requestRender();
        return;
      }

      if (!drag) return;

      if (drag.kind === 'new') {
        const last = anchors[anchors.length - 1];
        if (!last) return;
        if (e.space) {
          const dx = e.world.x - drag.lastPointer.x;
          const dy = e.world.y - drag.lastPointer.y;
          last.x += dx;
          last.y += dy;
          last.inX += dx;
          last.inY += dy;
          last.outX += dx;
          last.outY += dy;
          const s = editor.worldToScreen(e.world.x, e.world.y);
          const prevS = editor.worldToScreen(drag.lastPointer.x, drag.lastPointer.y);
          drag.downX += s.x - prevS.x;
          drag.downY += s.y - prevS.y;
          drag.lastPointer = e.world;
          editor.requestRender();
          return;
        }
        if (drag.dragged || Math.hypot(e.x - drag.downX, e.y - drag.downY) >= DRAG_THRESHOLD) {
          drag.dragged = true;
          const handle = e.shift ? constrain45(last, e.world) : e.world;
          // 拖动过程中按下 Alt 折断对称后，冻结进控制柄；本次拖动内松开 Alt 也不弹回，避免毁掉前一段曲线
          if (e.alt) drag.broken = true;
          editor.setCursor(e.alt ? ANCHOR_POINT_CURSOR : PEN_CURSOR);
          last.outX = handle.x;
          last.outY = handle.y;
          if (!drag.broken) {
            last.inX = 2 * last.x - handle.x;
            last.inY = 2 * last.y - handle.y;
          }
        }
        drag.lastPointer = e.world;
        editor.requestRender();
        return;
      }

      if (drag.kind === 'last') {
        const last = anchors[anchors.length - 1];
        if (!last) return;
        if (drag.dragged || Math.hypot(e.x - drag.downX, e.y - drag.downY) >= DRAG_THRESHOLD) {
          drag.dragged = true;
          const handle = e.shift ? constrain45(last, e.world) : e.world;
          // 只拉出/改尾点的出控制柄，进控制柄保持不变
          last.outX = handle.x;
          last.outY = handle.y;
        }
        editor.requestRender();
        return;
      }

      if (drag.kind === 'close') {
        const first = anchors[0];
        if (!first) return;
        if (e.space) {
          const dx = e.world.x - drag.lastPointer.x;
          const dy = e.world.y - drag.lastPointer.y;
          first.x += dx;
          first.y += dy;
          first.inX += dx;
          first.inY += dy;
          first.outX += dx;
          first.outY += dy;
          drag.orig = {
            ...drag.orig,
            x: drag.orig.x + dx,
            y: drag.orig.y + dy,
            inX: drag.orig.inX + dx,
            inY: drag.orig.inY + dy,
            outX: drag.orig.outX + dx,
            outY: drag.orig.outY + dy,
          };
          const s = editor.worldToScreen(e.world.x, e.world.y);
          const prevS = editor.worldToScreen(drag.lastPointer.x, drag.lastPointer.y);
          drag.downX += s.x - prevS.x;
          drag.downY += s.y - prevS.y;
          drag.lastPointer = e.world;
          editor.requestRender();
          return;
        }
        if (drag.dragged || Math.hypot(e.x - drag.downX, e.y - drag.downY) >= DRAG_THRESHOLD) {
          drag.dragged = true;
          const handle = e.shift ? constrain45(first, e.world) : e.world;
          if (e.alt) drag.broken = true;
          editor.setCursor(e.alt ? ANCHOR_POINT_CURSOR : PEN_CLOSE_CURSOR);
          if (drag.broken) {
            // 按住 Alt 闭合拖动：恢复并锁住起点的出控制柄（第一段不动），反方向只调进控制柄（最后一段）
            first.outX = drag.orig.outX;
            first.outY = drag.orig.outY;
            first.inX = 2 * first.x - handle.x;
            first.inY = 2 * first.y - handle.y;
          } else {
            // 普通闭合拖动：对称拉出控制柄，让最后一段与第一段平滑衔接
            first.outX = handle.x;
            first.outY = handle.y;
            first.inX = 2 * first.x - handle.x;
            first.inY = 2 * first.y - handle.y;
          }
        }
        drag.lastPointer = e.world;
        editor.requestRender();
        return;
      }

      if (drag.kind === 'convert-anchor') {
        const a = anchors[drag.index];
        if (!a) return;
        if (e.space) {
          const dx = e.world.x - drag.lastPointer.x;
          const dy = e.world.y - drag.lastPointer.y;
          a.x += dx;
          a.y += dy;
          a.inX += dx;
          a.inY += dy;
          a.outX += dx;
          a.outY += dy;
          drag.lastPointer = e.world;
          editor.requestRender();
          return;
        }
        if (drag.dragged || Math.hypot(e.x - drag.downX, e.y - drag.downY) >= DRAG_THRESHOLD) {
          drag.dragged = true;
          const handle = e.shift ? constrain45(a, e.world) : e.world;
          a.outX = handle.x;
          a.outY = handle.y;
          if (!drag.broken) {
            a.inX = 2 * a.x - handle.x;
            a.inY = 2 * a.y - handle.y;
          }
        }
        drag.lastPointer = e.world;
        editor.requestRender();
        return;
      }

      if (drag.kind === 'edit-handle') {
        const a = anchors[drag.index];
        if (!a) return;
        if (drag.dragged || Math.hypot(e.x - drag.downX, e.y - drag.downY) >= DRAG_THRESHOLD) {
          drag.dragged = true;
          const to = e.shift ? constrain45(a, e.world) : e.world;
          const breakSym = drag.breakSymmetry || e.alt;
          if (drag.which === 'in') {
            a.inX = to.x;
            a.inY = to.y;
            if (!breakSym && isCollinearSmooth(drag.orig)) {
              const dx = to.x - a.x;
              const dy = to.y - a.y;
              const len = Math.hypot(dx, dy);
              const keep = Math.hypot(drag.orig.outX - drag.orig.x, drag.orig.outY - drag.orig.y);
              if (len > 1e-6) {
                a.outX = a.x - (dx / len) * keep;
                a.outY = a.y - (dy / len) * keep;
              }
            }
          } else {
            a.outX = to.x;
            a.outY = to.y;
            if (!breakSym && isCollinearSmooth(drag.orig)) {
              const dx = to.x - a.x;
              const dy = to.y - a.y;
              const len = Math.hypot(dx, dy);
              const keep = Math.hypot(drag.orig.inX - drag.orig.x, drag.orig.inY - drag.orig.y);
              if (len > 1e-6) {
                a.inX = a.x - (dx / len) * keep;
                a.inY = a.y - (dy / len) * keep;
              }
            }
          }
        }
        editor.requestRender();
        return;
      }

      if (drag.kind === 'move-anchor') {
        const a = anchors[drag.index];
        if (!a) return;
        let dx = e.world.x - drag.start.x;
        let dy = e.world.y - drag.start.y;
        if (e.shift) {
          if (Math.abs(dx) > Math.abs(dy)) dy = 0;
          else dx = 0;
        }
        a.x = drag.orig.x + dx;
        a.y = drag.orig.y + dy;
        a.inX = drag.orig.inX + dx;
        a.inY = drag.orig.inY + dy;
        a.outX = drag.orig.outX + dx;
        a.outY = drag.orig.outY + dy;
        editor.requestRender();
      }
    },

    onPointerUp(e, editor) {
      if (existingDragging) {
        existingDragging = false;
        options.onExistingUp?.(editor, e);
        updateHoverCursor(editor, e);
        return;
      }
      const finished = drag;
      drag = null;
      if (!finished) return;

      if (finished.kind === 'last') {
        const last = anchors[anchors.length - 1];
        if (last && !finished.dragged && !finished.preserveOnClick) {
          // 单击当前最后一个锚点：收回出控制柄，进控制柄保持不变，继续绘制
          last.outX = last.x;
          last.outY = last.y;
        }
        updateHoverCursor(editor, e);
        editor.requestRender();
        return;
      }

      if (finished.kind === 'close') {
        // 闭合路径（单击保持起点原控制柄，拖动已更新新控制柄）
        end(editor, true);
        return;
      }

      if (finished.kind === 'convert-anchor') {
        const a = anchors[finished.index];
        if (a && !finished.dragged) {
          // 按 Alt 单击已有锚点：转为尖角（收回两根控制柄）
          a.inX = a.x;
          a.inY = a.y;
          a.outX = a.x;
          a.outY = a.y;
        }
        updateHoverCursor(editor, e);
        editor.requestRender();
        return;
      }

      if (finished.kind === 'edit-handle') {
        const a = anchors[finished.index];
        if (a && !finished.dragged && finished.breakSymmetry) {
          // 按 Alt 单击控制柄端点：只收回这一根控制柄
          if (finished.which === 'in') {
            a.inX = a.x;
            a.inY = a.y;
          } else {
            a.outX = a.x;
            a.outY = a.y;
          }
        }
        updateHoverCursor(editor, e);
        editor.requestRender();
        return;
      }

      updateHoverCursor(editor, e);
      editor.requestRender();
    },

    onCancel(editor) {
      if (existingDragging) {
        existingDragging = false;
        options.onExistingCancel?.(editor);
        return;
      }
      const cancelled = drag;
      drag = null;
      if (!cancelled) return;
      if (cancelled.kind === 'new') {
        // 拖新锚点拖到一半取消：这次单击放下的锚点也不要了
        if (anchors.length > fixed) anchors.pop();
        if (anchors.length === fixed) editor.setCursor(idleCursor());
      } else if (cancelled.kind === 'last') {
        const last = anchors[anchors.length - 1];
        if (last) {
          last.outX = cancelled.origOut.x;
          last.outY = cancelled.origOut.y;
        }
      } else if (cancelled.kind === 'close') {
        if (anchors[0]) anchors[0] = cancelled.orig;
      } else if (
        cancelled.kind === 'convert-anchor' ||
        cancelled.kind === 'edit-handle' ||
        cancelled.kind === 'move-anchor'
      ) {
        if (anchors[cancelled.index]) anchors[cancelled.index] = cancelled.orig;
      }
      editor.requestRender();
    },

    onKeyDown(event, editor) {
      if (event.key === 'Enter') {
        if (anchors.length > fixed) end(editor, false);
        else {
          reset();
          options.cancel?.(editor);
        }
        return true;
      }
      if (event.key === 'Escape') {
        if (anchors.length > fixed) end(editor, false);
        else {
          reset();
          options.cancel?.(editor);
          if (editor.getState().tool === options.id) editor.setTool('select');
        }
        return true;
      }
      // Illustrator：绘制开放路径时再按一次 P 结束当前路径并停留在钢笔工具，方便马上画下一条
      if (
        options.id === 'pen' &&
        event.key.toLowerCase() === 'p' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        anchors.length > fixed
      ) {
        end(editor, false);
        return true;
      }
      if ((event.key === 'Backspace' || event.key === 'Delete') && anchors.length > fixed) {
        anchors.pop();
        activeIndex = anchors.length > 0 ? anchors.length - 1 : null;
        if (anchors.length === fixed) editor.setCursor(idleCursor());
        editor.requestRender();
        return true;
      }
      return false;
    },

    drawOverlay(ctx, editor) {
      if (anchors.length === 0) {
        options.drawExistingOverlay?.(ctx, editor, hoverAlt);
        return;
      }
      const first = anchors[0]!;
      const last = anchors[anchors.length - 1]!;
      const s = (x: number, y: number): Point => editor.worldToScreen(x, y);
      ctx.save();
      ctx.strokeStyle = editor.theme.accent;
      ctx.fillStyle = editor.theme.handleFill;
      ctx.lineWidth = 1.5;

      // 已放下的各段曲线
      ctx.beginPath();
      const p0 = s(first.x, first.y);
      ctx.moveTo(p0.x, p0.y);
      for (let i = 1; i < anchors.length; i++) {
        const prev = anchors[i - 1]!;
        const cur = anchors[i]!;
        const c1 = s(prev.outX, prev.outY);
        const c2 = s(cur.inX, cur.inY);
        const p = s(cur.x, cur.y);
        ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, p.x, p.y);
      }
      // 正在拖动闭合点：画出闭合段实时曲线
      if (drag?.kind === 'close') {
        const c1 = s(last.outX, last.outY);
        const c2 = s(first.inX, first.inY);
        ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, p0.x, p0.y);
      }
      ctx.stroke();

      // 橡皮筋预览（未在拖动且未按 Alt 悬停操作时）
      if (hover && !drag && !hoverAlt) {
        const hs = s(hover.x, hover.y);
        const nearFirst = anchors.length >= 2 && Math.hypot(p0.x - hs.x, p0.y - hs.y) <= CLOSE_RADIUS;
        const pLast = s(last.x, last.y);
        const nearLast = Math.hypot(pLast.x - hs.x, pLast.y - hs.y) <= CLOSE_RADIUS;
        if (!nearLast) {
          ctx.save();
          ctx.globalAlpha = 0.7;
          ctx.lineWidth = 1.25;
          ctx.beginPath();
          ctx.moveTo(pLast.x, pLast.y);
          const c1 = s(last.outX, last.outY);
          if (nearFirst) {
            const c2 = s(first.inX, first.inY);
            ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, p0.x, p0.y);
          } else {
            const snapped = editor.snapFeedback?.points?.[0];
            const target = hoverShift ? constrain45(last, hover) : (snapped ?? hover);
            const p = s(target.x, target.y);
            ctx.bezierCurveTo(c1.x, c1.y, p.x, p.y, p.x, p.y);
          }
          ctx.stroke();
          ctx.restore();
        }
      }

      // 控制柄（只画可见集合里的非零控制柄）
      const drawHandle = (a: Anchor, which: 'in' | 'out') => {
        if (!hasHandle(a, which)) return;
        const p = s(a.x, a.y);
        const h = which === 'in' ? s(a.inX, a.inY) : s(a.outX, a.outY);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(h.x, h.y);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(h.x, h.y, 3, 0, Math.PI * 2);
        ctx.fillStyle = editor.theme.handleFill;
        ctx.fill();
        ctx.stroke();
      };

      const shown = new Set<number>(visibleHandleIndices());
      for (const idx of shown) {
        const a = anchors[idx];
        if (!a) continue;
        // 非 Alt/Ctrl 且不是正在闭合/编辑时，前一个点只画朝向当前段的 out 控制柄，保持画布整洁
        if (
          !hoverAlt &&
          !hoverMod &&
          idx !== anchors.length - 1 &&
          idx !== activeIndex &&
          !(drag?.kind === 'close' && idx === 0)
        ) {
          if (idx === anchors.length - 2) drawHandle(a, 'out');
          else if (idx === 0) drawHandle(a, 'in');
          continue;
        }
        drawHandle(a, 'in');
        drawHandle(a, 'out');
      }

      // 锚点：当前尾点（或正在编辑的点）实心，其余空心
      const solidIdx = drag?.kind === 'close' ? 0 : (activeIndex ?? anchors.length - 1);
      ctx.lineWidth = 1.5;
      anchors.forEach((anchor, i) => {
        const p = s(anchor.x, anchor.y);
        ctx.fillStyle = i === solidIdx ? editor.theme.accent : editor.theme.handleFill;
        ctx.fillRect(p.x - 3.5, p.y - 3.5, 7, 7);
        ctx.strokeRect(p.x - 3.5, p.y - 3.5, 7, 7);
      });
      ctx.restore();
    },
  };
}
