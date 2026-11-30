import type { XmlElement } from '../xml';

/**
 * SVG 里的 CSS：<style> 里的规则和 style 属性里的声明。
 *
 * 设计软件导出的 SVG 用到的选择器很简单：Illustrator 写 .cls-1{fill:#fff}，别的写元素名、#id，偶尔有后代选择器。
 * 这里认元素名、*、.类、#id、[属性]、[属性=值]（还有 ~= ^= $= *= |= 几种比法），以及后代（空格）、子（>）、
 * 紧挨着的弟弟（+）、后面的弟弟（~）四种组合；结构伪类 :first-child、:last-child、
 * :only-child、:nth-child(an+b / odd / even)、:first-of-type、:last-of-type、:root（#200）。
 * :hover 这类动态伪类、认不了的选择器整条不用（宁可少套一条样式，也不套错）。
 * @media 里的规则在条件成立时用（打印、语音、深色模式当不成立，宽高按 SVG 的大小比），@supports 里的照用，@font-face 这类跳过。
 * 优先级照 CSS 的算法：id 个数、类和属性个数、元素名个数，一样时后写的赢；!important 当普通声明
 */

export type Declarations = Record<string, string>;

/** 结构伪类：看元素在兄弟里排第几 */
type Pseudo =
  { kind: 'nth'; a: number; b: number; ofType: boolean; fromEnd: boolean } | { kind: 'only' } | { kind: 'root' };

/** 属性选择器的比法：有这个属性、等于、按空格分开的某一个、开头、结尾、包含、等于或者以"值-"开头 */
type AttrOp = '' | '=' | '~=' | '^=' | '$=' | '*=' | '|=';

interface Compound {
  tag: string | null;
  id: string | null;
  classes: string[];
  attrs: { name: string; op: AttrOp; value: string }[];
  pseudos: Pseudo[];
}

type Combinator = ' ' | '>' | '+' | '~';

/** an+b 的写法：odd、even、3、2n+1、-n+3 */
function parseNth(text: string): { a: number; b: number } | null {
  const t = text.replace(/\s+/g, '').toLowerCase();
  if (t === 'odd') return { a: 2, b: 1 };
  if (t === 'even') return { a: 2, b: 0 };
  const m = /^([+-]?\d*)n([+-]\d+)?$/.exec(t);
  if (m) {
    const a = m[1] === '' || m[1] === '+' ? 1 : m[1] === '-' ? -1 : Number(m[1]);
    return { a, b: m[2] ? Number(m[2]) : 0 };
  }
  return /^[+-]?\d+$/.test(t) ? { a: 0, b: Number(t) } : null;
}

function parsePseudo(text: string): Pseudo | null {
  const name = text.toLowerCase();
  if (name === 'first-child') return { kind: 'nth', a: 0, b: 1, ofType: false, fromEnd: false };
  if (name === 'last-child') return { kind: 'nth', a: 0, b: 1, ofType: false, fromEnd: true };
  if (name === 'first-of-type') return { kind: 'nth', a: 0, b: 1, ofType: true, fromEnd: false };
  if (name === 'last-of-type') return { kind: 'nth', a: 0, b: 1, ofType: true, fromEnd: true };
  if (name === 'only-child') return { kind: 'only' };
  if (name === 'root') return { kind: 'root' };
  const call = /^(nth-child|nth-last-child|nth-of-type|nth-last-of-type)\(([^)]*)\)$/.exec(name);
  if (!call) return null;
  const nth = parseNth(call[2]!);
  if (!nth) return null;
  return { kind: 'nth', ...nth, ofType: call[1]!.includes('of-type'), fromEnd: call[1]!.includes('last') };
}

interface Selector {
  /** 从左到右的各级，combinator 是它和前一级的关系 */
  parts: { compound: Compound; combinator: Combinator }[];
  specificity: number;
}

export interface CssRule {
  selector: Selector;
  declarations: Declarations;
  /** 在所有样式表里的先后，优先级一样时后写的赢 */
  order: number;
}

