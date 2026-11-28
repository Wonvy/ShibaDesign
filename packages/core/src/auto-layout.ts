import type { Rect } from './rect';

/**
 * 自动布局：画框里的子对象按一个方向排成一行（或一列），间距、内边距、对齐由画框决定；
 * 画框自己的宽高可以固定，也可以"包住内容"；子对象的宽高可以固定，也可以"填满"剩下的空间。
 * 不参与自动布局的子对象（layoutIgnore）照常按自己的位置和约束放。
 *
 * 横排时可以换行：一行放不下就换到下一行，行和行之间按行间距排。
 * 填满的子对象和包住内容的画框可以有最小、最大宽高（layoutLimits）。
 *
 * 这里只有纯计算：给出画框和每个子对象现在的大小，算出画框的新大小和每个子对象的位置大小。
 * 算出来的结果由编辑器的整理器写回节点的 transform 和 size，所以渲染、导出、播放器都不用认识自动布局。
 */

export const LAYOUT_DIRECTIONS = ['horizontal', 'vertical'] as const;
export const LAYOUT_JUSTIFY = ['start', 'center', 'end', 'spaceBetween'] as const;
export const LAYOUT_ALIGN = ['start', 'center', 'end'] as const;

export type LayoutDirection = (typeof LAYOUT_DIRECTIONS)[number];
export type LayoutJustify = (typeof LAYOUT_JUSTIFY)[number];
export type LayoutAlign = (typeof LAYOUT_ALIGN)[number];
/** 画框自己在一个方向上的尺寸：固定，或者包住内容 */
export type FrameSizing = 'fixed' | 'hug';
/** 子对象在一个方向上的尺寸：固定，或者填满画框里剩下的空间 */
export type ItemSizing = 'fixed' | 'fill';

export interface AutoLayout {
  direction: LayoutDirection;
  gap: number;
  /** 上、右、下、左 */
  padding: readonly [number, number, number, number];
  /** 主轴（排列的方向）上怎么放 */
  justify: LayoutJustify;
  /** 交叉轴上怎么放 */
  align: LayoutAlign;
  /** 画框的宽、高 */
  sizing: { readonly h: FrameSizing; readonly v: FrameSizing };
  /**
   * 换行：横排、宽度固定时，一行放不下的换到下一行。省略表示不换行。
   * 竖排或者宽度包住内容时不起作用（没有"放不下"）。换行时宽度"填满"的子对象平分它所在那一行剩下的宽度
   */
  wrap?: boolean;
  /** 换行时行和行之间的距离。省略时和 gap 一样 */
  rowGap?: number;
  /**
   * 排在前面的盖在上面（Figma 的"First on top"，做互相压着的头像列表用）：排列的顺序和层序反过来，
   * 层序最上面的排第一个。省略时排在前面的在下层
   */
  firstOnTop?: boolean;
  /**
   * 横排时按文字第一行的基线对齐（Figma 的 Baseline，字号不同的几段字底下对齐），这时不看 align；
   * 不是文字的按底边算。竖排时不起作用。省略表示不按基线
   */
  baseline?: boolean;
}

/** 最小、最大宽高：填满的子对象、包住内容的画框不小于、不大于多少。都是可选的，最小优先（和 CSS 一样） */
export interface LayoutLimits {
  minW?: number;
  maxW?: number;
  minH?: number;
  maxH?: number;
}

/** 按最小最大宽高夹住一个长度（width 为 true 时是宽，否则是高） */
export function clampToLimits(limits: LayoutLimits | undefined, width: boolean, value: number): number {
  if (!limits) return value;
  const max = width ? limits.maxW : limits.maxH;
  const min = width ? limits.minW : limits.minH;
  let out = value;
  if (max !== undefined) out = Math.min(out, max);
  if (min !== undefined) out = Math.max(out, min);
  return out;
}

export interface ItemLayoutSizing {
  h: ItemSizing;
  v: ItemSizing;
}

export const DEFAULT_ITEM_SIZING: ItemLayoutSizing = { h: 'fixed', v: 'fixed' };

/** 参与排列的一个子对象：它现在的大小，和两个方向的尺寸方式 */
export interface LayoutItem {
  id: string;
  width: number;
  height: number;
  sizing: ItemLayoutSizing;
  /** 最小、最大宽高，只对填满的方向起作用 */
  limits?: LayoutLimits;
  /** 从上沿到第一行文字基线的距离（按基线对齐时用）；省略表示没有文字，按底边算 */
  baseline?: number;
}

