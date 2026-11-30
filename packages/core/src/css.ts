import { wraps } from './auto-layout';
import { blurSigma } from './effects';
import { toCssColor, toHex } from './color';
import { rectCornerRadii } from './corners';
import { gradientAverage, gradientCss, normalizeStops } from './gradient';
import { isMirrored, rotationOf } from './matrix';
import type { Color, Fill, PageNode, SceneNode } from './model';
import { strokeAlignOf } from './stroke';
import { styleColorIn, variableModes, type NumberTarget } from './variables';

/**
 * 把一个对象的外观写成 CSS（"检查"面板、复制为 CSS 用）。只是交付给开发的参考：
 * 大小、圆角、背景、边框、阴影、模糊、不透明度、混合模式、旋转，文字的字体和排版，自动布局写成 flex。
 * 描边：内侧描边正好是 CSS 的 border（画在盒子里面）；外侧描边写成 outline（画在盒子外面，现在的浏览器都跟着圆角走）；
 * 居中的描边也写成 border，宽高按设计里的写，差半个描边宽度，这里不换算
 */

export interface CssDeclaration {
  property: string;
  value: string;
}

/** 数字去掉多余的小数（最多两位） */
function px(value: number): string {
  const rounded = Math.round(value * 100) / 100 || 0;
  return `${rounded}px`;
}

function num(value: number): string {
  return String(Math.round(value * 100) / 100 || 0);
}

/** 不透明的颜色写成 #rrggbb，半透明的写成 rgba */
export function cssColor(color: Color): string {
  return color.a >= 1 ? toHex(color) : toCssColor(color);
}

function background(fill: Fill, w: number, h: number): string | null {
  if (fill.type === 'solid') return cssColor(fill.color);
  if (fill.type === 'gradient') return gradientCss(fill, w, h);
  return null;
}

export interface CssContext {
  /** 节点画出来的宽高（自动宽度的文字用排版出来的宽度） */
  width: number;
  height: number;
  /** 节点所在的画框是不是自动布局的（子对象的填满写成 flex） */
  parentLayout?: 'horizontal' | 'vertical' | null;
  /** 颜色样式、数字变量的 CSS 变量名（见 cssVariableNames）；给了时链接样式的颜色、绑了变量的长度写成 var(--名字) */
  variables?: CssVariableNames;
}

/** 颜色样式 id、数字变量 id → CSS 变量名（"--surface"） */
export interface CssVariableNames {
  colors: ReadonlyMap<string, string>;
  numbers: ReadonlyMap<string, string>;
}

