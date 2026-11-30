/**
 * 关键帧的表达式（#199 之后，和 After Effects 的表达式一样）：属性轨道上可以写一段表达式，每一刻的值由它算出来，
 * 比如 `wiggle(2, 30)`（随机抖动）、`loopOut("cycle")`（关键帧循环）、`value + Math.sin(time * 4) * 20`（在关键帧的值上摆动）。
 *
 * 文件是不可信的输入，表达式不能交给 eval / new Function 执行。这里自己解释一个 JavaScript 的子集，只认得下面这些东西，
 * 碰不到网页里的任何对象：
 * - 语句：`var / let / const 名字 = 值`、`名字 = 值`（还有 += -= *= /=）、`if (...) ... else ...`、`{ ... }`、`return 值`，
 *   分号可以省（换行后接不上的地方算一句结束）。整段的值是最后算的那个表达式（和 After Effects 一样，不用写 return）。
 * - 表达式：数、字符串、true / false、加减乘除余、`**`、比较、`&& || !`、`? :`、括号、函数调用、`对象.属性`。
 * - 能用的名字：time（这条动画开始以后的秒数）、value（这一刻关键帧的值）、index（对象在这一页上的层序，最上面是 1）、
 *   duration（这条动画一遍的秒数）、numKeys、velocity、speed，函数 wiggle、loopOut、loopIn、linear、ease、easeIn、easeOut、
 *   clamp、random、gaussRandom、seedRandom、noise、valueAtTime、key、nearestKey、degreesToRadians、radiansToDegrees、
 *   framesToTime、timeToFrames，向量的 add、sub、mul、div、length、normalize、dot，Math 下的常用函数和常数，
 *   thisComp（width、height、numLayers、frameDuration、layer(名字或层序)）、thisLayer，以及 transform、position、scale、
 *   rotation、opacity（这个对象自己的属性）。
 * - 数组（#204）：`[x, y]`、`v[0]`、`v.length`，加减按位、乘除一个数，位置、缩放、大小这种两个值的属性的 value 就是数组。
 * - 对象的属性（#204）：`thisComp.layer("名字").transform.rotation` 这样拿到的是一个"属性"，参与运算时是这一刻的值，
 *   也可以 `.valueAtTime(t)`、`.velocity`、`.speed`。值和轨道的一样都是相对对象原来的样子（挪了多少、缩放的倍数、
 *   转了多少度、不透明度 0–1），按同一时刻算（见 keyframe-tracks.ts、animation.ts 的 scheduleAnimations）。
 * - 坐标（#208）：对象的 `toComp([x, y])` 把对象里的一点（相对它外框的左上角）换到这一页上（算上这一刻的位移、
 *   绕中心的缩放和旋转；在自己的旋转、位置这些表达式里用到正在算的那个属性时按关键帧的值），`fromComp` 反过来；
 *   `sourceRectAtTime(t)` 是 {left, top, width, height}（宽高算上大小的动画）；
 *   `lookAt(from, to)` 是从 from 看向 to 的角度（度，0 是朝右、顺时针为正；我们是平面的，只给一个角度）。
 * 没有循环、没有自定义函数，算一次的步数有上限，不会卡死。
 *
 * 内核不产生给人看的文字：出错时只给错误的种类（code）和相关的那段文字（detail），界面按语言包翻译
 */

/** 表达式最长多少个字 */
export const MAX_EXPRESSION_LENGTH = 4000;
/** 算一次最多走多少步（没有循环，正常的表达式远到不了） */
const MAX_STEPS = 20000;
/** 括号、if、一元运算最多套几层（再深就算太复杂，免得解析、求值时爆栈） */
const MAX_DEPTH = 200;
/** 表达式里的"一帧"：按每秒 60 帧算（random 每帧换一个值、framesToTime 这些用） */
export const EXPRESSION_FPS = 60;

export type ExpressionErrorCode =
  | 'tooLong'
  | 'syntax'
  | 'unknownName'
  | 'notFunction'
  | 'unknownMember'
  | 'badArgument'
  | 'notNumber'
  | 'tooComplex'
  /** thisComp.layer(...) 找不到这个对象 */
  | 'noLayer'
  /** 互相引用（A 的表达式用到 B，B 的又用到 A） */
  | 'cycle';

export interface ExpressionError {
  code: ExpressionErrorCode;
  /** 出错的那个名字、记号或函数名 */
  detail: string;
  /** 在原文里的位置（字符序号），算的时候出的错没有 */
  at?: number;
}

/** 数组（位置、缩放这种两个值的属性，`[x, y]` 的写法） */
export type ExpressionVector = readonly number[];
/** 属性的值：一个数，或者两个值的属性的数组 */
export type ExpressionValue = number | ExpressionVector;

/** 能引用的属性：和轨道的属性一样（keyframe-tracks.ts 的 TrackProperty），都相对对象原来的样子 */
export type LayerProperty =
  'x' | 'y' | 'scaleX' | 'scaleY' | 'rotate' | 'opacity' | 'width' | 'height' | 'cornerRadius' | 'strokeWidth';

/** 表达式里看到的一个对象 */
export interface ExpressionLayer {
  name: string;
  /** 层序，最上面是 1 */
  index: number;
  /** 外框大小（幻灯片坐标） */
  width: number;
  height: number;
  /** 外框左上角在这一页上的位置（没动画时）；省略是 0（toComp 用） */
  x?: number;
  y?: number;
  /** 某个属性在某个时刻（秒，和 time 同一个基准）的值；正在算它（互相引用）时返回 null */
  value(property: LayerProperty, time: number): number | null;
  /**
   * 关键帧的值（不管表达式）：toComp 在旋转自己的表达式里用到旋转时拿它（和 After Effects 一样是表达式之前的值）。
   * 省略时只能按 value
   */
  keyed?(property: LayerProperty, time: number): number;
}

/** 这一页上的对象：thisLayer 的属性、thisComp.layer(...) */
export interface ExpressionLayers {
  self: ExpressionLayer;
  /** 按名字或层序（1 是最上面）找，找不到返回 null */
  find(ref: string | number): ExpressionLayer | null;
}