/** 规则最多收多少条：不可信的输入，防止一份文件写几百万条规则拖慢每个元素的匹配 */
const MAX_RULES = 20_000;

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?(\*\/|$)/g, ' ');
}

/** 解析 style 属性或者规则体里的声明："fill:#fff; stroke : red !important" */
export function parseDeclarations(text: string): Declarations {
  const out: Declarations = {};
  for (const part of stripComments(text).split(';')) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    const name = part.slice(0, colon).trim().toLowerCase();
    const value = part
      .slice(colon + 1)
      .replace(/!\s*important\s*$/i, '')
      .trim();
    if (name && value) out[name] = value;
  }
  return out;
}

/** 元素名去掉命名空间前缀（"svg:rect" → "rect"） */
export function localName(name: string): string {
  const colon = name.indexOf(':');
  return colon < 0 ? name : name.slice(colon + 1);
}

function parseCompound(text: string): Compound | null {
  const compound: Compound = { tag: null, id: null, classes: [], attrs: [], pseudos: [] };
  let rest = text;
  const tag = /^(\*|[A-Za-z_][\w-]*(?:\|[\w-]+)?)/.exec(rest);
  if (tag) {
    if (tag[1] !== '*') compound.tag = localName(tag[1]!.replace('|', ':')).toLowerCase();
    rest = rest.slice(tag[0].length);
  }
  while (rest) {
    const id = /^#(-?[A-Za-z_ -￿][\w -￿-]*)/.exec(rest);
    if (id) {
      compound.id = id[1]!;
      rest = rest.slice(id[0].length);
      continue;
    }
    const cls = /^\.(-?[A-Za-z_ -￿][\w -￿-]*)/.exec(rest);
    if (cls) {
      compound.classes.push(cls[1]!);
      rest = rest.slice(cls[0].length);
      continue;
    }
    const attr = /^\[\s*([\w:-]+)\s*(?:([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))\s*)?\]/.exec(rest);
    if (attr) {
      compound.attrs.push({
        name: attr[1]!,
        op: (attr[2] ?? '') as AttrOp,
        value: attr[3] ?? attr[4] ?? attr[5] ?? '',
      });
      rest = rest.slice(attr[0].length);
      continue;
    }
    const pseudo = /^:([\w-]+(?:\([^)]*\))?)/.exec(rest);
    if (pseudo) {
      const parsed = parsePseudo(pseudo[1]!);
      // :hover 这类动态伪类、伪元素、认不了的写法：整条不用
      if (!parsed) return null;
      compound.pseudos.push(parsed);
      rest = rest.slice(pseudo[0].length);
      continue;
    }
    return null;
  }
  return compound;
}

/** 一条选择器最多几级：不可信的输入，级数多了匹配时回溯得慢 */
const MAX_PARTS = 16;

/**
 * 按组合符拆开："g > .a + rect" → ["g", ">", ".a", "+", "rect"]。括号、方括号、引号里的不拆
 *（:nth-child(2n + 1)、[title="a b"] 里有空格和加号）
 */
function tokenize(text: string): string[] | null {
  const tokens: string[] = [];
  let current = '';
  let depth = 0;
  let quote = '';
  const push = (): void => {
    if (current) tokens.push(current);
    current = '';
  };
  for (const char of text.trim()) {
    if (quote) {
      current += char;
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") {
      quote = char;
      current += char;
    } else if (char === '(' || char === '[') {
      depth++;
      current += char;
    } else if (char === ')' || char === ']') {
      depth--;
      if (depth < 0) return null;
      current += char;
    } else if (depth === 0 && /\s/.test(char)) {
      push();
    } else if (depth === 0 && (char === '>' || char === '+' || char === '~')) {
      push();
      tokens.push(char);
    } else {
      current += char;
    }
  }
  if (depth !== 0 || quote) return null;
  push();
  return tokens;
}

