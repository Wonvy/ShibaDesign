import { fontCategory, fontWeight, type FontCategory } from './fonts';
import { CLOSE, CUBIC, LINE, MOVE, QUAD, type PdfGlyph, type PdfItem, type PdfPage, type PdfTextItem } from './ir';

/**
 * 原文件没写是什么字的字形，拿参考字体比对形状猜出来。
 *
 * PDF 里的字是"字体里的第几个字形"，是什么字靠字体自带的 ToUnicode 说明。有的文件漏了几个字（Illustrator 存的思源宋体，
 * "2026 年 7 月 2 日"里的数字查不到），解析库就把字符码直接当成字，转出来是控制字符或者私用区的字（见 interpret.ts 的
 * unknownText）。改字之前按原字形画，看不出来；一改字这几个字就丢了，变成方块。
 *
 * 做法：把字形的轮廓画到一个小方格里（按外框等比缩放、居中），和参考字体里每个候选字画出来的比，重合的格子越多越像；
 * 再看字的高矮、在基线上的位置（不然 o 和 0、逗号和撇号分不开）。最像的那个够像、又比第二像的明显强，才算猜出来，
 * 不然照旧不知道（宁可不猜，不要猜错）。只猜数字、拉丁字母和几个常见的标点，汉字太多、太像，比不过来。
 * 参考字体由宿主给（io 不带字体文件），同一类（无衬线、衬线、等宽）可以给好几套，取最像的。
 */

/** 参考字体：候选字 → 轮廓（以字号为 1 个单位、y 向上，和 PdfGlyph.outline 一样）。一类可以给好几套 */
export type ReferenceGlyphs = (
  category: FontCategory,
  bold: boolean,
) => Promise<readonly ReadonlyMap<string, ArrayLike<number>>[]>;

/** 拿来比的候选字 */
export const GUESS_CANDIDATES = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz.,:;-()/%+';

/** 方格的边长：字形按外框等比缩放到这么大 */
const GRID = 32;
/**
 * 最像的要有多像才算（0～1），要比第二像的（另一个字）强多少才算。拿五对设计不同的字体互相猜（Tinos 对 Noto Serif SC、
 * Arimo 和 Inter 对 Noto Sans SC 这些，一共 360 个字）定的：认对 254 个、猜错 3 个（g→q、l→I、Q→O，换一套设计本来就像），
 * 其余不猜。门槛放低一档（0.07）认对 282 个，但猜错 6 个
 */
const MIN_SCORE = 0.5;
const MIN_MARGIN = 0.1;
/** 看上下文只在数字里挑时，挑中的数字最多比所有候选字里最像的差多少 */
const CONTEXT_SLACK = 0.1;
/** 比之前模糊几遍（每遍 3 × 3 的平均） */
const BLUR_PASSES = 2;
/** 每段曲线拆成几段直线 */
const CURVE_STEPS = 8;

interface Shape {
  /** 画出来再模糊过的灰度（见 blur），比对用 */
  field: Float32Array;
  /** field 的长度（自己和自己点乘的平方根） */
  norm: number;
  /** 外框，字号单位、y 向上 */
  y0: number;
  y1: number;
}