/** 算一刻的值要知道的东西 */
export interface ExpressionEnv {
  /** 这条动画开始以后的秒数 */
  time: number;
  /** 这一刻关键帧的值（没有关键帧时是原来的样子）；两个值的属性是数组 */
  value: ExpressionValue;
  /** 某个时刻（秒）关键帧的值 */
  valueAtTime: (time: number) => ExpressionValue;
  /** 这条轨道的关键帧，时刻是秒，按时刻排好 */
  keys: readonly { time: number; value: ExpressionValue }[];
  /** 这条动画一遍的秒数 */
  duration: number;
  /** 对象在这一页上的层序，最上面是 1 */
  index: number;
  /** 对象的外框大小（幻灯片坐标） */
  layer: { width: number; height: number; x?: number; y?: number };
  /** 这一页 */
  comp: { width: number; height: number; numLayers: number };
  /** 随机数、抖动的种子：每条动画的每个属性不一样，同一份文件每次算出来一样 */
  seed: number;
  /** 这一页上的对象（thisLayer 的属性、thisComp.layer）。省略时只有大小、层序 */
  layers?: ExpressionLayers;
}

// ───────────── 记号 ─────────────

type Token =
  | { type: 'num'; value: number; at: number }
  | { type: 'str'; value: string; at: number }
  | { type: 'name'; value: string; at: number }
  | { type: 'op'; value: string; at: number }
  | { type: 'end'; at: number };

const OPERATORS = [
  '===',
  '!==',
  '**',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '+=',
  '-=',
  '*=',
  '/=',
  '(',
  ')',
  '{',
  '}',
  '[',
  ']',
  ',',
  ';',
  '.',
  '?',
  ':',
  '+',
  '-',
  '*',
  '/',
  '%',
  '<',
  '>',
  '!',
  '=',
];

/** 套得太深 */
class DepthFail extends Error {}

class SyntaxFail extends Error {
  constructor(
    readonly detail: string,
    readonly at: number,
  ) {
    super(detail);
  }
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const c = source[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (source.startsWith('//', i)) {
      while (i < source.length && source[i] !== '\n') i++;
      continue;
    }
    if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      if (end < 0) throw new SyntaxFail('/*', i);
      i = end + 2;
      continue;
    }
    const num = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(i, i + 64));
    if (num) {
      tokens.push({ type: 'num', value: Number(num[0]), at: i });
      i += num[0].length;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      let text = '';
      while (j < source.length && source[j] !== c) {
        if (source[j] === '\n') throw new SyntaxFail(c, i);
        if (source[j] === '\\' && j + 1 < source.length) {
          const e = source[j + 1]!;
          text += e === 'n' ? '\n' : e === 't' ? '\t' : e;
          j += 2;
        } else text += source[j++];
      }
      if (j >= source.length) throw new SyntaxFail(c, i);
      tokens.push({ type: 'str', value: text, at: i });
      i = j + 1;
      continue;
    }
    const name = /^[A-Za-z_$][\w$]*/.exec(source.slice(i, i + 256));
    if (name) {
      tokens.push({ type: 'name', value: name[0], at: i });
      i += name[0].length;
      continue;
    }
    const op = OPERATORS.find((o) => source.startsWith(o, i));
    if (!op) throw new SyntaxFail(c, i);
    tokens.push({ type: 'op', value: op, at: i });
    i += op.length;
  }
  tokens.push({ type: 'end', at: source.length });
  return tokens;
}

// ───────────── 语法树 ─────────────

type Expr =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'bool'; value: boolean }
  | { kind: 'name'; name: string; at: number }
  | { kind: 'member'; object: Expr; name: string; at: number }
  | { kind: 'index'; object: Expr; index: Expr; at: number }
  | { kind: 'array'; items: Expr[]; at: number }
  | { kind: 'call'; callee: Expr; args: Expr[]; at: number }
  | { kind: 'unary'; op: string; arg: Expr }
  | { kind: 'binary'; op: string; left: Expr; right: Expr }
  | { kind: 'logical'; op: '&&' | '||'; left: Expr; right: Expr }
  | { kind: 'cond'; test: Expr; yes: Expr; no: Expr };

type Stmt =
  | { kind: 'expr'; expr: Expr }
  | { kind: 'assign'; name: string; op: string; value: Expr }
  | { kind: 'if'; test: Expr; yes: Stmt; no: Stmt | null }
  | { kind: 'block'; body: Stmt[] }
  | { kind: 'return'; value: Expr | null };

const KEYWORDS = new Set(['var', 'let', 'const', 'if', 'else', 'return', 'true', 'false']);

class Parser {
  private pos = 0;
  private depth = 0;
  constructor(private readonly tokens: Token[]) {}

