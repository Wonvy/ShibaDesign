import {
  createId,
  type Color,
  type GradientFill,
  type NodePatch,
  type PageNode,
  type SceneNode,
  type TextAlign,
  type TextNode,
  type TextStyle,
} from './model';
import type { Effect } from './effects';
import type { LayoutGrid } from './layout-grid';
import { paragraphStyles, setParagraphStyle, type ParagraphOverride } from './paragraphs';
import type { DocStore, Patch, Transaction } from './store';
import { normalizeSpans, setBaseStyle } from './text-spans';
import { modeLookup, styleColorIn } from './variables';

/**
 * 颜色样式和文字样式：起了名字、可以反复用的颜色和文字格式。
 *
 * 样式记在文档根页面上（`PageNode.colorStyles`、`textStyles`）。对象链接样式时只记样式的 id
 * （`SolidFill.colorStyle`、`Stroke.colorStyle`、`TextNode.textStyle`），同时照常存着样式当前的值，
 * 所以渲染、导出、打开 PDF 这些地方完全不用认识样式。
 *
 * 一致性由整理器 `syncStyles` 维护（每次事务结束前执行，见 store.ts）：
 * - 改了样式：所有链接它的对象跟着改成新的值；删了样式：链接断开，值留着。
 * - 对象上链接着样式、值却和样式对不上，说明用户手动改过：断开链接。所以界面改颜色时不用专门去掉链接。
 */

/**
 * 颜色样式的用途。幻灯片版式按用途取样式（见 layouts.ts）：模板定好"背景""文字""强调色"，
 * 新建的幻灯片就用模板的配色，并且链接到这些样式
 */
export const COLOR_ROLES = ['background', 'text', 'accent', 'muted'] as const;
export type ColorRole = (typeof COLOR_ROLES)[number];

/** 文字样式的用途，同上 */
export const TEXT_ROLES = ['title', 'subtitle', 'body', 'caption'] as const;
export type TextRole = (typeof TEXT_ROLES)[number];

export interface ColorStyleDef {
  id: string;
  name: string;
  color: Color;
  /** 从组件库导入的：库的名字（见 BaseNode.library） */
  library?: string;
  /** 用途。省略表示没有特别的用途 */
  role?: ColorRole;
  /**
   * 颜色变量：文档有模式（亮色、暗色）时每个模式的颜色（模式 id → 颜色），color 是当前模式的那个。
   * 见 variables.ts。没有模式时省略
   */
  values?: Readonly<Record<string, Color>>;
  /**
   * 颜色别名：在某个模式下这个颜色就是另一个颜色样式的颜色（模式 id → 样式 id；文档没有模式时键是空字符串）。
   * 被引用的改了跟着改，color、values 里存的是引用出来的颜色；在这个模式下直接改颜色就断开引用。见 variables.ts。省略表示没有
   */
  aliases?: Readonly<Record<string, string>>;
}

export interface TextStyleDef {
  id: string;
  name: string;
  /** 字体、字号、字重、行高、字距、斜体、下划线、删除线。颜色不在里面，和常见的设计软件一样 */
  style: TextStyle;
  /** 段落参数：对齐、段前距、段后距。省略（或者省略其中一项）表示样式不管这一项，套用时不动它 */
  paragraph?: TextStyleParagraph;
  /** 从组件库导入的：库的名字 */
  library?: string;
  /** 用途。省略表示没有特别的用途 */
  role?: TextRole;
}

export interface TextStyleParagraph {
  align?: TextAlign;
  spaceBefore?: number;
  spaceAfter?: number;
}

/** 渐变样式：一套渐变（种类、色标、方向），像颜色样式一样起名字反复用。填充链接时记在 `GradientFill.gradientStyle` */
export interface GradientStyleDef {
  id: string;
  name: string;
  /** 不带 gradientStyle 的渐变 */
  gradient: GradientFill;
  /** 从组件库导入的：库的名字 */
  library?: string;
}

/**
 * 效果样式：一套阴影、模糊（做卡片、按钮时常用），像颜色样式一样起名字反复用。对象链接时记在 `effectStyle`，
 * 同时照常存着样式当前的效果。效果里不带颜色样式的链接（存成样式时去掉），免得两种样式互相牵扯
 */
export interface EffectStyleDef {
  id: string;
  name: string;
  effects: readonly Effect[];
  /** 从组件库导入的：库的名字 */
  library?: string;
}

