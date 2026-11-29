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
 *   framesToTime、timeToFrames，Math 下的常用函数和常数，thisComp（width、height、numLayers、frameDuration）、
 *   thisLayer（width、height、index）。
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
  'tooLong' | 'syntax' | 'unknownName' | 'notFunction' | 'unknownMember' | 'badArgument' | 'notNumber' | 'tooComplex';

export interface ExpressionError {
  code: ExpressionErrorCode;
  /** 出错的那个名字、记号或函数名 */
  detail: string;
  /** 在原文里的位置（字符序号），算的时候出的错没有 */
  at?: number;
}

/** 算一刻的值要知道的东西 */
export interface ExpressionEnv {
  /** 这条动画开始以后的秒数 */
  time: number;
  /** 这一刻关键帧的值（没有关键帧时是原来的样子） */
  value: number;
  /** 某个时刻（秒）关键帧的值 */
  valueAtTime: (time: number) => number;
  /** 这条轨道的关键帧，时刻是秒，按时刻排好 */
  keys: readonly { time: number; value: number }[];
  /** 这条动画一遍的秒数 */
  duration: number;
  /** 对象在这一页上的层序，最上面是 1 */
  index: number;
  /** 对象的外框大小（幻灯片坐标） */
  layer: { width: number; height: number };
  /** 这一页 */
  comp: { width: number; height: number; numLayers: number };
  /** 随机数、抖动的种子：每条动画的每个属性不一样，同一份文件每次算出来一样 */
  seed: number;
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
type Value = number | string | boolean | Fn | Obj;

class EvalFail extends Error {
  constructor(
    readonly code: ExpressionErrorCode,
    readonly detail: string,
    readonly at?: number,
  ) {
    super(code);
  }
}

const isFn = (v: Value): v is Fn => typeof v === 'object' && 'fn' in v;
const isObj = (v: Value): v is Obj => typeof v === 'object' && 'props' in v;

function num(v: Value | undefined, name: string): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  throw new EvalFail('badArgument', name);
}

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
      case 'speed': {
        const h = 1 / EXPRESSION_FPS;
        const v = (env.valueAtTime(env.time + h) - env.valueAtTime(env.time - h)) / (2 * h);
        return name === 'speed' ? Math.abs(v) : v;
      }
      case 'thisComp':
        return obj({
          width: env.comp.width,
          height: env.comp.height,
          numLayers: env.comp.numLayers,
          frameDuration: 1 / EXPRESSION_FPS,
        });
      case 'thisLayer':
        return obj({ width: env.layer.width, height: env.layer.height, index: env.index });
    }
    const builtin = BUILTINS.get(name);
    if (builtin !== undefined) return builtin;
    throw new EvalFail('unknownName', name, at);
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
      case 'member': {
        const target = this.expr(e.object);
        const value = isObj(target) ? target.props.get(e.name) : undefined;
        if (value === undefined) throw new EvalFail('unknownMember', e.name, e.at);
        return value;
      }
      case 'call': {
        const callee = this.expr(e.callee);
        if (!isFn(callee)) {
          const label = e.callee.kind === 'name' ? e.callee.name : e.callee.kind === 'member' ? e.callee.name : '';
          throw new EvalFail('notFunction', label, e.at);
        }
        return callee.fn(
          e.args.map((a) => this.expr(a)),
          this,
        );
      }
      case 'unary': {
        const v = this.expr(e.arg);
        if (e.op === '!') return !truthy(v);
        const n = num(v, e.op);
        return e.op === '-' ? -n : n;
      }
      case 'logical': {
        const left = this.expr(e.left);
        if (e.op === '&&') return truthy(left) ? this.expr(e.right) : left;
        return truthy(left) ? left : this.expr(e.right);
      }
      case 'cond':
        return truthy(this.expr(e.test)) ? this.expr(e.yes) : this.expr(e.no);
      case 'binary': {
        const a = this.expr(e.left);
        const b = this.expr(e.right);
        return binary(e.op, a, b);
      }
    }
  }
}