/** 按基线对齐时一组东西的排法：基线以上最高的、基线以下最深的，每个的上沿离这一组上沿多远 */
function baselineBand(entries: readonly { baseline?: number; h: number }[]): {
  above: number;
  below: number;
  offsets: number[];
} {
  const lines = entries.map((e) => Math.min(e.h, Math.max(0, e.baseline ?? e.h)));
  const above = lines.reduce((max, b) => Math.max(max, b), 0);
  const below = entries.reduce((max, e, i) => Math.max(max, e.h - lines[i]!), 0);
  return { above, below, offsets: lines.map((b) => above - b) };
}

/** 这套自动布局是不是按基线对齐：横排、开了 baseline */
export function alignsBaseline(layout: AutoLayout): boolean {
  return layout.baseline === true && layout.direction === 'horizontal';
}

export interface LayoutResult {
  /** 画框的新大小 */
  size: [number, number];
  /** 每个子对象在画框坐标里的外框 */
  boxes: Map<string, Rect>;
}

/**
 * 算一次自动布局。
 * @param size 画框现在的大小（固定的方向按它）
 * @param items 参与排列的子对象，按排列顺序
 * @param measure 子对象在某个方向填满、宽度变了以后的新高度（文字折行后变高）。不给时高度不变
 * @param frameLimits 画框自己的最小、最大宽高，只对包住内容的方向起作用
 */
export function computeLayout(
  size: readonly [number, number],
  layout: AutoLayout,
  items: readonly LayoutItem[],
  measure?: (item: LayoutItem, width: number) => number,
  frameLimits?: LayoutLimits,
): LayoutResult {
  if (wraps(layout)) return computeWrapped(size, layout, items, measure, frameLimits);
  const horizontal = layout.direction === 'horizontal';
  const [top, right, bottom, left] = layout.padding;
  const mainHug = (horizontal ? layout.sizing.h : layout.sizing.v) === 'hug';
  const crossHug = (horizontal ? layout.sizing.v : layout.sizing.h) === 'hug';
  const padMainStart = horizontal ? left : top;
  const padMainEnd = horizontal ? right : bottom;
  const padCrossStart = horizontal ? top : left;
  const padCrossEnd = horizontal ? bottom : right;
  // 间距可以是负的：相邻的互相压着（头像列表）
  const gap = layout.gap;
  // 包住内容的方向上"填满"没有意义（画框的大小反过来由内容决定），按固定算
  const fillMain = (item: LayoutItem) => !mainHug && (horizontal ? item.sizing.h : item.sizing.v) === 'fill';
  const fillCross = (item: LayoutItem) => !crossHug && (horizontal ? item.sizing.v : item.sizing.h) === 'fill';
  const mainOf = (w: number, h: number) => (horizontal ? w : h);
  const crossOf = (w: number, h: number) => (horizontal ? h : w);

  const n = items.length;
  const gaps = n > 1 ? gap * (n - 1) : 0;
  const innerMain = Math.max(0, mainOf(size[0], size[1]) - padMainStart - padMainEnd);
  let innerCross = Math.max(0, crossOf(size[0], size[1]) - padCrossStart - padCrossEnd);
  // 高度由画框定（横排时交叉轴填满、竖排时主轴填满）的就不用再量
  const heightFilled = (item: LayoutItem) => (horizontal ? fillCross(item) : fillMain(item));
  const remeasure = (s: { item: LayoutItem; w: number; h: number }) => {
    if (measure && s.w !== s.item.width && !heightFilled(s.item)) s.h = measure(s.item, s.w);
  };

  // 先定交叉轴：填满的等于画框里的宽度（或高度），再按最小最大夹住；宽度变了的重新量高度（文字折行）
  const sized = items.map((item) => ({ item, w: item.width, h: item.height }));
  for (const s of sized) {
    if (!fillCross(s.item)) continue;
    if (horizontal) s.h = clampToLimits(s.item.limits, false, innerCross);
    else s.w = clampToLimits(s.item.limits, true, innerCross);
    remeasure(s);
  }

  // 再定主轴：固定的先占，剩下的平分给填满的（有最小最大的按 CSS 弹性盒的办法分，见 shareFill）
  const fixedMain = sized.filter((s) => !fillMain(s.item)).reduce((sum, s) => sum + mainOf(s.w, s.h), 0);
  const fillers = sized.filter((s) => fillMain(s.item));
  const spaceBetween = layout.justify === 'spaceBetween' && !mainHug && fillers.length === 0;
  const shares = shareFill(
    fillers.map((s) => s.item.limits),
    horizontal,
    innerMain - fixedMain - gaps,
  );
  fillers.forEach((s, i) => {
    if (horizontal) s.w = shares[i]!;
    else s.h = shares[i]!;
    remeasure(s);
  });
  // 按基线对齐：基线以上最高的加基线以下最深的才是这一排的高度
  const band = alignsBaseline(layout) ? baselineBand(sized.map((s) => ({ baseline: s.item.baseline, h: s.h }))) : null;
  if (crossHug) {
    innerCross = band ? band.above + band.below : sized.reduce((max, s) => Math.max(max, crossOf(s.w, s.h)), 0);
  }

  const used = sized.reduce((sum, s) => sum + mainOf(s.w, s.h), 0) + gaps;
  // 包住内容的画框按自己的最小最大夹住（夹小了的话内容伸出去）
  const mainLength = mainHug
    ? clampToLimits(frameLimits, horizontal, used + padMainStart + padMainEnd)
    : mainOf(size[0], size[1]);
  const crossLength = crossHug
    ? clampToLimits(frameLimits, !horizontal, innerCross + padCrossStart + padCrossEnd)
    : crossOf(size[0], size[1]);
  if (crossHug) innerCross = crossLength - padCrossStart - padCrossEnd;
  const available = mainLength - padMainStart - padMainEnd;

  let cursor = padMainStart;
  let step = gap;
  if (!mainHug) {
    if (spaceBetween && n > 1) step = (available - (used - gaps)) / (n - 1);
    else if (layout.justify === 'center') cursor += (available - used) / 2;
    else if (layout.justify === 'end') cursor += available - used;
  }

  const boxes = new Map<string, Rect>();
  sized.forEach((s, index) => {
    const main = mainOf(s.w, s.h);
    const cross = crossOf(s.w, s.h);
    let crossStart = padCrossStart;
    if (band) crossStart += band.offsets[index]!;
    else if (layout.align === 'center') crossStart += (innerCross - cross) / 2;
    else if (layout.align === 'end') crossStart += innerCross - cross;
    boxes.set(
      s.item.id,
      horizontal ? { x: cursor, y: crossStart, w: s.w, h: s.h } : { x: crossStart, y: cursor, w: s.w, h: s.h },
    );
    cursor += main + step;
  });
  return { size: horizontal ? [mainLength, crossLength] : [crossLength, mainLength], boxes };
}