/** 曲线拆成折线，每个子路径一条（填充时首尾自动连上） */
function flatten(outline: ArrayLike<number>): number[][] {
  const polygons: number[][] = [];
  let current: number[] = [];
  let x = 0;
  let y = 0;
  const finish = (): void => {
    if (current.length >= 6) polygons.push(current);
    current = [];
  };
  for (let i = 0; i < outline.length;) {
    const op = outline[i++];
    if (op === MOVE) {
      finish();
      x = outline[i++]!;
      y = outline[i++]!;
      current.push(x, y);
    } else if (op === LINE) {
      x = outline[i++]!;
      y = outline[i++]!;
      current.push(x, y);
    } else if (op === CUBIC) {
      const [c1x, c1y, c2x, c2y, ex, ey] = [0, 1, 2, 3, 4, 5].map((k) => outline[i + k]!) as number[];
      i += 6;
      for (let s = 1; s <= CURVE_STEPS; s++) {
        const t = s / CURVE_STEPS;
        const u = 1 - t;
        current.push(
          u * u * u * x + 3 * u * u * t * c1x! + 3 * u * t * t * c2x! + t * t * t * ex!,
          u * u * u * y + 3 * u * u * t * c1y! + 3 * u * t * t * c2y! + t * t * t * ey!,
        );
      }
      x = ex!;
      y = ey!;
    } else if (op === QUAD) {
      const [cx, cy, ex, ey] = [0, 1, 2, 3].map((k) => outline[i + k]!) as number[];
      i += 4;
      for (let s = 1; s <= CURVE_STEPS; s++) {
        const t = s / CURVE_STEPS;
        const u = 1 - t;
        current.push(u * u * x + 2 * u * t * cx! + t * t * ex!, u * u * y + 2 * u * t * cy! + t * t * ey!);
      }
      x = ex!;
      y = ey!;
    } else if (op === CLOSE) {
      finish();
    } else {
      break;
    }
  }
  finish();
  return polygons;
}

/** 把轮廓画到方格里（非零环绕规则，看每个格子的中心）。空的、坏的轮廓返回 null */
export function shapeOf(outline: ArrayLike<number>): Shape | null {
  const polygons = flatten(outline);
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const polygon of polygons) {
    for (let i = 0; i < polygon.length; i += 2) {
      x0 = Math.min(x0, polygon[i]!);
      x1 = Math.max(x1, polygon[i]!);
      y0 = Math.min(y0, polygon[i + 1]!);
      y1 = Math.max(y1, polygon[i + 1]!);
    }
  }
  const side = Math.max(x1 - x0, y1 - y0);
  if (!Number.isFinite(side) || side < 1e-4 || side > 100) return null;
  const scale = (GRID - 2) / side;
  const left = (GRID - (x1 - x0) * scale) / 2;
  const top = (GRID - (y1 - y0) * scale) / 2;
  // 换到方格坐标：y 向下
  const edges: [number, number, number, number][] = [];
  for (const polygon of polygons) {
    const n = polygon.length / 2;
    for (let k = 0; k < n; k++) {
      const j = (k + 1) % n;
      edges.push([
        left + (polygon[k * 2]! - x0) * scale,
        top + (y1 - polygon[k * 2 + 1]!) * scale,
        left + (polygon[j * 2]! - x0) * scale,
        top + (y1 - polygon[j * 2 + 1]!) * scale,
      ]);
    }
  }
  const bits = new Uint8Array(GRID * GRID);
  const crossings: { x: number; dir: number }[] = [];
  for (let row = 0; row < GRID; row++) {
    const yc = row + 0.5;
    crossings.length = 0;
    for (const [ax, ay, bx, by] of edges) {
      if ((ay <= yc && yc < by) || (by <= yc && yc < ay)) {
        crossings.push({ x: ax + ((yc - ay) * (bx - ax)) / (by - ay), dir: by > ay ? 1 : -1 });
      }
    }
    crossings.sort((a, b) => a.x - b.x);
    let winding = 0;
    for (let k = 0; k + 1 < crossings.length; k++) {
      winding += crossings[k]!.dir;
      if (winding === 0) continue;
      const from = Math.max(0, Math.ceil(crossings[k]!.x - 0.5));
      const to = Math.min(GRID - 1, Math.floor(crossings[k + 1]!.x - 0.5));
      for (let col = from; col <= to; col++) bits[row * GRID + col] = 1;
    }
  }
  // 减去平均值再比（皮尔逊相关）：都是非负的一团，不减的话随便两个字都有六七成像
  const field = blur(bits);
  let mean = 0;
  for (const v of field) mean += v;
  mean /= field.length;
  let sum = 0;
  for (let i = 0; i < field.length; i++) {
    field[i]! -= mean;
    sum += field[i]! * field[i]!;
  }
  return sum > 0 ? { field, norm: Math.sqrt(sum), y0, y1 } : null;
}

