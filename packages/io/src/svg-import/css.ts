import type { XmlElement } from '../xml';

/**
 * SVG 里的 CSS：<style> 里的规则和 style 属性里的声明。
 *
 * 设计软件导出的 SVG 用到的选择器很简单：Illustrator 写 .cls-1{fill:#fff}，别的写元素名、#id，偶尔有后代选择器。
 * 这里认元素名、*、.类、#id、[属性]、[属性=值]，以及后代（空格）和子（>）两种组合；
 * 伪类、相邻兄弟这些认不了的选择器整条不用（宁可少套一条样式，也不套错）。@media、@font-face 这类 @ 规则跳过。
 * 优先级照 CSS 的算法：id 个数、类和属性个数、元素名个数，一样时后写的赢；!important 当普通声明
 */

export type Declarations = Record<string, string>;

interface Compound {
  tag: string | null;
  id: string | null;
  classes: string[];
  attrs: { name: string; value: string | null }[];
}

interface Selector {
  /** 从左到右的各级，combinator 是它和前一级的关系 */
  parts: { compound: Compound; combinator: ' ' | '>' }[];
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
  const compound: Compound = { tag: null, id: null, classes: [], attrs: [] };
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
    const attr = /^\[\s*([\w:-]+)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]+))\s*)?\]/.exec(rest);
    if (attr) {
      compound.attrs.push({ name: attr[1]!, value: attr[2] ?? attr[3] ?? attr[4] ?? null });
      rest = rest.slice(attr[0].length);
      continue;
    }
    // 伪类、伪元素、别的写法：认不了
    return null;
  }
  return compound;
}

function parseSelector(text: string): Selector | null {
  const tokens = text
    .trim()
    .replace(/\s*>\s*/g, ' > ')
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return null;
  const parts: Selector['parts'] = [];
  let combinator: ' ' | '>' = ' ';
  let ids = 0;
  let classes = 0;
  let tags = 0;
  for (const token of tokens) {
    if (token === '>') {
      if (parts.length === 0) return null;
      combinator = '>';
      continue;
    }
    if (token === '+' || token === '~') return null;
    const compound = parseCompound(token);
    if (!compound) return null;
    if (compound.id) ids++;
    classes += compound.classes.length + compound.attrs.length;
    if (compound.tag) tags++;
    parts.push({ compound, combinator });
    combinator = ' ';
  }
  return { parts, specificity: ids * 1_000_000 + classes * 1000 + tags };
}

/** 解析一段样式表。order 是这段之前已经有多少条规则（几个 <style> 接着排先后） */
export function parseStyleSheet(source: string, order = 0): CssRule[] {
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
    if (!head || head.startsWith('@')) continue;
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

function matchCompound(compound: Compound, element: XmlElement): boolean {
  if (compound.tag && localName(element.name).toLowerCase() !== compound.tag) return false;
  if (compound.id && element.attrs.id !== compound.id) return false;
  if (compound.classes.length > 0) {
    const own = classesOf(element);
    if (!compound.classes.every((c) => own.includes(c))) return false;
  }
  for (const attr of compound.attrs) {
    const value = element.attrs[attr.name];
    if (value === undefined || (attr.value !== null && value !== attr.value)) return false;
  }
  return true;
}

/** 选择器匹配不匹配这个元素。ancestors 是从父元素往上一直到根 */
export function matchSelector(selector: Selector, element: XmlElement, ancestors: readonly XmlElement[]): boolean {
  const { parts } = selector;
  let index = parts.length - 1;
  if (!matchCompound(parts[index]!.compound, element)) return false;
  let level = 0;
  // 从右往左：后代可以隔好几层，子只能是紧挨着的父元素
  while (index > 0) {
    const combinator = parts[index]!.combinator;
    const target = parts[index - 1]!.compound;
    if (combinator === '>') {
      const parent = ancestors[level];
      if (!parent || !matchCompound(target, parent)) return false;
      level++;
    } else {
      let found = false;
      while (level < ancestors.length) {
        if (matchCompound(target, ancestors[level++]!)) {
          found = true;
          break;
        }
      }
      if (!found) return false;
    }
    index--;
  }
  return true;
}
