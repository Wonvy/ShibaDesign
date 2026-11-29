import { parseColorText, toCssColor } from './color';
import { TEXT_ALIGNS, type CharacterStyle, type TextNode, type TextSpan } from './model';
import {
  LIST_KINDS,
  LIST_WRAPS,
  normalizeParagraphs,
  paragraphIndexAt,
  paragraphRanges,
  paragraphStyles,
  paragraphsAfterEdit,
  type ParagraphOverride,
  type ListWrap,
  type ParagraphStyle,
} from './paragraphs';
import { spansFromStyles, styleRuns } from './text-spans';

/**
 * 编辑文字时复制、粘贴带上样式。
 *
 * 复制时除了纯文字，再写一份自己的格式（TEXT_CLIPBOARD_MIME）：选中的字按样式分段，每段记完整的字符样式
 * （不是相对原文本默认样式的差别，这样贴到默认样式不同的文本里也是原样）；每个被碰到的段落记完整的段落样式。
 * 粘贴时读到这份格式就按它插入：字带着自己的样式；粘贴内容里第二段起的段落带着原来的段落样式（列表、缩进、对齐），
 * 第一段接在光标所在的段落里，用那一段的样式。另外写一份 HTML（textClipboardHtml）给别的软件；从别的软件粘贴时
 * 读它们的 HTML（parseTextHtml），只认几种样式。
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
    // 上标、下标是后来加的：以前复制的内容里没有这一项，当作正常
    script: value.script === 'super' || value.script === 'sub' ? value.script : 'normal',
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
  if ((LIST_WRAPS as readonly unknown[]).includes(value.listWrap)) out.listWrap = value.listWrap as ListWrap;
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

// ───────────── 和别的软件互相复制：text/html ─────────────

/** 一次最多认多少个标签（再多的不认，按纯文字粘贴），免得特意做的大网页卡住 */
const MAX_HTML_TAGS = 20_000;

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** CSS 里的字体名：带空格、引号的加上引号 */
function cssFamily(name: string): string {
  return /^[A-Za-z0-9-]+$/.test(name) ? name : `"${name.replace(/["\\]/g, '')}"`;
}

/**
 * 剪贴板内容写成 HTML，给别的软件（文档、网页编辑器、邮件）用：每段样式一个 <span>，样式写成行内的 CSS
 * （字体、字号、粗细、斜体、下划线删除线、颜色），上标下标用 <sup> / <sub>，换行写成 <br>
 */
export function textClipboardHtml(clip: TextClipboard): string {
  const parts: string[] = [];
  for (const run of clip.runs) {
    const s = run.style;
    const css = [
      `font-family: ${[s.fontFamily.latin, s.fontFamily.cjk].map(cssFamily).join(', ')}`,
      `font-size: ${Math.round(s.fontSize * 100) / 100}px`,
      s.fontWeight !== 400 ? `font-weight: ${Math.round(s.fontWeight)}` : '',
      s.italic ? 'font-style: italic' : '',
      s.underline || s.strikethrough
        ? `text-decoration: ${[s.underline ? 'underline' : '', s.strikethrough ? 'line-through' : ''].filter(Boolean).join(' ')}`
        : '',
      s.color ? `color: ${toCssColor(s.color)}` : '',
    ]
      .filter(Boolean)
      .join('; ');
    const body = escapeHtml(clip.text.slice(run.start, run.end)).replace(/\n/g, '<br>');
    const span = `<span style="${escapeHtml(css)}">${body}</span>`;
    parts.push(s.script === 'super' ? `<sup>${span}</sup>` : s.script === 'sub' ? `<sub>${span}</sub>` : span);
  }
  return `<meta charset="utf-8"><div>${parts.join('')}</div>`;
}

