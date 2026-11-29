import {
  DEFAULT_BULLETS,
  LIST_STEP_EM,
  MAX_LIST_LEVEL,
  defaultParagraphStyle,
  listMarkers,
  listNumbers,
  type ParagraphOverride,
  type ParagraphStyle,
  type Matrix,
  type TextAlign,
} from '@shiba/core';
import { asEllipse, asRectangle, tightBounds, toSubpaths, transformPath } from './geometry';
import { CLOSE, CUBIC, MOVE, type PdfGlyph, type PdfPathItem, type PdfTextItem, type PdfTextStyleRun } from './ir';

/**
 * 段落重建：把一行一行的文字拼回段落。
 *
 * PDF 里没有"段落"这回事，只有一行行摆好位置的字。要让文字可以编辑、改了之后能自动折行，
 * 得先认出哪几行是同一段：方向和字号相同、颜色字体一致、行距均匀、左右边对齐方式一致。
 * 只把画的顺序上紧挨着的行拼在一起，不跨过别的对象——这样拼完之后的上下层次和原文件完全一样。
 *
 * 列表：PDF 里的项目符号、编号只是画在正文左边的字。先认出这些符号（单独的一小段，或者一行开头的"• "、"1. "），
 * 把它们和右边的正文配成对，再把连着的几项拼成一个带列表样式的文本：符号由列表生成，不再是文字的一部分，
 * 层级按正文的起点分，项与项之间多出来的距离成为段前距。符号的字形仍然放进保真外观，改字之前照原样显示。
 */

export interface TextBlock {
  lines: PdfTextItem[];
  /** 基线方向（单位向量） */
  dirX: number;
  dirY: number;
  /** 第一行基线的起点，块坐标系的原点 */
  originX: number;
  originY: number;
  /** 块坐标系里所有行的左右范围：沿基线方向量 */
  left: number;
  right: number;
  /** 基线到基线的距离；只有一行时为 0 */
  spacing: number;
  align: TextAlign;
  /** 拼好的文字，段落之间用 \n 分隔 */
  text: string;
  /** text 里每个字（UTF-16 单元）的字体、字号、颜色 */
  styles: PdfTextStyleRun[];
  /** 列表：text 里每一段（按 \n 分）是一项；不是列表时省略 */
  list?: ListItem[];
  /** 列表项之间比行距多出来的距离，成为每一项的段前距 */
  itemSpace?: number;
  /** 列表符号的字形：不是文字的一部分，但保真外观里照原样画 */
  markerGlyphs?: PdfGlyph[];
}

/** 列表的一项 */
export interface ListItem {
  /** 原文件里的符号（整理过：符号字体私有区里的字换成了普通字符） */
  marker: string;
  level: number;
  /** 这一级的左缩进：让正文的起点和原文件一样（列表本身每级缩进 LIST_STEP_EM 个字） */
  indent: number;
  /** 续行退回到符号的位置（"A. 正文……"的条款，见 ParagraphStyle.listWrap） */
  wrap?: boolean;
}

/** 一行正文左边的列表符号 */
interface Marker {
  text: string;
  glyphs: PdfGlyph[];
  /** 符号的起点相对于正文起点的位置（沿基线方向，在左边是负的） */
  offset: number;
  /** 这一项的续行退回到符号的位置（不和正文对齐） */
  wrap?: boolean;
}

/** 参与拼段落的一行：正文，以及它左边的列表符号（有的话） */
interface Source {
  item: PdfTextItem;
  marker: Marker | null;
}

interface Placed {
  item: PdfTextItem;
  marker: Marker | null;
  start: number;
  end: number;
  /** 基线在块坐标系里垂直向下的位置 */
  across: number;
}

interface Draft {
  lines: Placed[];
  dirX: number;
  dirY: number;
  originX: number;
  originY: number;
  align: TextAlign | null;
  spacing: number;
  /** 列表块：第一行带着列表符号的块，只接列表项和它们的续行 */
  list: boolean;
  /** 列表块里一项之内的行距、项与项之间的距离（上一项的最后一行到下一项的第一行）；还不知道时是 0 */
  lineSpacing: number;
  itemGap: number;
}

/**
 * 简化字形的部首。康熙部首可以直接用 Unicode 规范化换回普通汉字，这一组不行，只能查表。
 * 简体中文字体常把「页」「门」这些字映射到外形相同的部首码位上
 */
const SIMPLIFIED_RADICALS = new Map(
  [...'⻅见⻉贝⻋车⻓长⻔门⻚页⻛风⻜飞⻝食⻢马⻣骨⻥鱼⻦鸟⻨麦⻩黄⻬齐⻮齿⻰龙⻳龟'].flatMap((char, i, all) =>
    i % 2 === 0 ? [[char, all[i + 1]!] as const] : [],
  ),
);

/** 中日文字符（含全角标点）：这些字之间折行时不加空格 */
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef\u3040-\u30ff]/;

