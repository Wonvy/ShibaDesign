import { TEXT_ALIGNS, type CharacterStyle, type TextNode, type TextSpan } from './model';
import {
  LIST_KINDS,
  normalizeParagraphs,
  paragraphIndexAt,
  paragraphRanges,
  paragraphStyles,
  paragraphsAfterEdit,
  type ParagraphOverride,
  type ParagraphStyle,
} from './paragraphs';
import { spansFromStyles, styleRuns } from './text-spans';

/**
 * 编辑文字时复制、粘贴带上样式。
 *
 * 复制时除了纯文字，再写一份自己的格式（TEXT_CLIPBOARD_MIME）：选中的字按样式分段，每段记完整的字符样式
 * （不是相对原文本默认样式的差别，这样贴到默认样式不同的文本里也是原样）；每个被碰到的段落记完整的段落样式。
 * 粘贴时读到这份格式就按它插入：字带着自己的样式；粘贴内容里第二段起的段落带着原来的段落样式（列表、缩进、对齐），
 * 第一段接在光标所在的段落里，用那一段的样式。别的软件只拿到纯文字。
 *
 * 剪贴板里的东西来自别处，按不可信输入处理：parseTextClipboard 逐项检查类型和范围，不对的丢掉或者整个不认。
 */

export const TEXT_CLIPBOARD_MIME = 'application/x-shiba-text';

/** 一次最多粘贴多少字，和打开文件时一段文字的上限同一个量级 */
const MAX_TEXT = 200_000;

export interface TextClipboard {
  text: string;
  /** 按样式分好的段，start、end 是 text 里的下标，左闭右开，覆盖整个 text */
  runs: { start: number; end: number; style: CharacterStyle }[];
  /** text 里每一段（按换行分）的完整段落样式 */
  paragraphs: ParagraphStyle[];
}

type Source = Pick<TextNode, 'text' | 'style' | 'fill' | 'spans' | 'align' | 'paragraphs'>;

/** 把一个文本里 [start, end) 的字连同样式做成剪贴板内容 */
export function copyTextRange(node: Source, start: number, end: number): TextClipboard {
  const from = Math.max(0, Math.min(start, end));
  const to = Math.min(node.text.length, Math.max(start, end));
  const text = node.text.slice(from, to);
  const runs: TextClipboard['runs'] = [];
  for (const run of styleRuns(node)) {
    const a = Math.max(run.start, from);
    const b = Math.min(run.end, to);
    if (a < b) runs.push({ start: a - from, end: b - from, style: run.style });
  }
  const styles = paragraphStyles(node);
  const first = paragraphIndexAt(node.text, from);
  const count = paragraphRanges(text).length;
  return { text, runs, paragraphs: styles.slice(first, first + count) };
}

/**
 * 把剪贴板内容插进文本，替换 [start, end)。返回要写进节点的文字、字符样式、段落样式，以及粘贴后光标的位置
 */
export function pasteTextClipboard(
  node: Source,
  start: number,
  end: number,
  clip: TextClipboard,
): Pick<TextNode, 'text' | 'spans' | 'paragraphs'> & { caret: number } {
  const from = Math.max(0, Math.min(start, end));
  const to = Math.min(node.text.length, Math.max(start, end));
  const text = node.text.slice(0, from) + clip.text + node.text.slice(to);

  // 每个字的完整样式：原来的字按原来的，粘进来的按剪贴板里的（同一段的字共用一个对象，生成区间更快）
  const styles: (CharacterStyle | null)[] = new Array(text.length).fill(null);
  for (const run of styleRuns(node)) {
    for (let i = run.start; i < run.end; i++) {
      if (i < from) styles[i] = run.style;
      else if (i >= to) styles[i - to + from + clip.text.length] = run.style;
    }
  }
  for (const run of clip.runs) for (let i = run.start; i < run.end; i++) styles[from + i] = run.style;
  const spans: TextSpan[] | undefined = spansFromStyles(node, styles);

  // 段落：先按打字的规则跟着走，再把粘进来的第二段起换成剪贴板里的段落样式
  const caret = from + clip.text.length;
  const followed = paragraphsAfterEdit({ ...node, paragraphs: node.paragraphs ?? [] }, text, caret) ?? [];
  const list: (ParagraphOverride | null)[] = [...followed];
  const count = paragraphRanges(text).length;
  while (list.length < count) list.push(null);
  const first = paragraphIndexAt(text, from);
  for (let k = 1; k < clip.paragraphs.length; k++) list[first + k] = clip.paragraphs[k]!;
  const paragraphs = normalizeParagraphs(list, count, node);
  return { text, spans, paragraphs, caret };
}

