/**
 * 表达式输入框的上色和提示（#204）：和 core 的解释器认得的名字一一对应（keyframe-expression.ts）。
 * 这里只看字面：上色按记号分类，提示按光标前面的那一截猜要接着写什么，写到一半、写错了也不出错
 */

export type TokenKind = 'plain' | 'comment' | 'string' | 'number' | 'keyword' | 'builtin' | 'member' | 'operator';

export interface Token {
  kind: TokenKind;
  text: string;
}

const KEYWORDS = new Set(['var', 'let', 'const', 'if', 'else', 'return', 'true', 'false']);

/** 一个提示：显示的名字、补充说明（参数），填进去的字、换掉光标前面几个字，填完光标往回退几个（停在括号里） */
export interface Completion {
  label: string;
  detail?: string;
  insert: string;
  replace: number;
  back?: number;
}

/** 名字 → 参数的写法（函数）或者 null（不是函数） */
const TOP_NAMES: Record<string, string | null> = {
  time: null,
  value: null,
  index: null,
  duration: null,
  numKeys: null,
  velocity: null,
  speed: null,
  thisComp: null,
  thisLayer: null,
  transform: null,
  position: null,
  scale: null,
  rotation: null,
  opacity: null,
  Math: null,
  wiggle: 'freq, amp',
  loopOut: '"cycle"',
  loopIn: '"cycle"',
  linear: 't, tMin, tMax, v1, v2',
  ease: 't, tMin, tMax, v1, v2',
  easeIn: 't, tMin, tMax, v1, v2',
  easeOut: 't, tMin, tMax, v1, v2',
  clamp: 'value, min, max',
  random: 'min, max',
  gaussRandom: 'min, max',
  seedRandom: 'seed, timeless',
  noise: 'x',
  valueAtTime: 't',
  key: 'n',
  nearestKey: 't',
  degreesToRadians: 'degrees',
  radiansToDegrees: 'radians',
  framesToTime: 'frames',
  timeToFrames: 't',
  add: 'a, b',
  sub: 'a, b',
  mul: 'vec, k',
  div: 'vec, k',
  length: 'vec',
  normalize: 'vec',
  dot: 'a, b',
  lookAt: 'from, to',
  toComp: '[x, y]',
  fromComp: '[x, y]',
  sourceRectAtTime: 't',
};

const MATH_MEMBERS: Record<string, string | null> = {
  ...Object.fromEntries(
    [
      'abs',
      'acos',
      'asin',
      'atan',
      'atan2',
      'ceil',
      'cos',
      'exp',
      'floor',
      'hypot',
      'log',
      'max',
      'min',
      'pow',
      'round',
      'sign',
      'sin',
      'sqrt',
      'tan',
      'trunc',
    ].map((name) => [
      name,
      name === 'atan2' || name === 'pow'
        ? 'a, b'
        : name === 'max' || name === 'min' || name === 'hypot'
          ? 'a, b, …'
          : 'x',
    ]),
  ),
  random: '',
  PI: null,
  E: null,
};
const COMP_MEMBERS: Record<string, string | null> = {
  layer: '"name" or index',
  width: null,
  height: null,
  numLayers: null,
  frameDuration: null,
};
const PROPERTY_MEMBERS: Record<string, string | null> = {
  value: null,
  valueAtTime: 't',
  velocity: null,
  speed: null,
  velocityAtTime: 't',
};
const TRANSFORM_MEMBERS: Record<string, string | null> = {
  position: null,
  xPosition: null,
  yPosition: null,
  scale: null,
  rotation: null,
  opacity: null,
};
const LAYER_MEMBERS: Record<string, string | null> = {
  transform: null,
  position: null,
  scale: null,
  rotation: null,
  opacity: null,
  size: null,
  cornerRadius: null,
  strokeWidth: null,
  name: null,
  index: null,
  width: null,
  height: null,
  toComp: '[x, y]',
  fromComp: '[x, y]',
  sourceRectAtTime: 't',
};
const KEY_MEMBERS: Record<string, string | null> = { time: null, value: null, index: null };

const PROPERTY_NAMES = new Set([
  'position',
  'xPosition',
  'yPosition',
  'scale',
  'rotation',
  'opacity',
  'size',
  'cornerRadius',
  'strokeWidth',
]);