/**
 * 把主轴上剩下的空间分给填满的子对象。没有最小最大时平分；有的话按 CSS 弹性盒的做法：
 * 先平分，夹住以后总量对不上，就把违反最小（或最大）的那几个定在限制上，剩下的再平分，直到没有违反的。
 * 每份至少 1（和以前一样，空间不够时也不会变成 0）
 */
function shareFill(limits: readonly (LayoutLimits | undefined)[], horizontal: boolean, space: number): number[] {
  const out: number[] = limits.map(() => 0);
  const open = new Set(limits.map((_, i) => i));
  let remaining = space;
  while (open.size > 0) {
    const share = Math.max(1, remaining / open.size);
    let total = 0;
    const clamped = new Map<number, number>();
    for (const i of open) {
      const v = Math.max(1, clampToLimits(limits[i], horizontal, share));
      clamped.set(i, v);
      total += v - share;
    }
    // 总量多了（有人被最小撑大）就定住撑大的那几个；少了（有人被最大压小）就定住压小的；正好时全部定下
    const fix = [...open].filter((i) => {
      const d = clamped.get(i)! - share;
      return Math.abs(total) < 1e-9 ? true : total > 0 ? d > 1e-9 : d < -1e-9;
    });
    for (const i of fix.length > 0 ? fix : [...open]) {
      out[i] = clamped.get(i)!;
      remaining -= out[i]!;
      open.delete(i);
    }
  }
  return out;
}

