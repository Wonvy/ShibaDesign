/**
 * 把一小段从网上取来的 SVG（Iconify 给的图标"身体"）洗干净：只留画图的那些标签和属性，别的一概不要。
 *
 * 取来的东西按不可信输入处理——它要么放进页面里显示（格子里的小图标），要么交给 SVG 导入变成可以编辑的对象。
 * 自己写一个很小的解析器（不用 DOMParser）：这样在 Node 里也能跑，单测覆盖得到，浏览器有没有 DOM 都一样。
 *
 * 规矩：
 * - 标签不在白名单里的，连同里面的东西一起扔掉（script、style、image、foreignObject、text 这些）。
 * - 属性不在白名单里的扔掉；on 开头的、值里有 javascript: 的一律扔掉。
 * - 引用（fill="url(#a)"、clip-path、mask、href）只许指向本段里的 #id，不许指到外面去。
 * - 输出是自己重新拼的字符串，值都转义过，不是原样回放。
 */

const ELEMENTS = new Set([
  'g',
  'path',
  'circle',
  'ellipse',
  'rect',
  'line',
  'polyline',
  'polygon',
  'defs',
  'clipPath',
  'mask',
  'use',
  'symbol',
  'linearGradient',
  'radialGradient',
  'stop',
]);

const ATTRIBUTES = new Set([
  'd',
  'fill',
  'fill-rule',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-opacity',
  'opacity',
  'transform',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'width',
  'height',
  'points',
  'offset',
  'stop-color',
  'stop-opacity',
  'gradientUnits',
  'gradientTransform',
  'spreadMethod',
  'clipPathUnits',
  'maskUnits',
  'maskContentUnits',
  'clip-rule',
  'clip-path',
  'mask',
  'id',
  'viewBox',
  'preserveAspectRatio',
  'href',
  'xlink:href',
]);

/** 这几个属性的值只许是本段里的引用 */
const REFERENCE_ATTRIBUTES = new Set(['clip-path', 'mask', 'href', 'xlink:href', 'fill', 'stroke']);

/** 一段 SVG 最长多少字（图标都很小，几十 KB 顶天） */
const MAX_LENGTH = 200 * 1024;
/** 最多多少个元素 */
const MAX_ELEMENTS = 2000;
/** 嵌套最深多少层 */
const MAX_DEPTH = 32;

interface Tag {
  name: string;
  attrs: [string, string][];
  /** 自闭合（<path … />） */
  closed: boolean;
}

function escape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 属性值里的实体先还原（&amp; → &），好检查里面有没有 javascript: */
function unescape(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function safeValue(name: string, raw: string): string | null {
  const value = unescape(raw).trim().slice(0, 4000);
  if (!value) return name === 'd' || name === 'points' ? null : '';
  const lower = value.toLowerCase().replace(/[\s\u0000-\u001f]/g, '');
  if (lower.includes('javascript:') || lower.includes('data:text') || lower.includes('&#')) return null;
  if (REFERENCE_ATTRIBUTES.has(name)) {
    // url(#a)、#a 这样指向本段里的；别的引用（url(http…)）不要
    if (lower.startsWith('url(') && !/^url\(['"]?#/.test(lower)) return null;
    if ((name === 'href' || name === 'xlink:href') && !value.startsWith('#')) return null;
  }
  return value;
}

/** 从 at 处读一个标签；读不出来时 null */
function readTag(source: string, at: number): { tag: Tag | null; end: number } | null {
  const close = source.indexOf('>', at);
  if (close < 0) return null;
  const inside = source.slice(at + 1, close);
  // 注释、CDATA、<?…?>、<!…>：整段跳过
  if (inside.startsWith('!') || inside.startsWith('?')) return { tag: null, end: close + 1 };
  const match = /^\/?\s*([A-Za-z][\w:-]*)/.exec(inside);
  if (!match) return { tag: null, end: close + 1 };
  const name = match[1]!;
  if (inside.startsWith('/')) return { tag: { name, attrs: [], closed: false }, end: close + 1 };
  const attrs: [string, string][] = [];
  const pattern = /([A-Za-z][\w:-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
  pattern.lastIndex = match[0].length;
  for (let found = pattern.exec(inside); found; found = pattern.exec(inside)) {
    attrs.push([found[1]!, found[3] ?? found[4] ?? '']);
  }
  return { tag: { name, attrs, closed: inside.trimEnd().endsWith('/') }, end: close + 1 };
}

/**
 * 洗一段 SVG，返回重新拼好的那一段；什么都不剩时返回空字符串。
 * `<` 后面不是标签的（文字）直接丢掉：图标里没有要显示的文字
 */
export function sanitizeSvgBody(body: string): string {
  if (typeof body !== 'string' || body.length > MAX_LENGTH) return '';
  const out: string[] = [];
  /** 正在被丢掉的那一层的深度（不认识的标签，连里面一起丢） */
  let dropping: number | null = null;
  const stack: string[] = [];
  let elements = 0;
  let at = 0;
  while (at < body.length) {
    const next = body.indexOf('<', at);
    if (next < 0) break;
    const read = readTag(body, next);
    if (!read) break;
    at = read.end;
    const tag = read.tag;
    if (!tag) continue;
    const closing = body[next + 1] === '/';
    if (closing) {
      if (dropping !== null) {
        // 先出栈再比：丢到当初进来的那一层为止
        if (stack.length > 0) stack.pop();
        if (stack.length === dropping) dropping = null;
        continue;
      }
      const open = stack.pop();
      if (open === tag.name) out.push(`</${tag.name}>`);
      continue;
    }
    if (dropping !== null) {
      // 丢着的时候照样要记层数，好知道丢到哪里为止
      if (!tag.closed) stack.push(tag.name);
      continue;
    }
    if (!ELEMENTS.has(tag.name) || elements >= MAX_ELEMENTS || stack.length >= MAX_DEPTH) {
      if (!tag.closed) {
        dropping = stack.length;
        stack.push(tag.name);
      }
      continue;
    }
    elements += 1;
    const parts: string[] = [];
    for (const [name, raw] of tag.attrs) {
      if (!ATTRIBUTES.has(name) || name.toLowerCase().startsWith('on')) continue;
      const value = safeValue(name, raw);
      if (value === null) continue;
      parts.push(`${name}="${escape(value)}"`);
    }
    const head = `<${tag.name}${parts.length > 0 ? ` ${parts.join(' ')}` : ''}`;
    if (tag.closed) {
      out.push(`${head}/>`);
    } else {
      out.push(`${head}>`);
      stack.push(tag.name);
    }
  }
  // 没关的标签补上
  for (let i = stack.length - 1; i >= 0; i--) if (ELEMENTS.has(stack[i]!)) out.push(`</${stack[i]!}>`);
  return out.join('');
}

/**
 * 洗过的一段拼成一整张 SVG（给 SVG 导入用）。width、height 是图标自己的画布（viewBox），
 * size 是放到文档里要多大（长边），省略时就按它自己的画布那么大
 */
export function svgDocument(body: string, width: number, height: number, size?: number): string {
  const w = Number.isFinite(width) && width > 0 ? width : 24;
  const h = Number.isFinite(height) && height > 0 ? height : 24;
  const scale = Number.isFinite(size) && (size ?? 0) > 0 ? size! / Math.max(w, h) : 1;
  const round = (value: number): number => Math.round(value * 1000) / 1000;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${round(w * scale)}" height="${round(h * scale)}" viewBox="0 0 ${w} ${h}">${body}</svg>`;
}
