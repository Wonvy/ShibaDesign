/**
 * 画布上悬浮工具栏的位置（FloatingToolbar.tsx）：贴在画布的哪一条边上、沿着这条边在哪里，或者停在画布里任意一个地方。
 * 拖动工具栏时它跟着指针走；松手时离某条边很近（EDGE_SNAP）就吸到那条边上（贴左右两边时竖着排），
 * 不近就停在松手的地方（横着排）。
 * 位置都记成比例（贴边时是沿边的位置，0 开头、1 末尾、0.5 正中；停在中间时是左上角在能放的范围里的位置），
 * 窗口变大变小时跟着走，不会跑出画布。这个文件只有计算，不碰界面，在 Node 里单测
 */

export type ToolbarEdge = 'top' | 'bottom' | 'left' | 'right';

/** 贴在一条边上 */
export interface DockedPlacement {
  edge: ToolbarEdge;
  /** 沿着这条边的位置：0 靠开头（上边、下边的左端，左边、右边的上端），1 靠末尾，0.5 正中 */
  offset: number;
}

/** 停在画布中间任意一个地方（横着排） */
export interface FreePlacement {
  edge: 'free';
  /** 左上角在能放的范围里的位置：0 最左（最上），1 最右（最下），整个工具栏总在画布里 */
  x: number;
  y: number;
}

export type ToolbarPlacement = DockedPlacement | FreePlacement;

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

/** 贴边时离画布边缘多远（像素），和 styles.css 里的 --toolbar-margin 一致 */
export const TOOLBAR_MARGIN = 8;
/** 显示标尺时离得远一些，不盖住上边、左边 20 像素宽的标尺 */
export const TOOLBAR_MARGIN_RULERS = 24;

/** 松手时工具栏离某条边（贴边的位置）不到这么多像素就吸过去 */
export const EDGE_SNAP = 32;

/** 贴边时离正中不到这么多像素就吸到正中 */
export const CENTER_SNAP = 24;

/** 手柄的中间离工具栏开头多远（2 像素的内边距加上 12 像素宽的手柄的一半），横着、竖着一样 */
export const GRIP_INSET = 8;

const EDGES: readonly ToolbarEdge[] = ['top', 'bottom', 'left', 'right'];

export function isVertical(edge: ToolbarPlacement['edge']): boolean {
  return edge === 'left' || edge === 'right';
}

/** 横着排时的大小换成放在这里的大小：贴左右两边时竖着排，宽高对调 */
export function sizeOnEdge(horizontal: Size, edge: ToolbarPlacement['edge']): Size {
  return isVertical(edge) ? { w: horizontal.h, h: horizontal.w } : horizontal;
}

/**
 * 松手时放在哪。origin、size 是拖着的工具栏（现在的方向）的左上角和大小，handle 是手柄（也就是指针）的位置，
 * area 是画布的大小，horizontal 是工具栏横着排时的大小，margin 是贴边时离边多远：
 * - 工具栏离哪条边不到 margin + EDGE_SNAP 就贴哪条（几条都近时贴最近的）。沿着边的位置让手柄还在指针下面
 *   （工具栏从手柄那头往后排），到头为止；离正中不到 CENTER_SNAP 时放正中
 * - 都不近：停在松手的地方，横着排，手柄还在指针下面
 */
export function snapPlacement(
  origin: Point,
  size: Size,
  handle: Point,
  area: Size,
  horizontal: Size,
  margin = TOOLBAR_MARGIN,
): ToolbarPlacement {
  const distances: Record<ToolbarEdge, number> = {
    top: origin.y,
    bottom: area.h - (origin.y + size.h),
    left: origin.x,
    right: area.w - (origin.x + size.w),
  };
  // 一样近时按 EDGES 的顺序：先上下后左右
  const edge = EDGES.reduce((best, e) => (distances[e] < distances[best] ? e : best), 'top' as ToolbarEdge);
  if (distances[edge] > margin + EDGE_SNAP) return freeAt(handle, area, horizontal);
  const onEdge = sizeOnEdge(horizontal, edge);
  const vertical = isVertical(edge);
  const length = vertical ? onEdge.h : onEdge.w;
  const span = (vertical ? area.h : area.w) - 2 * margin - length;
  if (span <= 0) return { edge, offset: 0.5 };
  const along = (vertical ? handle.y : handle.x) - GRIP_INSET - margin;
  const offset = clamp(along / span, 0, 1);
  return { edge, offset: Math.abs(offset - 0.5) * span < CENTER_SNAP ? 0.5 : round(offset) };
}

/** 停在中间：横着排，手柄在指针下面，整个工具栏不出画布 */
function freeAt(handle: Point, area: Size, horizontal: Size): FreePlacement {
  const roomX = area.w - horizontal.w;
  const roomY = area.h - horizontal.h;
  const x = roomX > 0 ? clamp((handle.x - GRIP_INSET) / roomX, 0, 1) : 0.5;
  const y = roomY > 0 ? clamp((handle.y - horizontal.h / 2) / roomY, 0, 1) : 0.5;
  return { edge: 'free', x: round(x), y: round(y) };
}

/** 放好以后工具栏的左上角在哪（画布坐标）：和 styles.css 里按 --toolbar-offset、--toolbar-x、--toolbar-y 算的一样 */
export function placementOrigin(
  placement: ToolbarPlacement,
  area: Size,
  horizontal: Size,
  margin = TOOLBAR_MARGIN,
): Point {
  const size = sizeOnEdge(horizontal, placement.edge);
  if (placement.edge === 'free') {
    return { x: placement.x * (area.w - size.w), y: placement.y * (area.h - size.h) };
  }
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
  const { edge, offset, x, y } = raw as Record<string, unknown>;
  if (edge === 'free') {
    if (!isFiniteNumber(x) || !isFiniteNumber(y)) return DEFAULT_PLACEMENT;
    return { edge: 'free', x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
  }
  if (typeof edge !== 'string' || !(EDGES as readonly string[]).includes(edge)) return DEFAULT_PLACEMENT;
  if (!isFiniteNumber(offset)) return DEFAULT_PLACEMENT;
  return { edge: edge as ToolbarEdge, offset: clamp(offset, 0, 1) };
}

/** 方向键挪工具栏：贴到那一边的正中 */
export function placementForKey(key: string): ToolbarPlacement | null {
  const edge = ({ ArrowUp: 'top', ArrowDown: 'bottom', ArrowLeft: 'left', ArrowRight: 'right' } as const)[
    key as 'ArrowUp'
  ];
  return edge ? { edge, offset: 0.5 } : null;
}

/** 放在这里时，弹出的菜单、面板往哪边开：靠末尾（右边、下边）时从另一头对齐、往上开 */
export function placementSide(placement: ToolbarPlacement): { far: boolean; lower: boolean } {
  if (placement.edge === 'free') return { far: placement.x > 0.5, lower: placement.y > 0.5 };
  return { far: placement.offset > 0.5, lower: placement.edge === 'bottom' };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}