/**
 * 整理从 PDF 里读出来的一行文字：合并空白；把"部首"字符换回普通汉字。
 * 有些字体把「小」「一」这样的字映射到了外形相同的康熙部首码位（⼩、⼀），看着一样，搜索和输入时却对不上。
 */
export function cleanText(text: string): string {
  return plainHanzi(text).replace(/\s+/g, ' ').trim();
}

/** 把部首码位换回外形相同的普通汉字（见上面 SIMPLIFIED_RADICALS） */
export function plainHanzi(text: string): string {
  return text.replace(/[\u2e80-\u2fdf]/g, (char) => SIMPLIFIED_RADICALS.get(char) ?? char.normalize('NFKC'));
}

/** 一行字的整体样式，给没有自己样式的字（补出来的空格、换行）用 */
function lineStyle(item: PdfTextItem): PdfTextStyleRun {
  return item.styles[item.styles.length - 1] ?? { length: 0, font: item.font, size: item.size, fill: item.fill };
}

/** cleanText 的带样式版本：整理一行字，每个留下来的字带着它原来的样式 */
function cleanLine(item: PdfTextItem): { text: string; styles: PdfTextStyleRun[] } {
  const raw = plainHanzi(item.text);
  const per: PdfTextStyleRun[] = [];
  for (const run of item.styles) for (let i = 0; i < run.length; i++) per.push(run);
  let text = '';
  const styles: PdfTextStyleRun[] = [];
  let space: PdfTextStyleRun | null = null;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i]!;
    const style = per[i] ?? lineStyle(item);
    // 连续的空白合成一个空格，开头结尾的去掉
    if (/\s/.test(char)) {
      if (text.length > 0) space ??= style;
      continue;
    }
    if (space) {
      text += ' ';
      styles.push(space);
      space = null;
    }
    text += char;
    styles.push(style);
  }
  return { text, styles };
}

function sameColor(a: PdfTextItem['fill'], b: PdfTextItem['fill']): boolean {
  if (!a || !b) return a === b;
  const close = (x: number, y: number): boolean => Math.abs(x - y) < 1e-3;
  return close(a.r, b.r) && close(a.g, b.g) && close(a.b, b.b) && close(a.a, b.a);
}

function place(draft: Draft, source: Source): Placed {
  const { item, marker } = source;
  const dx = item.x - draft.originX;
  const dy = item.y - draft.originY;
  const start = dx * draft.dirX + dy * draft.dirY;
  return { item, marker, start, end: start + item.length, across: -dx * draft.dirY + dy * draft.dirX };
}

/**
 * 新的一行能不能接在这一块后面。能的话返回它的位置，以及这一块的对齐方式（第二行进来时才定下来）。
 * styleOf 返回字体的类别和粗细之类的标识，不同的不拼在一起。
 */
function accept(
  draft: Draft,
  source: Source,
  styleOf: (item: PdfTextItem) => string,
): { placed: Placed; align: TextAlign } | null {
  const { item } = source;
  const first = draft.lines[0]!;
  const last = draft.lines[draft.lines.length - 1]!;
  const size = first.item.size;
  const compatible =
    !item.vertical &&
    item.dirX * draft.dirX + item.dirY * draft.dirY > 0.9995 &&
    Math.abs(item.size - size) <= size * 0.02 &&
    (item.glyphs.length === 0) === (first.item.glyphs.length === 0) &&
    item.blendMode === first.item.blendMode &&
    sameColor(item.fill, first.item.fill) &&
    item.clip === first.item.clip &&
    item.softMask === first.item.softMask &&
    styleOf(item) === styleOf(first.item);
  if (!compatible) return null;

  const placed = place(draft, source);
  const gap = placed.across - last.across;
  if (draft.list) return acceptListLine(draft, placed, gap) ? { placed, align: 'left' } : null;
  // 带着列表符号的行是另一个列表的开头，不接在普通段落后面
  if (placed.marker) return null;
  // 行距：在一个字号到两倍半字号之间，并且和这一块已有的行距一致
  if (gap < size * 0.9 || gap > size * 2.5) return null;
  if (draft.spacing > 0 && Math.abs(gap - draft.spacing) > Math.max(size * 0.12, draft.spacing * 0.06)) return null;

  const tolerance = size * 0.6;
  const left = Math.min(...draft.lines.map((l) => l.start));
  const right = Math.max(...draft.lines.map((l) => l.end));
  const middle = (placed.start + placed.end) / 2;
  if (placed.start >= right + size || placed.end <= left - size) return null;

  if (draft.align === null) {
    // 第二行决定对齐方式。先看左边对不对得齐；再看中线（居中的几行，第一行短的话看起来也像缩进，
    // 但真正的首行缩进会让中线错开半个缩进的距离）；最后才当作首行缩进的左对齐
    if (Math.abs(placed.start - first.start) <= tolerance) return { placed, align: 'left' };
    if (Math.abs(middle - (first.start + first.end) / 2) <= tolerance) return { placed, align: 'center' };
    if (Math.abs(placed.end - first.end) <= tolerance) return { placed, align: 'right' };
    const indent = first.start - placed.start;
    if (indent > tolerance && indent <= size * 6) return { placed, align: 'left' };
    return null;
  }
  switch (draft.align) {
    case 'left': {
      // 往右缩进的一行是新段落的开头
      const indent = placed.start - left;
      return indent >= -tolerance && indent <= size * 6 ? { placed, align: 'left' } : null;
    }
    case 'center':
      return Math.abs(middle - (first.start + first.end) / 2) <= tolerance ? { placed, align: 'center' } : null;
    default:
      return Math.abs(placed.end - right) <= tolerance ? { placed, align: 'right' } : null;
  }
}