  /** 往里套一层（括号、if 的分支、一元运算），太深时放弃 */
  private nest<T>(body: () => T): T {
    if (++this.depth > MAX_DEPTH) throw new DepthFail();
    try {
      return body();
    } finally {
      this.depth--;
    }
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.pos + offset, this.tokens.length - 1)]!;
  }
  private next(): Token {
    const t = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos++;
    return t;
  }
  private isOp(value: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.type === 'op' && t.value === value;
  }
  private isName(value: string): boolean {
    const t = this.peek();
    return t.type === 'name' && t.value === value;
  }
  private expectOp(value: string): void {
    if (!this.isOp(value)) this.fail();
    this.next();
  }
  private fail(): never {
    const t = this.peek();
    throw new SyntaxFail(t.type === 'end' ? '' : String(t.value), t.at);
  }

  program(): Stmt[] {
    const body: Stmt[] = [];
    while (this.peek().type !== 'end') body.push(this.statement());
    return body;
  }

  private statement(): Stmt {
    return this.nest(() => this.statementInner());
  }

  private statementInner(): Stmt {
    if (this.isOp(';')) {
      this.next();
      return { kind: 'block', body: [] };
    }
    if (this.isOp('{')) {
      this.next();
      const body: Stmt[] = [];
      while (!this.isOp('}')) {
        if (this.peek().type === 'end') this.fail();
        body.push(this.statement());
      }
      this.next();
      return { kind: 'block', body };
    }
    if (this.isName('if')) {
      this.next();
      this.expectOp('(');
      const test = this.expression();
      this.expectOp(')');
      const yes = this.statement();
      let no: Stmt | null = null;
      if (this.isName('else')) {
        this.next();
        no = this.statement();
      }
      return { kind: 'if', test, yes, no };
    }
    if (this.isName('return')) {
      this.next();
      const value = this.isOp(';') || this.isOp('}') || this.peek().type === 'end' ? null : this.expression();
      this.semicolon();
      return { kind: 'return', value };
    }
    if (this.isName('var') || this.isName('let') || this.isName('const')) {
      this.next();
      const list: Stmt[] = [];
      do {
        const name = this.next();
        if (name.type !== 'name' || KEYWORDS.has(name.value))
          throw new SyntaxFail(String('value' in name ? name.value : ''), name.at);
        let value: Expr = { kind: 'num', value: 0 };
        if (this.isOp('=')) {
          this.next();
          value = this.expression();
        }
        list.push({ kind: 'assign', name: name.value, op: '=', value });
      } while (this.isOp(',') && this.next());
      this.semicolon();
      return list.length === 1 ? list[0]! : { kind: 'block', body: list };
    }
    const first = this.peek();
    const second = this.peek(1);
    if (
      first.type === 'name' &&
      !KEYWORDS.has(first.value) &&
      second.type === 'op' &&
      ['=', '+=', '-=', '*=', '/='].includes(second.value)
    ) {
      this.next();
      this.next();
      const value = this.expression();
      this.semicolon();
      return { kind: 'assign', name: first.value, op: second.value, value };
    }
    const expr = this.expression();
    this.semicolon();
    return { kind: 'expr', expr };
  }

  private semicolon(): void {
    if (this.isOp(';')) this.next();
  }

  expression(): Expr {
    return this.nest(() => this.conditional());
  }

  private conditional(): Expr {
    const test = this.binary(0);
    if (!this.isOp('?')) return test;
    this.next();
    const yes = this.expression();
    this.expectOp(':');
    const no = this.expression();
    return { kind: 'cond', test, yes, no };
  }

  /** 二元运算按优先级一层层往下（** 是右结合的） */
  private static readonly LEVELS: readonly (readonly string[])[] = [
    ['||'],
    ['&&'],
    ['==', '!=', '===', '!=='],
    ['<', '<=', '>', '>='],
    ['+', '-'],
    ['*', '/', '%'],
  ];

  private binary(level: number): Expr {
    if (level >= Parser.LEVELS.length) return this.power();
    let left = this.binary(level + 1);
    const ops = Parser.LEVELS[level]!;
    for (;;) {
      const t = this.peek();
      if (t.type !== 'op' || !ops.includes(t.value)) return left;
      this.next();
      const right = this.binary(level + 1);
      left =
        t.value === '&&' || t.value === '||'
          ? { kind: 'logical', op: t.value, left, right }
          : { kind: 'binary', op: t.value, left, right };
    }
  }

  private power(): Expr {
    const base = this.unary();
    if (!this.isOp('**')) return base;
    this.next();
    return { kind: 'binary', op: '**', left: base, right: this.nest(() => this.power()) };
  }

  private unary(): Expr {
    const t = this.peek();
    if (t.type === 'op' && (t.value === '-' || t.value === '+' || t.value === '!')) {
      this.next();
      return { kind: 'unary', op: t.value, arg: this.nest(() => this.unary()) };
    }
    return this.postfix();
  }

  private postfix(): Expr {
    let expr = this.primary();
    for (;;) {
      if (this.isOp('.')) {
        this.next();
        const name = this.next();
        if (name.type !== 'name') throw new SyntaxFail('.', name.at);
        expr = { kind: 'member', object: expr, name: name.value, at: name.at };
      } else if (this.isOp('[')) {
        const at = this.next().at;
        const index = this.expression();
        this.expectOp(']');
        expr = { kind: 'index', object: expr, index, at };
      } else if (this.isOp('(')) {
        const at = this.next().at;
        const args: Expr[] = [];
        if (!this.isOp(')')) {
          do args.push(this.expression());
          while (this.isOp(',') && this.next());
        }
        this.expectOp(')');
        expr = { kind: 'call', callee: expr, args, at };
      } else return expr;
    }
  }

  private primary(): Expr {
    const t = this.next();
    if (t.type === 'num') return { kind: 'num', value: t.value };
    if (t.type === 'str') return { kind: 'str', value: t.value };
    if (t.type === 'name') {
      if (t.value === 'true' || t.value === 'false') return { kind: 'bool', value: t.value === 'true' };
      if (KEYWORDS.has(t.value)) throw new SyntaxFail(t.value, t.at);
      return { kind: 'name', name: t.value, at: t.at };
    }
    if (t.type === 'op' && t.value === '(') {
      const inner = this.expression();
      this.expectOp(')');
      return inner;
    }
    if (t.type === 'op' && t.value === '[') {
      const items: Expr[] = [];
      if (!this.isOp(']')) {
        do items.push(this.expression());
        while (this.isOp(',') && this.next());
      }
      this.expectOp(']');
      if (items.length > MAX_VECTOR) throw new SyntaxFail('[', t.at);
      return { kind: 'array', items, at: t.at };
    }
    throw new SyntaxFail(t.type === 'end' ? '' : String(t.value), t.at);
  }
}

// ───────────── 值 ─────────────

/** 内置函数：拿到参数和这一刻的环境，返回值 */
interface Fn {
  readonly fn: (args: Value[], run: Run) => Value;
  readonly name: string;
}
/** 内置的对象（Math、thisComp、key(n) 的结果）：只有自己列出的属性，没有原型 */
interface Obj {
  readonly props: ReadonlyMap<string, Value>;
}
/**
 * 对象的一个属性（thisComp.layer("B").transform.rotation 这类）：参与运算时换成这一刻的值，
 * 也能 .valueAtTime(t) 拿别的时刻的。at 出错（互相引用）时抛 EvalFail
 */
interface Prop {
  readonly label: string;
  readonly at: (time: number) => ExpressionValue;
  /** 两个值的属性取其中一位（scale[0]）：只算那一位，不碰另一位（另一位可能正是在算的这个属性） */
  readonly component?: (index: number, time: number) => number | undefined;
}
type Value = number | string | boolean | Fn | Obj | Prop | ExpressionVector;

/** 数组最多几个数 */
const MAX_VECTOR = 16;

class EvalFail extends Error {
  constructor(
    readonly code: ExpressionErrorCode,
    readonly detail: string,
    readonly at?: number,
  ) {
    super(code);
  }
}

const isVec = (v: Value | undefined): v is ExpressionVector => Array.isArray(v);
const isFn = (v: Value): v is Fn => typeof v === 'object' && !isVec(v) && 'fn' in v;
const isObj = (v: Value): v is Obj => typeof v === 'object' && !isVec(v) && 'props' in v;
const isProp = (v: Value | undefined): v is Prop => typeof v === 'object' && !isVec(v) && 'at' in v;