/** 按记号上色：写到一半的字符串、注释也照样分 */
export function highlightExpression(source: string): Token[] {
  const tokens: Token[] = [];
  const push = (kind: TokenKind, text: string): void => {
    const last = tokens[tokens.length - 1];
    if (last && last.kind === kind && kind === 'plain') last.text += text;
    else tokens.push({ kind, text });
  };
  let i = 0;
  let afterDot = false;
  while (i < source.length) {
    const rest = source.slice(i);
    const c = source[i]!;
    let m: RegExpExecArray | null;
    if (rest.startsWith('//')) {
      const end = source.indexOf('\n', i);
      const text = end < 0 ? rest : source.slice(i, end);
      push('comment', text);
      i += text.length;
      continue;
    }
    if (rest.startsWith('/*')) {
      const end = source.indexOf('*/', i + 2);
      const text = end < 0 ? rest : source.slice(i, end + 2);
      push('comment', text);
      i += text.length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < source.length && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
      const text = source.slice(i, Math.min(source.length, j + 1));
      push('string', text);
      i += text.length;
      afterDot = false;
      continue;
    }
    if ((m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest))) {
      push('number', m[0]);
      i += m[0].length;
      afterDot = false;
      continue;
    }
    if ((m = /^[A-Za-z_$][\w$]*/.exec(rest))) {
      const word = m[0];
      const kind: TokenKind = afterDot
        ? 'member'
        : KEYWORDS.has(word)
          ? 'keyword'
          : Object.prototype.hasOwnProperty.call(TOP_NAMES, word)
            ? 'builtin'
            : 'plain';
      push(kind, word);
      i += word.length;
      afterDot = false;
      continue;
    }
    if (/\s/.test(c)) {
      push('plain', c);
      i++;
      continue;
    }
    push('operator', c);
    afterDot = c === '.';
    i++;
  }
  return tokens;
}

/** 光标前面一个"对象.属性.属性"链的最后一节是什么（猜它有哪些属性） */
function membersOf(chain: string): Record<string, string | null> | null {
  const parts = chain.split('.');
  const last = parts[parts.length - 1]!.replace(/\(.*\)$/, '()');
  if (last === 'Math') return MATH_MEMBERS;
  if (last === 'thisComp') return COMP_MEMBERS;
  if (last === 'thisLayer' || last === 'layer()') return LAYER_MEMBERS;
  if (last === 'transform') return TRANSFORM_MEMBERS;
  if (last === 'key()' || last === 'nearestKey()') return KEY_MEMBERS;
  if (PROPERTY_NAMES.has(last)) return PROPERTY_MEMBERS;
  return null;
}

/** 提示最多列几个 */
const MAX_COMPLETIONS = 8;

function fromTable(table: Record<string, string | null>, prefix: string): Completion[] {
  const names = Object.keys(table);
  const starts = names.filter((name) => name.startsWith(prefix));
  const contains = prefix
    ? names.filter((name) => !name.startsWith(prefix) && name.toLowerCase().includes(prefix.toLowerCase()))
    : [];
  return [...starts, ...contains]
    .filter((name) => name !== prefix)
    .slice(0, MAX_COMPLETIONS)
    .map((name) => {
      const args = table[name];
      return args === null || args === undefined
        ? { label: name, insert: name, replace: prefix.length }
        : { label: name, detail: `(${args})`, insert: `${name}()`, replace: prefix.length, back: 1 };
    });
}

/**
 * 光标（caret）处能接着写什么：
 * - thisComp.layer(" 后面：这一页上的对象名字（填名字和后面的 ")）；
 * - 一个链的 . 后面：那个对象的属性（Math、thisComp、thisLayer、layer(…)、transform、属性的 value、valueAtTime 这些）；
 * - 写到一半的名字：内置的名字和函数（至少写了一个字）。
 * 在字符串、注释里不提示
 */
export function completionsAt(source: string, caret: number, layerNames: readonly string[]): Completion[] {
  const before = source.slice(0, caret);
  // 光标后面紧跟着字母数字的，不是在名字的末尾
  if (/^[\w$]/.test(source.slice(caret))) return [];
  const layer = /thisComp\s*\.\s*layer\(\s*(["'])([^"'\n]*)$/.exec(before);
  if (layer) {
    const typed = layer[2]!;
    const quote = layer[1]!;
    const closing = source.slice(caret).startsWith(quote) ? '' : `${quote})`;
    return layerNames
      .filter((name) => name !== typed && name.toLowerCase().includes(typed.toLowerCase()))
      .slice(0, MAX_COMPLETIONS)
      .map((name) => ({ label: name, insert: `${name}${closing}`, replace: typed.length }));
  }
  // 在字符串、注释里：从头数一遍，最后停在字符串、注释里就不提示
  const tokens = highlightExpression(before);
  const last = tokens[tokens.length - 1];
  if (last && (last.kind === 'comment' || (last.kind === 'string' && !/^(["']).*\1$/s.test(last.text)))) return [];
  if (last?.kind === 'comment') return [];
  const member =
    /((?:[A-Za-z_$][\w$]*(?:\([^()\n]*\))?\s*\.\s*)*[A-Za-z_$][\w$]*(?:\([^()\n]*\))?)\s*\.\s*([A-Za-z_$][\w$]*)?$/.exec(
      before,
    );
  if (member) {
    const table = membersOf(member[1]!.replace(/\s+/g, ''));
    return table ? fromTable(table, member[2] ?? '') : [];
  }
  const word = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)$/.exec(before);
  if (!word) return [];
  return fromTable(TOP_NAMES, word[1]!);
}