/**
 * 列表块能不能接上这一行：带符号的行是新的一项，正文的起点不能比第一级更靠左，项与项的距离要一致；
 * 不带符号的是续行，要和这一项的正文对齐，行距要一致。项与项的距离可以比行距大（段前距），但不能小
 */
function acceptListLine(draft: Draft, placed: Placed, gap: number): boolean {
  const size = draft.lines[0]!.item.size;
  const tolerance = size * 0.6;
  const near = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(size * 0.12, b * 0.06);
  if (gap < size * 0.9 || gap > size * 4) return false;
  const items = draft.lines.filter((line) => line.marker);
  if (placed.marker) {
    const outermost = Math.min(...items.map((line) => line.start));
    if (placed.start < outermost - tolerance || placed.start > outermost + size * 12) return false;
    // 上一行是一项的开头时，这个距离就是项与项之间的距离；否则中间隔着续行，只能和行距、段前距一起算
    const previousIsItem = draft.lines[draft.lines.length - 1]!.marker !== null;
    if (previousIsItem) {
      if (draft.itemGap > 0 && !near(gap, draft.itemGap)) return false;
      if (draft.lineSpacing > 0 && (gap < draft.lineSpacing - size * 0.12 || gap > draft.lineSpacing + size * 1.5))
        return false;
      return true;
    }
    if (draft.lineSpacing > 0 && draft.itemGap > 0) return near(gap, draft.itemGap);
    // 续行后面接新的一项：行距已经由续行定下来了，项与项的距离不比它小、最多大一个半字号
    return gap >= draft.lineSpacing - size * 0.12 && gap <= draft.lineSpacing + size * 1.5;
  }
  const item = items[items.length - 1]!;
  // 续行和这一项的正文对齐；条款那样的项退回到符号的位置
  const start = item.marker?.wrap ? item.start + item.marker.offset : item.start;
  if (Math.abs(placed.start - start) > tolerance) return false;
  if (draft.lineSpacing > 0) return near(gap, draft.lineSpacing);
  // 第一次见到续行：行距由它定，不能比已知的项与项的距离大
  return draft.itemGap === 0 || gap <= draft.itemGap + size * 0.12;
}

/** 列表块接上一行之后，记下行距和项与项之间的距离 */
function noteListGap(draft: Draft, placed: Placed, gap: number): void {
  const previousIsItem = draft.lines[draft.lines.length - 2]?.marker !== null;
  if (placed.marker && previousIsItem && draft.itemGap === 0) draft.itemGap = gap;
  else if (!placed.marker && draft.lineSpacing === 0) draft.lineSpacing = gap;
  else if (placed.marker && !previousIsItem && draft.itemGap === 0 && draft.lineSpacing > 0) {
    // 隔着续行：项与项的距离 = 行距 + 段前距，这里的距离正好就是它
    draft.itemGap = gap;
  }
}