/**
 * 网格样式：一套版面网格（比如"12 列桌面""4 列手机"），在几个画板、画框上共用。画板、画框链接时记在 `gridStyle`，
 * 同时照常存着样式当前的网格（layoutGrids），所以不认识样式的旧版本照样画得出来
 */
export interface GridStyleDef {
  id: string;
  name: string;
  grids: readonly LayoutGrid[];
  /** 从组件库导入的：库的名字 */
  library?: string;
}

/** 每种样式最多几个 */
export const MAX_STYLES = 1000;
/** 样式名最长几个字 */
export const MAX_STYLE_NAME = 200;

function rootPage(store: DocStore): PageNode | null {
  const root = store.root;
  return root.type === 'page' ? root : null;
}

export function colorStyles(store: DocStore): readonly ColorStyleDef[] {
  return rootPage(store)?.colorStyles ?? [];
}

export function textStyles(store: DocStore): readonly TextStyleDef[] {
  return rootPage(store)?.textStyles ?? [];
}

export function effectStyles(store: DocStore): readonly EffectStyleDef[] {
  return rootPage(store)?.effectStyles ?? [];
}

export function gradientStyles(store: DocStore): readonly GradientStyleDef[] {
  return rootPage(store)?.gradientStyles ?? [];
}

export function gridStyles(store: DocStore): readonly GridStyleDef[] {
  return rootPage(store)?.gridStyles ?? [];
}

export function findGridStyle(store: DocStore, id: string | undefined): GridStyleDef | null {
  return id === undefined ? null : (gridStyles(store).find((s) => s.id === id) ?? null);
}

/** 两套网格是否一样 */
export function sameGrids(a: readonly LayoutGrid[] | undefined, b: readonly LayoutGrid[] | undefined): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

/** 节点上的网格（只有画板、画框有） */
function gridsOf(node: SceneNode): readonly LayoutGrid[] | undefined {
  return node.type === 'artboard' || node.type === 'frame' ? node.layoutGrids : undefined;
}

function gridStyleOf(node: SceneNode): string | undefined {
  return node.type === 'artboard' || node.type === 'frame' ? node.gridStyle : undefined;
}

export function findGradientStyle(store: DocStore, id: string | undefined): GradientStyleDef | null {
  return id === undefined ? null : (gradientStyles(store).find((s) => s.id === id) ?? null);
}

/** 存成渐变样式时的渐变：去掉链接 */
export function plainGradient(fill: GradientFill): GradientFill {
  const { gradientStyle: _drop, ...rest } = fill;
  return rest;
}

/** 两个渐变是否一样（不管链接） */
export function sameGradient(a: GradientFill, b: GradientFill): boolean {
  return JSON.stringify(plainGradient(a)) === JSON.stringify(plainGradient(b));
}

/**
 * 从一段文本取文字样式的段落参数（新建、重新定义样式时）：左对齐、段距都是 0 的不记，
 * 所以普通的文本建出来的样式不管段落，套用时不会把别的文本的对齐改掉
 */