// ───────────── 读剪贴板：按不可信输入检查 ─────────────

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const unit = (v: unknown): boolean => finite(v, 0, 1);

function parseCharacterStyle(value: unknown): CharacterStyle | null {
  if (!isObject(value)) return null;
  const family = value.fontFamily;
  const color = value.color;
  if (
    !isObject(family) ||
    typeof family.latin !== 'string' ||
    typeof family.cjk !== 'string' ||
    family.latin.length > 200 ||
    family.cjk.length > 200 ||
    !finite(value.fontSize, 0.1, 10_000) ||
    !finite(value.fontWeight, 1, 1000) ||
    typeof value.italic !== 'boolean' ||
    typeof value.underline !== 'boolean' ||
    typeof value.strikethrough !== 'boolean' ||
    !finite(value.letterSpacing, -10_000, 10_000) ||
    !(color === null || (isObject(color) && unit(color.r) && unit(color.g) && unit(color.b) && unit(color.a)))
  ) {
    return null;
  }
  return {
    fontFamily: { latin: family.latin, cjk: family.cjk },
    fontSize: value.fontSize,
    fontWeight: value.fontWeight,
    italic: value.italic,
    underline: value.underline,
    strikethrough: value.strikethrough,
    letterSpacing: value.letterSpacing,
    color:
      color === null
        ? null
        : { r: color.r as number, g: color.g as number, b: color.b as number, a: color.a as number },
  };
}

/** 段落样式：认识的项、类型对的留下，数值的范围交给 normalizeParagraphs 夹 */
function parseParagraphStyle(value: unknown): ParagraphOverride | null {
  if (!isObject(value)) return null;
  const out: ParagraphOverride = {};
  if ((TEXT_ALIGNS as readonly unknown[]).includes(value.align)) out.align = value.align as ParagraphStyle['align'];
  for (const key of [
    'lineHeight',
    'spaceBefore',
    'spaceAfter',
    'indent',
    'indentRight',
    'firstLine',
    'level',
  ] as const) {
    if (finite(value[key], -1e6, 1e6)) out[key] = value[key] as number;
  }
  if (value.list === null || (LIST_KINDS as readonly unknown[]).includes(value.list)) {
    out.list = value.list as ParagraphStyle['list'];
  }
  if (value.listStart === null || finite(value.listStart, -1e6, 1e6)) out.listStart = value.listStart as number | null;
  if (value.bullet === null || typeof value.bullet === 'string') out.bullet = value.bullet as string | null;
  return out;
}

/**
 * 读剪贴板里的这份格式（JSON 文字）。格式不对、太长时返回 null（调用方就按纯文字粘贴）；
 * 个别段的样式不对时那几个字按粘贴处的样式（不进 runs），个别段落样式不对时那一段用默认样式
 */
export function parseTextClipboard(json: string): TextClipboard | null {
  if (json.length > MAX_TEXT * 50) return null;
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObject(data) || typeof data.text !== 'string' || data.text.length > MAX_TEXT) return null;
  const text = data.text.replace(/\r\n?/g, '\n');
  if (text.length !== data.text.length) return null;
  const runs: TextClipboard['runs'] = [];
  if (Array.isArray(data.runs)) {
    let at = 0;
    for (const run of data.runs) {
      if (!isObject(run) || !Number.isInteger(run.start) || !Number.isInteger(run.end)) return null;
      const start = run.start as number;
      const end = run.end as number;
      if (start < at || end <= start || end > text.length) return null;
      at = end;
      const style = parseCharacterStyle(run.style);
      if (style) runs.push({ start, end, style });
    }
  }
  const count = paragraphRanges(text).length;
  const paragraphs: ParagraphStyle[] = [];
  if (Array.isArray(data.paragraphs)) {
    for (const entry of data.paragraphs.slice(0, count)) {
      // 剩下的项由 pasteTextClipboard 按目标文本的默认值整理；这里只保证类型
      paragraphs.push((parseParagraphStyle(entry) ?? {}) as ParagraphStyle);
    }
  }
  return { text, runs, paragraphs };
}