function parseSelector(text: string): Selector | null {
  const tokens = tokenize(text);
  if (!tokens || tokens.length === 0) return null;
  const parts: Selector['parts'] = [];
  let combinator: Combinator | null = null;
  let ids = 0;
  let classes = 0;
  let tags = 0;
  for (const token of tokens) {
    if (token === '>' || token === '+' || token === '~') {
      // 开头就是组合符、两个组合符挨着：写错了
      if (parts.length === 0 || combinator) return null;
      combinator = token;
      continue;
    }
    const compound = parseCompound(token);
    if (!compound) return null;
    if (compound.id) ids++;
    classes += compound.classes.length + compound.attrs.length + compound.pseudos.length;
    if (compound.tag) tags++;
    parts.push({ compound, combinator: combinator ?? ' ' });
    combinator = null;
  }
  if (combinator || parts.length > MAX_PARTS) return null;
  return { parts, specificity: ids * 1_000_000 + classes * 1000 + tags };
}

/** @media 的条件按这个视口算 */
export interface MediaContext {
  width: number;
  height: number;
}

/**
 * @media 的条件成不成立：媒体类型 print、speech 不成立，screen、all 成立；prefers-color-scheme: dark 不成立（按浅色）；
 * min/max-width、height 按 SVG 的大小比；别的条件当成立。逗号分开的几个有一个成立就算；带 not 的反过来
 */
export function mediaMatches(query: string, context?: MediaContext): boolean {
  const one = (text: string): boolean => {
    let q = text.trim().toLowerCase();
    if (!q) return true;
    let negate = false;
    if (q.startsWith('not ')) {
      negate = true;
      q = q.slice(4);
    }
    q = q.replace(/^only\s+/, '');
    let ok = true;
    for (const part of q.split(/\s+and\s+/)) {
      const p = part.trim();
      if (p === 'print' || p === 'speech') ok = false;
      const feature = /^\(\s*([\w-]+)\s*(?::\s*([^)]+))?\)$/.exec(p);
      if (!feature) continue;
      const [, name, raw] = feature;
      const value = raw?.trim() ?? '';
      if (name === 'prefers-color-scheme' && value === 'dark') ok = false;
      const size = parseFloat(value);
      if (context && Number.isFinite(size)) {
        if (name === 'min-width' && context.width < size) ok = false;
        if (name === 'max-width' && context.width > size) ok = false;
        if (name === 'min-height' && context.height < size) ok = false;
        if (name === 'max-height' && context.height > size) ok = false;
      }
    }
    return negate ? !ok : ok;
  };
  return query.split(',').some(one);
}

/** 解析一段样式表。order 是这段之前已经有多少条规则（几个 <style> 接着排先后） */
export function parseStyleSheet(source: string, order = 0, context?: MediaContext): CssRule[] {
  const text = stripComments(source);
  const rules: CssRule[] = [];
  let at = 0;
  while (at < text.length && rules.length < MAX_RULES) {
    const open = text.indexOf('{', at);
    if (open < 0) break;
    const prelude = text.slice(at, open).trim();
    // 找到配对的 }（@media 这类里面还有一层）
    let depth = 1;
    let close = open + 1;
    while (close < text.length && depth > 0) {
      if (text[close] === '{') depth++;
      else if (text[close] === '}') depth--;
      close++;
    }
    const body = text.slice(open + 1, close - 1);
    at = close;
    // 前面可能还跟着一条没有块的 @ 规则（@import url(...); @charset "utf-8";）
    const head = prelude.slice(prelude.lastIndexOf(';') + 1).trim();
    if (!head) continue;
    if (head.startsWith('@')) {
      // @media 里的规则条件成立时照用，@supports 里的照用（认不了的属性套上去也就是不起作用），别的 @ 规则跳过
      const media = /^@media\b/i.test(head) && mediaMatches(head.replace(/^@media/i, ''), context);
      if (media || /^@supports\b/i.test(head)) {
        for (const rule of parseStyleSheet(body, order + rules.length, context)) {
          if (rules.length >= MAX_RULES) break;
          rules.push(rule);
        }
      }
      continue;
    }
    const declarations = parseDeclarations(body);
    if (Object.keys(declarations).length === 0) continue;
    for (const part of head.split(',')) {
      const selector = parseSelector(part);
      if (selector) rules.push({ selector, declarations, order: order + rules.length });
    }
  }
  return rules;
}

