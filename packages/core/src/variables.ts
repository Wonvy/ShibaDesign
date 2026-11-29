import type { Color, NodePatch, PageNode, SceneNode } from './model';
import type { ColorStyleDef } from './styles';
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
 */

/** 模式：一套变量的取值（亮色、暗色） */
export interface VariableMode {
  id: string;
  name: string;
}

/** 数字变量 */
export interface NumberVariable {
  id: string;
  name: string;
  /** 当前模式的值 */
  value: number;
  /** 每个模式的值（模式 id → 值）。没有模式时省略 */
  values?: Readonly<Record<string, number>>;
}

/** 能绑到数字变量的属性 */
export const NUMBER_TARGETS = ['cornerRadius', 'strokeWidth', 'gap', 'padding', 'fontSize'] as const;
export type NumberTarget = (typeof NUMBER_TARGETS)[number];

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
  }
}

/** 把这一项改成 value 的修改；对象没有这一项、或者已经是这个值时返回 null */
export function numberTargetPatch(node: SceneNode, target: NumberTarget, value: number): NodePatch | null {
  const v = Math.max(target === 'fontSize' ? 1 : 0, value);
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
  }
}

/** 绑定的这一项和变量的值对得上吗（内边距要四边都是） */
function matches(node: SceneNode, target: NumberTarget, value: number): boolean {
  if (target === 'padding' && node.type === 'frame' && node.layout)
    return node.layout.padding.every((p) => p === value);
  const current = readNumberTarget(node, target);
  return current === null || current === Math.max(target === 'fontSize' ? 1 : 0, value);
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
  return {
    variableModes: modes,
    activeMode: activeModeOf(page) ?? modes[0]!.id,
    colorStyles: page.colorStyles?.map((s) => ({ ...s, values: fill(s.values, s.color) })),
    numberVariables: page.numberVariables?.map((v) => ({ ...v, values: fill(v.values, v.value) })),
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
  const colorStyles = (switched.colorStyles ?? page.colorStyles)?.map((s) => ({ ...s, values: drop(s.values) }));
  const numberVariables = (switched.numberVariables ?? page.numberVariables)?.map((v) => ({
    ...v,
    values: drop(v.values),
  }));
  return { ...switched, variableModes: rest, colorStyles, numberVariables };
}

/** 颜色样式（颜色变量）在某个模式下的颜色 */
export function styleColorIn(style: ColorStyleDef, modeId: string | null): Color {
  return (modeId && style.values?.[modeId]) || style.color;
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

  const variables = new Map((page.numberVariables ?? []).map((v) => [v.id, v.value]));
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

  // 数字变量的值变了、删掉了：绑定它的对象跟着改、断开
  if (before) {
    const old = new Map((before.numberVariables ?? []).map((v) => [v.id, v.value]));
    const changed = new Set<string>();
    for (const [id, value] of old) if (variables.get(id) !== value) changed.add(id);
    if (changed.size > 0) {
      for (const node of [...store.all()]) {
        if (!node.numberVars || !Object.values(node.numberVars).some((id) => id && changed.has(id))) continue;
        write(node, (current, target, id) => {
          if (!changed.has(id)) return 'keep';
          const value = variables.get(id);
          if (value === undefined) return 'drop';
          return numberTargetPatch(current, target, value) ?? 'keep';
        });
      }
    }
  }

  // 用户改过的对象：刚绑上的取变量的值；手动改了绑定的那一项（和变量对不上）就断开；变量不存在了断开
  for (const patch of userPatches) {
    const node = tx.get(patch.id);
    if (!node?.numberVars) continue;
    const old = patch.before?.numberVars ?? {};
    write(node, (current, target, id) => {
      const value = variables.get(id);
      if (value === undefined) return 'drop';
      if (old[target] !== id) return numberTargetPatch(current, target, value) ?? 'keep';
      return matches(current, target, value) ? 'keep' : 'drop';
    });
  }
}

function sameColor(a: Color, b: Color): boolean {
  return a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a;
}
