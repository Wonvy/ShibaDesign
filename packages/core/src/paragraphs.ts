import type { NodePatch, TextAlign, TextNode, TextStyle } from './model';

/**
 * 段落样式。文本里用换行分开的每一段可以有自己的对齐、行高、段前段后距、左右缩进，也可以是列表的一项。
 *
 * 数据：文本节点的 paragraphs 是一个按段落序号排的数组，每一项只记和默认值不同的那几项，
 * 没有不同的写成 null；末尾的 null 去掉，全都没有时整个字段省略。默认对齐是节点的 align，默认行高是节点 style 里的行高，
 * 其余默认为 0 / 不是列表 / 不另起编号 / 按层级用默认符号。
 * 打字时数组跟着走：按回车分出来的新段落接着原来那段的样式，删掉换行合并的两段用前一段的样式。
 */

export const LIST_KINDS = ['bullet', 'number'] as const;
/** bullet：项目符号；number：编号 */
export type ListKind = (typeof LIST_KINDS)[number];

/** 列表最多几级（0 到 MAX_LIST_LEVEL） */
export const MAX_LIST_LEVEL = 8;

export interface ParagraphStyle {
  align: TextAlign;
  /** 行高，字号的倍数。默认是整个文本的行高（节点 style 里的） */
  lineHeight: number;
  /** 段前距、段后距，文档单位。只用在段与段之间，文本框的最上面和最下面不留 */
  spaceBefore: number;
  spaceAfter: number;
  /** 整段的左缩进 */
  indent: number;
  /** 整段的右缩进：右边空出多少，自动宽度的文本框也会跟着变宽 */
  indentRight: number;
  /** 首行再缩进多少（在左缩进之外），≥ 0。列表项不用它 */
  firstLine: number;
  /** 列表：项目符号或编号；null 不是列表 */
  list: ListKind | null;
  /** 列表的层级，0 是最外层；每一级多缩进一档，符号和编号的样式也跟着换 */
  level: number;
  /** 编号列表从这一项起重新从几数；null 接着上一项数 */
  listStart: number | null;
  /** 项目符号用什么字；null 按层级用默认的（• ◦ ▪） */
  bullet: string | null;
  /**
   * 列表项折行后续行从哪里接着排：text 和正文对齐（默认）；marker 退回到符号的位置（"A. 正文……"的条款，
   * 第一行是符号加正文，其余几行从符号底下开始）
   */
  listWrap: ListWrap;
}

export const LIST_WRAPS = ['text', 'marker'] as const;
export type ListWrap = (typeof LIST_WRAPS)[number];

export type ParagraphOverride = Partial<ParagraphStyle>;
type Key = keyof ParagraphStyle;
/** 算段落样式要用到的节点字段：默认的对齐和行高来自节点 */
type Defaults = Pick<TextNode, 'align'> & { style: Pick<TextStyle, 'lineHeight'> };
type Source = Pick<TextNode, 'text' | 'align' | 'paragraphs'> & { style: Pick<TextStyle, 'lineHeight'> };

export const PARAGRAPH_KEYS: readonly Key[] = [
  'align',
  'lineHeight',
  'spaceBefore',
  'spaceAfter',
  'indent',
  'indentRight',
  'firstLine',
  'list',
  'level',
  'listStart',
  'bullet',
  'listWrap',
];

/** 编号最大从几开始 */
export const MAX_LIST_START = 9999;
/** 自定义项目符号最长几个字符（UTF-16） */
export const MAX_BULLET_LENGTH = 8;
/** 行高的范围，和属性面板里整个文本的行高一致 */
export const MIN_LINE_HEIGHT = 0.5;
export const MAX_LINE_HEIGHT = 10;

/** 列表每一级缩进多少，以整段字号为单位。符号或编号放在这一档里，右边留半个字的空 */
export const LIST_STEP_EM = 1.8;
export const LIST_GAP_EM = 0.5;

export function defaultParagraphStyle(node: Defaults): ParagraphStyle {
  return {
    align: node.align,
    lineHeight: node.style.lineHeight,
    spaceBefore: 0,
    spaceAfter: 0,
    indent: 0,
    indentRight: 0,
    firstLine: 0,
    list: null,
    level: 0,
    listStart: null,
    bullet: null,
    listWrap: 'text',
  };
}