/** HTML 里的字符实体：常见的几个和数字形式 */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (whole, name: string) => {
    const lower = name.toLowerCase();
    if (lower === 'amp') return '&';
    if (lower === 'lt') return '<';
    if (lower === 'gt') return '>';
    if (lower === 'quot') return '"';
    if (lower === 'apos') return "'";
    if (lower === 'nbsp') return '\u00a0';
    const code = lower.startsWith('#x') ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** 别的软件的 HTML 里认的几种样式：粗细、斜体、下划线、删除线、颜色、上标下标。字体和字号按粘贴处的，不跟着网页走 */
type HtmlStyle = Partial<
  Pick<CharacterStyle, 'fontWeight' | 'italic' | 'underline' | 'strikethrough' | 'color' | 'script'>
>;

/** 一个标签自己带来的样式（标签本身的含义 + style 属性 + 老式的 color 属性） */
function tagStyle(tag: string, attrs: string): HtmlStyle {
  const out: HtmlStyle = {};
  if (tag === 'b' || tag === 'strong') out.fontWeight = 700;
  if (tag === 'i' || tag === 'em') out.italic = true;
  if (tag === 'u' || tag === 'ins') out.underline = true;
  if (tag === 's' || tag === 'strike' || tag === 'del') out.strikethrough = true;
  if (tag === 'sup') out.script = 'super';
  if (tag === 'sub') out.script = 'sub';
  const attr = (name: string): string | null => {
    const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
    return m ? decodeEntities(m[2] ?? m[3] ?? m[4] ?? '') : null;
  };
  const fontColor = tag === 'font' ? attr('color') : null;
  if (fontColor) {
    const c = parseColorText(fontColor);
    if (c) out.color = c;
  }
  const css = attr('style');
  if (css) {
    for (const decl of css.slice(0, 2000).split(';')) {
      const i = decl.indexOf(':');
      if (i < 0) continue;
      const prop = decl.slice(0, i).trim().toLowerCase();
      const value = decl
        .slice(i + 1)
        .trim()
        .toLowerCase();
      if (prop === 'font-weight') {
        const n = value === 'bold' || value === 'bolder' ? 700 : value === 'normal' ? 400 : Number(value);
        if (Number.isFinite(n) && n >= 100 && n <= 900) out.fontWeight = n;
      } else if (prop === 'font-style') out.italic = value === 'italic' || value === 'oblique';
      else if (prop === 'text-decoration' || prop === 'text-decoration-line') {
        out.underline = value.includes('underline');
        out.strikethrough = value.includes('line-through');
      } else if (prop === 'color') {
        const c = parseColorText(value);
        if (c) out.color = c;
      } else if (prop === 'vertical-align') {
        if (value === 'super') out.script = 'super';
        else if (value === 'sub') out.script = 'sub';
      }
    }
  }
  return out;
}

const BLOCK_TAGS = new Set([
  'p',
  'div',
  'li',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'tr',
  'blockquote',
  'pre',
  'section',
  'article',
]);
const SKIP_TAGS = new Set(['script', 'style', 'head', 'title', 'template', 'svg', 'math', 'noscript']);
const VOID_TAGS = new Set(['br', 'img', 'hr', 'meta', 'link', 'input', 'wbr', 'col', 'area', 'base', 'source']);

/**
 * 读别的软件放进剪贴板的 HTML（按不可信输入处理，不执行、不加载任何东西，只是一个宽松的标签扫描）：
 * 文字按 HTML 的规矩合并空白，<br> 和段落一类的标签换行；只认粗细、斜体、下划线、删除线、颜色、上标下标几种样式，
 * 字体、字号、段落样式都按粘贴处的（base、paragraph）。脚本、样式表这些标签里的内容整个跳过。
 * 太长、标签太多、读不出字时返回 null（调用方按纯文字粘贴）
 */
export function parseTextHtml(html: string, base: CharacterStyle, paragraph: ParagraphStyle): TextClipboard | null {
  if (html.length > MAX_TEXT * 20) return null;
  // 只看 <body> 里面的（有的话）；Windows 的剪贴板 HTML 还有 <!--StartFragment--> 这样的注释，注释整个去掉
  const body = /<body[^>]*>([\s\S]*?)(<\/body>|$)/i.exec(html)?.[1] ?? html;
  const source = body.replace(/<!--[\s\S]*?-->/g, '');
  const stack: { tag: string; style: HtmlStyle }[] = [];
  const pieces: { text: string; style: HtmlStyle }[] = [];
  let skip = 0;
  let tags = 0;
  const current = (): HtmlStyle => Object.assign({}, ...stack.map((s) => s.style));
  const push = (text: string): void => {
    if (skip === 0 && text) pieces.push({ text, style: current() });
  };
  const re = /<\/?([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
  let at = 0;
  for (let m = re.exec(source); m; m = re.exec(source)) {
    if (++tags > MAX_HTML_TAGS) return null;
    push(decodeEntities(source.slice(at, m.index)).replace(/[ \t\r\n\f]+/g, ' '));
    at = m.index + m[0].length;
    const tag = m[1]!.toLowerCase();
    const closing = m[0][1] === '/';
    if (SKIP_TAGS.has(tag)) {
      skip = Math.max(0, skip + (closing ? -1 : 1));
      continue;
    }
    if (tag === 'br') {
      push('\n');
      continue;
    }
    if (BLOCK_TAGS.has(tag)) push('\n\u0000');
    if (VOID_TAGS.has(tag)) continue;
    if (closing) {
      const i = stack.map((s) => s.tag).lastIndexOf(tag);
      if (i >= 0) stack.length = i;
    } else if (stack.length < 200 && !m[2]!.trimEnd().endsWith('/')) {
      stack.push({ tag, style: tagStyle(tag, m[2]!) });
    }
  }
  push(decodeEntities(source.slice(at)).replace(/[ \t\r\n\f]+/g, ' '));

  // 拼成文字：段落一类的标签前后各断一次（\n\u0000 是"这里要断开"的记号，连着几个只断一次），每行去掉首尾空格
  let text = '';
  const styles: HtmlStyle[] = [];
  for (const piece of pieces) {
    for (const char of piece.text) {
      text += char;
      for (let k = 0; k < char.length; k++) styles.push(piece.style);
    }
  }
  const out: { char: string; style: HtmlStyle }[] = [];
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === '\u0000') continue;
    if (char === '\n' && text[i + 1] === '\u0000') {
      // 段落边界：已经在一行的开头时不再断
      if (out.length > 0 && out[out.length - 1]!.char !== '\n') out.push({ char: '\n', style: styles[i]! });
      continue;
    }
    // 行首的空格和换行前的空格不要
    if (char === ' ' && (out.length === 0 || out[out.length - 1]!.char === '\n')) continue;
    if (char === '\n') while (out.length > 0 && out[out.length - 1]!.char === ' ') out.pop();
    out.push({ char: char === '\u00a0' ? ' ' : char, style: styles[i]! });
  }
  // 末尾的换行不要；末尾的空格留着（复制"red "这样带空格的一截，贴进去后面的字不会粘上来）。
  // 段落后面的空白在上面已经按"行首的空格"去掉了
  while (out.length > 0 && out[out.length - 1]!.char === '\n') out.pop();
  if (out.every((o) => o.char === ' ' || o.char === '\n')) return null;
  if (out.length === 0 || out.length > MAX_TEXT) return null;

  const result = out.map((o) => o.char).join('');
  const runs: TextClipboard['runs'] = [];
  for (let i = 0; i < out.length;) {
    const style = out[i]!.style;
    let j = i + 1;
    while (j < out.length && out[j]!.style === style) j++;
    runs.push({ start: i, end: j, style: { ...base, ...style } });
    i = j;
  }
  const count = paragraphRanges(result).length;
  return { text: result, runs, paragraphs: Array.from({ length: count }, () => paragraph) };
}
