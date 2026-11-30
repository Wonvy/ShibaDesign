import type { Color, NodePatch, NodeId, PageNode, SceneNode } from './model';
import { colorStylePatch, hasStyleLinks, type ColorStyleDef } from './styles';
import type { DocStore, Patch, Transaction } from './store';

/**
 * 变量（设计令牌）和模式（#167）。
 *
 * 颜色变量就是颜色样式：文档有了模式（比如"亮色""暗色"）以后，每个颜色样式在 values 里给每个模式记一个颜色，
 * color 是当前模式的那个。数字变量（圆角、描边粗细、自动布局的间距和内边距、字号）是新的，同样每个模式一个值，
 * value 是当前模式的。
 *
 * 切换模式（switchModePatch）：页面的 activeMode 换掉，每个颜色样式的 color、每个数字变量的 value 换成这个模式的值。
 * 颜色样式一变，已有的样式同步（styles.ts 的 syncStyles）把链接它的填充、描边、文字颜色一起改掉，所以整份设计换了主题；
 * 数字变量一变，这里的整理器（syncVariables）把绑定它的对象改掉。都在同一个事务里，一步撤销。
 *
 * 在当前模式下改了颜色样式的颜色、数字变量的值：同时记成这个模式的值（整理器补上），切回来还是改过的。
 * 对象的数字绑定（BaseNode.numberVars）：手动改了绑定的那一项（和变量的值对不上）就断开，和样式一样。
 * 渲染、导出都只看对象上的值，不认识变量
 *
 * 画板可以单独用某个模式（ArtboardNode.variableMode）：画板里的对象按那个模式取颜色样式、数字变量的值（nodeMode），
 * 切换文档的模式时不跟着变；对象新建、挪进挪出这张画板、画板换了模式时，这里按所在画板的模式重新取一遍。
 * 画框也可以（FrameNode.variableMode）：往上找时先遇到哪个设了模式的画框、画板就用哪个，画框里套画框以里面的为准。
 *
 * 颜色别名（ColorStyleDef.aliases）：某个模式下一个颜色样式引用另一个，color、values 里存的是引用出来的颜色，
 * 被引用的改了这里跟着改（resolveColorAliases）；在那个模式下直接改了引用者的颜色就断开引用。
 * 数字变量也一样（NumberVariable.aliases，resolveNumberAliases）：间距 = 基础单位这种
 */

/** 模式：一套变量的取值（亮色、暗色） */
export interface VariableMode {
  id: string;
  name: string;
  /** 导入组件库时加进来的：库的名字。更新这个库时，库里改了名的跟着改名，库里删掉的跟着删。省略表示是这份文档自己的 */
  library?: string;
  /**
   * 对上过的组件库模式（编辑器按库名和库里的模式 id 算出的键）：库里的模式改了名，下次更新时还按它对上，
   * 不会因为名字对不上又加一个。省略表示没有
   */
  sources?: readonly string[];
}

/** 数字变量 */
export interface NumberVariable {
  id: string;
  name: string;
  /** 当前模式的值 */
  value: number;
  /** 每个模式的值（模式 id → 值）。没有模式时省略 */
  values?: Readonly<Record<string, number>>;
  /**
   * 引用别的数字变量（模式 id → 被引用的变量 id；没有模式时键是空字符串），和颜色样式的 aliases 一样：
   * value、values 里存的是引用出来的值，被引用的改了跟着改；在那个模式下直接改了它的值就断开。省略表示不引用
   */
  aliases?: Readonly<Record<string, string>>;
}

/**
 * 能绑到数字变量（和组件的数字属性）的属性。不透明度按百分数（0～100），宽高是形状、画框、画板的宽高，
 * 行高是倍数（1.4），字距是像素
 */
export const NUMBER_TARGETS = [
  'cornerRadius',
  'strokeWidth',
  'gap',
  'padding',
  'fontSize',
  'opacity',
  'width',
  'height',
  'lineHeight',
  'letterSpacing',
] as const;
export type NumberTarget = (typeof NUMBER_TARGETS)[number];