/** 列表块收尾：每项一段，层级按正文的起点分，文本框往左让出符号的位置 */
function finishList(draft: Draft): TextBlock {
  const { lines } = draft;
  const size = lines[0]!.item.size;
  const tolerance = size * 0.6;
  const right = Math.max(...lines.map((l) => l.end));

  // 层级：带符号的行的正文起点从左到右聚成几档
  const starts = [...new Set(lines.filter((l) => l.marker).map((l) => l.start))].sort((a, b) => a - b);
  const levels: number[] = [];
  for (const start of starts) {
    if (levels.length === 0 || start - levels[levels.length - 1]! > tolerance) levels.push(start);
  }
  const levelOf = (start: number): number => {
    let level = 0;
    levels.forEach((value, i) => {
      if (start >= value - tolerance) level = i;
    });
    return Math.min(level, MAX_LIST_LEVEL);
  };

  // 文本框的左边：每一级的正文起点往左退 (层级 + 1) 档，取最靠左的；符号伸得更远时再往左让
  const step = LIST_STEP_EM * size;
  let left = Math.min(...levels.map((start, i) => start - (Math.min(i, MAX_LIST_LEVEL) + 1) * step));
  for (const line of lines) if (line.marker) left = Math.min(left, line.start + line.marker.offset);

  const lineSpacing = draft.lineSpacing || draft.itemGap;
  const extra = draft.lineSpacing > 0 && draft.itemGap > 0 ? Math.max(0, draft.itemGap - draft.lineSpacing) : 0;
  // 只差一点点的当作没有段前距
  const itemSpace = extra > size * 0.1 ? Math.round(extra * 100) / 100 : 0;

  // 两端对齐：除了每项最后一行，各行都顶到右边
  const body = lines.filter((line, i) => i + 1 < lines.length && !lines[i + 1]!.marker);
  const flush = body.filter((l) => right - l.end <= size * 0.5).length;
  const align: TextAlign = body.length >= 2 && flush >= body.length * 0.6 ? 'justify' : 'left';

  let text = '';
  const styles: PdfTextStyleRun[] = [];
  const list: ListItem[] = [];
  const markerGlyphs: PdfGlyph[] = [];
  lines.forEach((line, i) => {
    const cleaned = cleanLine(line.item);
    const own = cleaned.styles[0] ?? lineStyle(line.item);
    const previousStyle = styles[styles.length - 1] ?? own;
    if (line.marker) {
      const level = levelOf(line.start);
      const indent = Math.round(Math.max(0, line.start - left - (level + 1) * step) * 100) / 100;
      list.push({ marker: line.marker.text, level, indent, ...(line.marker.wrap ? { wrap: true } : {}) });
      for (const glyph of line.marker.glyphs) markerGlyphs.push(glyph);
      if (i > 0) {
        text += '\n';
        styles.push(previousStyle);
      }
    } else {
      const previous = text[text.length - 1] ?? '';
      const glued = CJK.test(previous) || CJK.test(cleaned.text[0] ?? '') || (previous === '-' && text.length > 1);
      if (!glued) {
        text += ' ';
        styles.push(previousStyle);
      }
    }
    text += cleaned.text;
    styles.push(...cleaned.styles);
  });

  return {
    lines: lines.map((l) => l.item),
    dirX: draft.dirX,
    dirY: draft.dirY,
    originX: draft.originX,
    originY: draft.originY,
    left,
    right,
    spacing: lines.length > 1 ? lineSpacing : 0,
    align: lines.length > 1 ? align : 'left',
    text,
    styles,
    list,
    itemSpace,
    markerGlyphs,
  };
}

function finish(draft: Draft): TextBlock {
  if (draft.list) return finishList(draft);
  const { lines } = draft;
  const size = lines[0]!.item.size;
  const left = Math.min(...lines.map((l) => l.start));
  const right = Math.max(...lines.map((l) => l.end));
  let align: TextAlign = draft.align ?? 'left';
  const breaks = lines.map(() => false);

  if (align === 'left' && lines.length >= 3) {
    // 两端对齐：除了每段最后一行，各行都顶到右边。顶到右边的行占多数就当作两端对齐，
    // 没顶到右边的那些行就是一段的结尾，下一行另起一段
    const body = lines.slice(0, -1);
    const flush = body.filter((l) => right - l.end <= size * 0.5).length;
    if (flush >= 2 && flush >= body.length * 0.6) {
      align = 'justify';
      body.forEach((line, i) => {
        if (right - line.end > size * 1.5) breaks[i + 1] = true;
      });
    }
  }
  if (align === 'center' || align === 'right') {
    // 居中和右对齐的多半是标题、署名、地址这类每行单独断开的文字，保留原来的断行
    breaks.fill(true, 1);
  }
  if (align === 'left' || align === 'justify') {
    // 比左边多缩进一截的行是新段落的开头
    lines.forEach((line, i) => {
      if (i > 0 && line.start - left > size * 0.6) breaks[i] = true;
    });
  }

  // 文字和每个字的样式一起拼：补出来的缩进、换行、空格跟着旁边的字
  let text = '';
  const styles: PdfTextStyleRun[] = [];
  lines.forEach((line, i) => {
    const cleaned = cleanLine(line.item);
    let content = cleaned.text;
    const contentStyles = cleaned.styles;
    const own = contentStyles[0] ?? lineStyle(line.item);
    // 中文段落开头习惯空两格：缩进按全角空格保留下来，换成我们的字体之后段首照样空出来
    const indent = Math.round((line.start - left) / size);
    if ((align === 'left' || align === 'justify') && indent >= 1 && CJK.test(content[0] ?? '')) {
      const count = Math.min(indent, 4);
      content = '\u3000'.repeat(count) + content;
      contentStyles.unshift(...new Array<PdfTextStyleRun>(count).fill(own));
    }
    const previousStyle = styles[styles.length - 1] ?? own;
    if (i === 0) {
      text = content;
    } else if (breaks[i]) {
      text += '\n' + content;
      styles.push(previousStyle);
    } else {
      const previous = text[text.length - 1] ?? '';
      const glued = CJK.test(previous) || CJK.test(content[0] ?? '') || (previous === '-' && text.length > 1);
      if (!glued) {
        text += ' ';
        styles.push(previousStyle);
      }
      text += content;
    }
    styles.push(...contentStyles);
  });

  return {
    lines: lines.map((l) => l.item),
    dirX: draft.dirX,
    dirY: draft.dirY,
    originX: draft.originX,
    originY: draft.originY,
    left,
    right,
    spacing: lines.length > 1 ? (lines[lines.length - 1]!.across - lines[0]!.across) / (lines.length - 1) : 0,
    align: lines.length > 1 ? align : 'left',
    text,
    styles,
  };
}

