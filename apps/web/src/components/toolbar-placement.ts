/**
 * 画布上悬浮工具栏的位置（FloatingToolbar.tsx）：贴在画布的哪一条边上、沿着这条边在哪里。
 * 拖动工具栏时它跟着指针走，松手时吸到离它最近的那条边上；贴在左右两边时竖着排。
 * 沿边的位置记成比例（0 是这条边的开头，1 是末尾，0.5 是正中），窗口变大变小时跟着走，不会跑出画布。
 * 这个文件只有计算，不碰界面，在 Node 里单测
 */

export type ToolbarEdge = 'top' | 'bottom' | 'left' | 'right';

export interface ToolbarPlacement {
  edge: ToolbarEdge;
  /** 沿着这条边的位置：0 靠开头（上边、下边的左端，左边、右边的上端），1 靠末尾，0.5 正中 */
  offset: number;
}

export interface Size {
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

/** 默认的位置：画布上边正中（以前在底部正中） */
export const DEFAULT_PLACEMENT: ToolbarPlacement = { edge: 'top', offset: 0.5 };

/** 工具栏离画布边缘多远（像素），和 styles.css 里的 --toolbar-margin 一致 */
export const TOOLBAR_MARGIN = 16;
/** 显示标尺时离得远一些，不盖住上边、左边 20 像素宽的标尺 */
export const TOOLBAR_MARGIN_RULERS = 28;

/** 松手时离正中不到这么多像素就吸到正中 */
export const CENTER_SNAP = 24;

/** 手柄的中间离工具栏开头多远（2 像素的内边距加上 12 像素宽的手柄的一半），横着、竖着一样 */
export const GRIP_INSET = 8;

const EDGES: readonly ToolbarEdge[] = ['top', 'bottom', 'left', 'right'];

export function isVertical(edge: ToolbarEdge): boolean {
  return edge === 'left' || edge === 'right';
}

/** 横着排时的大小换成贴在这条边上的大小：竖着排时宽高对调 */
export function sizeOnEdge(horizontal: Size, edge: ToolbarEdge): Size {
  return isVertical(edge) ? { w: horizontal.h, h: horizontal.w } : horizontal;
}

/**
 * 松手的地方吸到哪。handle 是手柄（也就是指针）在画布里的位置：
 * - 手柄离哪条边最近就贴哪条。按手柄而不是按工具栏的中心算：工具栏有四百多像素长，中心怎么也到不了左右两边，
 *   指针都拖到左边了还会吸到上边或下边
 * - 沿着边的位置让手柄还在指针下面（工具栏从手柄那头往后排），到头为止；离正中不到 CENTER_SNAP 时放正中
 * area 是画布的大小，horizontal 是工具栏横着排时的大小，margin 是离边多远
 */
export function snapPlacement(handle: Point, area: Size, horizontal: Size, margin = TOOLBAR_MARGIN): ToolbarPlacement {
  const distances: Record<ToolbarEdge, number> = {
    top: handle.y,
    bottom: area.h - handle.y,
    left: handle.x,
    right: area.w - handle.x,
  };
  // 一样近时按 EDGES 的顺序：先上下后左右
  const edge = EDGES.reduce((best, e) => (distances[e] < distances[best] ? e : best), 'bottom');
  const size = sizeOnEdge(horizontal, edge);
  const vertical = isVertical(edge);
  const length = vertical ? size.h : size.w;
  const span = (vertical ? area.h : area.w) - 2 * margin - length;
  if (span <= 0) return { edge, offset: 0.5 };
  const along = (vertical ? handle.y : handle.x) - GRIP_INSET - margin;
  const offset = clamp(along / span, 0, 1);
  return { edge, offset: Math.abs(offset - 0.5) * span < CENTER_SNAP ? 0.5 : round(offset) };
}

/** 贴好以后工具栏的左上角在哪（画布坐标）：和 styles.css 里按 --toolbar-offset 算的一样 */
export function placementOrigin(
  placement: ToolbarPlacement,
  area: Size,
  horizontal: Size,
  margin = TOOLBAR_MARGIN,
): Point {
  const size = sizeOnEdge(horizontal, placement.edge);
  const p = placement.offset;
  if (isVertical(placement.edge)) {
    const y = margin + p * (area.h - 2 * margin) - p * size.h;
    const x = placement.edge === 'left' ? margin : area.w - margin - size.w;
    return { x, y };
  }
  const x = margin + p * (area.w - 2 * margin) - p * size.w;
  const y = placement.edge === 'top' ? margin : area.h - margin - size.h;
  return { x, y };
}

/** 拖动时工具栏的左上角：跟着指针，但整个工具栏不出画布 */
export function clampToArea(origin: Point, size: Size, area: Size): Point {
  return {
    x: clamp(origin.x, 0, Math.max(0, area.w - size.w)),
    y: clamp(origin.y, 0, Math.max(0, area.h - size.h)),
  };
}

/** 读记在浏览器里的位置；没有、不认识、坏了的用默认的位置（上边正中） */
export function parsePlacement(raw: unknown): ToolbarPlacement {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_PLACEMENT;
  const { edge, offset } = raw as Record<string, unknown>;
  if (typeof edge !== 'string' || !(EDGES as readonly string[]).includes(edge)) return DEFAULT_PLACEMENT;
  if (typeof offset !== 'number' || !Number.isFinite(offset)) return DEFAULT_PLACEMENT;
  return { edge: edge as ToolbarEdge, offset: clamp(offset, 0, 1) };
}

/** 方向键挪工具栏：贴到那一边的正中 */
export function placementForKey(key: string): ToolbarPlacement | null {
  const edge = ({ ArrowUp: 'top', ArrowDown: 'bottom', ArrowLeft: 'left', ArrowRight: 'right' } as const)[
    key as 'ArrowUp'
  ];
  return edge ? { edge, offset: 0.5 } : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
