import type { ComponentProp, FrameNode, GroupNode, NodeId, SceneNode } from './model';
import type { DocStore } from './store';

/**
 * 组件的变体和组件属性。
 *
 * 变体：几个主组件放在一个变体集（FrameNode.componentSet，一个普通的画框）里，每个主组件在 variant 里记着自己在各个
 * 变体属性上的取值（类型 = 主要、状态 = 禁用）。属性和可选的值都从这些变体里收集出来，不另外存。实例换一个属性的值时
 * 换成集里取值对得上的那个变体（swapInstance，按图层名保留覆盖）。
 *
 * 组件属性：布尔属性、文字属性，定义在主组件上（在变体集里时定义在集上，几个变体共用同一套 id，换变体时值留着）。
 * 主组件里的对象用 propRefs 绑定到属性：布尔属性管它显示不显示，文字属性管文本的内容。实例在 propValues 里记自己的值，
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
  values: Readonly<Record<string, boolean | string>>;
}

/** 一个实例（最外层的或者嵌套的副本）的组件属性；它的主组件没有属性时返回 null */
export function propScope(store: Reader, instance: GroupNode, mainId: NodeId): PropScope | null {
  const defs = propsOf(store, mainId);
  if (defs.length === 0) return null;
  return { defs: new Map(defs.map((d) => [d.id, d])), values: instance.propValues ?? {} };
}

/**
 * 主组件里的一个对象（source）在这些实例的属性下应该是什么样：绑定了布尔属性时是 visible，绑定了文字属性、
 * 实例写了值时是 text。按 id 在一路上的实例里找属性。什么都不用改时返回 null
 */
export function boundValues(
  source: SceneNode,
  scopes: readonly PropScope[],
): { visible?: boolean; text?: string } | null {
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
  const out: { visible?: boolean; text?: string } = {};
  const visible = find(refs.visible);
  if (visible?.def.type === 'boolean') {
    out.visible = typeof visible.value === 'boolean' ? visible.value : (visible.def.default ?? true);
  }
  const text = find(refs.text);
  if (text?.def.type === 'text' && typeof text.value === 'string' && source.type === 'text') out.text = text.value;
  return out.visible === undefined && out.text === undefined ? null : out;
}