/** 模糊几遍：两套字体的同一个字笔画粗细、位置总有点出入，直接比格子重合太苛刻（同一个"2"只重合一半多） */
function blur(bits: Uint8Array): Float32Array {
  let a = Float32Array.from(bits);
  let b = new Float32Array(a.length);
  for (let pass = 0; pass < BLUR_PASSES; pass++) {
    for (let row = 0; row < GRID; row++) {
      for (let col = 0; col < GRID; col++) {
        let sum = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const r = row + dy;
          if (r < 0 || r >= GRID) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const c = col + dx;
            if (c >= 0 && c < GRID) sum += a[r * GRID + c]!;
          }
        }
        b[row * GRID + col] = sum / 9;
      }
    }
    [a, b] = [b, a];
  }
  return a;
}

/** 两个字形有多像（0～1）：模糊过的样子的相关度，乘上高矮和上下位置差多少 */
export function similarity(a: Shape, b: Shape): number {
  let dot = 0;
  for (let i = 0; i < a.field.length; i++) dot += a.field[i]! * b.field[i]!;
  const ha = a.y1 - a.y0;
  const hb = b.y1 - b.y0;
  const height = Math.min(ha, hb) / Math.max(ha, hb);
  // 中心上下差四分之一个字就完全不像了：逗号和撇号、句点和间隔号形状一样，位置不一样
  const offset = Math.abs((a.y0 + a.y1) / 2 - (b.y0 + b.y1) / 2);
  const place = Math.max(0, 1 - offset * 4);
  return (dot / (a.norm * b.norm)) * Math.sqrt(height) * place;
}

/** 参考字形：一类字体里每个候选字的形状（几套参考字体各一份） */
type References = { char: string; shape: Shape }[];

/** 每个候选字和这个字形有多像（几套参考字体取最像的一套），从像到不像排好 */
export function rank(shape: Shape, references: References): [string, number][] {
  const scores = new Map<string, number>();
  for (const { char, shape: reference } of references) {
    const score = similarity(shape, reference);
    if (score > (scores.get(char) ?? -1)) scores.set(char, score);
  }
  return [...scores].sort((a, b) => b[1] - a[1]);
}

/**
 * 在排好的候选字里挑：最像的够像、又比第二像的明显强，才算猜出来。
 * only 用于看上下文（见 GlyphGuesser.recoverItem）：只在 only 里挑，最像的那个和所有候选字里最像的差不了多少
 *（1 和 l、0 和 O 换一套设计差不多像），又比 only 里第二像的明显强
 */
function pick(ranked: readonly [string, number][], only?: RegExp): string | null {
  const allowed = only ? ranked.filter(([char]) => only.test(char)) : ranked;
  const best = allowed[0];
  if (!best || best[1] < MIN_SCORE) return null;
  if (only && ranked[0]![1] - best[1] > CONTEXT_SLACK) return null;
  return best[1] - (allowed[1]?.[1] ?? 0) >= MIN_MARGIN ? best[0] : null;
}

/** 在参考字形里找最像的。不够像、或者有两个不同的字差不多像时返回 null */
export function bestMatch(shape: Shape, references: References): string | null {
  return pick(rank(shape, references));
}

/** text 里的这个字是替换字符、或者解析库拿字符码凑的（和 interpret.ts 的 unknownText 一样的范围） */
function unknownChar(code: number): boolean {
  return code === 0xfffd || code < 0x20 || (code >= 0x7f && code < 0xa0) || (code >= 0xe000 && code <= 0xf8ff);
}

/** 一次导入里共用：参考字形按类别读一次，同一个字形只猜一次 */
export class GlyphGuesser {
  private readonly references = new Map<string, Promise<References>>();
  /** 每个字形和候选字比出来的排名，同一个字形只比一次 */
  private readonly ranks = new WeakMap<ArrayLike<number>, [string, number][]>();
  /** 猜出来的字数（同一个字出现几次算几次） */
  recovered = 0;

