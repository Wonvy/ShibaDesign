/**
 * 文本动画按什么拆开（见 animation.ts 的 SlideAnimation.textUnit）：把一段文字切成段落、词或单个字的范围。
 * 范围是字符串下标，左闭右开。空白不单独成一部分（看不见，播了也看不出来）。
 *
 * 词和字用浏览器（和 Node）自带的 Intl.Segmenter 切：中文没有空格，按词典切成词；一个字可能由几个码点组成（表情、组合符号），
 * 按"字素"切才不会把它劈开。没有 Intl.Segmenter 的环境退回按空白切词、按码点切字。
 */

export const TEXT_UNITS = ['paragraph', 'word', 'char'] as const;
/** 按段落 / 按词 / 逐字 */
export type TextUnit = (typeof TEXT_UNITS)[number];

export interface TextRange {
  start: number;
  end: number;
}

const SPACE = /^\s*$/;

/** 文字按某种单位切开的各部分，按先后排好 */
export function textSegments(text: string, unit: TextUnit): TextRange[] {
  if (unit === 'paragraph') return paragraphs(text);
  if (unit === 'char') return graphemes(text);
  return words(text);
}

/** 每段去掉两头的空白；整段都是空白的不算 */
function paragraphs(text: string): TextRange[] {
  const out: TextRange[] = [];
  let start = 0;
  for (const line of text.split('\n')) {
    const end = start + line.length;
    const lead = line.length - line.trimStart().length;
    const trail = line.length - line.trimEnd().length;
    if (lead < line.length) out.push({ start: start + lead, end: end - trail });
    start = end + 1;
  }
  return out;
}

function graphemes(text: string): TextRange[] {
  const out: TextRange[] = [];
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    for (const { segment, index } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) {
      if (!SPACE.test(segment)) out.push({ start: index, end: index + segment.length });
    }
    return out;
  }
  let at = 0;
  for (const char of text) {
    if (!SPACE.test(char)) out.push({ start: at, end: at + char.length });
    at += char.length;
  }
  return out;
}

/**
 * 词：切出来的标点贴在紧挨着的前一个词后面（"你好，"、"Hello," 算一个词，和 PPT 按词播放一样），
 * 前面没有紧挨着的词时贴到紧挨着的后一个词前面（"「你好"），都不挨着时自己算一个
 */
function words(text: string): TextRange[] {
  const pieces: { start: number; end: number; word: boolean }[] = [];
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    for (const s of new Intl.Segmenter(undefined, { granularity: 'word' }).segment(text)) {
      if (SPACE.test(s.segment)) continue;
      pieces.push({ start: s.index, end: s.index + s.segment.length, word: s.isWordLike === true });
    }
  } else {
    for (const match of text.matchAll(/\S+/g)) {
      pieces.push({ start: match.index, end: match.index + match[0].length, word: true });
    }
  }
  const out: TextRange[] = [];
  /** 等着贴到后一个词前面的标点 */
  let lead: TextRange | null = null;
  for (const piece of pieces) {
    if (piece.word) {
      if (lead && lead.end === piece.start) out.push({ start: lead.start, end: piece.end });
      else {
        if (lead) out.push(lead);
        out.push({ start: piece.start, end: piece.end });
      }
      lead = null;
      continue;
    }
    const last = out[out.length - 1];
    if (!lead && last && last.end === piece.start) last.end = piece.end;
    else if (lead && lead.end === piece.start) lead.end = piece.end;
    else {
      if (lead) out.push(lead);
      lead = { start: piece.start, end: piece.end };
    }
  }
  if (lead) out.push(lead);
  return out;
}

/**
 * 每一部分属于哪一组：parts 按细的单位切，groups 按粗的单位切（比如字属于哪个词、哪一段），
 * 按部分的开头落在哪一组里算；不在任何一组里时自己算一组（编号接在后面）
 */
export function groupOf(parts: readonly TextRange[], groups: readonly TextRange[]): number[] {
  let extra = groups.length;
  return parts.map((part) => {
    const index = groups.findIndex((g) => part.start >= g.start && part.start < g.end);
    return index >= 0 ? index : extra++;
  });
}
