import type { NodeId } from './model';
import type { Point } from './rect';

/**
 * 画布模式下自动排列画板的纯算法：给定各画板当前的矩形位置和排布参数，
 * 算出每个画板应该挪到的左上角坐标。
 */

export const ARTBOARD_ARRANGE_LAYOUTS = ['gridRow', 'gridCol', 'row', 'column'] as const;
export type ArtboardArrangeLayout = (typeof ARTBOARD_ARRANGE_LAYOUTS)[number];

export const ARTBOARD_ARRANGE_ORDERS = ['default', 'position', 'name'] as const;
export type ArtboardArrangeOrder = (typeof ARTBOARD_ARRANGE_ORDERS)[number];

export const ARTBOARD_ARRANGE_ALIGNS = ['start', 'center', 'end'] as const;
export type ArtboardArrangeAlign = (typeof ARTBOARD_ARRANGE_ALIGNS)[number];

export interface ArtboardBox {
  id: NodeId;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ArtboardArrangeOptions {
  layout: ArtboardArrangeLayout;
  /** 网格排布时每行（gridRow）或每列（gridCol）放几个画板，默认 3 */
  perLine?: number;
  spacingX: number;
  spacingY: number;
  align?: ArtboardArrangeAlign;
  /** 排布起点的左上角；省略时取现有画板外框最左最上的坐标 */
  origin?: Point;
}

function alignOffset(extra: number, align: ArtboardArrangeAlign): number {
  if (extra <= 0 || align === 'start') return 0;
  return align === 'center' ? extra / 2 : extra;
}

/**
 * 按画布上的视觉位置从上到下、从左到右给画板排序。
 * 先按纵向把大致在同一行的归成一组（纵向重叠超过较矮者一半即算同一行），组内再按横坐标排，
 * 免得手摆时稍微高矮差了几像素就排串行。
 */
export function sortArtboardsByPosition(items: readonly ArtboardBox[]): ArtboardBox[] {
  if (items.length <= 1) return [...items];
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: ArtboardBox[][] = [];
  let rowTop = 0;
  let rowBottom = 0;

  for (const item of sorted) {
    if (rows.length === 0) {
      rows.push([item]);
      rowTop = item.y;
      rowBottom = item.y + item.h;
      continue;
    }
    const rowHeight = rowBottom - rowTop;
    const sameRow =
      rowHeight <= 0 || item.h <= 0
        ? Math.abs(item.y - rowTop) <= 1
        : Math.min(rowBottom, item.y + item.h) - Math.max(rowTop, item.y) >= Math.min(rowHeight, item.h) * 0.5;
    if (sameRow) {
      rows[rows.length - 1]!.push(item);
    } else {
      rows.push([item]);
      rowTop = item.y;
      rowBottom = item.y + item.h;
    }
  }

  for (const row of rows) {
    row.sort((a, b) => a.x - b.x || a.y - b.y);
  }
  return rows.flat();
}

/**
 * 按指定顺序和布局参数计算每个画板的新左上角坐标。
 * 网格里同一行按最大高度对齐、同一列按最大宽度对齐，画板尺寸不一致时也显得整齐。
 */
export function computeArtboardArrangement(
  ordered: readonly ArtboardBox[],
  options: ArtboardArrangeOptions,
): Map<NodeId, Point> {
  const result = new Map<NodeId, Point>();
  const n = ordered.length;
  if (n === 0) return result;

  const origin: Point = options.origin ?? {
    x: Math.min(...ordered.map((b) => b.x)),
    y: Math.min(...ordered.map((b) => b.y)),
  };
  const spacingX = Number.isFinite(options.spacingX) ? Math.max(0, options.spacingX) : 0;
  const spacingY = Number.isFinite(options.spacingY) ? Math.max(0, options.spacingY) : 0;
  const align: ArtboardArrangeAlign = options.align ?? 'start';
  const rawPerLine = options.perLine ?? 3;
  const perLine = Number.isFinite(rawPerLine) ? Math.min(n, Math.max(1, Math.floor(rawPerLine))) : Math.min(n, 3);

  let rows = 1;
  let cols = 1;
  switch (options.layout) {
    case 'row':
      rows = 1;
      cols = n;
      break;
    case 'column':
      rows = n;
      cols = 1;
      break;
    case 'gridRow':
      cols = perLine;
      rows = Math.ceil(n / cols);
      break;
    case 'gridCol':
      rows = perLine;
      cols = Math.ceil(n / rows);
      break;
  }

  const colW = new Array<number>(cols).fill(0);
  const rowH = new Array<number>(rows).fill(0);
  const cellOf = (index: number): { r: number; c: number } => {
    switch (options.layout) {
      case 'row':
        return { r: 0, c: index };
      case 'column':
        return { r: index, c: 0 };
      case 'gridRow':
        return { r: Math.floor(index / cols), c: index % cols };
      case 'gridCol':
        return { r: index % rows, c: Math.floor(index / rows) };
    }
  };

  for (let i = 0; i < n; i++) {
    const item = ordered[i]!;
    const { r, c } = cellOf(i);
    if (item.w > colW[c]!) colW[c] = item.w;
    if (item.h > rowH[r]!) rowH[r] = item.h;
  }

  const colX = new Array<number>(cols).fill(origin.x);
  for (let c = 1; c < cols; c++) {
    colX[c] = colX[c - 1]! + colW[c - 1]! + spacingX;
  }
  const rowY = new Array<number>(rows).fill(origin.y);
  for (let r = 1; r < rows; r++) {
    rowY[r] = rowY[r - 1]! + rowH[r - 1]! + spacingY;
  }

  for (let i = 0; i < n; i++) {
    const item = ordered[i]!;
    const { r, c } = cellOf(i);
    result.set(item.id, {
      x: colX[c]! + alignOffset(colW[c]! - item.w, align),
      y: rowY[r]! + alignOffset(rowH[r]! - item.h, align),
    });
  }

  return result;
}
