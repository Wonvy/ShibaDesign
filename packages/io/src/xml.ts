/**
 * 读 PPTX、SVG 里的 XML 用的小解析器：只要元素、属性、文字，不校验、不管命名空间（名字照原样带着前缀，比如 "p:sp"）。
 * 浏览器有 DOMParser，Node 里没有，测试要在 Node 里跑，所以自己写一个。
 * 文件是不可信的输入：层数、元素个数有上限，超过了抛错（调用方当成坏文件）。
 * 文档类型声明（<!DOCTYPE …>）里定义的实体不展开，只认 XML 自带的五个和数字写法，不会被"实体炸弹"撑爆
 */

export interface XmlElement {
  name: string;
  attrs: Readonly<Record<string, string>>;
  children: XmlElement[];
  /** 直接写在这个元素里的文字（子元素里的不算），实体已经换好 */
  text: string;
  /** 文字和子元素按原来的先后排在一起（SVG 的 <text> 里字和 <tspan> 穿插着写，要按顺序拼） */
  content: (string | XmlElement)[];
}

const MAX_DEPTH = 256;
const MAX_ELEMENTS = 2_000_000;

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** 把 &lt; &#65; &#x41; 这些换回字 */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

export class XmlError extends Error {}

/** 解析一段 XML，返回根元素 */
export function parseXml(source: string): XmlElement {
  const root: XmlElement = { name: '#document', attrs: {}, children: [], text: '', content: [] };
  const stack: XmlElement[] = [root];
  let count = 0;
  let at = 0;
  const length = source.length;
  const addText = (text: string): void => {
    if (!text) return;
    const top = stack[stack.length - 1]!;
    top.text += text;
    const last = top.content[top.content.length - 1];
    if (typeof last === 'string') top.content[top.content.length - 1] = last + text;
    else top.content.push(text);
  };
  while (at < length) {
    const lt = source.indexOf('<', at);
    if (lt < 0) {
      addText(decodeEntities(source.slice(at)));
      break;
    }
    if (lt > at) addText(decodeEntities(source.slice(at, lt)));
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      at = end < 0 ? length : end + 3;
      continue;
    }
    if (source.startsWith('<![CDATA[', lt)) {
      const end = source.indexOf(']]>', lt + 9);
      addText(source.slice(lt + 9, end < 0 ? length : end));
      at = end < 0 ? length : end + 3;
      continue;
    }
    if (source.startsWith('<!DOCTYPE', lt)) {
      // 带内部子集的文档类型声明（<!DOCTYPE svg [ <!ENTITY …> ]>，旧版 Illustrator 存的 SVG 常见）整段跳过
      const close = source.indexOf('>', lt);
      const bracket = source.indexOf('[', lt);
      const end = bracket >= 0 && (close < 0 || bracket < close) ? source.indexOf(']>', bracket) : -1;
      at = end >= 0 ? end + 2 : close < 0 ? length : close + 1;
      continue;
    }
    if (source.startsWith('<?', lt) || source.startsWith('<!', lt)) {
      const end = source.indexOf('>', lt + 2);
      at = end < 0 ? length : end + 1;
      continue;
    }
    if (source[lt + 1] === '/') {
      const end = source.indexOf('>', lt + 2);
      const name = source.slice(lt + 2, end < 0 ? length : end).trim();
      // 关掉最近的同名元素（写错的 XML 里多出来的结束标签不管）
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i]!.name === name) {
          stack.length = i;
          break;
        }
      }
      at = end < 0 ? length : end + 1;
      continue;
    }
    // 开始标签：名字、属性，可能自己关上
    let i = lt + 1;
    while (i < length && !/[\s/>]/.test(source[i]!)) i++;
    const name = source.slice(lt + 1, i);
    const attrs: Record<string, string> = {};
    let selfClosing = false;
    for (;;) {
      while (i < length && /\s/.test(source[i]!)) i++;
      if (i >= length) break;
      if (source[i] === '>') {
        i++;
        break;
      }
      if (source[i] === '/' && source[i + 1] === '>') {
        selfClosing = true;
        i += 2;
        break;
      }
      const start = i;
      while (i < length && !/[\s=/>]/.test(source[i]!)) i++;
      const key = source.slice(start, i);
      while (i < length && /\s/.test(source[i]!)) i++;
      if (source[i] !== '=') {
        if (key) attrs[key] = '';
        if (i === start) i++;
        continue;
      }
      i++;
      while (i < length && /\s/.test(source[i]!)) i++;
      const quote = source[i];
      if (quote === '"' || quote === "'") {
        const end = source.indexOf(quote, i + 1);
        attrs[key] = decodeEntities(source.slice(i + 1, end < 0 ? length : end));
        i = end < 0 ? length : end + 1;
      } else {
        const begin = i;
        while (i < length && !/[\s>]/.test(source[i]!)) i++;
        attrs[key] = decodeEntities(source.slice(begin, i));
      }
    }
    if (++count > MAX_ELEMENTS) throw new XmlError('too many elements');
    const element: XmlElement = { name, attrs, children: [], text: '', content: [] };
    stack[stack.length - 1]!.children.push(element);
    stack[stack.length - 1]!.content.push(element);
    if (!selfClosing) {
      if (stack.length > MAX_DEPTH) throw new XmlError('too deep');
      stack.push(element);
    }
    at = i;
  }
  const first = root.children[0];
  if (!first) throw new XmlError('empty');
  return first;
}

/** 第一个叫 name 的子元素 */
export function child(element: XmlElement | null | undefined, name: string): XmlElement | null {
  if (!element) return null;
  for (const c of element.children) if (c.name === name) return c;
  return null;
}

/** 所有叫 name 的子元素 */
export function children(element: XmlElement | null | undefined, name: string): XmlElement[] {
  return element ? element.children.filter((c) => c.name === name) : [];
}

/** 一路往下找：path 里每一级取第一个 */
export function path(element: XmlElement | null | undefined, ...names: string[]): XmlElement | null {
  let current = element ?? null;
  for (const name of names) current = child(current, name);
  return current;
}

/** 属性的整数值；没有、不是数时返回 fallback */
export function intAttr(element: XmlElement | null | undefined, name: string, fallback: number): number {
  const raw = element?.attrs[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

/** 元素和所有子孙里的文字连在一起 */
export function allText(element: XmlElement): string {
  return element.text + element.children.map(allText).join('');
}