export function paragraphOfText(node: TextNode): TextStyleParagraph | undefined {
  const first = paragraphStyles(node)[0];
  const out: TextStyleParagraph = {};
  if (node.align !== 'left') out.align = node.align;
  if (first && first.spaceBefore > 0) out.spaceBefore = first.spaceBefore;
  if (first && first.spaceAfter > 0) out.spaceAfter = first.spaceAfter;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** 套上段落参数：对齐写在整个文本的默认值上，段距写到每一段 */
function paragraphPatch(node: TextNode, paragraph: TextStyleParagraph | undefined): NodePatch {
  if (!paragraph) return {};
  const patch: ParagraphOverride = {};
  if (paragraph.align !== undefined) patch.align = paragraph.align;
  if (paragraph.spaceBefore !== undefined) patch.spaceBefore = paragraph.spaceBefore;
  if (paragraph.spaceAfter !== undefined) patch.spaceAfter = paragraph.spaceAfter;
  if (Object.keys(patch).length === 0) return {};
  return setParagraphStyle(node, 0, node.text.length, patch);
}

export function findEffectStyle(store: DocStore, id: string | undefined): EffectStyleDef | null {
  return id === undefined ? null : (effectStyles(store).find((s) => s.id === id) ?? null);
}

/** 存成效果样式时的效果：去掉阴影颜色上的颜色样式链接 */
export function plainEffects(effects: readonly Effect[]): Effect[] {
  return effects.map((e) => {
    if (!('colorStyle' in e) || e.colorStyle === undefined) return e;
    const { colorStyle: _drop, ...rest } = e;
    return rest as Effect;
  });
}

/** 两套效果是否一样 */
export function sameEffects(a: readonly Effect[] | undefined, b: readonly Effect[] | undefined): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

export function findColorStyle(store: DocStore, id: string | undefined): ColorStyleDef | null {
  return id === undefined ? null : (colorStyles(store).find((s) => s.id === id) ?? null);
}

export function findTextStyle(store: DocStore, id: string | undefined): TextStyleDef | null {
  return id === undefined ? null : (textStyles(store).find((s) => s.id === id) ?? null);
}

/** 某个用途的颜色样式（有几个时取第一个） */
export function colorStyleFor(styles: readonly ColorStyleDef[], role: ColorRole): ColorStyleDef | null {
  return styles.find((s) => s.role === role) ?? null;
}

/** 某个用途的文字样式（有几个时取第一个） */
export function textStyleFor(styles: readonly TextStyleDef[], role: TextRole): TextStyleDef | null {
  return styles.find((s) => s.role === role) ?? null;
}

export function newStyleId(): string {
  return createId();
}

export function sameColor(a: Color, b: Color): boolean {
  return a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a;
}

/** 两份文字样式是否相同。斜体、下划线、删除线省略等于 false */
export function sameTextStyle(a: TextStyle, b: TextStyle): boolean {
  return (
    a.fontFamily.latin === b.fontFamily.latin &&
    a.fontFamily.cjk === b.fontFamily.cjk &&
    a.fontSize === b.fontSize &&
    a.fontWeight === b.fontWeight &&
    a.lineHeight === b.lineHeight &&
    a.letterSpacing === b.letterSpacing &&
    !!a.italic === !!b.italic &&
    !!a.underline === !!b.underline &&
    !!a.strikethrough === !!b.strikethrough
  );
}

/** 整理成标准写法：斜体、下划线、删除线只在为 true 时出现 */
export function cleanTextStyle(style: TextStyle): TextStyle {
  const out: TextStyle = {
    fontFamily: { latin: style.fontFamily.latin, cjk: style.fontFamily.cjk },
    fontSize: style.fontSize,
    fontWeight: style.fontWeight,
    lineHeight: style.lineHeight,
    letterSpacing: style.letterSpacing,
  };
  if (style.italic) out.italic = true;
  if (style.underline) out.underline = true;
  if (style.strikethrough) out.strikethrough = true;
  return out;
}

/**
 * 给整个文本套用文字样式：整段的默认样式换成样式里的值，单独设过这几项的字也一起换掉
 * （和设计软件里给整个文本套样式一样），颜色不动。
 */
export function applyTextStyle(node: TextNode, def: TextStyleDef): NodePatch {
  const { style } = def;
  const base = setBaseStyle(node, {
    fontFamily: style.fontFamily,
    fontSize: style.fontSize,
    fontWeight: style.fontWeight,
    letterSpacing: style.letterSpacing,
    italic: !!style.italic,
    underline: !!style.underline,
    strikethrough: !!style.strikethrough,
  });
  const next = { ...base, style: cleanTextStyle(style), textStyle: def.id };
  return { ...next, ...paragraphPatch({ ...node, ...next } as TextNode, def.paragraph) };
}

/**
 * 样式改了之后更新链接它的文本：只换整段的默认样式，单独设过样式的字（比如加粗的一个词）保留，
 * 和新的默认样式一样的项从区间里去掉
 */
function restyleText(node: TextNode, style: TextStyle, paragraph?: TextStyleParagraph): NodePatch {
  const next = cleanTextStyle(style);
  const patch: NodePatch = { style: next, spans: normalizeSpans({ ...node, style: next }) };
  return { ...patch, ...paragraphPatch({ ...node, ...patch } as TextNode, paragraph) };
}

/** 文字样式的值：字的样式和段落参数 */
interface TextStyleValue {
  style: TextStyle;
  paragraph?: TextStyleParagraph;
}

/** 填充、描边链接的颜色样式 */
function fillStyleOf(node: SceneNode): string | undefined {
  if (!('fill' in node) || !node.fill || node.fill.type !== 'solid') return undefined;
  return node.fill.colorStyle;
}

function strokeStyleOf(node: SceneNode): string | undefined {
  return 'stroke' in node && node.stroke ? node.stroke.colorStyle : undefined;
}

/** 有没有链接任何样式（填充、描边、阴影颜色、文字样式、效果样式、渐变样式、一部分字的颜色） */
export function hasStyleLinks(node: SceneNode): boolean {
  return (
    node.effectStyle !== undefined ||
    gridStyleOf(node) !== undefined ||
    fillStyleOf(node) !== undefined ||
    ('fill' in node && node.fill?.type === 'gradient' && node.fill.gradientStyle !== undefined) ||
    (node.type === 'text' && !!node.spans?.some((span) => span.style.colorStyle !== undefined)) ||
    strokeStyleOf(node) !== undefined ||
    (node.effects ?? []).some((e) => 'colorStyle' in e && e.colorStyle !== undefined) ||
    (node.type === 'text' && node.textStyle !== undefined)
  );
}

type Lookup<T> = (id: string) => T | null | undefined;

/**
 * 按样式的当前值改一个节点：链接的样式改了值的跟着改；样式没了的（或者节点上的值被用户改过的）断开链接。
 * @param colors 颜色样式的查询：返回 null 表示这个样式不存在，undefined 表示不用管
 * @param keepEdited true 时值对不上样式就断开链接（用户改过）；false 时一律改成样式的值
 */
function relink(
  node: SceneNode,
  colors: Lookup<Color>,
  texts: Lookup<TextStyleValue>,
  keepEdited: boolean,
  effectSets: Lookup<readonly Effect[]> = () => undefined,
  gradients: Lookup<GradientFill> = () => undefined,
  gridSets: Lookup<readonly LayoutGrid[]> = () => undefined,
): NodePatch | null {
  const patch: Record<string, unknown> = {};
  // 网格样式：和效果样式一样，整套网格跟着样式；手动改过或者样式没了就断开
  const gridStyle = gridStyleOf(node);
  if (gridStyle !== undefined) {
    const grids = gridSets(gridStyle);
    if (grids === null || (keepEdited && grids && !sameGrids(grids, gridsOf(node)))) {
      patch.gridStyle = undefined;
    } else if (grids && !sameGrids(grids, gridsOf(node))) {
      patch.layoutGrids = grids.length > 0 ? grids : undefined;
    }
  }
  // 渐变样式：和颜色样式一样，整个渐变跟着样式
  if ('fill' in node && node.fill?.type === 'gradient' && node.fill.gradientStyle !== undefined) {
    const gradient = gradients(node.fill.gradientStyle);
    if (gradient === null || (keepEdited && gradient && !sameGradient(gradient, node.fill))) {
      patch.fill = plainGradient(node.fill);
    } else if (gradient && !sameGradient(gradient, node.fill)) {
      patch.fill = { ...plainGradient(gradient), gradientStyle: node.fill.gradientStyle };
    }
  }
  // 一部分字自己的颜色链接的样式
  if (node.type === 'text' && node.spans?.some((span) => span.style.colorStyle !== undefined)) {
    let changed = false;
    const spans = node.spans.map((span) => {
      const id = span.style.colorStyle;
      if (id === undefined) return span;
      const color = colors(id);
      const own = span.style.color;
      if (color === null || (keepEdited && color && (!own || !sameColor(color, own)))) {
        changed = true;
        const { colorStyle: _drop, ...rest } = span.style;
        return { ...span, style: rest };
      }
      if (color && (!own || !sameColor(color, own))) {
        changed = true;
        return { ...span, style: { ...span.style, color } };
      }
      return span;
    });
    if (changed) patch.spans = normalizeSpans({ ...node, spans });
  }
  // 效果样式：整套效果跟着样式；手动改过（和样式对不上）或者样式没了就断开
  if (node.effectStyle !== undefined) {
    const effects = effectSets(node.effectStyle);
    if (effects === null || (keepEdited && effects && !sameEffects(effects, node.effects))) {
      patch.effectStyle = undefined;
    } else if (effects && !sameEffects(effects, node.effects)) {
      patch.effects = effects.length > 0 ? effects : undefined;
    }
  }
  const fillStyle = fillStyleOf(node);
  if (fillStyle !== undefined && 'fill' in node && node.fill?.type === 'solid') {
    const color = colors(fillStyle);
    if (color === null || (keepEdited && color && !sameColor(color, node.fill.color))) {
      const { colorStyle: _drop, ...rest } = node.fill;
      patch.fill = rest;
    } else if (color && !sameColor(color, node.fill.color)) {
      patch.fill = { ...node.fill, color };
    }
  }
  const strokeStyle = strokeStyleOf(node);
  if (strokeStyle !== undefined && 'stroke' in node && node.stroke) {
    const color = colors(strokeStyle);
    if (color === null || (keepEdited && color && !sameColor(color, node.stroke.color))) {
      const { colorStyle: _drop, ...rest } = node.stroke;
      patch.stroke = rest;
    } else if (color && !sameColor(color, node.stroke.color)) {
      patch.stroke = { ...node.stroke, color };
    }
  }
  // 阴影的颜色：和填充、描边一样
  if (node.effects?.some((e) => 'colorStyle' in e && e.colorStyle !== undefined)) {
    let changed = false;
    const effects = node.effects.map((e) => {
      if (!('colorStyle' in e) || e.colorStyle === undefined) return e;
      const color = colors(e.colorStyle);
      if (color === null || (keepEdited && color && !sameColor(color, e.color))) {
        changed = true;
        const { colorStyle: _drop, ...rest } = e;
        return rest;
      }
      if (color && !sameColor(color, e.color)) {
        changed = true;
        return { ...e, color };
      }
      return e;
    });
    if (changed) patch.effects = effects;
  }
  if (node.type === 'text' && node.textStyle !== undefined) {
    const value = texts(node.textStyle);
    // 用户改了字的样式就断开；只改了段落（对齐、段距）不断开，和常见的设计软件一样
    if (value === null || (keepEdited && value && !sameTextStyle(value.style, node.style))) {
      patch.textStyle = undefined;
    } else if (value && !keepEdited) {
      Object.assign(patch, restyleText(node, value.style, value.paragraph));
    }
  }
  return Object.keys(patch).length > 0 ? (patch as NodePatch) : null;
}

/**
 * 按给的颜色改链接颜色样式的地方（填充、描边、阴影、一部分字的颜色），别的样式不管：画板单独用某个模式时，
 * 里面的对象按那个模式取颜色（见 variables.ts）。lookup 返回 undefined 的样式不改。不用改时返回 null
 */
export function colorStylePatch(node: SceneNode, lookup: (styleId: string) => Color | undefined): NodePatch | null {
  return relink(node, lookup, () => undefined, false);
}

/** 把 patch 写进节点；值为 undefined 的字段直接去掉，不留一个空键 */
function write(tx: Transaction, node: SceneNode, patch: NodePatch): void {
  const next = { ...node, ...patch } as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) if (value === undefined) delete next[key];
  tx.replace(next as unknown as SceneNode);
}

