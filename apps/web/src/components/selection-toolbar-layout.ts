export interface LayoutPoint {
  x: number;
  y: number;
}

export interface LayoutSize {
  w: number;
  h: number;
}

export interface LayoutRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SelectionToolbarLayoutInput {
  /** 鼠标点击/松手位置（相对画布容器的 CSS 像素）；通过图层栏或快捷键选中时为 null */
  anchor: LayoutPoint | null;
  /** 选中对象在画布容器里的屏幕外框；无法算出时为 null */
  selectionRect: LayoutRect | null;
  /** 浮动工具栏自身测得的宽高 */
  toolbar: LayoutSize;
  /** 画布容器的宽高 */
  host: LayoutSize;
  /** 是否开启标尺（上边和左边要多留 20px） */
  rulers: boolean;
  /** 选区上方是否有旋转手柄（有则多留一点空隙免得挡住手柄） */
  hasRotateHandle: boolean;
  /** 底部是否显示尺寸标签（翻转到下方时避开尺寸标签） */
  hasSizeLabel: boolean;
  /** 画布主悬浮工具栏的矩形区域（相对画布容器），尽量避开不重叠 */
  avoidRect?: LayoutRect | null;
}

export interface SelectionToolbarPlacement {
  left: number;
  top: number;
  /** 最终摆在目标上方还是下方（子弹出菜单可据此优先朝外展开） */
  side: 'above' | 'below';
}

const EDGE_MARGIN = 10;
const RULER_SIZE = 20;
/** 贴近点击位置时离鼠标点的垂直间距 */
const CLICK_GAP = 18;
/** 摆在选区上方时避开顶部旋转手柄的空隙 */
const ABOVE_HANDLE_GAP = 36;
/** 没有旋转手柄时（文本编辑、画板）选区上方的空隙 */
const ABOVE_COMPACT_GAP = 16;
/** 摆在选区下方时避开底部"宽 × 高"标签的空隙 */
const BELOW_SIZE_LABEL_GAP = 36;
const BELOW_COMPACT_GAP = 16;
/** 避开主悬浮工具栏时多留的呼吸间距 */
const AVOID_PAD = 6;
/** 超过这个高度的大对象，若鼠标点在靠内部位置，直接贴着鼠标点击处弹（类似 PowerPoint） */
const LARGE_SELECTION_HEIGHT = 220;
const LARGE_INNER_TOP_THRESHOLD = 72;
/** 鼠标点击点离选区水平外框不超过这个距离时，水平方向按点击点对齐 */
const ANCHOR_NEAR_X = 96;

function clamp(value: number, min: number, max: number): number {
  if (max <= min) return min;
  return Math.min(max, Math.max(min, value));
}

function overlaps(a: LayoutRect, b: LayoutRect, pad: number): boolean {
  return a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
}

/**
 * 计算选中浮动工具栏在画布容器内的最佳位置：
 * - 默认靠近鼠标点击附近上方弹出（大元素直接跟在鼠标上方，中小元素自动让出顶部旋转手柄）
 * - 上方放不下或会撞上主悬浮工具栏时，自动翻到下方并避开底部尺寸标签
 * - 始终限制在画布可视范围内（开启标尺时额外让出标尺区）
 */