function num(v: Value | undefined, name: string): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  throw new EvalFail('badArgument', name);
}

/** 一个数或者一个数组（函数的参数、运算的两边） */
function numOrVec(v: Value | undefined, name: string): ExpressionValue {
  if (isVec(v)) return v;
  return num(v, name);
}

/** 两个数或数组按位算：数和数组时数和每一位算；两个数组长短不一时短的那个缺的当 0（和 After Effects 的 add 一样） */
function zip(a: ExpressionValue, b: ExpressionValue, f: (x: number, y: number) => number): ExpressionValue {
  if (!isVec(a) && !isVec(b)) return f(a, b);
  if (!isVec(a)) return (b as ExpressionVector).map((y) => f(a, y));
  if (!isVec(b)) return a.map((x) => f(x, b));
  const n = Math.max(a.length, b.length);
  return Array.from({ length: n }, (_, i) => f(a[i] ?? 0, b[i] ?? 0));
}

const mapValue = (v: ExpressionValue, f: (x: number) => number): ExpressionValue => (isVec(v) ? v.map(f) : f(v));

function truthy(v: Value): boolean {
  if (typeof v === 'number') return v !== 0 && !Number.isNaN(v);
  if (typeof v === 'string') return v.length > 0;
  return v !== false;
}

function obj(entries: Record<string, Value>): Obj {
  return { props: new Map(Object.entries(entries)) };
}

// ───────────── 随机和噪声 ─────────────