function classesOf(element: XmlElement): string[] {
  return (element.attrs.class ?? '').split(/\s+/).filter(Boolean);
}

/** 结构伪类：在父元素的子元素里排第几（从 1 数），按类型数时只数同名的 */
function matchPseudo(pseudo: Pseudo, element: XmlElement, parent: XmlElement | undefined): boolean {
  if (pseudo.kind === 'root') return !parent;
  if (!parent) return false;
  const siblings = parent.children;
  if (pseudo.kind === 'only') return siblings.length === 1;
  const pool = pseudo.ofType ? siblings.filter((c) => localName(c.name) === localName(element.name)) : siblings;
  const at = pool.indexOf(element);
  if (at < 0) return false;
  const position = pseudo.fromEnd ? pool.length - at : at + 1;
  if (pseudo.a === 0) return position === pseudo.b;
  const n = (position - pseudo.b) / pseudo.a;
  return Number.isInteger(n) && n >= 0;
}

function matchCompound(compound: Compound, element: XmlElement, parent?: XmlElement): boolean {
  for (const pseudo of compound.pseudos) if (!matchPseudo(pseudo, element, parent)) return false;
  if (compound.tag && localName(element.name).toLowerCase() !== compound.tag) return false;
  if (compound.id && element.attrs.id !== compound.id) return false;
  if (compound.classes.length > 0) {
    const own = classesOf(element);
    if (!compound.classes.every((c) => own.includes(c))) return false;
  }
  for (const attr of compound.attrs) {
    const value = element.attrs[attr.name];
    if (value === undefined || !matchAttr(attr.op, value, attr.value)) return false;
  }
  return true;
}

function matchAttr(op: AttrOp, value: string, expected: string): boolean {
  switch (op) {
    case '':
      return true;
    case '=':
      return value === expected;
    case '~=':
      return expected !== '' && value.split(/\s+/).includes(expected);
    case '^=':
      return expected !== '' && value.startsWith(expected);
    case '$=':
      return expected !== '' && value.endsWith(expected);
    case '*=':
      return expected !== '' && value.includes(expected);
    case '|=':
      return value === expected || value.startsWith(`${expected}-`);
  }
}

/** 选择器匹配不匹配这个元素。ancestors 是从父元素往上一直到根 */
export function matchSelector(selector: Selector, element: XmlElement, ancestors: readonly XmlElement[]): boolean {
  const { parts } = selector;
  const last = parts.length - 1;
  return matchCompound(parts[last]!.compound, element, ancestors[0]) && matchFrom(parts, last, element, ancestors, 0);
}

/**
 * 从右往左：parts[index] 已经配上了 element（它的父元素是 ancestors[level]），接着配左边那一级。
 * 后代、后面的弟弟可以有好几个候选，一个配不下去换下一个（回溯）
 */
function matchFrom(
  parts: Selector['parts'],
  index: number,
  element: XmlElement,
  ancestors: readonly XmlElement[],
  level: number,
): boolean {
  if (index === 0) return true;
  const { combinator } = parts[index]!;
  const target = parts[index - 1]!.compound;
  const parent = ancestors[level];
  if (combinator === '>') {
    return (
      !!parent &&
      matchCompound(target, parent, ancestors[level + 1]) &&
      matchFrom(parts, index - 1, parent, ancestors, level + 1)
    );
  }
  if (combinator === ' ') {
    for (let l = level; l < ancestors.length; l++) {
      const candidate = ancestors[l]!;
      if (
        matchCompound(target, candidate, ancestors[l + 1]) &&
        matchFrom(parts, index - 1, candidate, ancestors, l + 1)
      ) {
        return true;
      }
    }
    return false;
  }
  // 兄弟：在同一个父元素的子元素里往前找
  if (!parent) return false;
  const siblings = parent.children;
  const at = siblings.indexOf(element);
  for (let i = at - 1; i >= 0; i--) {
    const sibling = siblings[i]!;
    if (matchCompound(target, sibling, parent) && matchFrom(parts, index - 1, sibling, ancestors, level)) return true;
    if (combinator === '+') return false;
  }
  return false;
}