export function placeSelectionToolbar(input: SelectionToolbarLayoutInput): SelectionToolbarPlacement {
  const { anchor, selectionRect, toolbar, host, rulers, hasRotateHandle, hasSizeLabel, avoidRect } = input;
  const inset = rulers ? RULER_SIZE : 0;
  const minX = inset + EDGE_MARGIN;
  const minY = inset + EDGE_MARGIN;
  const maxX = Math.max(minX, host.w - EDGE_MARGIN - toolbar.w);
  const maxY = Math.max(minY, host.h - EDGE_MARGIN - toolbar.h);

  // 水平中心：优先对齐鼠标点击位置（前提是点在选区附近），否则对齐选区中心
  let centerX = host.w / 2;
  if (anchor && selectionRect) {
    const nearX =
      anchor.x >= selectionRect.x - ANCHOR_NEAR_X && anchor.x <= selectionRect.x + selectionRect.w + ANCHOR_NEAR_X;
    centerX = nearX ? anchor.x : selectionRect.x + selectionRect.w / 2;
  } else if (anchor) {
    centerX = anchor.x;
  } else if (selectionRect) {
    centerX = selectionRect.x + selectionRect.w / 2;
  }
  const left = clamp(centerX - toolbar.w / 2, minX, maxX);

  const aboveGap = hasRotateHandle ? ABOVE_HANDLE_GAP : ABOVE_COMPACT_GAP;
  const belowGap = hasSizeLabel ? BELOW_SIZE_LABEL_GAP : BELOW_COMPACT_GAP;

  const candidates: { top: number; side: 'above' | 'below' }[] = [];
  if (selectionRect) {
    const clickInsideLarge =
      anchor !== null &&
      selectionRect.h >= LARGE_SELECTION_HEIGHT &&
      anchor.y >= selectionRect.y + LARGE_INNER_TOP_THRESHOLD &&
      anchor.y <= selectionRect.y + selectionRect.h;

    if (clickInsideLarge && anchor) {
      // 大对象内部点击（如大图、大画板、长文本框）：紧邻鼠标点上方弹出，放不下则翻到鼠标下方
      candidates.push(
        { top: anchor.y - toolbar.h - CLICK_GAP, side: 'above' },
        { top: anchor.y + CLICK_GAP + 6, side: 'below' },
        { top: selectionRect.y - aboveGap - toolbar.h, side: 'above' },
        { top: selectionRect.y + selectionRect.h + belowGap, side: 'below' },
      );
    } else {
      // 普通尺寸对象：优先放在选区上方（让出旋转手柄），放不下时翻到选区下方（让出尺寸标签）
      candidates.push(
        { top: selectionRect.y - aboveGap - toolbar.h, side: 'above' },
        { top: selectionRect.y + selectionRect.h + belowGap, side: 'below' },
      );
      if (anchor) {
        candidates.push(
          { top: anchor.y - toolbar.h - CLICK_GAP, side: 'above' },
          { top: anchor.y + CLICK_GAP + 6, side: 'below' },
        );
      }
    }
  } else if (anchor) {
    candidates.push(
      { top: anchor.y - toolbar.h - CLICK_GAP, side: 'above' },
      { top: anchor.y + CLICK_GAP + 6, side: 'below' },
    );
  } else {
    candidates.push({ top: minY, side: 'below' });
  }

  const fitsVertically = (top: number): boolean => top >= minY && top <= maxY;
  const hitsAvoid = (top: number): boolean =>
    Boolean(avoidRect && overlaps({ x: left, y: top, w: toolbar.w, h: toolbar.h }, avoidRect, AVOID_PAD));

  // 1. 优先选既不超界又不撞上主工具栏的候选位置
  for (const c of candidates) {
    if (fitsVertically(c.top) && !hitsAvoid(c.top)) {
      return { left: Math.round(left), top: Math.round(c.top), side: c.side };
    }
  }

  // 2. 退而求其次：选第一个不超界的，如果撞主工具栏就尝试往它的下方/上方轻推
  for (const c of candidates) {
    if (!fitsVertically(c.top)) continue;
    if (avoidRect && hitsAvoid(c.top)) {
      const belowAvoid = avoidRect.y + avoidRect.h + AVOID_PAD;
      if (fitsVertically(belowAvoid)) return { left: Math.round(left), top: Math.round(belowAvoid), side: 'below' };
      const aboveAvoid = avoidRect.y - AVOID_PAD - toolbar.h;
      if (fitsVertically(aboveAvoid)) return { left: Math.round(left), top: Math.round(aboveAvoid), side: 'above' };
    }
    return { left: Math.round(left), top: Math.round(c.top), side: c.side };
  }

  // 3. 选区几乎占满整个视口：兜底夹紧在可视区域内，仍尽量避开主工具栏
  const primary = candidates[0]!;
  let top = clamp(primary.top, minY, maxY);
  let side = primary.side;
  if (avoidRect && hitsAvoid(top)) {
    const belowAvoid = avoidRect.y + avoidRect.h + AVOID_PAD;
    const aboveAvoid = avoidRect.y - AVOID_PAD - toolbar.h;
    if (fitsVertically(belowAvoid)) {
      top = belowAvoid;
      side = 'below';
    } else if (fitsVertically(aboveAvoid)) {
      top = aboveAvoid;
      side = 'above';
    }
  }
  return { left: Math.round(left), top: Math.round(top), side };
}