/** 这套自动布局是不是真的换行：横排、宽度固定、开了换行 */
export function wraps(layout: AutoLayout): boolean {
  return layout.wrap === true && layout.direction === 'horizontal' && layout.sizing.h === 'fixed';
}

/**
 * 换行的横排：按顺序往一行里放，放不下就换行（一行至少放一个；断行按子对象现在的宽度算）。
 * 每一行里宽度"填满"的子对象平分这一行剩下的宽度（按最小最大宽夹住，见 shareFill；Figma 换行时的填满），
 * 宽度变了的文字重新量高度；高度"填满"的撑到这一行的高度（这一行里别的东西里最高的）。
 * 行与行之间隔 rowGap。每一行自己按 justify 在宽度里摆（有填满的时候已经占满了），行里的东西按 align
 * （或者基线）在这一行的高度里对齐；高度固定时所有的行合起来再按 align 在画框里对齐
 */
function computeWrapped(
  size: readonly [number, number],
  layout: AutoLayout,
  items: readonly LayoutItem[],
  measure?: (item: LayoutItem, width: number) => number,
  frameLimits?: LayoutLimits,
): LayoutResult {
  const [top, right, bottom, left] = layout.padding;
  // 间距可以是负的：相邻的互相压着（头像列表）
  const gap = layout.gap;
  const rowGap = Math.max(0, layout.rowGap ?? layout.gap);
  const innerW = Math.max(0, size[0] - left - right);
  const hugV = layout.sizing.v === 'hug';
  type Entry = { item: LayoutItem; w: number; h: number };
  const rows: { items: Entry[]; width: number; height: number }[] = [];
  let row: (typeof rows)[number] | null = null;
  for (const item of items) {
    if (row && row.width + gap + item.width > innerW + 1e-6) row = null;
    if (!row) {
      row = { items: [], width: -gap, height: 0 };
      rows.push(row);
    }
    row.items.push({ item, w: item.width, h: item.height });
    row.width += gap + item.width;
  }

  for (const r of rows) {
    // 宽度填满的平分这一行剩下的
    const fillers = r.items.filter((e) => e.item.sizing.h === 'fill');
    if (fillers.length > 0) {
      const fixed = r.items.filter((e) => e.item.sizing.h !== 'fill').reduce((sum, e) => sum + e.w, 0);
      const gaps = gap * (r.items.length - 1);
      const shares = shareFill(
        fillers.map((e) => e.item.limits),
        true,
        innerW - fixed - gaps,
      );
      fillers.forEach((e, k) => {
        const width = shares[k]!;
        if (measure && width !== e.w && e.item.sizing.v !== 'fill') e.h = measure(e.item, width);
        e.w = width;
      });
      r.width = r.items.reduce((sum, e) => sum + e.w, 0) + gaps;
    }
    // 高度填满的撑到这一行里其余东西的最高高度；一行全都是高度填满的，保持各自的高度
    const others = r.items.filter((e) => e.item.sizing.v !== 'fill');
    if (others.length > 0 && others.length < r.items.length) {
      const rowHeight = others.reduce((max, e) => Math.max(max, e.h), 0);
      for (const e of r.items) {
        if (e.item.sizing.v === 'fill') e.h = clampToLimits(e.item.limits, false, rowHeight);
      }
    }
    r.height = r.items.reduce((max, e) => Math.max(max, e.h), 0);
  }

  // 按基线对齐：每一行自己的基线，行高是基线以上最高的加基线以下最深的
  const bands = alignsBaseline(layout)
    ? rows.map((r) => {
        const band = baselineBand(r.items.map((e) => ({ baseline: e.item.baseline, h: e.h })));
        r.height = band.above + band.below;
        return band;
      })
    : null;
  const content = rows.reduce((sum, r) => sum + r.height, 0) + Math.max(0, rows.length - 1) * rowGap;
  const height = hugV ? clampToLimits(frameLimits, false, content + top + bottom) : size[1];
  const innerH = height - top - bottom;
  const offset = (free: number) => (layout.align === 'center' ? free / 2 : layout.align === 'end' ? free : 0);

  const boxes = new Map<string, Rect>();
  let y = top + (hugV ? 0 : offset(innerH - content));
  rows.forEach((r, rowIndex) => {
    const n = r.items.length;
    let x = left;
    let step = gap;
    if (layout.justify === 'spaceBetween' && n > 1) step = (innerW - (r.width - gap * (n - 1))) / (n - 1);
    else if (layout.justify === 'center') x += (innerW - r.width) / 2;
    else if (layout.justify === 'end') x += innerW - r.width;
    r.items.forEach((e, i) => {
      const dy = bands ? bands[rowIndex]!.offsets[i]! : offset(r.height - e.h);
      boxes.set(e.item.id, { x, y: y + dy, w: e.w, h: e.h });
      x += e.w + step;
    });
    y += r.height + rowGap;
  });
  return { size: [size[0], height], boxes };
}