/** 宽高能绑的对象（文字、编组的宽高由内容决定） */
function sizable(node: SceneNode): boolean {
  return (
    node.type === 'rect' ||
    node.type === 'ellipse' ||
    node.type === 'frame' ||
    node.type === 'polygon' ||
    node.type === 'artboard'
  );
}

/** 各项的下限：字号、行高不能是 0，别的不能是负的（字距可以） */
function clampTarget(target: NumberTarget, value: number): number {
  if (target === 'letterSpacing') return value;
  if (target === 'opacity') return Math.max(0, Math.min(100, value));
  if (target === 'fontSize') return Math.max(1, value);
  if (target === 'lineHeight') return Math.max(0.1, value);
  if (target === 'width' || target === 'height') return Math.max(0.01, value);
  return Math.max(0, value);
}

/** 数字变量的值最多这么大（和别的数值一样防止离谱的输入） */
export const MAX_VARIABLE_NUMBER = 1e6;

/** 对象上这一项现在的值；这个对象没有这一项时返回 null（内边距四边不一样时取上边） */
export function readNumberTarget(node: SceneNode, target: NumberTarget): number | null {
  switch (target) {
    case 'cornerRadius':
      return node.type === 'rect' || node.type === 'frame' || node.type === 'polygon' ? node.cornerRadius : null;
    case 'strokeWidth':
      return 'stroke' in node && node.stroke ? node.stroke.width : null;
    case 'gap':
      return node.type === 'frame' && node.layout ? node.layout.gap : null;
    case 'padding':
      return node.type === 'frame' && node.layout ? node.layout.padding[0] : null;
    case 'fontSize':
      return node.type === 'text' ? node.style.fontSize : null;
    case 'opacity':
      return node.type === 'page' ? null : Math.round(node.opacity * 10000) / 100;
    case 'width':
      return sizable(node) ? node.size[0] : null;
    case 'height':
      return sizable(node) ? node.size[1] : null;
    case 'lineHeight':
      return node.type === 'text' ? node.style.lineHeight : null;
    case 'letterSpacing':
      return node.type === 'text' ? node.style.letterSpacing : null;
  }
}

/** 把这一项改成 value 的修改；对象没有这一项、或者已经是这个值时返回 null */
export function numberTargetPatch(node: SceneNode, target: NumberTarget, value: number): NodePatch | null {
  const v = clampTarget(target, value);
  switch (target) {
    case 'cornerRadius':
      if (node.type !== 'rect' && node.type !== 'frame' && node.type !== 'polygon') return null;
      if (node.cornerRadius === v && !('cornerRadii' in node && node.cornerRadii)) return null;
      return { cornerRadius: v, ...('cornerRadii' in node && node.cornerRadii ? { cornerRadii: undefined } : {}) };
    case 'strokeWidth':
      if (!('stroke' in node) || !node.stroke || node.stroke.width === v) return null;
      return { stroke: { ...node.stroke, width: v } };
    case 'gap':
      if (node.type !== 'frame' || !node.layout || node.layout.gap === v) return null;
      return { layout: { ...node.layout, gap: v } };
    case 'padding':
      if (node.type !== 'frame' || !node.layout || node.layout.padding.every((p) => p === v)) return null;
      return { layout: { ...node.layout, padding: [v, v, v, v] } };
    case 'fontSize':
      if (node.type !== 'text' || node.style.fontSize === v) return null;
      return { style: { ...node.style, fontSize: v } };
    case 'opacity':
      if (node.type === 'page' || Math.abs(node.opacity * 100 - v) < 1e-9) return null;
      return { opacity: v / 100 };
    case 'width':
      if (!sizable(node) || node.size[0] === v) return null;
      return { size: [v, node.size[1]] };
    case 'height':
      if (!sizable(node) || node.size[1] === v) return null;
      return { size: [node.size[0], v] };
    case 'lineHeight':
      if (node.type !== 'text' || node.style.lineHeight === v) return null;
      return { style: { ...node.style, lineHeight: v } };
    case 'letterSpacing':
      if (node.type !== 'text' || node.style.letterSpacing === v) return null;
      return { style: { ...node.style, letterSpacing: v } };
  }
}