/** 每一段的范围（字符串下标，不含换行）。空文本也有一段 */
export function paragraphRanges(text: string): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  let start = 0;
  for (;;) {
    const end = text.indexOf('\n', start);
    if (end < 0) {
      ranges.push({ start, end: text.length });
      return ranges;
    }
    ranges.push({ start, end });
    start = end + 1;
  }
}

/** 某个字符位置在第几段（前面有几个换行） */
export function paragraphIndexAt(text: string, offset: number): number {
  let count = 0;
  const limit = Math.min(Math.max(0, offset), text.length);
  for (let i = 0; i < limit; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
}

/** 每一段的完整样式 */
export function paragraphStyles(node: Source): ParagraphStyle[] {
  const base = defaultParagraphStyle(node);
  const count = paragraphRanges(node.text).length;
  const out: ParagraphStyle[] = [];
  for (let i = 0; i < count; i++) out.push({ ...base, ...(node.paragraphs?.[i] ?? {}) });
  return out;
}

/** 选区碰到的段落（选区为空时是光标所在的那一段）：第一段和最后一段的序号 */
export function paragraphSpan(text: string, start: number, end: number): [number, number] {
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  return [paragraphIndexAt(text, from), paragraphIndexAt(text, to)];
}

/** 选区碰到的那些段落的样式；不一致的项记在 mixed 里，style 里是第一段的值 */
export function rangeParagraphStyle(
  node: Source,
  start: number,
  end: number,
): { style: ParagraphStyle; mixed: Set<Key> } {
  const styles = paragraphStyles(node);
  const [first, last] = paragraphSpan(node.text, start, end);
  const style = styles[first] ?? defaultParagraphStyle(node);
  const mixed = new Set<Key>();
  for (let i = first + 1; i <= last; i++) {
    for (const key of PARAGRAPH_KEYS) if (styles[i]![key] !== style[key]) mixed.add(key);
  }
  return { style, mixed };
}

/**
 * 给选区碰到的段落设样式。碰到了全部段落时，对齐和行高改的是整个文本的默认值（节点的 align 和 style 里的行高），
 * 并去掉各段自己的对齐和行高
 */
export function setParagraphStyle(node: Source, start: number, end: number, patch: ParagraphOverride): NodePatch {
  const count = paragraphRanges(node.text).length;
  const [first, last] = paragraphSpan(node.text, start, end);
  const all = first === 0 && last === count - 1;
  const align = all && patch.align !== undefined ? patch.align : node.align;
  const lineHeight = all && patch.lineHeight !== undefined ? clampLineHeight(patch.lineHeight) : node.style.lineHeight;
  const list: (ParagraphOverride | null)[] = [];
  for (let i = 0; i < count; i++) {
    const own: ParagraphOverride = { ...(node.paragraphs?.[i] ?? {}) };
    if (i >= first && i <= last) {
      Object.assign(own, patch);
      if (all && patch.align !== undefined) delete own.align;
      if (all && patch.lineHeight !== undefined) delete own.lineHeight;
    }
    list.push(own);
  }
  const out: NodePatch = { align, paragraphs: normalizeParagraphs(list, count, { align, style: { lineHeight } }) };
  // 节点的 style 是整个换掉的，所以带上其余各项
  if (lineHeight !== node.style.lineHeight) (out as { style?: unknown }).style = { ...node.style, lineHeight };
  return out;
}

/**
 * 文字改动之后的段落样式：前后不变的段落不动，被替换的那一段（以及新分出来的段落）用改动开始处那一段的样式。
 * @param caret 改动之后光标的位置（改动在它前面结束）。在段末按回车和在下一段开头按回车得到的文字一样，
 *   靠它才分得清新分出的段落该接着哪一段的样式
 */
export function paragraphsAfterEdit(
  node: Source,
  text: string,
  caret?: number,
): (ParagraphOverride | null)[] | undefined {
  if (!node.paragraphs) return undefined;
  const old = node.text;
  // 先定不变的结尾（不越过光标），再定不变的开头
  let suffix = 0;
  const maxSuffix = Math.min(old.length, text.length, caret === undefined ? Infinity : text.length - caret);
  while (suffix < maxSuffix && old.charCodeAt(old.length - 1 - suffix) === text.charCodeAt(text.length - 1 - suffix)) {
    suffix++;
  }
  let prefix = 0;
  const maxPrefix = Math.min(old.length, text.length) - suffix;
  while (prefix < maxPrefix && old.charCodeAt(prefix) === text.charCodeAt(prefix)) prefix++;
  const first = paragraphIndexAt(old, prefix);
  const last = paragraphIndexAt(old, old.length - suffix);
  const added = paragraphIndexAt(text.slice(prefix, text.length - suffix), Infinity);
  const entry = (i: number): ParagraphOverride | null => node.paragraphs?.[i] ?? null;
  const oldCount = paragraphRanges(old).length;
  const list: (ParagraphOverride | null)[] = [];
  for (let i = 0; i < first; i++) list.push(entry(i));
  // 分出来的后几段不接着另起编号，否则回车分出的新一项会和上一项是同一个号
  for (let i = 0; i <= added; i++) list.push(i === 0 ? entry(first) : withoutStart(entry(first)));
  for (let i = last + 1; i < oldCount; i++) list.push(entry(i));
  return normalizeParagraphs(list, paragraphRanges(text).length, node);
}

function withoutStart(entry: ParagraphOverride | null): ParagraphOverride | null {
  if (!entry || entry.listStart === undefined) return entry;
  const { listStart: _, ...rest } = entry;
  return rest;
}

/**
 * 整理成规范的样子：每项只留和默认值不同的值，没有的写成 null；末尾的 null 去掉；全空时返回 undefined。
 * 数值夹到合理范围，列表的层级和起始编号取整，项目符号去掉换行、截短
 * @param defaults 节点（或者只有对齐和行高的样子）：默认的对齐和行高来自它
 */
export function normalizeParagraphs(
  list: readonly (ParagraphOverride | null | undefined)[],
  count: number,
  defaults: Defaults,
): (ParagraphOverride | null)[] | undefined {
  const base = defaultParagraphStyle(defaults);
  const out: (ParagraphOverride | null)[] = [];
  for (let i = 0; i < count; i++) {
    const source = list[i];
    if (!source) {
      out.push(null);
      continue;
    }
    const clean: ParagraphOverride = {};
    for (const key of PARAGRAPH_KEYS) {
      const value = source[key];
      if (value === undefined) continue;
      const fixed = cleanValue(key, value);
      if (fixed !== base[key]) (clean as Record<string, unknown>)[key] = fixed;
    }
    out.push(Object.keys(clean).length > 0 ? clean : null);
  }
  while (out.length > 0 && out[out.length - 1] === null) out.pop();
  return out.length > 0 ? out : undefined;
}

function cleanValue(key: Key, value: unknown): unknown {
  switch (key) {
    case 'level':
      return clampLevel(value as number);
    case 'lineHeight':
      return clampLineHeight(value as number);
    case 'listStart':
      return value === null ? null : clampStart(value as number);
    case 'bullet':
      return cleanBullet(value as string | null);
    case 'listWrap':
      return value === 'marker' ? 'marker' : 'text';
    case 'firstLine':
      // 负的是悬挂缩进：第一行往左伸出去，见渲染器的排版
      return typeof value === 'number' && Number.isFinite(value) ? Math.min(10_000, Math.max(-10_000, value)) : 0;
    default:
      return typeof value === 'number' ? clampLength(value) : value;
  }
}

function clampLength(value: number): number {
  return Number.isFinite(value) ? Math.min(10_000, Math.max(0, value)) : 0;
}

function clampLevel(value: number): number {
  return Number.isFinite(value) ? Math.min(MAX_LIST_LEVEL, Math.max(0, Math.round(value))) : 0;
}

function clampLineHeight(value: number): number {
  return Number.isFinite(value) ? Math.min(MAX_LINE_HEIGHT, Math.max(MIN_LINE_HEIGHT, value)) : 1;
}

function clampStart(value: number): number {
  return Number.isFinite(value) ? Math.min(MAX_LIST_START, Math.max(1, Math.round(value))) : 1;
}

/** 项目符号：去掉换行和首尾空白，太长的截掉（不截断代理对）；空的当作没设 */
export function cleanBullet(value: string | null): string | null {
  if (typeof value !== 'string') return null;
  let text = value.replace(/[\r\n\t]/g, '').trim();
  if (text.length > MAX_BULLET_LENGTH) {
    let cut = MAX_BULLET_LENGTH;
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--;
    text = text.slice(0, cut);
  }
  return text.length > 0 ? text : null;
}

// ───────────── 列表 ─────────────

/** 各层级默认的项目符号，按层级轮换 */
export const DEFAULT_BULLETS = ['•', '◦', '▪'];
/** 属性面板里可以选的项目符号 */
export const BULLET_CHOICES = ['•', '◦', '▪', '–', '›', '→', '✓', '★', '◆', '○', '■', '□'];

/**
 * 每一段的列表编号（不是编号项的段落是 null）。同一级连续的编号项依次加一，
 * 碰到不是列表的段落从头数；更外一级的项之后，里面一级重新数；同一级夹了项目符号也重新数；
 * 设了起始编号的项从那个数重新数
 */
export function listNumbers(styles: readonly ParagraphStyle[]): (number | null)[] {
  const counters: number[] = [];
  return styles.map((style) => {
    if (!style.list) {
      counters.length = 0;
      return null;
    }
    const level = style.level;
    counters.length = Math.min(counters.length, level + 1);
    for (let i = 0; i < level; i++) counters[i] ??= 0;
    if (style.list === 'bullet') {
      counters[level] = 0;
      return null;
    }
    const n = style.listStart ?? (counters[level] ?? 0) + 1;
    counters[level] = n;
    return n;
  });
}

/**
 * 每一段的列表符号（不是列表的段落是 null）。编号按 listNumbers 数，样式按层级轮换：1. → a. → i.
 * 项目符号设了自己的字就用它，否则按层级轮换默认的
 */
export function listMarkers(styles: readonly ParagraphStyle[]): (string | null)[] {
  const numbers = listNumbers(styles);
  return styles.map((style, i) => {
    if (!style.list) return null;
    if (style.list === 'bullet') return style.bullet ?? DEFAULT_BULLETS[style.level % DEFAULT_BULLETS.length]!;
    return `${formatNumber(numbers[i]!, style.level % 3)}.`;
  });
}

function formatNumber(n: number, style: number): string {
  if (style === 1) return alphabetic(n);
  if (style === 2) return roman(n);
  return String(n);
}

function alphabetic(n: number): string {
  let out = '';
  for (let v = n; v > 0; v = Math.floor((v - 1) / 26)) out = String.fromCharCode(97 + ((v - 1) % 26)) + out;
  return out;
}

function roman(n: number): string {
  if (n <= 0 || n >= 4000) return String(n);
  const table: [number, string][] = [
    [1000, 'm'],
    [900, 'cm'],
    [500, 'd'],
    [400, 'cd'],
    [100, 'c'],
    [90, 'xc'],
    [50, 'l'],
    [40, 'xl'],
    [10, 'x'],
    [9, 'ix'],
    [5, 'v'],
    [4, 'iv'],
    [1, 'i'],
  ];
  let out = '';
  let rest = n;
  for (const [value, letters] of table) {
    while (rest >= value) {
      out += letters;
      rest -= value;
    }
  }
  return out;
}

/**
 * 一段的水平几何：文字从哪里开始（left），右边空出多少（right），首行再缩进多少（firstLine），
 * 列表符号的右边缘在哪（markerRight）。
 * 列表项的文字缩进 (层级 + 1) 档，符号放在最后一档里、右边留半个字的空，所以不同位数的编号按小数点对齐
 * @param em 整段的字号
 */
export function paragraphGeometry(
  style: ParagraphStyle,
  em: number,
): { left: number; right: number; firstLine: number; markerRight: number | null } {
  const right = style.indentRight;
  if (!style.list) return { left: style.indent, right, firstLine: style.firstLine, markerRight: null };
  const step = LIST_STEP_EM * em;
  const left = style.indent + (style.level + 1) * step;
  // 续行退回到符号的位置：整段往左让出一档，第一行再缩进一档（第一行的正文、符号都和平常一样）
  if (style.listWrap === 'marker')
    return { left: left - step, right, firstLine: step, markerRight: left - LIST_GAP_EM * em };
  return { left, right, firstLine: 0, markerRight: left - LIST_GAP_EM * em };
}