/**
 * 按子对象现在的摆放猜一套自动布局（⇧A 加自动布局时用）：横向铺得开就横排，间距取相邻两个之间的平均空隙，
 * 内边距取到画框四边最近的距离。boxes 是子对象在画框坐标里的外框
 */
export function inferLayout(size: readonly [number, number], boxes: readonly Rect[]): AutoLayout {
  const base: AutoLayout = {
    direction: 'horizontal',
    gap: 10,
    padding: [0, 0, 0, 0],
    justify: 'start',
    align: 'start',
    sizing: { h: 'hug', v: 'hug' },
  };
  if (boxes.length === 0) return base;
  const xs = boxes.map((b) => b.x + b.w / 2);
  const ys = boxes.map((b) => b.y + b.h / 2);
  const spreadX = Math.max(...xs) - Math.min(...xs);
  const spreadY = Math.max(...ys) - Math.min(...ys);
  const direction: LayoutDirection = spreadY > spreadX ? 'vertical' : 'horizontal';
  const sorted = [...boxes].sort((a, b) => (direction === 'horizontal' ? a.x - b.x : a.y - b.y));
  let gapSum = 0;
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    gapSum += direction === 'horizontal' ? cur.x - (prev.x + prev.w) : cur.y - (prev.y + prev.h);
  }
  const gap = sorted.length > 1 ? Math.max(0, Math.round(gapSum / (sorted.length - 1))) : base.gap;
  const minX = Math.min(...boxes.map((b) => b.x));
  const minY = Math.min(...boxes.map((b) => b.y));
  const maxX = Math.max(...boxes.map((b) => b.x + b.w));
  const maxY = Math.max(...boxes.map((b) => b.y + b.h));
  const round = (v: number) => Math.max(0, Math.round(v));
  return {
    ...base,
    direction,
    gap,
    padding: [round(minY), round(size[0] - maxX), round(size[1] - maxY), round(minX)],
  };
}

export function isAutoLayout(value: unknown): value is AutoLayout {
  if (typeof value !== 'object' || value === null) return false;
  const l = value as Record<string, unknown>;
  const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
  const sizing = l.sizing as Record<string, unknown> | undefined;
  return (
    (LAYOUT_DIRECTIONS as readonly unknown[]).includes(l.direction) &&
    finite(l.gap) &&
    Array.isArray(l.padding) &&
    l.padding.length === 4 &&
    l.padding.every((p) => finite(p) && (p as number) >= 0) &&
    (LAYOUT_JUSTIFY as readonly unknown[]).includes(l.justify) &&
    (LAYOUT_ALIGN as readonly unknown[]).includes(l.align) &&
    typeof sizing === 'object' &&
    sizing !== null &&
    (sizing.h === 'fixed' || sizing.h === 'hug') &&
    (sizing.v === 'fixed' || sizing.v === 'hug') &&
    (l.wrap === undefined || typeof l.wrap === 'boolean') &&
    (l.firstOnTop === undefined || typeof l.firstOnTop === 'boolean') &&
    (l.baseline === undefined || typeof l.baseline === 'boolean') &&
    (l.rowGap === undefined || finite(l.rowGap))
  );
}

/** 最小最大宽高：每一项都是可选的非负数 */
export function isLayoutLimits(value: unknown): value is LayoutLimits {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(
    ([key, v]) =>
      ['minW', 'maxW', 'minH', 'maxH'].includes(key) &&
      typeof v === 'number' &&
      Number.isFinite(v) &&
      v >= 0 &&
      v <= 1_000_000,
  );
}

export function isItemSizing(value: unknown): value is ItemLayoutSizing {
  if (typeof value !== 'object' || value === null) return false;
  const s = value as Record<string, unknown>;
  return (s.h === 'fixed' || s.h === 'fill') && (s.v === 'fixed' || s.v === 'fill');
}