/** 两组按模式记的颜色一样吗 */
function sameModeColors(
  a: Readonly<Record<string, Color>> | undefined,
  b: Readonly<Record<string, Color>> | undefined,
): boolean {
  if (a === b) return true;
  const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  for (const key of keys) {
    const x = a?.[key];
    const y = b?.[key];
    if (!x || !y || !sameColor(x, y)) return false;
  }
  return true;
}

/** 两份样式列表之间，哪些样式的值变了（null 表示删掉了） */
function changedStyles<T extends { id: string }>(
  before: readonly T[] | undefined,
  after: readonly T[] | undefined,
  same: (a: T, b: T) => boolean,
): Map<string, T | null> {
  const out = new Map<string, T | null>();
  if (before === after) return out;
  const next = new Map((after ?? []).map((s) => [s.id, s]));
  for (const old of before ?? []) {
    const now = next.get(old.id);
    if (!now) out.set(old.id, null);
    else if (!same(old, now)) out.set(old.id, now);
  }
  return out;
}

/** 整理器：见文件开头的说明 */
export function syncStyles(tx: Transaction, store: DocStore, userPatches: readonly Patch[]): void {
  const rootId = store.root.id;
  const rootPatch = tx.patches.get(rootId);
  const before = rootPatch?.before?.type === 'page' ? rootPatch.before : null;
  const after = rootPatch?.after?.type === 'page' ? rootPatch.after : null;

  // 改了、删了样式：所有链接它的对象跟着改
  if (before && after) {
    // 别的模式下的值变了也算：单独用别的模式的画板里的对象要跟着变
    const colorChanges = changedStyles(
      before.colorStyles,
      after.colorStyles,
      (a, b) => sameColor(a.color, b.color) && sameModeColors(a.values, b.values),
    );
    const textChanges = changedStyles(
      before.textStyles,
      after.textStyles,
      (a, b) => sameTextStyle(a.style, b.style) && JSON.stringify(a.paragraph) === JSON.stringify(b.paragraph),
    );
    const effectChanges = changedStyles(before.effectStyles, after.effectStyles, (a, b) =>
      sameEffects(a.effects, b.effects),
    );
    const gradientChanges = changedStyles(before.gradientStyles, after.gradientStyles, (a, b) =>
      sameGradient(a.gradient, b.gradient),
    );
    const gridChanges = changedStyles(before.gridStyles, after.gridStyles, (a, b) => sameGrids(a.grids, b.grids));
    if (
      colorChanges.size > 0 ||
      textChanges.size > 0 ||
      effectChanges.size > 0 ||
      gradientChanges.size > 0 ||
      gridChanges.size > 0
    ) {
      const modeOf = modeLookup(tx, after);
      /** 这个对象所在的模式下颜色样式的颜色（画板单独设了模式时是那个模式的） */
      const colorsFor =
        (node: SceneNode): Lookup<Color> =>
        (id) => {
          const change = colorChanges.get(id);
          return change === undefined ? undefined : change ? styleColorIn(change, modeOf(node)) : null;
        };
      const texts: Lookup<TextStyleValue> = (id) => {
        const change = textChanges.get(id);
        return change === undefined ? undefined : change && { style: change.style, paragraph: change.paragraph };
      };
      const effectSets: Lookup<readonly Effect[]> = (id) => {
        const change = effectChanges.get(id);
        return change === undefined ? undefined : (change?.effects ?? null);
      };
      const gradients: Lookup<GradientFill> = (id) => {
        const change = gradientChanges.get(id);
        return change === undefined ? undefined : (change?.gradient ?? null);
      };
      const gridSets: Lookup<readonly LayoutGrid[]> = (id) => {
        const change = gridChanges.get(id);
        return change === undefined ? undefined : (change?.grids ?? null);
      };
      for (const node of [...store.all()]) {
        if (!hasStyleLinks(node)) continue;
        const patch = relink(node, colorsFor(node), texts, false, effectSets, gradients, gridSets);
        if (patch) write(tx, node, patch);
      }
    }
  }

  // 用户改过的节点：值和链接的样式对不上（手动改了颜色、字号），或者样式不存在，断开链接
  let colorMap: Map<string, ColorStyleDef> | null = null;
  let modeOf: ((node: SceneNode) => string | null) | null = null;
  let textMap: Map<string, TextStyle> | null = null;
  let effectMap: Map<string, readonly Effect[]> | null = null;
  let gradientMap: Map<string, GradientFill> | null = null;
  let gridMap: Map<string, readonly LayoutGrid[]> | null = null;
  for (const patch of userPatches) {
    if (!patch.after) continue;
    const node = tx.get(patch.id);
    if (!node || !hasStyleLinks(node)) continue;
    const page = tx.get(rootId);
    colorMap ??= new Map(((page?.type === 'page' && page.colorStyles) || []).map((s) => [s.id, s]));
    modeOf ??= modeLookup(tx, page);
    const mode = modeOf(node);
    textMap ??= new Map(((page?.type === 'page' && page.textStyles) || []).map((s) => [s.id, s.style]));
    gradientMap ??= new Map(((page?.type === 'page' && page.gradientStyles) || []).map((s) => [s.id, s.gradient]));
    effectMap ??= new Map(((page?.type === 'page' && page.effectStyles) || []).map((s) => [s.id, s.effects]));
    gridMap ??= new Map(((page?.type === 'page' && page.gridStyles) || []).map((s) => [s.id, s.grids]));
    const colors = colorMap;
    const texts = textMap;
    const effectSets = effectMap;
    const gradientSets = gradientMap;
    const grids = gridMap;
    const fix = relink(
      node,
      (id) => {
        const style = colors.get(id);
        return style ? styleColorIn(style, mode) : null;
      },
      (id) => {
        const style = texts.get(id);
        return style ? { style } : null;
      },
      true,
      (id) => effectSets.get(id) ?? null,
      (id) => gradientSets.get(id) ?? null,
      (id) => grids.get(id) ?? null,
    );
    if (fix) write(tx, node, fix);
  }
}