/** 绑定的这一项和变量的值对得上吗（内边距要四边都是） */
function matches(node: SceneNode, target: NumberTarget, value: number): boolean {
  if (target === 'padding' && node.type === 'frame' && node.layout)
    return node.layout.padding.every((p) => p === value);
  const current = readNumberTarget(node, target);
  return current === null || Math.abs(current - clampTarget(target, value)) < 1e-6;
}

/** 文档的模式；没有时是空的 */
export function variableModes(page: SceneNode | undefined): readonly VariableMode[] {
  return page?.type === 'page' ? (page.variableModes ?? []) : [];
}

/** 当前模式的 id；没有模式时为 null */
export function activeModeOf(page: SceneNode | undefined): string | null {
  const modes = variableModes(page);
  if (modes.length === 0 || page?.type !== 'page') return null;
  return modes.some((m) => m.id === page.activeMode) ? page.activeMode! : modes[0]!.id;
}

/** 切换到 modeId：页面的修改（当前模式、每个颜色样式的颜色、每个数字变量的值） */
export function switchModePatch(page: PageNode, modeId: string): Partial<PageNode> | null {
  if (!variableModes(page).some((m) => m.id === modeId) || activeModeOf(page) === modeId) return null;
  return {
    activeMode: modeId,
    colorStyles: page.colorStyles?.map((s) => (s.values?.[modeId] ? { ...s, color: s.values[modeId]! } : s)),
    numberVariables: page.numberVariables?.map((v) =>
      v.values?.[modeId] !== undefined ? { ...v, value: v.values[modeId]! } : v,
    ),
  };
}

/**
 * 加一个模式 mode：每个颜色样式、数字变量在新模式下先取现在的值。文档还没有模式时，先把现在的这一套记成 base 模式
 * （界面给名字，比如"亮色"），新模式排在它后面；当前模式不变
 */