/** 把按画的顺序排好的一串文字行拼成段落 */
export function groupLines(items: readonly PdfTextItem[], styleOf: (item: PdfTextItem) => string): TextBlock[] {
  const blocks: TextBlock[] = [];
  let draft: Draft | null = null;
  for (const source of pairMarkers(items)) {
    const accepted = draft ? accept(draft, source, styleOf) : null;
    if (draft && accepted) {
      const gap = accepted.placed.across - draft.lines[draft.lines.length - 1]!.across;
      draft.lines.push(accepted.placed);
      draft.align = accepted.align;
      if (draft.lines.length === 2) draft.spacing = accepted.placed.across - draft.lines[0]!.across;
      if (draft.list) noteListGap(draft, accepted.placed, gap);
      continue;
    }
    if (draft) blocks.push(finish(draft));
    const { item } = source;
    draft = {
      lines: [],
      dirX: item.dirX,
      dirY: item.dirY,
      originX: item.x,
      originY: item.y,
      align: null,
      spacing: 0,
      list: source.marker !== null,
      lineSpacing: 0,
      itemGap: 0,
    };
    draft.lines.push(place(draft, source));
  }
  if (draft) blocks.push(finish(draft));
  return blocks;
}

// ───────────── 列表符号 ─────────────

/**
 * 符号字体（Symbol、Wingdings）的字没有对应的 Unicode 时，PDF 里常常记成私有区的码位（U+F000 加上字体里的编码）。
 * 这几个是 Word 的项目符号库里的：Symbol 的圆点，Wingdings 的方块、箭头、对勾、菱形花、圆点、方块、阴影方框
 */
const PRIVATE_BULLETS = new Map([
  ['\uf0b7', '•'],
  ['\uf0a7', '▪'],
  ['\uf0d8', '➢'],
  ['\uf0fc', '✓'],
  ['\uf076', '❖'],
  ['\uf06c', '●'],
  ['\uf06e', '■'],
  ['\uf071', '❑'],
]);

/** 一看就是项目符号的字：一项也认 */
const STRONG_BULLETS = new Set([...'•◦▪▫●○■□◆◇►▸▶‣⁃➢➤✓✔❖❑⦁∙']);
/** 也常用作别的意思的字（破折号、星号、间隔号……）：附近要有位置对得齐的另一项才认 */
const WEAK_BULLETS = new Set([...'-–—*·→★☆']);
/** 编号：1. 1) a. a) iv. (1) (a) 这类 */
const NUMBER_MARKER = /^(?:(?:\d{1,3}|[a-zA-Z]|[ivxlc]{2,5}|[IVXLC]{2,5})[.)]|\((?:\d{1,3}|[a-zA-Z]|[ivxlc]{2,5})\))$/;

/** 整理符号：去掉空白，私有区的符号换成普通字符 */
function markerText(text: string): string {
  return cleanText(text).replace(/[\uf000-\uf0ff]/g, (char) => PRIVATE_BULLETS.get(char) ?? char);
}

/**
 * 这段字像不像列表符号：strong 一项也认，weak 要有对得齐的同伴。
 * Word 第二级默认的符号是 Courier New 的小写 o，只在它单独成一段时才认（和正文连着时多半就是个字母）
 */
function markerStrength(text: string, separate: boolean): 'strong' | 'weak' | null {
  if (STRONG_BULLETS.has(text) || NUMBER_MARKER.test(text)) return 'strong';
  if (WEAK_BULLETS.has(text) || (separate && text === 'o')) return 'weak';
  return null;
}

/** 两段字能不能配成"符号 + 正文"：同一条基线，符号在左边，中间隔着一小段 */
function pairs(marker: PdfTextItem, text: PdfTextItem): boolean {
  const size = text.size;
  if (
    marker.vertical ||
    text.vertical ||
    marker.dirX * text.dirX + marker.dirY * text.dirY < 0.9995 ||
    marker.size < size * 0.4 ||
    marker.size > size * 2 ||
    marker.length > size * 3 ||
    marker.blendMode !== text.blendMode ||
    marker.clip !== text.clip ||
    marker.softMask !== text.softMask ||
    (marker.glyphs.length === 0) !== (text.glyphs.length === 0) ||
    !cleanText(text.text)
  )
    return false;
  const dx = text.x - marker.x;
  const dy = text.y - marker.y;
  const along = dx * text.dirX + dy * text.dirY;
  const across = Math.abs(-dx * text.dirY + dy * text.dirX);
  const gap = along - marker.length;
  return across < size * 0.3 && gap >= -size * 0.1 && gap <= size * 5;
}