function binary(op: string, a: Value, b: Value): Value {
  if (op === '+' && (typeof a === 'string' || typeof b === 'string')) {
    if (isFn(a) || isFn(b) || isObj(a) || isObj(b)) throw new EvalFail('badArgument', op);
    return String(a) + String(b);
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
      if (s.op !== '=') value = binary(s.op[0]!, run.lookup(s.name, 0), value);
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

/** After Effects 的插值：linear(t, tMin, tMax, v1, v2) 或 linear(t, v1, v2)（t 在 0–1），超出两头夹住 */
function interpolate(name: string, curve: (u: number) => number): Fn {
  return fn(name, (args) => {
    const n = (i: number) => num(args[i], name);
    let u: number;
    let v1: number;
    let v2: number;
    if (args.length >= 5) {
      const [t, t0, t1] = [n(0), n(1), n(2)];
      u = t1 === t0 ? (t >= t1 ? 1 : 0) : (t - t0) / (t1 - t0);
      v1 = n(3);
      v2 = n(4);
    } else if (args.length === 3) {
      u = n(0);
      v1 = n(1);
      v2 = n(2);
    } else throw new EvalFail('badArgument', name);
    u = Math.min(1, Math.max(0, u));
    return v1 + (v2 - v1) * curve(u);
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
      const slope = out ? (v(edge) - v(edge - h)) / h : (v(edge + h) - v(edge)) / h;
      return v(edge) + slope * (t - edge);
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
      const delta = v(end) - v(start);
      return v(local) + (out ? cycles : -cycles) * delta;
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
    'wiggle',
    fn('wiggle', (args, run) => {
      const freq = num(args[0], 'wiggle');
      const amp = num(args[1], 'wiggle');
      const octaves = Math.min(10, Math.max(1, Math.floor(args[2] === undefined ? 1 : num(args[2], 'wiggle'))));
      const mult = args[3] === undefined ? 0.5 : num(args[3], 'wiggle');
      const t = args[4] === undefined ? run.env.time : num(args[4], 'wiggle');
      let sum = 0;
      let a = amp;
      let f = freq;
      for (let k = 0; k < octaves; k++) {
        sum += a * valueNoise(t * f + k * 17.31, run.env.seed + k);
        a *= mult;
        f *= 2;
      }
      return run.env.value + sum;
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
      const [v, lo, hi] = [num(args[0], 'clamp'), num(args[1], 'clamp'), num(args[2], 'clamp')];
      return Math.min(Math.max(v, Math.min(lo, hi)), Math.max(lo, hi));
    }),
  ],
  [
    'random',
    fn('random', (args, run) => {
      const r = run.random();
      if (args.length === 0) return r;
      if (args.length === 1) return r * num(args[0], 'random');
      const lo = num(args[0], 'random');
      return lo + r * (num(args[1], 'random') - lo);
    }),
  ],
  [
    'gaussRandom',
    fn('gaussRandom', (args, run) => {
      // 钟形分布：大约九成落在 0–1（或者给的范围）里
      const u = Math.max(1e-12, run.random());
      const g = 0.5 + Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * run.random()) * 0.304;
      if (args.length === 0) return g;
      if (args.length === 1) return g * num(args[0], 'gaussRandom');
      const lo = num(args[0], 'gaussRandom');
      return lo + g * (num(args[1], 'gaussRandom') - lo);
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

export type EvaluateResult = { ok: true; value: number } | { ok: false; error: ExpressionError };

/** 算一刻的值：最后的结果要是一个有限的数（true / false 当 1 / 0） */
export function evaluateExpression(program: CompiledExpression, env: ExpressionEnv): EvaluateResult {
  const run = new Run(env);
  const out: { value: Value | undefined } = { value: undefined };
  try {
    for (const s of program.body) if (exec(run, s, out)) break;
  } catch (error) {
    if (error instanceof EvalFail)
      return { ok: false, error: { code: error.code, detail: error.detail, at: error.at } };
    if (error instanceof RangeError) return { ok: false, error: { code: 'tooComplex', detail: '' } };
    throw error;
  }
  const value = out.value;
  const n = typeof value === 'number' ? value : typeof value === 'boolean' ? (value ? 1 : 0) : NaN;
  if (!Number.isFinite(n)) return { ok: false, error: { code: 'notNumber', detail: '' } };
  return { ok: true, value: n };
}

/**
 * 解析并算一刻的值，出错时用关键帧的值（和 After Effects 一样：表达式有错时属性照关键帧走）。
 * 只要值、不关心错误时用它
 */
export function expressionValue(source: string, env: ExpressionEnv): number {
  const compiled = compileExpression(source);
  if (!compiled.ok) return env.value;
  const result = evaluateExpression(compiled.program, env);
  return result.ok ? result.value : env.value;
}