/** 32 位整数的哈希，结果在 0–1 */
function hash01(a: number, b: number, c = 0): number {
  let h = Math.imul(a | 0, 0x27d4eb2d) ^ Math.imul(b | 0, 0x165667b1) ^ Math.imul(c | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** 字符串的种子（FNV-1a） */
export function expressionSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/**
 * 一维的值噪声：每个整数点一个随机值（−1 到 1），中间平滑地过渡。wiggle 用它：梯度噪声在整数点上正好是 0，
 * wiggle(3, …) 会每秒三次准时回到关键帧的值，看得出规律
 */
function valueNoise(x: number, seed: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * f * (f * (f * 6 - 15) + 10);
  const a = hash01(i, seed) * 2 - 1;
  const b = hash01(i + 1, seed) * 2 - 1;
  return a + (b - a) * u;
}

/** 一维的梯度噪声（Perlin 式，After Effects 的 noise()），平滑地在 −1 到 1 之间变 */
function noise1(x: number, seed: number): number {
  const i = Math.floor(x);
  const f = x - i;
  const g0 = hash01(i, seed) * 2 - 1;
  const g1 = hash01(i + 1, seed) * 2 - 1;
  const u = f * f * f * (f * (f * 6 - 15) + 10);
  return 2 * (g0 * f + (g1 * (f - 1) - g0 * f) * u);
}

// ───────────── 求值 ─────────────

class Run {
  steps = 0;
  readonly locals = new Map<string, Value>();
  /** random 的状态：seedRandom 改种子；每次调用往后走一个 */
  randomSeed = 0;
  timeless = false;
  calls = 0;
  constructor(readonly env: ExpressionEnv) {}

  step(): void {
    if (++this.steps > MAX_STEPS) throw new EvalFail('tooComplex', '');
  }

  random(): number {
    const frame = this.timeless ? 0 : Math.floor(this.env.time * EXPRESSION_FPS + 1e-6);
    return hash01(this.env.seed ^ Math.imul(this.randomSeed, 0x9e3779b1), frame, this.calls++);
  }

  /** 属性换成这一刻的值；别的原样 */
  plain(v: Value): Value {
    return isProp(v) ? v.at(this.env.time) : v;
  }

  /** 某个值的变化率（每秒），按前后各一帧算 */
  slope(at: (time: number) => ExpressionValue, time: number): ExpressionValue {
    const h = 1 / EXPRESSION_FPS;
    return zip(at(time + h), at(time - h), (a, b) => (a - b) / (2 * h));
  }

  lookup(name: string, at: number): Value {
    const local = this.locals.get(name);
    if (local !== undefined) return local;
    const env = this.env;
    switch (name) {
      case 'time':
        return env.time;
      case 'value':
        return env.value;
      case 'index':
        return env.index;
      case 'duration':
      case 'outPoint':
        return env.duration;
      case 'inPoint':
        return 0;
      case 'numKeys':
        return env.keys.length;
      case 'velocity':
        return this.slope(env.valueAtTime, env.time);
      case 'speed':
        return vectorLength(this.slope(env.valueAtTime, env.time));
      case 'thisComp':
        return obj({
          width: env.comp.width,
          height: env.comp.height,
          numLayers: env.comp.numLayers,
          frameDuration: 1 / EXPRESSION_FPS,
          layer: fn('layer', (args) => {
            const ref = args[0];
            const key = typeof ref === 'string' ? ref : num(ref, 'layer');
            const found = env.layers?.find(key) ?? null;
            if (!found) throw new EvalFail('noLayer', String(key));
            return layerObject(found);
          }),
        });
      case 'thisLayer':
        return env.layers
          ? layerObject(env.layers.self)
          : obj({ width: env.layer.width, height: env.layer.height, index: env.index });
      case 'transform':
      case 'position':
      case 'scale':
      case 'rotation':
      case 'opacity':
      case 'toComp':
      case 'fromComp':
      case 'sourceRectAtTime': {
        // 这个对象自己的属性（和 After Effects 一样可以直接写 rotation、transform.position）
        if (!env.layers) break;
        const self = layerObject(env.layers.self);
        return self.props.get(name)!;
      }
    }
    const builtin = BUILTINS.get(name);
    if (builtin !== undefined) return builtin;
    throw new EvalFail('unknownName', name, at);
  }

  /** 对象.名字：内置对象列出的属性；属性的 value、valueAtTime、velocity、speed；数组的 length */
  member(target: Value, name: string, at: number): Value {
    if (isProp(target)) {
      const prop = target;
      switch (name) {
        case 'value':
          return prop.at(this.env.time);
        case 'valueAtTime':
          return fn('valueAtTime', (args) => prop.at(num(args[0], 'valueAtTime')));
        case 'velocity':
          return this.slope(prop.at, this.env.time);
        case 'speed':
          return vectorLength(this.slope(prop.at, this.env.time));
        case 'velocityAtTime':
          return fn('velocityAtTime', (args) => this.slope(prop.at, num(args[0], 'velocityAtTime')));
        case 'speedAtTime':
          return fn('speedAtTime', (args) => vectorLength(this.slope(prop.at, num(args[0], 'speedAtTime'))));
        case 'length':
          return mapLength(prop.at(this.env.time), name, at);
      }
      throw new EvalFail('unknownMember', name, at);
    }
    if (isVec(target)) {
      if (name === 'length') return target.length;
      throw new EvalFail('unknownMember', name, at);
    }
    const value = isObj(target) ? target.props.get(name) : undefined;
    if (value === undefined) throw new EvalFail('unknownMember', name, at);
    return value;
  }

  expr(e: Expr): Value {
    this.step();
    switch (e.kind) {
      case 'num':
      case 'str':
      case 'bool':
        return e.value;
      case 'name':
        return this.lookup(e.name, e.at);
      case 'member':
        return this.member(this.expr(e.object), e.name, e.at);
      case 'index': {
        const raw = this.expr(e.object);
        const i = num(this.plain(this.expr(e.index)), '[]');
        if (isProp(raw) && raw.component && Number.isInteger(i)) {
          const item = raw.component(i, this.env.time);
          if (item === undefined) throw new EvalFail('badArgument', '[]', e.at);
          return item;
        }
        const target = this.plain(raw);
        if (!isVec(target)) throw new EvalFail('badArgument', '[]', e.at);
        const item = Number.isInteger(i) ? target[i] : undefined;
        if (item === undefined) throw new EvalFail('badArgument', '[]', e.at);
        return item;
      }
      case 'array':
        return e.items.map((item) => num(this.plain(this.expr(item)), '[]'));
      case 'call': {
        const callee = this.expr(e.callee);
        if (!isFn(callee)) {
          const label = e.callee.kind === 'name' ? e.callee.name : e.callee.kind === 'member' ? e.callee.name : '';
          throw new EvalFail('notFunction', label, e.at);
        }
        // 函数拿到的参数都是值（属性换成这一刻的）
        return callee.fn(
          e.args.map((a) => this.plain(this.expr(a))),
          this,
        );
      }
      case 'unary': {
        const v = this.plain(this.expr(e.arg));
        if (e.op === '!') return !truthy(v);
        const n = numOrVec(v, e.op);
        return e.op === '-' ? mapValue(n, (x) => -x) : n;
      }
      case 'logical': {
        const left = this.expr(e.left);
        if (e.op === '&&') return truthy(this.plain(left)) ? this.expr(e.right) : left;
        return truthy(this.plain(left)) ? left : this.expr(e.right);
      }
      case 'cond':
        return truthy(this.plain(this.expr(e.test))) ? this.expr(e.yes) : this.expr(e.no);
      case 'binary': {
        const a = this.plain(this.expr(e.left));
        const b = this.plain(this.expr(e.right));
        return binary(e.op, a, b);
      }
    }
  }
}

function mapLength(v: ExpressionValue, name: string, at: number): number {
  if (isVec(v)) return v.length;
  throw new EvalFail('unknownMember', name, at);
}

/** 数组的长度（向量的模）；一个数就是它的绝对值 */
function vectorLength(v: ExpressionValue): number {
  return isVec(v) ? Math.hypot(...v) : Math.abs(v);
}

/** 一个属性：名字（出错时显示）和取某一刻的值 */
function prop(layer: ExpressionLayer, label: string, properties: readonly LayerProperty[]): Prop {
  const read = (property: LayerProperty, time: number): number => {
    const value = layer.value(property, time);
    if (value === null) throw new EvalFail('cycle', label);
    return value;
  };
  if (properties.length === 1) return { label, at: (time) => read(properties[0]!, time) };
  return {
    label,
    at: (time) => properties.map((p) => read(p, time)),
    component: (index, time) => (properties[index] === undefined ? undefined : read(properties[index]!, time)),
  };
}

/** 二维的点：两位的数组；别的报 badArgument */
function point2(v: Value | undefined, name: string): [number, number] {
  if (!isVec(v) || v.length < 2) throw new EvalFail('badArgument', name);
  return [v[0]!, v[1]!];
}

/**
 * 对象在某一刻的样子怎么从它里面的点换到这一页上：外框左上角 + 位移（外层），缩放、旋转绕外框中心（先缩放后旋转），
 * 和播放器、导出的网页一样（见 keyframe-tracks.ts 的 trackFrames）
 */
function layerPose(layer: ExpressionLayer, time: number) {
  // 正在算的属性（比如在旋转的表达式里用 toComp）用它关键帧的值，不算互相引用
  const read = (property: LayerProperty): number => {
    const value = layer.value(property, time) ?? layer.keyed?.(property, time) ?? null;
    if (value === null) throw new EvalFail('cycle', property);
    return value;
  };
  const sx = read('scaleX');
  const sy = read('scaleY');
  const angle = (read('rotate') * Math.PI) / 180;
  const cx = layer.width / 2;
  const cy = layer.height / 2;
  const ox = (layer.x ?? 0) + read('x');
  const oy = (layer.y ?? 0) + read('y');
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return {
    toComp([px, py]: [number, number]): number[] {
      const dx = (px - cx) * sx;
      const dy = (py - cy) * sy;
      return [ox + cx + dx * cos - dy * sin, oy + cy + dx * sin + dy * cos];
    },
    fromComp([qx, qy]: [number, number]): number[] {
      const rx = qx - ox - cx;
      const ry = qy - oy - cy;
      const dx = rx * cos + ry * sin;
      const dy = -rx * sin + ry * cos;
      return [cx + (sx !== 0 ? dx / sx : 0), cy + (sy !== 0 ? dy / sy : 0)];
    },
  };
}

/**
 * 表达式里的一个对象：名字、层序、大小，transform 下的 position（[x, y]）、xPosition、yPosition、scale（[宽, 高] 的倍数）、
 * rotation、opacity（0–1），也能直接写在对象上（thisLayer.rotation）；size（宽高加多少）、cornerRadius（圆角加多少）、
 * strokeWidth（描边粗细加多少）；toComp、fromComp、sourceRectAtTime（见文件开头）
 */
function layerObject(layer: ExpressionLayer): Obj {
  const position = prop(layer, 'position', ['x', 'y']);
  const scale = prop(layer, 'scale', ['scaleX', 'scaleY']);
  const rotation = prop(layer, 'rotation', ['rotate']);
  const opacity = prop(layer, 'opacity', ['opacity']);
  const transform = obj({
    position,
    xPosition: prop(layer, 'xPosition', ['x']),
    yPosition: prop(layer, 'yPosition', ['y']),
    scale,
    rotation,
    opacity,
  });
  return obj({
    name: layer.name,
    index: layer.index,
    width: layer.width,
    height: layer.height,
    transform,
    position,
    scale,
    rotation,
    opacity,
    size: prop(layer, 'size', ['width', 'height']),
    cornerRadius: prop(layer, 'cornerRadius', ['cornerRadius']),
    strokeWidth: prop(layer, 'strokeWidth', ['strokeWidth']),
    toComp: fn('toComp', (args, run) =>
      layerPose(layer, args[1] === undefined ? run.env.time : num(args[1], 'toComp')).toComp(point2(args[0], 'toComp')),
    ),
    fromComp: fn('fromComp', (args, run) =>
      layerPose(layer, args[1] === undefined ? run.env.time : num(args[1], 'fromComp')).fromComp(
        point2(args[0], 'fromComp'),
      ),
    ),
    sourceRectAtTime: fn('sourceRectAtTime', (args, run) => {
      const time = args[0] === undefined ? run.env.time : num(args[0], 'sourceRectAtTime');
      const grow = (property: LayerProperty): number => {
        const value = layer.value(property, time);
        if (value === null) throw new EvalFail('cycle', 'sourceRectAtTime');
        return value;
      };
      return obj({
        left: 0,
        top: 0,
        width: Math.max(0, layer.width + grow('width')),
        height: Math.max(0, layer.height + grow('height')),
      });
    }),
  });
}

function binary(op: string, a: Value, b: Value): Value {
  if (op === '+' && (typeof a === 'string' || typeof b === 'string')) {
    if (isFn(a) || isFn(b) || isObj(a) || isObj(b) || isProp(a) || isProp(b)) throw new EvalFail('badArgument', op);
    return String(a) + String(b);
  }
  if (isVec(a) || isVec(b)) {
    if (op === '===' || op === '==' || op === '!==' || op === '!=') {
      const same = isVec(a) && isVec(b) && a.length === b.length && a.every((v, i) => v === b[i]);
      return op.startsWith('=') ? same : !same;
    }
    const x = numOrVec(a, op);
    const y = numOrVec(b, op);
    switch (op) {
      case '+':
        return zip(x, y, (p, q) => p + q);
      case '-':
        return zip(x, y, (p, q) => p - q);
      case '*':
        return zip(x, y, (p, q) => p * q);
      case '/':
        return zip(x, y, (p, q) => p / q);
      case '%':
        return zip(x, y, (p, q) => p % q);
    }
    throw new EvalFail('badArgument', op);
  }
  if (op === '===' || op === '==') return a === b;
  if (op === '!==' || op === '!=') return a !== b;
  if (typeof a === 'string' && typeof b === 'string') {
    if (op === '<') return a < b;
    if (op === '<=') return a <= b;
    if (op === '>') return a > b;
    if (op === '>=') return a >= b;
  }
  const x = num(a, op);
  const y = num(b, op);
  switch (op) {
    case '+':
      return x + y;
    case '-':
      return x - y;
    case '*':
      return x * y;
    case '/':
      return x / y;
    case '%':
      return x % y;
    case '**':
      return x ** y;
    case '<':
      return x < y;
    case '<=':
      return x <= y;
    case '>':
      return x > y;
    case '>=':
      return x >= y;
  }
  throw new EvalFail('syntax', op);
}

/** 执行一句；返回 true 表示遇到了 return，后面的不执行 */
function exec(run: Run, s: Stmt, out: { value: Value | undefined }): boolean {
  run.step();
  switch (s.kind) {
    case 'expr':
      out.value = run.expr(s.expr);
      return false;
    case 'assign': {
      let value = run.expr(s.value);
      if (s.op !== '=') value = binary(s.op[0]!, run.plain(run.lookup(s.name, 0)), run.plain(value));
      run.locals.set(s.name, value);
      out.value = value;
      return false;
    }
    case 'if':
      if (truthy(run.expr(s.test))) return exec(run, s.yes, out);
      return s.no ? exec(run, s.no, out) : false;
    case 'block':
      for (const inner of s.body) if (exec(run, inner, out)) return true;
      return false;
    case 'return':
      out.value = s.value ? run.expr(s.value) : undefined;
      return true;
  }
}

// ───────────── 内置函数 ─────────────

function fn(name: string, body: (args: Value[], run: Run) => Value): Fn {
  return { name, fn: body };
}

/** After Effects 的插值：linear(t, tMin, tMax, v1, v2) 或 linear(t, v1, v2)（t 在 0–1），超出两头夹住；v1、v2 可以是数组 */
function interpolate(name: string, curve: (u: number) => number): Fn {
  return fn(name, (args) => {
    const n = (i: number) => num(args[i], name);
    let u: number;
    let v1: ExpressionValue;
    let v2: ExpressionValue;
    if (args.length >= 5) {
      const [t, t0, t1] = [n(0), n(1), n(2)];
      u = t1 === t0 ? (t >= t1 ? 1 : 0) : (t - t0) / (t1 - t0);
      v1 = numOrVec(args[3], name);
      v2 = numOrVec(args[4], name);
    } else if (args.length === 3) {
      u = n(0);
      v1 = numOrVec(args[1], name);
      v2 = numOrVec(args[2], name);
    } else throw new EvalFail('badArgument', name);
    const k = curve(Math.min(1, Math.max(0, u)));
    return zip(v1, v2, (a, b) => a + (b - a) * k);
  });
}

/** 关键帧循环：loopOut 在最后一帧之后、loopIn 在第一帧之前，把关键帧的那一段重复（cycle、pingpong、offset、continue） */
function loop(name: 'loopOut' | 'loopIn'): Fn {
  return fn(name, (args, run) => {
    const env = run.env;
    const type = args[0] === undefined ? 'cycle' : String(args[0]);
    const count = args[1] === undefined ? 0 : Math.max(0, Math.floor(num(args[1], name)));
    const keys = env.keys;
    if (!['cycle', 'pingpong', 'offset', 'continue'].includes(type)) throw new EvalFail('badArgument', name);
    if (keys.length < 2) return env.value;
    const t = env.time;
    const out = name === 'loopOut';
    const first = keys[0]!;
    const last = keys[keys.length - 1]!;
    // 循环的那一段：默认是全部关键帧，给了个数时是最后（loopIn 是最前）几段
    const n = count > 0 ? Math.min(count, keys.length - 1) : keys.length - 1;
    const start = out ? keys[keys.length - 1 - n]!.time : first.time;
    const end = out ? last.time : keys[n]!.time;
    if (out ? t <= end : t >= start) return env.value;
    const span = end - start;
    if (span <= 0) return env.value;
    const v = env.valueAtTime;
    if (type === 'continue') {
      const h = Math.min(span, 1 / EXPRESSION_FPS);
      const edge = out ? end : start;
      const slope = out
        ? zip(v(edge), v(edge - h), (a, b) => (a - b) / h)
        : zip(v(edge + h), v(edge), (a, b) => (a - b) / h);
      return zip(v(edge), slope, (a, s) => a + s * (t - edge));
    }
    const phase = out ? (t - start) / span : (end - t) / span;
    const cycles = Math.floor(phase);
    const f = phase - cycles;
    if (type === 'pingpong') {
      const forward = cycles % 2 === 0;
      return out ? v(forward ? start + f * span : end - f * span) : v(forward ? end - f * span : start + f * span);
    }
    const local = out ? start + f * span : end - f * span;
    if (type === 'offset') {
      const k = out ? cycles : -cycles;
      return zip(
        v(local),
        zip(v(end), v(start), (a, b) => a - b),
        (a, d) => a + k * d,
      );
    }
    return v(local);
  });
}

const MATH_NAMES = [
  'abs',
  'acos',
  'asin',
  'atan',
  'atan2',
  'ceil',
  'cos',
  'cosh',
  'exp',
  'floor',
  'hypot',
  'log',
  'log10',
  'log2',
  'max',
  'min',
  'pow',
  'round',
  'sign',
  'sin',
  'sinh',
  'sqrt',
  'tan',
  'tanh',
  'trunc',
  'cbrt',
] as const;

const MATH = obj({
  ...Object.fromEntries(
    MATH_NAMES.map((name) => {
      const f = Math[name] as (...xs: number[]) => number;
      return [name, fn(`Math.${name}`, (args) => f(...args.map((a) => num(a, `Math.${name}`))))];
    }),
  ),
  random: fn('Math.random', (_args, run) => run.random()),
  PI: Math.PI,
  E: Math.E,
  LN2: Math.LN2,
  LN10: Math.LN10,
  LOG2E: Math.LOG2E,
  LOG10E: Math.LOG10E,
  SQRT2: Math.SQRT2,
  SQRT1_2: Math.SQRT1_2,
});

const keyObject = (keys: ExpressionEnv['keys'], i: number): Obj => {
  const key = keys[i]!;
  return obj({ time: key.time, value: key.value, index: i + 1 });
};

const BUILTINS: ReadonlyMap<string, Value> = new Map<string, Value>([
  ['Math', MATH],
  [
    'lookAt',
    fn('lookAt', (args) => {
      const [fx, fy] = point2(args[0], 'lookAt');
      const [tx, ty] = point2(args[1], 'lookAt');
      return (Math.atan2(ty - fy, tx - fx) * 180) / Math.PI;
    }),
  ],
  [
    'wiggle',
    fn('wiggle', (args, run) => {
      const freq = num(args[0], 'wiggle');
      const amp = num(args[1], 'wiggle');
      const octaves = Math.min(10, Math.max(1, Math.floor(args[2] === undefined ? 1 : num(args[2], 'wiggle'))));
      const mult = args[3] === undefined ? 0.5 : num(args[3], 'wiggle');
      const t = args[4] === undefined ? run.env.time : num(args[4], 'wiggle');
      // 两个值的属性每一位各抖各的（第一位和一个数的属性一样）
      const shake = (dim: number): number => {
        let sum = 0;
        let a = amp;
        let f = freq;
        for (let k = 0; k < octaves; k++) {
          sum += a * valueNoise(t * f + k * 17.31, run.env.seed + k + dim * 1013);
          a *= mult;
          f *= 2;
        }
        return sum;
      };
      const value = run.env.value;
      return isVec(value) ? value.map((v, i) => v + shake(i)) : value + shake(0);
    }),
  ],
  ['loopOut', loop('loopOut')],
  ['loopIn', loop('loopIn')],
  ['linear', interpolate('linear', (u) => u)],
  ['ease', interpolate('ease', (u) => u * u * (3 - 2 * u))],
  ['easeIn', interpolate('easeIn', (u) => u * u * (2 - u))],
  ['easeOut', interpolate('easeOut', (u) => u * (1 + u - u * u))],
  [
    'clamp',
    fn('clamp', (args) => {
      const [v, lo, hi] = [numOrVec(args[0], 'clamp'), numOrVec(args[1], 'clamp'), numOrVec(args[2], 'clamp')];
      const low = zip(lo, hi, Math.min);
      const high = zip(lo, hi, Math.max);
      return zip(zip(v, low, Math.max), high, Math.min);
    }),
  ],
  [
    'random',
    fn('random', (args, run) => {
      if (args.length === 0) return run.random();
      // 给的是数组时每一位一个随机数
      if (args.length === 1) return mapValue(numOrVec(args[0], 'random'), (hi) => run.random() * hi);
      return zip(numOrVec(args[0], 'random'), numOrVec(args[1], 'random'), (lo, hi) => lo + run.random() * (hi - lo));
    }),
  ],
  [
    'gaussRandom',
    fn('gaussRandom', (args, run) => {
      // 钟形分布：大约九成落在 0–1（或者给的范围）里
      const gauss = (): number => {
        const u = Math.max(1e-12, run.random());
        return 0.5 + Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * run.random()) * 0.304;
      };
      if (args.length === 0) return gauss();
      if (args.length === 1) return mapValue(numOrVec(args[0], 'gaussRandom'), (hi) => gauss() * hi);
      return zip(
        numOrVec(args[0], 'gaussRandom'),
        numOrVec(args[1], 'gaussRandom'),
        (lo, hi) => lo + gauss() * (hi - lo),
      );
    }),
  ],
  [
    'seedRandom',
    fn('seedRandom', (args, run) => {
      run.randomSeed = Math.floor(num(args[0], 'seedRandom'));
      run.timeless = args[1] !== undefined && truthy(args[1]);
      run.calls = 0;
      return 0;
    }),
  ],
  ['noise', fn('noise', (args, run) => noise1(num(args[0], 'noise'), run.env.seed ^ 0x5bd1e995))],
  ['valueAtTime', fn('valueAtTime', (args, run) => run.env.valueAtTime(num(args[0], 'valueAtTime')))],
  [
    'key',
    fn('key', (args, run) => {
      const i = Math.floor(num(args[0], 'key')) - 1;
      if (i < 0 || i >= run.env.keys.length) throw new EvalFail('badArgument', 'key');
      return keyObject(run.env.keys, i);
    }),
  ],
  [
    'nearestKey',
    fn('nearestKey', (args, run) => {
      const keys = run.env.keys;
      if (keys.length === 0) throw new EvalFail('badArgument', 'nearestKey');
      const t = num(args[0], 'nearestKey');
      let best = 0;
      keys.forEach((k, i) => {
        if (Math.abs(k.time - t) < Math.abs(keys[best]!.time - t)) best = i;
      });
      return keyObject(keys, best);
    }),
  ],
  ['degreesToRadians', fn('degreesToRadians', (args) => (num(args[0], 'degreesToRadians') * Math.PI) / 180)],
  ['radiansToDegrees', fn('radiansToDegrees', (args) => (num(args[0], 'radiansToDegrees') * 180) / Math.PI)],
  ['framesToTime', fn('framesToTime', (args) => num(args[0], 'framesToTime') / EXPRESSION_FPS)],
  [
    'timeToFrames',
    fn('timeToFrames', (args, run) =>
      Math.round((args[0] === undefined ? run.env.time : num(args[0], 'timeToFrames')) * EXPRESSION_FPS),
    ),
  ],
  // 向量（数组）的运算，和 After Effects 的同名函数一样
  ['add', fn('add', (args) => zip(numOrVec(args[0], 'add'), numOrVec(args[1], 'add'), (a, b) => a + b))],
  ['sub', fn('sub', (args) => zip(numOrVec(args[0], 'sub'), numOrVec(args[1], 'sub'), (a, b) => a - b))],
  ['mul', fn('mul', (args) => zip(numOrVec(args[0], 'mul'), num(args[1], 'mul'), (a, b) => a * b))],
  ['div', fn('div', (args) => zip(numOrVec(args[0], 'div'), num(args[1], 'div'), (a, b) => a / b))],
  [
    'length',
    fn('length', (args) => {
      const a = numOrVec(args[0], 'length');
      return args.length > 1 ? vectorLength(zip(a, numOrVec(args[1], 'length'), (p, q) => p - q)) : vectorLength(a);
    }),
  ],
  [
    'normalize',
    fn('normalize', (args) => {
      const v = numOrVec(args[0], 'normalize');
      const n = vectorLength(v);
      return mapValue(v, (x) => (n > 0 ? x / n : 0));
    }),
  ],
  [
    'dot',
    fn('dot', (args) => {
      const product = zip(numOrVec(args[0], 'dot'), numOrVec(args[1], 'dot'), (a, b) => a * b);
      return isVec(product) ? product.reduce((s, v) => s + v, 0) : product;
    }),
  ],
]);

// ───────────── 对外 ─────────────

/** 解析好的表达式，可以反复算 */
export interface CompiledExpression {
  readonly source: string;
  readonly body: readonly Stmt[];
}

export type CompileResult = { ok: true; program: CompiledExpression } | { ok: false; error: ExpressionError };

const cache = new Map<string, CompileResult>();
const CACHE_LIMIT = 200;

/** 解析一段表达式（同样的原文只解析一次） */
export function compileExpression(source: string): CompileResult {
  const cached = cache.get(source);
  if (cached) return cached;
  let result: CompileResult;
  if (source.length > MAX_EXPRESSION_LENGTH) result = { ok: false, error: { code: 'tooLong', detail: '' } };
  else {
    try {
      const body = new Parser(tokenize(source)).program();
      result = { ok: true, program: { source, body } };
    } catch (error) {
      // 套得太深：当作太复杂（万一还是爆了栈也一样）
      if (error instanceof DepthFail || error instanceof RangeError) {
        result = { ok: false, error: { code: 'tooComplex', detail: '' } };
      } else if (error instanceof SyntaxFail)
        result = { ok: false, error: { code: 'syntax', detail: error.detail, at: error.at } };
      else throw error;
    }
  }
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  cache.set(source, result);
  return result;
}

export type EvaluateResult = { ok: true; value: ExpressionValue } | { ok: false; error: ExpressionError };

/**
 * 算一刻的值。一个数的属性：结果要是一个有限的数（true / false 当 1 / 0）；两个值的属性（env.value 是数组）：
 * 结果是同样长的数组（多出来的不要），或者一个数（每一位都是它）
 */
export function evaluateExpression(program: CompiledExpression, env: ExpressionEnv): EvaluateResult {
  const run = new Run(env);
  const out: { value: Value | undefined } = { value: undefined };
  let value: Value | undefined;
  try {
    for (const s of program.body) if (exec(run, s, out)) break;
    value = out.value === undefined ? undefined : run.plain(out.value);
  } catch (error) {
    if (error instanceof EvalFail)
      return { ok: false, error: { code: error.code, detail: error.detail, at: error.at } };
    if (error instanceof RangeError) return { ok: false, error: { code: 'tooComplex', detail: '' } };
    throw error;
  }
  const notNumber: EvaluateResult = { ok: false, error: { code: 'notNumber', detail: '' } };
  const scalar = typeof value === 'number' ? value : typeof value === 'boolean' ? (value ? 1 : 0) : null;
  if (isVec(env.value)) {
    const dims = env.value.length;
    const vector =
      scalar !== null ? Array.from({ length: dims }, () => scalar) : isVec(value) ? value.slice(0, dims) : null;
    if (!vector || vector.length < dims || !vector.every(Number.isFinite)) return notNumber;
    return { ok: true, value: vector };
  }
  if (scalar === null || !Number.isFinite(scalar)) return notNumber;
  return { ok: true, value: scalar };
}

/**
 * 解析并算一刻的值，出错时用关键帧的值（和 After Effects 一样：表达式有错时属性照关键帧走）。
 * 只要值、不关心错误时用它
 */
export function expressionValue(source: string, env: ExpressionEnv): ExpressionValue {
  const compiled = compileExpression(source);
  if (!compiled.ok) return env.value;
  const result = evaluateExpression(compiled.program, env);
  return result.ok ? result.value : env.value;
}