/** 一行开头的"• "、"1. "拆成符号和正文。要靠字形找到正文从哪里开始，没有字形时不拆 */
function splitLeadingMarker(
  item: PdfTextItem,
): { item: PdfTextItem; marker: Marker; strength: 'strong' | 'weak' } | null {
  if (item.glyphs.length === 0) return null;
  const match = /^(\S{1,6})\s+\S/.exec(cleanText(item.text));
  if (!match) return null;
  const token = match[1]!;
  const strength = markerStrength(markerText(token), false);
  if (!strength) return null;

  // 字形：符号的几个字之后，第一个不是空白的字就是正文的开头
  let consumed = '';
  let k = 0;
  for (; k < item.glyphs.length && consumed.length < token.length; k++)
    consumed += plainHanzi(item.glyphs[k]!.text).replace(/\s/g, '');
  if (consumed !== token) return null;
  while (k < item.glyphs.length && !item.glyphs[k]!.text.trim()) k++;
  const first = item.glyphs[k];
  if (!first) return null;
  const offset = (first.matrix[4] - item.x) * item.dirX + (first.matrix[5] - item.y) * item.dirY;
  if (!(offset > 0) || offset >= item.length) return null;

  // 文字和每段样式：去掉开头的空白、符号和后面的空白
  const raw = plainHanzi(item.text);
  let cut = raw.length - raw.trimStart().length;
  if (raw.slice(cut, cut + token.length) !== token) return null;
  cut += token.length;
  while (cut < raw.length && /\s/.test(raw[cut]!)) cut++;
  const styles: PdfTextStyleRun[] = [];
  let skip = cut;
  for (const run of item.styles) {
    const drop = Math.min(skip, run.length);
    skip -= drop;
    if (run.length > drop) styles.push({ ...run, length: run.length - drop });
  }
  return {
    item: {
      ...item,
      text: item.text.slice(cut),
      styles,
      glyphs: item.glyphs.slice(k),
      x: item.x + item.dirX * offset,
      y: item.y + item.dirY * offset,
      length: item.length - offset,
    },
    marker: { text: markerText(token), glyphs: item.glyphs.slice(0, k), offset: -offset },
    strength,
  };
}

/**
 * 找出列表符号，和右边的正文配成对。单独成一段的符号吃掉，记在正文那一行上；
 * 一行开头的符号拆出来。容易和别的用法混淆的符号（破折号、星号……）要附近有对得齐的另一项才认
 */
function pairMarkers(items: readonly PdfTextItem[]): Source[] {
  interface Candidate {
    /** 吃掉的那一段（单独成段的符号）的位置；拆开的是 -1 */
    consumed: number;
    index: number;
    source: Source;
    strength: 'strong' | 'weak';
  }
  const candidates: Candidate[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const text = markerText(item.text);
    const next = items[i + 1];
    const separate = markerStrength(text, true);
    if (separate && next && pairs(item, next)) {
      const offset = (item.x - next.x) * next.dirX + (item.y - next.y) * next.dirY;
      candidates.push({
        consumed: i,
        index: i + 1,
        // Word 第二级的 o 就是我们第二级默认的空心圆点
        source: { item: next, marker: { text: text === 'o' ? '◦' : text, glyphs: item.glyphs, offset } },
        strength: separate,
      });
      i++;
      continue;
    }
    const split = splitLeadingMarker(item);
    if (split) candidates.push({ consumed: -1, index: i, source: split, strength: split.strength });
  }

  // 弱的符号要有同伴：附近另一项（符号可以不同，比如混着用的自定义符号）的正文起点、符号起点都和它对得齐，
  // 或者紧挨着另一项（列表项下面只有一条的子项）
  const along = (source: Source, offset: number): number =>
    (source.item.x + source.item.dirX * offset) * source.item.dirX +
    (source.item.y + source.item.dirY * offset) * source.item.dirY;
  const across = (source: Source): number => -source.item.x * source.item.dirY + source.item.y * source.item.dirX;
  const sameDirection = (a: Source, b: Source): boolean =>
    a.item.dirX * b.item.dirX + a.item.dirY * b.item.dirY > 0.9995;
  const accepted = candidates.filter((candidate, k) => {
    if (candidate.strength === 'strong') return true;
    const { source } = candidate;
    const size = source.item.size;
    const neighbours = [candidates[k - 1], candidates[k + 1]].filter((other) => other !== undefined);
    if (
      neighbours.some(
        (other) =>
          other.strength === 'strong' &&
          sameDirection(other.source, source) &&
          Math.abs(across(other.source) - across(source)) <= size * 6,
      )
    )
      return true;
    return candidates.some(
      (other) =>
        other !== candidate &&
        other.source.item.dirX * source.item.dirX + other.source.item.dirY * source.item.dirY > 0.9995 &&
        Math.abs(across(other.source) - across(source)) <= size * 20 &&
        Math.abs(along(other.source, 0) - along(source, 0)) <= size * 0.6 &&
        Math.abs(along(other.source, other.source.marker!.offset) - along(source, source.marker!.offset)) <= size * 0.6,
    );
  });

  // 符号后面接着的一行退回到符号的位置（"A. 正文……"折行后从符号底下接着排，条款里常见）：
  // 当成续行退回到符号位置的列表项（ParagraphStyle.listWrap 是 marker）。两者都是段落的左边，起点几乎完全一样，所以容差很小
  const starts = new Set(accepted.flatMap((candidate) => [candidate.index, candidate.consumed]));
  const runIn = (candidate: Candidate): boolean => {
    const { source } = candidate;
    // 下一行自己就是列表的一项（同一个位置的下一个符号）时不算
    if (starts.has(candidate.index + 1)) return false;
    const next = items[candidate.index + 1];
    if (!next || !sameDirection(source, { item: next, marker: null })) return false;
    const size = source.item.size;
    if (Math.abs(next.size - size) > size * 0.02) return false;
    const gap = across({ item: next, marker: null }) - across(source);
    if (gap < size * 0.9 || gap > size * 2.5) return false;
    const start = along({ item: next, marker: null }, 0);
    return (
      Math.abs(start - along(source, source.marker!.offset)) <= size * 0.25 && start < along(source, 0) - size * 0.6
    );
  };
  // 这一串字到符号这一行就完了（后面隔着别的对象）：看不到续行，不知道是不是上面那种段落。
  // 前面有同一个列表里的项撑着才认，不然照旧当普通的字
  const kept: Candidate[] = [];
  for (const candidate of accepted) {
    if (runIn(candidate)) {
      candidate.source = { ...candidate.source, marker: { ...candidate.source.marker!, wrap: true } };
      kept.push(candidate);
      continue;
    }
    if (candidate.index === items.length - 1) {
      const { source } = candidate;
      const size = source.item.size;
      const backed = kept.some(
        (other) =>
          sameDirection(other.source, source) &&
          Math.abs(across(other.source) - across(source)) <= size * 12 &&
          (along(source, 0) > along(other.source, 0) + size * 0.6 ||
            Math.abs(along(other.source, 0) - along(source, 0)) <= size * 0.6),
      );
      if (!backed) continue;
    }
    kept.push(candidate);
  }

  const byIndex = new Map(kept.map((candidate) => [candidate.index, candidate]));
  const consumed = new Set(kept.map((candidate) => candidate.consumed));
  const out: Source[] = [];
  items.forEach((item, i) => {
    if (consumed.has(i)) return;
    out.push(byIndex.get(i)?.source ?? { item, marker: null });
  });
  return out;
}

