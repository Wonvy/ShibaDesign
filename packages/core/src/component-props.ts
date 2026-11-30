import type { ComponentProp, FrameNode, GroupNode, NodeId, SceneNode } from './model';
import type { DocStore } from './store';
import { NUMBER_TARGETS, type NumberTarget } from './variables';

/**
 * 组件的变体和组件属性。
 *
 * 变体：几个主组件放在一个变体集（FrameNode.componentSet，一个普通的画框）里，每个主组件在 variant 里记着自己在各个
 * 变体属性上的取值（类型 = 主要、状态 = 禁用）。属性和可选的值都从这些变体里收集出来，不另外存。实例换一个属性的值时
 * 换成集里取值对得上的那个变体（swapInstance，按图层名保留覆盖）。
 *
 * 组件属性：布尔、文字、换组件、数字四种，定义在主组件上（在变体集里时定义在集上，几个变体共用同一套 id，换变体时值留着）。
 * 主组件里的对象用 propRefs 绑定到属性：布尔属性管它显示不显示，文字属性管文本的内容，换组件属性管嵌套的实例是哪个组件，
 * 数字属性管圆角、字号这类数值（能绑的项同数字变量）。实例在 propValues 里记自己的值，
 * 同步时照着改副本（components.ts 的 syncChildren）；在实例里直接改了绑定的文字、显示隐藏，改的是属性的值，不记覆盖。
 * 嵌套的实例：每一层实例管自己主组件的属性（属性的 id 各不相同，按 id 找是哪一层的）。
 */

type Reader = Pick<DocStore, 'get'>;

/** 节点是变体集 */
export function isComponentSet(node: SceneNode | undefined | null): node is FrameNode & { componentSet: true } {
  return node?.type === 'frame' && node.componentSet === true;
}

/** 主组件所在的变体集；不是变体时返回 null */
export function componentSetOf(store: Reader, main: SceneNode | undefined | null): FrameNode | null {
  if (main?.type !== 'group' || main.component !== true || !main.variant) return null;
  const parent = main.parent ? store.get(main.parent) : undefined;
  return isComponentSet(parent) ? parent : null;
}

/** 变体集里的变体（带 variant 的主组件），按层序 */
export function variantsOf(store: Pick<DocStore, 'children'>, setId: NodeId): GroupNode[] {
  return store
    .children(setId)
    .filter((n): n is GroupNode => n.type === 'group' && n.component === true && n.variant !== undefined);
}

/** 变体集的属性：按第一次出现的顺序，每个属性可选的值也按出现的顺序 */
export function variantProperties(
  store: Pick<DocStore, 'children'>,
  setId: NodeId,
): { name: string; values: string[] }[] {
  const out = new Map<string, string[]>();
  for (const variant of variantsOf(store, setId)) {
    for (const [name, value] of Object.entries(variant.variant ?? {})) {
      const values = out.get(name) ?? [];
      if (!values.includes(value)) values.push(value);
      out.set(name, values);
    }
  }
  return [...out].map(([name, values]) => ({ name, values }));
}

/**
 * 把 current 这个变体的属性 name 换成 value 以后应该是哪个变体：取值全对得上的那个；没有时挑 name 对得上、
 * 别的属性对得上最多的（同样多时按层序取第一个）。一个都对不上时返回 null
 */
export function findVariant(
  store: Pick<DocStore, 'children'>,
  setId: NodeId,
  current: Readonly<Record<string, string>>,
  name: string,
  value: string,
): GroupNode | null {
  const wanted = { ...current, [name]: value };
  let best: GroupNode | null = null;
  let score = -1;
  for (const variant of variantsOf(store, setId)) {
    const values = variant.variant ?? {};
    if (values[name] !== value) continue;
    const matched = Object.entries(wanted).filter(([key, v]) => values[key] === v).length;
    if (matched > score) {
      best = variant;
      score = matched;
    }
  }
  return best;
}

/** 主组件的组件属性：在变体集里时是集上的，否则是它自己的 */
export function propsOf(store: Reader, mainId: NodeId): readonly ComponentProp[] {
  const main = store.get(mainId);
  if (main?.type !== 'group') return [];
  const set = componentSetOf(store, main);
  return (set ? set.componentProps : main.componentProps) ?? [];
}