export function addModePatch(page: PageNode, mode: VariableMode, base?: VariableMode): Partial<PageNode> {
  const existing = variableModes(page);
  const modes = existing.length > 0 ? [...existing, mode] : base ? [base, mode] : [mode];
  const ids = modes.map((m) => m.id);
  const fill = <T>(values: Readonly<Record<string, T>> | undefined, current: T): Record<string, T> => {
    const out: Record<string, T> = {};
    for (const id of ids) out[id] = values?.[id] ?? current;
    return out;
  };
  // 颜色样式、数字变量的别名：还没有模式时的（键是空字符串）每个模式都用它；新模式照当前模式的
  const from = activeModeOf(page) ?? '';
  const aliasesFor = (aliases: Readonly<Record<string, string>> | undefined) => {
    if (!aliases) return undefined;
    const out: Record<string, string> = {};
    for (const id of ids) {
      const target = aliases[id] ?? aliases[existing.length > 0 && id === mode.id ? from : ''];
      if (target) out[id] = target;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  };
  return {
    variableModes: modes,
    activeMode: activeModeOf(page) ?? modes[0]!.id,
    colorStyles: page.colorStyles?.map((s) => {
      const next: ColorStyleDef = { ...s, values: fill(s.values, s.color) };
      const aliases = aliasesFor(s.aliases);
      if (aliases) next.aliases = aliases;
      else delete next.aliases;
      return next;
    }),
    numberVariables: page.numberVariables?.map((v) => {
      const next: NumberVariable = { ...v, values: fill(v.values, v.value) };
      const aliases = aliasesFor(v.aliases);
      if (aliases) next.aliases = aliases;
      else delete next.aliases;
      return next;
    }),
  };
}

/** 删掉一个模式（至少留一个）。删的是当前模式时先切到第一个留下的 */
export function removeModePatch(page: PageNode, modeId: string): Partial<PageNode> | null {
  const modes = variableModes(page);
  if (modes.length <= 1 || !modes.some((m) => m.id === modeId)) return null;
  const rest = modes.filter((m) => m.id !== modeId);
  const switched = activeModeOf(page) === modeId ? (switchModePatch(page, rest[0]!.id) ?? {}) : {};
  const drop = <T>(values: Readonly<Record<string, T>> | undefined): Record<string, T> | undefined => {
    if (!values) return undefined;
    const out = { ...values };
    delete out[modeId];
    return out;
  };
  const colorStyles = (switched.colorStyles ?? page.colorStyles)?.map((s) => {
    const next: ColorStyleDef = { ...s, values: drop(s.values) };
    const aliases = drop(s.aliases);
    if (aliases && Object.keys(aliases).length > 0) next.aliases = aliases;
    else delete next.aliases;
    return next;
  });
  const numberVariables = (switched.numberVariables ?? page.numberVariables)?.map((v) => {
    const next: NumberVariable = { ...v, values: drop(v.values) };
    const aliases = drop(v.aliases);
    if (aliases && Object.keys(aliases).length > 0) next.aliases = aliases;
    else delete next.aliases;
    return next;
  });
  return { ...switched, variableModes: rest, colorStyles, numberVariables };
}

/** 颜色样式（颜色变量）在某个模式下的颜色 */
export function styleColorIn(style: ColorStyleDef, modeId: string | null): Color {
  return (modeId && style.values?.[modeId]) || style.color;
}

/** 这个对象自己设了变量模式（画板、画框），不管设的模式还在不在 */
function ownMode(node: SceneNode): string | undefined {
  return node.type === 'artboard' || node.type === 'frame' ? node.variableMode : undefined;
}

/**
 * 对象按哪个模式取变量的值：从自己往上找，最近一个单独设了模式（还是文档里有的模式）的画框、画板就是它；
 * 到画板还没有就是文档的当前模式；没有模式时 null
 */
export function nodeMode(store: Pick<DocStore, 'get'>, node: SceneNode, page: SceneNode | undefined): string | null {
  const active = activeModeOf(page);
  if (active === null) return null;
  const modes = variableModes(page);
  let at: SceneNode | undefined = node;
  for (let guard = 0; at && guard < 10_000; guard++) {
    const own = ownMode(at);
    if (own && modes.some((m) => m.id === own)) return own;
    if (at.type === 'artboard') return active;
    at = at.parent ? store.get(at.parent) : undefined;
  }
  return active;
}

/** 按对象取模式，同一个父对象下的只算一次（一次同步里用）。自己设了模式的画板、画框不和兄弟共用 */
export function modeLookup(
  store: Pick<DocStore, 'get'>,
  page: SceneNode | undefined,
): (node: SceneNode) => string | null {
  const cache = new Map<NodeId, string | null>();
  return (node) => {
    const shared = node.type !== 'artboard' && !ownMode(node);
    const parent = node.parent ?? '';
    if (shared && cache.has(parent)) return cache.get(parent)!;
    const mode = nodeMode(store, node, page);
    if (shared) cache.set(parent, mode);
    return mode;
  };
}

/** 颜色别名的键：模式 id；文档没有模式时是空字符串 */
export function aliasKey(page: SceneNode | undefined, modeId: string | null): string {
  return variableModes(page).length > 0 && modeId ? modeId : '';
}

/**
 * 按别名算出颜色样式的颜色（引用的被引用的……一路找下去，绕回自己或者找不到时用自己存的颜色）。
 * 返回改过的样式表；没有要改的时返回 null
 */
export function resolveColorAliases(page: PageNode): ColorStyleDef[] | null {
  const styles = page.colorStyles ?? [];
  if (!styles.some((s) => s.aliases && Object.keys(s.aliases).length > 0)) return null;
  const byId = new Map(styles.map((s) => [s.id, s]));
  const modes = variableModes(page).map((m) => m.id);
  const keys = modes.length > 0 ? modes : [''];
  const active = activeModeOf(page);
  const own = (style: ColorStyleDef, key: string): Color => (key ? (style.values?.[key] ?? style.color) : style.color);
  const resolve = (id: string, key: string, seen: Set<string>): Color | null => {
    const style = byId.get(id);
    if (!style || seen.has(id)) return null;
    seen.add(id);
    const target = style.aliases?.[key];
    if (target) {
      const color = resolve(target, key, seen);
      if (color) return color;
    }
    return own(style, key);
  };
  let changed = false;
  const next = styles.map((style) => {
    if (!style.aliases) return style;
    let values = style.values;
    let color = style.color;
    for (const key of keys) {
      const target = style.aliases[key];
      if (!target) continue;
      const resolved = resolve(target, key, new Set([style.id]));
      if (!resolved) continue;
      if (key) {
        if (!values?.[key] || !sameColor(values[key]!, resolved)) values = { ...values, [key]: resolved };
        if (key === active) color = resolved;
      } else color = resolved;
    }
    if (values === style.values && sameColor(color, style.color)) return style;
    changed = true;
    return { ...style, color, ...(values ? { values } : {}) };
  });
  return changed ? next : null;
}

/**
 * 按别名算出数字变量的值，和 resolveColorAliases 一样（引用的被引用的……一路找下去，绕回自己或者找不到时用自己存的值）。
 * 返回改过的变量表；没有要改的时返回 null
 */
export function resolveNumberAliases(page: PageNode): NumberVariable[] | null {
  const variables = page.numberVariables ?? [];
  if (!variables.some((v) => v.aliases && Object.keys(v.aliases).length > 0)) return null;
  const byId = new Map(variables.map((v) => [v.id, v]));
  const modes = variableModes(page).map((m) => m.id);
  const keys = modes.length > 0 ? modes : [''];
  const active = activeModeOf(page);
  const own = (v: NumberVariable, key: string): number => (key ? (v.values?.[key] ?? v.value) : v.value);
  const resolve = (id: string, key: string, seen: Set<string>): number | null => {
    const variable = byId.get(id);
    if (!variable || seen.has(id)) return null;
    seen.add(id);
    const target = variable.aliases?.[key];
    if (target) {
      const value = resolve(target, key, seen);
      if (value !== null) return value;
    }
    return own(variable, key);
  };
  let changed = false;
  const next = variables.map((variable) => {
    if (!variable.aliases) return variable;
    let values = variable.values;
    let value = variable.value;
    for (const key of keys) {
      const target = variable.aliases[key];
      if (!target) continue;
      const resolved = resolve(target, key, new Set([variable.id]));
      if (resolved === null) continue;
      if (key) {
        if (values?.[key] !== resolved) values = { ...values, [key]: resolved };
        if (key === active) value = resolved;
      } else value = resolved;
    }
    if (values === variable.values && value === variable.value) return variable;
    changed = true;
    return { ...variable, value, ...(values ? { values } : {}) };
  });
  return changed ? next : null;
}

/** 数字变量在某个模式下的值 */
export function variableValueIn(variable: NumberVariable, modeId: string | null): number {
  return modeId && variable.values?.[modeId] !== undefined ? variable.values[modeId]! : variable.value;
}

/** 整理器：见文件开头的说明。排在样式同步前面（切换模式改的颜色样式由样式同步落到对象上） */
export function syncVariables(tx: Transaction, store: DocStore, userPatches: readonly Patch[]): void {
  const rootId = store.root.id;
  const rootPatch = tx.patches.get(rootId);
  const before = rootPatch?.before?.type === 'page' ? rootPatch.before : null;
  let page = tx.get(rootId);
  if (page?.type !== 'page') return;

  // 在当前模式下改了颜色样式、数字变量：记成这个模式的值（切换模式本身改的不算）；新加的、缺了某个模式的值的，
  // 那个模式先取现在的值（改之前的）
  if (before && page.variableModes?.length && activeModeOf(before) === activeModeOf(page)) {
    const mode = activeModeOf(page)!;
    const ids = page.variableModes.map((m) => m.id);
    const oldColors = new Map((before.colorStyles ?? []).map((s) => [s.id, s.color]));
    const oldNumbers = new Map((before.numberVariables ?? []).map((v) => [v.id, v.value]));
    let changed = false;
    const complete = <T>(
      values: Readonly<Record<string, T>> | undefined,
      current: T,
      old: T | undefined,
      same: (a: T, b: T) => boolean,
    ): Record<string, T> | null => {
      const out: Record<string, T> = { ...values };
      let dirty = false;
      for (const id of ids) {
        if (out[id] === undefined) {
          out[id] = old ?? current;
          dirty = true;
        }
      }
      if (!same(out[mode]!, current) && (old === undefined || !same(old, current))) {
        out[mode] = current;
        dirty = true;
      }
      return dirty ? out : null;
    };
    const colorStyles = page.colorStyles?.map((s) => {
      const values = complete(s.values, s.color, oldColors.get(s.id), sameColor);
      if (!values) return s;
      changed = true;
      return { ...s, values };
    });
    const numberVariables = page.numberVariables?.map((v) => {
      const values = complete(v.values, v.value, oldNumbers.get(v.id), (a, b) => a === b);
      if (!values) return v;
      changed = true;
      return { ...v, values };
    });
    if (changed) {
      tx.update(rootId, { colorStyles, numberVariables });
      page = tx.get(rootId) as PageNode;
    }
  }

  // 颜色别名：用户在当前模式下直接改了引用者的颜色，断开这个模式的引用；然后按引用重新算一遍
  if (before && activeModeOf(before) === activeModeOf(page) && page.colorStyles?.some((s) => s.aliases)) {
    const key = aliasKey(page, activeModeOf(page));
    const old = new Map((before.colorStyles ?? []).map((s) => [s.id, s]));
    let detached = false;
    const colorStyles = page.colorStyles.map((s) => {
      const was = old.get(s.id);
      if (!s.aliases?.[key] || !was || sameColor(was.color, s.color) || was.aliases?.[key] !== s.aliases[key]) {
        return s;
      }
      detached = true;
      const aliases = { ...s.aliases };
      delete aliases[key];
      const next: ColorStyleDef = { ...s };
      if (Object.keys(aliases).length > 0) next.aliases = aliases;
      else delete next.aliases;
      return next;
    });
    if (detached) {
      tx.update(rootId, { colorStyles });
      page = tx.get(rootId) as PageNode;
    }
  }
  const aliased = resolveColorAliases(page);
  if (aliased) {
    tx.update(rootId, { colorStyles: aliased });
    page = tx.get(rootId) as PageNode;
  }

  // 数字变量的别名：同上，在当前模式下直接改了引用者的值就断开，然后按引用重新算
  if (before && activeModeOf(before) === activeModeOf(page) && page.numberVariables?.some((v) => v.aliases)) {
    const key = aliasKey(page, activeModeOf(page));
    const old = new Map((before.numberVariables ?? []).map((v) => [v.id, v]));
    let detached = false;
    const numberVariables = page.numberVariables.map((v) => {
      const was = old.get(v.id);
      if (!v.aliases?.[key] || !was || was.value === v.value || was.aliases?.[key] !== v.aliases[key]) return v;
      detached = true;
      const aliases = { ...v.aliases };
      delete aliases[key];
      const next: NumberVariable = { ...v };
      if (Object.keys(aliases).length > 0) next.aliases = aliases;
      else delete next.aliases;
      return next;
    });
    if (detached) {
      tx.update(rootId, { numberVariables });
      page = tx.get(rootId) as PageNode;
    }
  }
  const aliasedNumbers = resolveNumberAliases(page);
  if (aliasedNumbers) {
    tx.update(rootId, { numberVariables: aliasedNumbers });
    page = tx.get(rootId) as PageNode;
  }

  const modeOf = modeLookup(tx, page);
  const numbers = new Map((page.numberVariables ?? []).map((v) => [v.id, v]));
  /** 数字变量在这个对象所在的模式下的值；变量不存在时 undefined */
  const valueFor = (node: SceneNode, id: string): number | undefined => {
    const variable = numbers.get(id);
    return variable ? variableValueIn(variable, modeOf(node)) : undefined;
  };
  /** apply 拿到的是前面几项改过以后的样子（间距、内边距都改 layout，要一项接一项地改） */
  const write = (
    node: SceneNode,
    apply: (current: SceneNode, target: NumberTarget, id: string) => 'keep' | 'drop' | NodePatch,
  ): void => {
    const bindings = node.numberVars;
    if (!bindings) return;
    let patch: NodePatch = {};
    let current = node;
    let next: Partial<Record<NumberTarget, string>> | undefined = { ...bindings };
    let dirty = false;
    for (const [target, id] of Object.entries(bindings) as [NumberTarget, string][]) {
      const result = apply(current, target, id);
      if (result === 'keep') continue;
      dirty = true;
      if (result === 'drop') delete next[target];
      else {
        patch = { ...patch, ...result };
        current = { ...current, ...result } as SceneNode;
      }
    }
    if (!dirty) return;
    if (Object.keys(next).length === 0) next = undefined;
    tx.update(node.id, { ...patch, numberVars: next });
  };

  // 数字变量的值变了（当前模式的或者别的模式的，单独设了模式的画板用的是别的模式）、删掉了：绑定它的对象跟着改、断开
  if (before) {
    const old = new Map((before.numberVariables ?? []).map((v) => [v.id, v]));
    const changed = new Set<string>();
    for (const [id, was] of old) {
      const now = numbers.get(id);
      if (!now || now.value !== was.value || JSON.stringify(now.values) !== JSON.stringify(was.values)) changed.add(id);
    }
    if (changed.size > 0) {
      for (const node of [...store.all()]) {
        if (!node.numberVars || !Object.values(node.numberVars).some((id) => id && changed.has(id))) continue;
        write(node, (current, target, id) => {
          if (!changed.has(id)) return 'keep';
          const value = valueFor(node, id);
          if (value === undefined) return 'drop';
          return numberTargetPatch(current, target, value) ?? 'keep';
        });
      }
    }
  }

  // 画板、画框换了单独用的模式；对象新建了、挪到了别处：里面链接颜色样式、绑定数字变量的对象按所在画板的模式重新取值
  // （先于下面的"手动改了就断开"：粘贴到暗色画板里的对象带着亮色的值，不该当成用户改了）
  if (variableModes(page).length > 0) {
    const roots = new Set<NodeId>();
    for (const patch of tx.patches.values()) {
      const now = patch.after;
      if (!now || patch.before === now) continue;
      const was = patch.before;
      if (!was || was.parent !== now.parent) roots.add(patch.id);
      else if (ownMode(was) !== ownMode(now)) roots.add(patch.id);
    }
    if (roots.size > 0) {
      const styles = new Map((page.colorStyles ?? []).map((s) => [s.id, s]));
      const visit = (id: NodeId): void => {
        const node = tx.get(id);
        if (!node) return;
        const mode = modeOf(node);
        if (hasStyleLinks(node)) {
          const patch = colorStylePatch(node, (styleId: string) => {
            const style = styles.get(styleId);
            return style ? styleColorIn(style, mode) : undefined;
          });
          if (patch) tx.update(id, patch);
        }
        const current = tx.get(id)!;
        if (current.numberVars) {
          write(current, (now, target, varId) => {
            const value = valueFor(current, varId);
            return value === undefined ? 'keep' : (numberTargetPatch(now, target, value) ?? 'keep');
          });
        }
        for (const child of store.children(id)) visit(child.id);
      };
      for (const id of roots) visit(id);
    }
  }

  // 用户改过的对象：刚绑上的取变量的值；手动改了绑定的那一项（和变量对不上）就断开；变量不存在了断开
  for (const patch of userPatches) {
    const node = tx.get(patch.id);
    if (!node?.numberVars) continue;
    const old = patch.before?.numberVars ?? {};
    write(node, (current, target, id) => {
      const value = valueFor(node, id);
      if (value === undefined) return 'drop';
      if (old[target] !== id) return numberTargetPatch(current, target, value) ?? 'keep';
      return matches(current, target, value) ? 'keep' : 'drop';
    });
  }
}

function sameColor(a: Color, b: Color): boolean {
  return a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a;
}