/**
 * 列表项 → 段落样式。编号的符号和我们按层级生成的一样（1. → a. → i.）时是真正的编号列表，
 * 接不上上一项的记下起始编号；样式不一样的（1)、(a)、A. 这些）当作写死了符号的项目符号，样子不变。
 * 项目符号是这一级默认的那个时不写，换层级时跟着换
 */
export function listParagraphs(items: readonly ListItem[], itemSpace: number): ParagraphOverride[] {
  const base = defaultParagraphStyle({ align: 'left', style: { lineHeight: 1 } });
  const values = items.map((item) => markerNumber(item.marker, item.level));
  const asBullet = new Set<number>();
  for (;;) {
    const styles: ParagraphStyle[] = items.map((item, i) => {
      const common = { ...base, level: item.level, indent: item.indent, spaceBefore: itemSpace };
      const value = values[i];
      if (value != null && !asBullet.has(i)) return { ...common, list: 'number' as const, listStart: value };
      const bullet = item.marker === DEFAULT_BULLETS[item.level % DEFAULT_BULLETS.length] ? null : item.marker;
      return { ...common, list: 'bullet' as const, bullet };
    });
    // 能接着上一项数下去的不写起始编号
    for (let i = 0; i < styles.length; i++) {
      const style = styles[i]!;
      if (style.list !== 'number') continue;
      const value = style.listStart;
      styles[i] = { ...style, listStart: null };
      if (listNumbers(styles)[i] !== value) styles[i] = style;
    }
    const markers = listMarkers(styles);
    const wrong = styles.flatMap((style, i) => (style.list === 'number' && markers[i] !== items[i]!.marker ? [i] : []));
    if (wrong.length === 0) {
      return styles.map((style, i) => {
        const out: ParagraphOverride = { list: style.list, level: style.level, indent: style.indent };
        if (items[i]!.wrap) out.listWrap = 'marker';
        if (style.spaceBefore > 0) out.spaceBefore = style.spaceBefore;
        if (style.listStart !== null) out.listStart = style.listStart;
        if (style.bullet !== null) out.bullet = style.bullet;
        return out;
      });
    }
    for (const i of wrong) asBullet.add(i);
  }
}

/** 编号符号代表几：1. → 1，c. → 3，iv. → 4（第三级按罗马数字读，其余按字母）。不是编号时是 null */
function markerNumber(marker: string, level: number): number | null {
  const match = /^(\d{1,3}|[a-z]{1,5})\.$/.exec(marker);
  if (!match) return null;
  const body = match[1]!;
  if (/^\d+$/.test(body)) return Number(body) || null;
  const roman = romanValue(body);
  if (level % 3 === 2 && roman !== null) return roman;
  if (body.length === 1) return body.charCodeAt(0) - 96;
  return roman;
}