/** 组件属性定义在哪个节点上（变体集或者主组件自己） */
export function propOwnerOf(store: Reader, mainId: NodeId): SceneNode | null {
  const main = store.get(mainId);
  if (main?.type !== 'group' || main.component !== true) return null;
  return componentSetOf(store, main) ?? main;
}

/** 一层实例的组件属性：定义（按 id）和这个实例的取值 */
export interface PropScope {
  defs: ReadonlyMap<string, ComponentProp>;
  values: Readonly<Record<string, boolean | string | number>>;
}

/** 绑定到组件属性的对象在实例里该是什么样（见 boundValues） */
export interface BoundValues {
  visible?: boolean;
  text?: string;
  /** 嵌套的实例换成这个组件 */
  instanceOf?: string;
  /** 这几项数值 */
  numbers?: Partial<Record<NumberTarget, number>>;
}

/** 一个实例（最外层的或者嵌套的副本）的组件属性；它的主组件没有属性时返回 null */
export function propScope(store: Reader, instance: GroupNode, mainId: NodeId): PropScope | null {
  const defs = propsOf(store, mainId);
  if (defs.length === 0) return null;
  return { defs: new Map(defs.map((d) => [d.id, d])), values: instance.propValues ?? {} };
}

/**
 * 主组件里的一个对象（source）在这些实例的属性下应该是什么样：绑定了布尔属性时是 visible，绑定了文字属性、
 * 实例写了值时是 text，绑定了换组件属性、实例写了值时是 instanceOf，绑定了数字属性时是那几项数值（实例没写值时用
 * 属性的默认值；默认值也没写时不改）。按 id 在一路上的实例里找属性。什么都不用改时返回 null
 */
export function boundValues(source: SceneNode, scopes: readonly PropScope[]): BoundValues | null {
  const refs = source.propRefs;
  if (!refs || scopes.length === 0) return null;
  const find = (id: string | undefined) => {
    if (!id) return null;
    for (let i = scopes.length - 1; i >= 0; i--) {
      const def = scopes[i]!.defs.get(id);
      if (def) return { def, value: scopes[i]!.values[id] };
    }
    return null;
  };
  const out: BoundValues = {};
  const visible = find(refs.visible);
  if (visible?.def.type === 'boolean') {
    out.visible =
      typeof visible.value === 'boolean'
        ? visible.value
        : typeof visible.def.default === 'boolean'
          ? visible.def.default
          : true;
  }
  const text = find(refs.text);
  if (text?.def.type === 'text' && typeof text.value === 'string' && source.type === 'text') out.text = text.value;
  const swap = find(refs.swap);
  if (swap?.def.type === 'instance' && typeof swap.value === 'string' && source.type === 'group' && source.instanceOf) {
    out.instanceOf = swap.value;
  }
  for (const target of NUMBER_TARGETS) {
    const number = find(refs.numbers?.[target]);
    if (number?.def.type !== 'number') continue;
    const value =
      typeof number.value === 'number'
        ? number.value
        : typeof number.def.default === 'number'
          ? number.def.default
          : null;
    if (value !== null) out.numbers = { ...out.numbers, [target]: value };
  }
  return out.visible === undefined && out.text === undefined && out.instanceOf === undefined && !out.numbers
    ? null
    : out;
}

/** 数字属性改的那一项在节点上是哪个字段（判断覆盖用） */
export const NUMBER_TARGET_FIELD: Readonly<Record<NumberTarget, string>> = {
  cornerRadius: 'cornerRadius',
  strokeWidth: 'stroke',
  gap: 'layout',
  padding: 'layout',
  fontSize: 'style',
  opacity: 'opacity',
  width: 'size',
  height: 'size',
  lineHeight: 'style',
  letterSpacing: 'style',
};

/**
 * 实例里列出来的嵌套实例（主组件里标了 exposed 的，见 GroupNode.exposed）：外层实例的组件面板里直接改它们的属性、
 * 变体。按层序，一路往里找（嵌套实例里的嵌套实例也标了的话一起列）
 */
export function exposedInstances(store: Pick<DocStore, 'get' | 'children'>, instanceId: NodeId): GroupNode[] {
  const out: GroupNode[] = [];
  const visit = (id: NodeId): void => {
    for (const child of store.children(id)) {
      if (child.type === 'group' && child.instanceOf && child.source !== undefined) {
        const source = store.get(child.source);
        if (source?.type === 'group' && source.exposed) out.push(child);
      }
      visit(child.id);
    }
  };
  visit(instanceId);
  return out;
}