/** 名字变成 CSS 变量名能用的样子：小写，空格、斜杠换成连字符，别的符号去掉（中文等字母照留，CSS 认） */
function cssIdent(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\s/\\.:]+/g, '-')
    .replace(/[^\p{L}\p{N}_-]/gu, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/** 给文档里的颜色样式、数字变量起 CSS 变量名：按名字来，重名的后面加 -2、-3 */
export function cssVariableNames(page: PageNode | undefined): CssVariableNames {
  const taken = new Set<string>();
  const take = (name: string, fallback: string): string => {
    const base = `--${cssIdent(name) || fallback}`;
    let out = base;
    for (let n = 2; taken.has(out); n++) out = `${base}-${n}`;
    taken.add(out);
    return out;
  };
  const colors = new Map<string, string>();
  for (const style of page?.colorStyles ?? []) colors.set(style.id, take(style.name, 'color'));
  const numbers = new Map<string, string>();
  for (const v of page?.numberVariables ?? []) numbers.set(v.id, take(v.name, 'number'));
  return { colors, numbers };
}

/**
 * 用到的 CSS 变量的定义：:root 里是第一个模式（没有模式时是现在的值），别的模式写成 [data-mode="名字"]，
 * 只写和第一个模式不一样的。颜色样式、数字变量引用别的时写成 var(--被引用的)，被引用的也一起定义。
 * 数字变量按像素写（只有长度会写成 var()）。一个都没用到时返回空字符串
 */
export function cssVariableDefinitions(
  page: PageNode | undefined,
  names: CssVariableNames,
  used: Iterable<string>,
): string {
  const styles = new Map((page?.colorStyles ?? []).map((s) => [s.id, s]));
  const numbers = new Map((page?.numberVariables ?? []).map((v) => [v.id, v]));
  const byName = new Map<string, { kind: 'color' | 'number'; id: string }>();
  for (const [id, name] of names.colors) byName.set(name, { kind: 'color', id });
  for (const [id, name] of names.numbers) byName.set(name, { kind: 'number', id });
  // 引用的样式也要定义（引用链一层层找下去）
  const wanted = new Set<string>();
  const queue = [...used];
  while (queue.length > 0) {
    const name = queue.pop()!;
    const entry = byName.get(name);
    if (!entry || wanted.has(name)) continue;
    wanted.add(name);
    const aliases = entry.kind === 'color' ? styles.get(entry.id)?.aliases : numbers.get(entry.id)?.aliases;
    for (const target of Object.values(aliases ?? {})) {
      const targetName = (entry.kind === 'color' ? names.colors : names.numbers).get(target);
      if (targetName) queue.push(targetName);
    }
  }
  if (wanted.size === 0) return '';
  const modes = variableModes(page);
  const valueIn = (name: string, modeId: string | null): string => {
    const entry = byName.get(name)!;
    if (entry.kind === 'number') {
      const v = numbers.get(entry.id)!;
      const alias = v.aliases?.[modeId ?? ''];
      const aliasName = alias && alias !== v.id ? names.numbers.get(alias) : undefined;
      return aliasName ? `var(${aliasName})` : px((modeId !== null ? v.values?.[modeId] : undefined) ?? v.value);
    }
    const style = styles.get(entry.id)!;
    const alias = style.aliases?.[modeId ?? ''];
    const aliasName = alias && alias !== style.id ? names.colors.get(alias) : undefined;
    return aliasName ? `var(${aliasName})` : cssColor(styleColorIn(style, modeId));
  };
  // 按定义的顺序写（先颜色后数字），不按用到的顺序
  const ordered = [...names.colors.values(), ...names.numbers.values()].filter((n) => wanted.has(n));
  const block = (selector: string, lines: string[]): string =>
    lines.length > 0 ? `${selector} {\n${lines.map((l) => `  ${l}`).join('\n')}\n}` : '';
  const base = modes[0]?.id ?? null;
  const blocks = [
    block(
      ':root',
      ordered.map((n) => `${n}: ${valueIn(n, base)};`),
    ),
  ];
  for (const mode of modes.slice(1)) {
    const lines = ordered
      .filter((n) => valueIn(n, mode.id) !== valueIn(n, base))
      .map((n) => `${n}: ${valueIn(n, mode.id)};`);
    blocks.push(block(`[data-mode="${mode.name.replace(/["\\]/g, '\\$&')}"]`, lines));
  }
  return blocks.filter(Boolean).join('\n\n');
}

/** 一段 CSS 里用到的变量名（var(--名字) 里的） */
export function cssVariablesUsed(text: string): string[] {
  return [...text.matchAll(/var\((--[^,)\s]+)/gu)].map((m) => m[1]!);
}

export function nodeCss(node: SceneNode, context: CssContext): CssDeclaration[] {
  const out: CssDeclaration[] = [];
  const add = (property: string, value: string | null | undefined): void => {
    if (value !== null && value !== undefined && value !== '') out.push({ property, value });
  };
  const { width: w, height: h } = context;
  // 链接了颜色样式的颜色、绑了数字变量的长度写成 var(--名字)
  const colorOf = (color: Color, styleId: string | undefined): string => {
    const name = styleId ? context.variables?.colors.get(styleId) : undefined;
    return name ? `var(${name})` : cssColor(color);
  };
  const lengthOf = (value: number, target: NumberTarget): string => {
    const id = node.numberVars?.[target];
    const name = id ? context.variables?.numbers.get(id) : undefined;
    return name ? `var(${name})` : px(value);
  };
  if (node.type !== 'group' && node.type !== 'page') {
    add('width', lengthOf(w, 'width'));
    add('height', lengthOf(h, 'height'));
  }

  // 自动布局里的子对象
  if (context.parentLayout && !node.layoutIgnore && node.layoutSizing) {
    const mainFill = context.parentLayout === 'horizontal' ? node.layoutSizing.h : node.layoutSizing.v;
    const crossFill = context.parentLayout === 'horizontal' ? node.layoutSizing.v : node.layoutSizing.h;
    if (mainFill === 'fill') add('flex', '1 0 0');
    if (crossFill === 'fill') add('align-self', 'stretch');
  }
  // 最小最大宽高（填满的子对象、包住内容的画框）
  const limits = node.layoutLimits;
  if (limits) {
    if (limits.minW !== undefined) add('min-width', px(limits.minW));
    if (limits.maxW !== undefined) add('max-width', px(limits.maxW));
    if (limits.minH !== undefined) add('min-height', px(limits.minH));
    if (limits.maxH !== undefined) add('max-height', px(limits.maxH));
  }

  const degrees = (rotationOf(node.transform) * 180) / Math.PI;
  // 翻转过的：转完再水平镜像（和 rotationOf 的读法一样）
  const parts = [
    Math.abs(degrees) > 0.01 ? `rotate(${num(degrees)}deg)` : '',
    isMirrored(node.transform) ? 'scaleX(-1)' : '',
  ];
  if (parts.some(Boolean)) add('transform', parts.filter(Boolean).join(' '));

  if (node.type === 'frame' && node.layout) {
    const l = node.layout;
    add('display', 'flex');
    add('flex-direction', l.direction === 'horizontal' ? 'row' : 'column');
    const justify = { start: 'flex-start', center: 'center', end: 'flex-end', spaceBetween: 'space-between' };
    const align = { start: 'flex-start', center: 'center', end: 'flex-end' };
    add('justify-content', justify[l.justify]);
    add('align-items', l.baseline && l.direction === 'horizontal' ? 'baseline' : align[l.align]);
    if (wraps(l)) {
      add('flex-wrap', 'wrap');
      // 换行时行间距可以单独设。横排时 row-gap 是行和行之间、column-gap 是一行里相邻的两个之间；
      // 竖排换列时反过来：column-gap 是列和列之间、row-gap 是一列里相邻的两个之间
      const lineGap = l.rowGap ?? l.gap;
      const horizontal = l.direction === 'horizontal';
      if (l.justify !== 'spaceBetween' && lineGap === l.gap) add('gap', lengthOf(l.gap, 'gap'));
      else {
        add(horizontal ? 'row-gap' : 'column-gap', px(lineGap));
        if (l.justify !== 'spaceBetween') add(horizontal ? 'column-gap' : 'row-gap', lengthOf(l.gap, 'gap'));
      }
      if (l.alignContent) {
        const content = { start: 'flex-start', center: 'center', end: 'flex-end', spaceBetween: 'space-between' };
        add('align-content', content[l.alignContent]);
      }
    } else if (l.justify !== 'spaceBetween') add('gap', lengthOf(Math.max(0, l.gap), 'gap'));
    const [top, right, bottom, left] = l.padding;
    if (top || right || bottom || left) {
      add(
        'padding',
        top === bottom && left === right
          ? top === left
            ? lengthOf(top, 'padding')
            : `${px(top)} ${px(right)}`
          : `${px(top)} ${px(right)} ${px(bottom)} ${px(left)}`,
      );
    }
  }

  if (node.type === 'text') {
    const s = node.style;
    add('font-family', `"${s.fontFamily.latin}", "${s.fontFamily.cjk}"`);
    add('font-size', lengthOf(s.fontSize, 'fontSize'));
    if (s.fontWeight !== 400) add('font-weight', String(s.fontWeight));
    if (s.italic) add('font-style', 'italic');
    add('line-height', num(s.lineHeight));
    if (s.letterSpacing || node.numberVars?.letterSpacing)
      add('letter-spacing', lengthOf(s.letterSpacing, 'letterSpacing'));
    const decorations = [s.underline ? 'underline' : '', s.strikethrough ? 'line-through' : ''].filter(Boolean);
    if (decorations.length > 0) add('text-decoration', decorations.join(' '));
    if (node.align !== 'left') add('text-align', node.align);
    // CSS Text 4 的自动间距，新的浏览器才认；不认的浏览器忽略这一行
    if (node.autoSpace) add('text-autospace', 'ideograph-alpha ideograph-numeric');
    if (node.fillGradient) {
      // 渐变文字：背景铺渐变，只留字的形状（background-clip: text），字本身透明
      add('background', gradientCss(node.fillGradient, w, h));
      add('-webkit-background-clip', 'text');
      add('background-clip', 'text');
      add('color', 'transparent');
    } else if (node.fill?.type === 'solid') add('color', colorOf(node.fill.color, node.fill.colorStyle));
  } else if ('fill' in node && node.fill) {
    add(
      'background',
      node.fill.type === 'solid' ? colorOf(node.fill.color, node.fill.colorStyle) : background(node.fill, w, h),
    );
  }

  if ('stroke' in node && node.stroke && node.stroke.width > 0 && node.type !== 'path') {
    const dashed = node.stroke.dash && node.stroke.dash.length > 0;
    // 渐变描边：border 只能是一种颜色，写渐变的平均色（border-image 能写渐变，但不跟着圆角走）
    const color = node.stroke.gradient
      ? cssColor(gradientAverage(normalizeStops(node.stroke.gradient.stops)))
      : colorOf(node.stroke.color, node.stroke.colorStyle);
    const value = `${lengthOf(node.stroke.width, 'strokeWidth')} ${dashed ? 'dashed' : 'solid'} ${color}`;
    add(strokeAlignOf(node) === 'outside' ? 'outline' : 'border', value);
  }

  if (node.type === 'rect' || node.type === 'frame') {
    const radii = rectCornerRadii(node).map((r) => Math.max(0, Math.min(r, w / 2, h / 2)));
    if (radii.some((r) => r > 0)) {
      add(
        'border-radius',
        radii.every((r) => r === radii[0]) ? lengthOf(radii[0]!, 'cornerRadius') : radii.map(px).join(' '),
      );
    }
  }
  if (node.type === 'ellipse') add('border-radius', '50%');
  if (node.type === 'frame' && node.clip) add('overflow', 'hidden');

  const effects = (node.effects ?? []).filter((e) => !e.hidden);
  const shadows = effects.flatMap((e) =>
    e.type === 'dropShadow' || e.type === 'innerShadow'
      ? [
          `${e.type === 'innerShadow' ? 'inset ' : ''}${px(e.x)} ${px(e.y)} ${px(e.blur)} ${px(e.spread)} ${cssColor(e.color)}`,
        ]
      : [],
  );
  if (shadows.length > 0) add('box-shadow', shadows.join(', '));
  for (const e of effects) {
    if (e.type === 'layerBlur' && e.radius > 0) add('filter', `blur(${px(blurSigma(e.radius))})`);
    if (e.type === 'backgroundBlur' && e.radius > 0) add('backdrop-filter', `blur(${px(blurSigma(e.radius))})`);
  }

  if (node.opacity < 1) add('opacity', num(node.opacity));
  if (node.blendMode !== 'normal') add('mix-blend-mode', node.blendMode);
  return out;
}

/** 写成一段 CSS 文本：一行一条，每行两个空格缩进 */
export function cssText(declarations: readonly CssDeclaration[]): string {
  return declarations.map((d) => `${d.property}: ${d.value};`).join('\n');
}