function romanValue(text: string): number | null {
  const digits: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100 };
  let total = 0;
  for (let i = 0; i < text.length; i++) {
    const value = digits[text[i]!];
    if (value === undefined) return null;
    const next = digits[text[i + 1] ?? ''] ?? 0;
    total += value < next ? -value : value;
  }
  return total > 0 ? total : null;
}

/**
 * 网页打印成的 PDF（Chrome、Edge）里，实心圆、空心圆、实心方块这几种项目符号是画出来的小图形，不是字。
 * 图形正好在一行字的左边、基线上方、不到半个字大时，当作这一行的符号：做成只有一个字的一段字（•、◦、▪），
 * 字形就是这个图形（空心圆按描边的宽度做成圆环），后面和别的符号一样配对。不像符号时返回 null
 */
export function shapeMarker(path: PdfPathItem, text: PdfTextItem): PdfTextItem | null {
  if (text.vertical || text.dirX < 0.9999 || path.gradient) return null;
  const size = text.size;
  const subpaths = toSubpaths(path.data);
  const box = tightBounds(subpaths);
  if (!box || !(size > 0)) return null;
  const width = box.x1 - box.x0;
  const height = box.y1 - box.y0;
  if (width < size * 0.12 || width > size * 0.6 || Math.abs(width - height) > Math.max(width, height) * 0.2)
    return null;
  const gap = text.x - box.x1;
  const middle = (box.y0 + box.y1) / 2;
  if (gap < size * 0.1 || gap > size * 3 || middle > text.y || middle < text.y - size * 0.8) return null;

  const filled = path.fill !== null && path.stroke === null;
  const ring = path.fill === null && path.stroke !== null && path.stroke.width < width / 2;
  const ellipse = asEllipse(subpaths);
  const rect = ellipse ? null : asRectangle(path.data, true);
  // 字形坐标：以字号为 1 个单位，原点在图形的左边、这一行的基线上，y 向上
  const toGlyph: Matrix = [1 / size, 0, 0, -1 / size, -box.x0 / size, text.y / size];
  let char: string;
  let outline: number[];
  if (ellipse && filled) {
    char = '•';
    outline = transformPath(path.data, toGlyph);
  } else if (ellipse && ring) {
    char = '◦';
    const cx = width / 2 / size;
    const cy = (text.y - middle) / size;
    const r = width / 2 / size;
    const half = path.stroke!.width / 2 / size;
    outline = [...circle(cx, cy, r + half, false), ...circle(cx, cy, r - half, true)];
  } else if (rect?.axisAligned && filled) {
    char = '▪';
    outline = transformPath(path.data, toGlyph);
  } else {
    return null;
  }
  const color = filled ? path.fill! : path.stroke!.color;
  const glyph: PdfGlyph = {
    outline,
    font: 'shiba:list-shapes',
    matrix: [size, 0, 0, -size, box.x0, text.y],
    text: char,
    advance: width / size,
    fill: color,
  };
  return {
    kind: 'text',
    text: char,
    glyphs: [glyph],
    fill: color,
    stroke: null,
    font: text.font,
    styles: [{ length: 1, font: text.font, size, fill: color }],
    size,
    x: box.x0,
    y: text.y,
    dirX: 1,
    dirY: 0,
    length: width,
    vertical: false,
    blendMode: path.blendMode,
    clip: path.clip,
    ...(path.softMask ? { softMask: path.softMask } : {}),
  };
}

/** 用四段三次曲线画的圆（y 向上）；reverse 是反方向画，和外圈一起按非零规则填充时是挖掉的洞 */
function circle(cx: number, cy: number, r: number, reverse: boolean): number[] {
  const k = r * 0.5523;
  const points = [
    [cx + r, cy + k, cx + k, cy + r, cx, cy + r],
    [cx - k, cy + r, cx - r, cy + k, cx - r, cy],
    [cx - r, cy - k, cx - k, cy - r, cx, cy - r],
    [cx + k, cy - r, cx + r, cy - k, cx + r, cy],
  ];
  if (!reverse) return [MOVE, cx + r, cy, ...points.flatMap((p) => [CUBIC, ...p]), CLOSE];
  // 反过来：从同一个起点出发，每段的两个控制点对调、终点换成上一段的起点
  const starts = [
    [cx + r, cy],
    [cx, cy + r],
    [cx - r, cy],
    [cx, cy - r],
  ];
  const out = [MOVE, cx + r, cy];
  for (let i = 3; i >= 0; i--) {
    const p = points[i]!;
    out.push(CUBIC, p[2]!, p[3]!, p[0]!, p[1]!, starts[i]![0]!, starts[i]![1]!);
  }
  out.push(CLOSE);
  return out;
}
