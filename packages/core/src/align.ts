import { unionRects, type Rect } from './rect';

/**
 * 对齐与分布。全部是纯函数：输入每个对象的外接矩形，输出每个对象该移动多少。
 * 坐标系由调用方决定（通常是世界坐标）。
 */

export const ALIGN_MODES = ['left', 'hcenter', 'right', 'top', 'vcenter', 'bottom'] as const;
export type AlignMode = (typeof ALIGN_MODES)[number];

export const DISTRIBUTE_MODES = ['hspacing', 'vspacing', 'hcenters', 'vcenters'] as const;
export type DistributeMode = (typeof DISTRIBUTE_MODES)[number];

export interface Box extends Rect {
  id: string;
}

export interface Delta {
  id: string;
  dx: number;
  dy: number;
}

/** 把每个盒子对齐到 reference 的某条边或中线 */
export function align(boxes: readonly Box[], mode: AlignMode, reference: Rect): Delta[] {
  return boxes.map((box) => {
    let dx = 0;
    let dy = 0;
    switch (mode) {
      case 'left':
        dx = reference.x - box.x;
        break;
      case 'hcenter':
        dx = reference.x + reference.w / 2 - (box.x + box.w / 2);
        break;
      case 'right':
        dx = reference.x + reference.w - (box.x + box.w);
        break;
      case 'top':
        dy = reference.y - box.y;
        break;
      case 'vcenter':
        dy = reference.y + reference.h / 2 - (box.y + box.h / 2);
        break;
      case 'bottom':
        dy = reference.y + reference.h - (box.y + box.h);
        break;
    }
    return { id: box.id, dx, dy };
  });
}

/**
 * 分布。两端的对象不动，中间的对象重新排位。
 * - hspacing / vspacing：相邻对象之间的空隙相等
 * - hcenters / vcenters：相邻对象的中心距相等
 * 少于三个对象时没有可分布的东西，返回全零。
 */
export function distribute(boxes: readonly Box[], mode: DistributeMode): Delta[] {
  const horizontal = mode === 'hspacing' || mode === 'hcenters';
  const pos = (b: Box): number => (horizontal ? b.x : b.y);
  const len = (b: Box): number => (horizontal ? b.w : b.h);
  const center = (b: Box): number => pos(b) + len(b) / 2;
  const zero: Delta[] = boxes.map((b) => ({ id: b.id, dx: 0, dy: 0 }));
  if (boxes.length < 3) return zero;

  const byCenters = mode === 'hcenters' || mode === 'vcenters';
  const sorted = [...boxes].sort((a, b) => (byCenters ? center(a) - center(b) : pos(a) - pos(b)));
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const shift = new Map<string, number>();

  if (byCenters) {
    const step = (center(last) - center(first)) / (sorted.length - 1);
    sorted.forEach((box, i) => shift.set(box.id, center(first) + step * i - center(box)));
  } else {
    const span = pos(last) + len(last) - pos(first);
    const total = sorted.reduce((sum, b) => sum + len(b), 0);
    const gap = (span - total) / (sorted.length - 1);
    let cursor = pos(first);
    for (const box of sorted) {
      shift.set(box.id, cursor - pos(box));
      cursor += len(box) + gap;
    }
  }

  return boxes.map((b) => {
    const d = shift.get(b.id) ?? 0;
    return horizontal ? { id: b.id, dx: d, dy: 0 } : { id: b.id, dx: 0, dy: d };
  });
}

/** 一组盒子的整体外接矩形 */
export function boundsOfBoxes(boxes: readonly Box[]): Rect | null {
  return unionRects(boxes);
}

export type Axis = 'x' | 'y';

const along = (b: Rect, axis: Axis): number => (axis === 'x' ? b.x : b.y);
const extent = (b: Rect, axis: Axis): number => (axis === 'x' ? b.w : b.h);

/** 按沿 axis 的位置排好（位置一样时按 id，结果不随传入的顺序变） */
function sortAlong(boxes: readonly Box[], axis: Axis): Box[] {
  return [...boxes].sort((a, b) => along(a, axis) - along(b, axis) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * 按固定间距分布（Illustrator 的"分布间距"）：沿 axis 按位置排好，相邻两个之间的空隙都等于 gap（可以是负的，互相压着）。
 * anchor 那一个不动（对齐基准；没给、或者不在里面时是最前面那个），排在它前面的往前排，后面的往后排。
 * 和等间距分布不同，两个对象也能分布
 */
export function distributeWithGap(boxes: readonly Box[], axis: Axis, gap: number, anchor?: string | null): Delta[] {
  const sorted = sortAlong(boxes, axis);
  const start = Math.max(
    0,
    sorted.findIndex((b) => b.id === anchor),
  );
  const shift = new Map<string, number>();
  const pinned = sorted[start];
  if (pinned) {
    shift.set(pinned.id, 0);
    let cursor = along(pinned, axis) + extent(pinned, axis) + gap;
    for (let i = start + 1; i < sorted.length; i++) {
      const box = sorted[i]!;
      shift.set(box.id, cursor - along(box, axis));
      cursor += extent(box, axis) + gap;
    }
    cursor = along(pinned, axis) - gap;
    for (let i = start - 1; i >= 0; i--) {
      const box = sorted[i]!;
      shift.set(box.id, cursor - extent(box, axis) - along(box, axis));
      cursor -= extent(box, axis) + gap;
    }
  }
  return boxes.map((b) => {
    const d = shift.get(b.id) ?? 0;
    return axis === 'x' ? { id: b.id, dx: d, dy: 0 } : { id: b.id, dx: 0, dy: d };
  });
}

/** 排成一排的一组盒子：方向、排好的顺序、相邻两个之间的空隙 */
export interface EvenRow {
  axis: Axis;
  order: Box[];
  gap: number;
}

/**
 * 一组盒子是不是沿某个方向等间距排成了一排（Figma 选中好几个对象时出间距拖柄的条件）：按位置排好后相邻两个不重叠，
 * 空隙两两相差不超过 tolerance。横竖都满足时（比如斜着排的）按横排。gap 取第一个空隙。少于两个时返回 null
 */
export function evenRow(boxes: readonly Box[], tolerance = 0.5): EvenRow | null {
  if (boxes.length < 2) return null;
  for (const axis of ['x', 'y'] as const) {
    const order = sortAlong(boxes, axis);
    const gaps: number[] = [];
    for (let i = 1; i < order.length; i++) {
      const a = order[i - 1]!;
      gaps.push(along(order[i]!, axis) - along(a, axis) - extent(a, axis));
    }
    const min = Math.min(...gaps);
    const max = Math.max(...gaps);
    if (min >= -tolerance && max - min <= tolerance) return { axis, order, gap: Math.max(0, gaps[0]!) };
  }
  return null;
}