  constructor(private readonly load: ReferenceGlyphs) {}

  /** 把这一页里不知道是什么字的字形猜一遍，猜出来的换掉 */
  async recover(page: PdfPage): Promise<void> {
    for (const item of textItems(page.items)) {
      if (item.glyphs.some((g) => g.unknown)) await this.recoverItem(item);
    }
  }

  private async recoverItem(item: PdfTextItem): Promise<void> {
    const unknown = item.glyphs.filter((g) => g.unknown);
    // 文字里对应的位置：字形和文字是按同样的先后记的，个数对不上（有的字没画出来）就不动这一行
    const positions: number[] = [];
    for (let i = 0; i < item.text.length; i++) if (unknownChar(item.text.charCodeAt(i))) positions.push(i);
    if (positions.length !== unknown.length) return;
    const category = fontCategory(item.font);
    const bold = item.font.bold || fontWeight(item.font) >= 600;
    const references = await this.referencesFor(category, bold);
    if (references.length === 0) return;
    const ranks = unknown.map((glyph) => this.rank(glyph, references));
    const guesses = ranks.map((ranked) => pick(ranked));
    // 看上下文：这一行里猜出来的都是数字、没有字母（日期、编号、金额常常这样漏），剩下没把握的只在数字里挑
    //（0 和 O、1 和 l 换一套设计差不多像，但在数字里还是明显最像）。拿 Noto Serif SC 粗体对 Tinos 比，没把握的数字从 6 个变成 1 个
    const digit = /^[0-9]$/;
    if (guesses.some((c) => c && digit.test(c)) && !guesses.some((c) => c && /^[A-Za-z]$/.test(c))) {
      guesses.forEach((c, k) => {
        if (c === null) guesses[k] = pick(ranks[k]!, digit);
      });
    }
    // 按 UTF-16 单元拆：positions 是单元的下标，不知道的字和猜出来的字都只占一个单元
    const chars = item.text.split('');
    unknown.forEach((glyph, k) => {
      const guess = guesses[k];
      if (!guess) return;
      chars[positions[k]!] = guess;
      this.apply(glyph, guess);
      this.recovered++;
    });
    item.text = chars.join('');
  }

  private rank(glyph: PdfGlyph, references: References): [string, number][] {
    let ranked = this.ranks.get(glyph.outline);
    if (!ranked) {
      const shape = shapeOf(glyph.outline);
      ranked = shape ? rank(shape, references) : [];
      this.ranks.set(glyph.outline, ranked);
    }
    return ranked;
  }

  /** 字形记下猜出来的字；内嵌字体的字符映射表补上它，改字以后这个字还是原来的字形 */
  private apply(glyph: PdfGlyph, char: string): void {
    glyph.text = char;
    delete glyph.unknown;
    const code = char.codePointAt(0)!;
    if (glyph.char && glyph.fontUnicode && !glyph.fontUnicode.has(code)) {
      glyph.fontUnicode.set(code, glyph.char.codePointAt(0)!);
    }
  }

  private referencesFor(category: FontCategory, bold: boolean): Promise<References> {
    const key = `${category}/${bold}`;
    let pending = this.references.get(key);
    if (!pending) {
      pending = this.load(category, bold)
        .then((sets) => {
          const out: References = [];
          for (const set of sets) {
            for (const [char, outline] of set) {
              const shape = shapeOf(outline);
              if (shape) out.push({ char, shape });
            }
          }
          return out;
        })
        .catch(() => []);
      this.references.set(key, pending);
    }
    return pending;
  }
}

function* textItems(items: readonly PdfItem[]): Generator<PdfTextItem> {
  for (const item of items) {
    if (item.kind === 'text') yield item;
    else if (item.kind === 'group') yield* textItems(item.items);
  }
}
