import {
  canSwapInstance,
  cloneSubtree,
  componentOf,
  componentSetOf,
  createId,
  createNode,
  findVariant,
  invert,
  isComponent,
  isComponentSet,
  isInstance,
  isInstanceCopy,
  keysBetween,
  numberTargetPatch,
  readNumberTarget,
  multiply,
  nextSeq,
  propOwnerOf,
  propsOf,
  transformRect,
  translation,
  unionRects,
  variantProperties,
  variantsOf,
  worldTransform,
  type ComponentProp,
  type ComponentPropType,
  type FrameNode,
  type GroupNode,
  type NodeId,
  type NumberTarget,
  type PropRefs,
  type SceneNode,
  type Transaction,
} from '@shiba/core';
import type { Editor } from '../editor';
import type { Command } from './command';
import { swapEach } from './component';

/**
 * 组件的变体和组件属性（数据和同步见 core 的 component-props.ts）。
 * 内核不产生给人看的文字：默认的属性名、取值由界面传进来
 */

/** 变体集四周留的空白 */
const SET_PADDING = 20;

/** 选中的、能合并成变体的主组件：至少两个，同一个父节点，都还不是变体 */
function combinable(editor: Editor): GroupNode[] | null {
  const nodes = editor.selectedNodes();
  if (nodes.length < 2 || !nodes.every((n): n is GroupNode => isComponent(n) && !n.variant)) return null;
  const parent = nodes[0]!.parent;
  if (!parent || nodes.some((n) => n.parent !== parent) || componentOf(editor.store, parent)) return null;
  return nodes as GroupNode[];
}

export interface CombineVariantsArgs {
  /** 变体集的名字 */
  name: string;
  /** 第一个属性的名字（比如"属性 1"） */
  property: string;
  /** 每个组件在这个属性上的值，按选中的顺序（界面上一般是组件的名字） */
  values: readonly string[];
}

/**
 * 合并为变体：选中的几个主组件放进一个新的变体集（一个画框，框住它们、四周留白），每个都是一个变体，
 * 在一个属性上各取一个值。它们原来各自的组件属性合到集上（id 不变，实例的取值留着）。一步撤销
 */
export const combineVariants: Command<CombineVariantsArgs> = {
  id: 'component.combineVariants',
  enabled: (editor) => combinable(editor) !== null,
  run(editor, { name, property, values }) {
    const nodes = combinable(editor);
    if (!nodes) return;
    const { store } = editor;
    const parentId = nodes[0]!.parent!;
    const parentInverse = invert(worldTransform(store, parentId));
    if (!parentInverse) return;
    const inParent = nodes.map((node) => multiply(parentInverse, worldTransform(store, node.id)));
    const box = unionRects(nodes.map((node, i) => transformRect(inParent[i]!, editor.geometry.localBounds(node))));
    if (!box) return;
    const x = box.x - SET_PADDING;
    const y = box.y - SET_PADDING;
    const props = nodes.flatMap((n) => n.componentProps ?? []);
    const anchor = nodes.reduce((top, n) => (n.index > top.index ? n : top));
    const set = createNode('frame', {
      parent: parentId,
      index: anchor.index,
      seq: nextSeq(store, 'frame'),
      name,
      transform: translation(x, y),
      size: [box.w + SET_PADDING * 2, box.h + SET_PADDING * 2],
      fill: null,
      stroke: null,
      cornerRadius: 0,
      clip: false,
      componentSet: true,
      ...(props.length > 0 ? { componentProps: props } : {}),
    });
    const indices = keysBetween(null, null, nodes.length);
    store.transact('combine variants', (tx) => {
      tx.create(set);
      nodes.forEach((node, i) => {
        const t = inParent[i]!;
        const next = { ...tx.get(node.id)! } as Record<string, unknown>;
        Object.assign(next, {
          parent: set.id,
          index: indices[i]!,
          transform: [t[0], t[1], t[2], t[3], t[4] - x, t[5] - y],
          variant: { [property]: values[i] ?? String(i + 1) },
        });
        delete next.componentProps;
        tx.replace(next as unknown as SceneNode);
      });
    });
    store.sealHistory();
    editor.select([set.id]);
  },
};

/** 选中的变体集：选中集本身，或者选中集里的一个变体 */
function selectedSet(editor: Editor): FrameNode | null {
  const only = editor.selectedNodes().length === 1 ? editor.selectedNodes()[0]! : null;
  if (isComponentSet(only)) return only;
  return componentSetOf(editor.store, only);
}

/** 变体集长大到框住里面所有的变体（四周留白）；只往外长，左上角动了时里面的东西反着挪回去 */
function fitSet(editor: Editor, tx: Transaction, setId: NodeId): void {
  const set = tx.get(setId);
  if (!isComponentSet(set)) return;
  const kids = editor.store.children(setId);
  const box = unionRects(kids.map((k) => transformRect(k.transform, editor.geometry.localBounds(tx.get(k.id)!))));
  if (!box) return;
  const left = Math.min(0, box.x - SET_PADDING);
  const top = Math.min(0, box.y - SET_PADDING);
  const right = Math.max(set.size[0], box.x + box.w + SET_PADDING);
  const bottom = Math.max(set.size[1], box.y + box.h + SET_PADDING);
  if (left < 0 || top < 0) {
    for (const kid of kids) {
      const t = tx.get(kid.id)!.transform;
      tx.update(kid.id, { transform: [t[0], t[1], t[2], t[3], t[4] - left, t[5] - top] });
    }
    tx.update(setId, { transform: multiply(set.transform, translation(left, top)) });
  }
  tx.update(setId, { size: [right - left, bottom - top] });
}

/**
 * 加一个变体：复制选中的变体（选中的是集时复制最后一个），放在集里最右边的变体右边，取值照抄、
 * 第一个属性的值后面加上序号，免得和原来的重复。集跟着长大。选中新的变体
 */
export const addVariant: Command = {
  id: 'component.addVariant',
  enabled: (editor) => selectedSet(editor) !== null,
  run(editor) {
    const { store } = editor;
    const set = selectedSet(editor);
    if (!set) return;
    const variants = variantsOf(store, set.id);
    const only = editor.selectedNodes()[0];
    const source = variants.find((v) => v.id === only?.id) ?? variants[variants.length - 1];
    if (!source) return;
    const [root, ...rest] = cloneSubtree(store, source.id, { keepLineage: false });
    if (!root || root.type !== 'group') return;
    const right = Math.max(
      ...variants.map((v) => {
        const b = transformRect(v.transform, editor.geometry.localBounds(v));
        return b.x + b.w;
      }),
    );
    const own = transformRect(source.transform, editor.geometry.localBounds(source));
    const [first] = Object.keys(source.variant ?? {});
    const taken = new Set(variants.map((v) => (first ? v.variant?.[first] : undefined)));
    let value = first ? source.variant![first]! : '';
    for (let n = 2; first && taken.has(value); n++) value = `${source.variant![first]} ${n}`;
    const t = source.transform;
    store.transact('add variant', (tx) => {
      tx.create({
        ...root,
        index: store.indexOnTop(set.id),
        seq: Math.max(0, ...[...store.all()].filter(isComponent).map((c) => c.seq)) + 1,
        transform: [t[0], t[1], t[2], t[3], t[4] + right + SET_PADDING - own.x, t[5]],
        variant: first ? { ...source.variant, [first]: value } : { ...source.variant },
      } as GroupNode);
      for (const node of rest) tx.create(node);
      fitSet(editor, tx, set.id);
    });
    store.sealHistory();
    editor.select([root.id]);
  },
};

/** 改一个变体在某个属性上的值 */
export const setVariantValue: Command<{ id: NodeId; property: string; value: string }> = {
  id: 'component.setVariantValue',
  enabled: (editor, args) => componentSetOf(editor.store, editor.store.get(args?.id ?? '')) !== null,
  run(editor, { id, property, value }) {
    const node = editor.store.get(id);
    if (node?.type !== 'group' || !node.variant || node.variant[property] === value) return;
    editor.store.transact('variant value', (tx) => tx.update(id, { variant: { ...node.variant, [property]: value } }));
    editor.store.sealHistory();
  },
};

/** 在集里的每个变体上改：fn 返回新的取值 */
function eachVariant(
  editor: Editor,
  setId: NodeId,
  label: string,
  fn: (values: Readonly<Record<string, string>>) => Record<string, string>,
): void {
  const { store } = editor;
  store.transact(label, (tx) => {
    for (const variant of variantsOf(store, setId)) tx.update(variant.id, { variant: fn(variant.variant ?? {}) });
  });
  store.sealHistory();
}

/** 属性改名：每个变体里这个属性的名字都换掉，顺序不变 */
export const renameVariantProperty: Command<{ setId: NodeId; from: string; to: string }> = {
  id: 'component.renameVariantProperty',
  enabled: (editor, args) => isComponentSet(editor.store.get(args?.setId ?? '')),
  run(editor, { setId, from, to }) {
    const name = to.trim();
    if (!name || name === from || variantProperties(editor.store, setId).some((p) => p.name === name)) return;
    eachVariant(editor, setId, 'rename variant property', (values) =>
      Object.fromEntries(Object.entries(values).map(([k, v]) => [k === from ? name : k, v])),
    );
  },
};

/** 加一个属性：每个变体都取 value */
export const addVariantProperty: Command<{ setId: NodeId; name: string; value: string }> = {
  id: 'component.addVariantProperty',
  enabled: (editor, args) => isComponentSet(editor.store.get(args?.setId ?? '')),
  run(editor, { setId, name, value }) {
    if (variantProperties(editor.store, setId).some((p) => p.name === name)) return;
    eachVariant(editor, setId, 'add variant property', (values) => ({ ...values, [name]: value }));
  },
};

/** 删掉一个属性（至少留一个） */
export const removeVariantProperty: Command<{ setId: NodeId; name: string }> = {
  id: 'component.removeVariantProperty',
  enabled: (editor, args) =>
    isComponentSet(editor.store.get(args?.setId ?? '')) && variantProperties(editor.store, args!.setId).length > 1,
  run(editor, { setId, name }) {
    if (variantProperties(editor.store, setId).length <= 1) return;
    eachVariant(editor, setId, 'remove variant property', (values) => {
      const next = { ...values };
      delete next[name];
      return next;
    });
  },
};

/**
 * 要改的实例：给了 ids 时是它们（外层实例的组件面板里列出来的嵌套实例），否则是选中的
 */
function targetNodes(editor: Editor, ids?: readonly NodeId[]): SceneNode[] {
  if (!ids) return editor.selectedNodes();
  return ids.map((id) => editor.store.get(id)).filter((n): n is SceneNode => !!n);
}

/** 选中的（或者 ids 指定的）、主组件是变体的实例 */
function variantInstances(
  editor: Editor,
  ids?: readonly NodeId[],
): { instance: GroupNode; main: GroupNode; set: FrameNode }[] {
  return targetNodes(editor, ids).flatMap((n) => {
    if (!isInstance(n)) return [];
    const main = editor.store.get(n.instanceOf);
    const set = componentSetOf(editor.store, main);
    return set && main?.type === 'group' ? [{ instance: n, main, set }] : [];
  });
}

/** 实例换一个变体属性的值：换成集里取值对得上（或者最接近）的那个变体，覆盖按图层名保留 */
export const setInstanceVariant: Command<{ property: string; value: string; ids?: readonly NodeId[] }> = {
  id: 'component.setInstanceVariant',
  enabled: (editor, args) => variantInstances(editor, args?.ids).length > 0,
  run(editor, { property, value, ids }) {
    const pairs = variantInstances(editor, ids).flatMap(({ instance, main, set }) => {
      const target = findVariant(editor.store, set.id, main.variant ?? {}, property, value);
      return target && target.id !== main.id ? [[instance, target.id] as const] : [];
    });
    swapEach(editor, pairs, 'switch variant');
  },
};

// ───────────── 组件属性 ─────────────

/** 选中的对象所在的主组件（选中的就是主组件时是它自己）；在实例里、不在组件里时为 null */
function ownerMain(editor: Editor, node: SceneNode | undefined): GroupNode | null {
  if (!node || isInstanceCopy(node)) return null;
  if (isComponent(node)) return node;
  return componentOf(editor.store, node.parent);
}

export interface AddPropArgs {
  type: ComponentPropType;
  name: string;
  /**
   * 顺便绑定的对象（布尔属性绑它的显示隐藏，文字属性绑它的文字，换组件属性绑这个嵌套实例换成哪个组件，
   * 数字属性绑 target 那一项数值）；省略时只加属性。省略时加到选中的主组件或变体集上
   */
  layerId?: NodeId;
  /** 只加属性时加到哪个主组件或变体集上 */
  ownerId?: NodeId;
  /** 数字属性绑哪一项（圆角、字号这些）；只加属性时不用给 */
  target?: NumberTarget;
}

/** 这个对象能不能绑这种属性（数字属性还要看它有没有这一项） */
function canBind(layer: SceneNode, type: ComponentPropType, target?: NumberTarget): boolean {
  if (type === 'text') return layer.type === 'text';
  if (type === 'instance') return isInstance(layer);
  if (type === 'number') return !!target && readNumberTarget(layer, target) !== null;
  return true;
}

/** 绑定写在 propRefs 的哪里 */
function withRef(refs: PropRefs | undefined, type: ComponentPropType, propId: string | null, target?: NumberTarget) {
  const next: PropRefs = { ...refs };
  if (type === 'number') {
    if (!target) return refs;
    const numbers = { ...next.numbers };
    if (propId) numbers[target] = propId;
    else delete numbers[target];
    if (Object.keys(numbers).length > 0) next.numbers = numbers;
    else delete next.numbers;
  } else {
    const key = type === 'boolean' ? 'visible' : type === 'text' ? 'text' : 'swap';
    if (propId) next[key] = propId;
    else delete next[key];
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

/** 组件属性定义在哪（主组件或者它所在的变体集） */
function ownerOf(editor: Editor, args: AddPropArgs): SceneNode | null {
  if (args.layerId) {
    const main = ownerMain(editor, editor.store.get(args.layerId));
    return main ? propOwnerOf(editor.store, main.id) : null;
  }
  const node = editor.store.get(args.ownerId ?? '');
  if (isComponentSet(node)) return node;
  return isComponent(node) ? propOwnerOf(editor.store, node.id) : null;
}

/**
 * 加一个组件属性。给了 layerId 时顺便把那个对象绑上：布尔属性的默认值取它现在显示不显示；文字属性要求它是文本。
 * 返回新属性的 id（界面用不上时不管）
 */
export const addComponentProp: Command<AddPropArgs> = {
  id: 'component.addProp',
  enabled: (editor, args) => !!args && ownerOf(editor, args) !== null,
  run(editor, args) {
    const owner = ownerOf(editor, args);
    if (!owner) return;
    const layer = args.layerId ? editor.store.get(args.layerId) : undefined;
    if (layer && !canBind(layer, args.type, args.target)) return;
    // 数字属性的默认值取绑定的那一项现在的值（主组件就是默认的样子）
    const number = layer && args.type === 'number' && args.target ? readNumberTarget(layer, args.target) : null;
    const prop: ComponentProp = {
      id: createId(),
      name: args.name,
      type: args.type,
      ...(args.type === 'boolean' ? { default: layer ? layer.visible : true } : {}),
      ...(args.type === 'number' ? { default: number ?? 0 } : {}),
    };
    const props = 'componentProps' in owner ? (owner.componentProps ?? []) : [];
    editor.store.transact('add component property', (tx) => {
      tx.update(owner.id, { componentProps: [...props, prop] });
      if (layer) tx.update(layer.id, { propRefs: withRef(layer.propRefs, args.type, prop.id, args.target) });
    });
    editor.store.sealHistory();
  },
};

/** 属性定义所在的节点里的属性表 */
function propList(node: SceneNode | undefined): readonly ComponentProp[] | null {
  if (node?.type === 'frame' || node?.type === 'group') return node.componentProps ?? [];
  return null;
}

/** 这个属性定义所在的组件（变体集时是集里的每个变体）里绑定了它的对象 */
function boundLayers(editor: Editor, ownerId: NodeId, propId: string, key: keyof PropRefs): SceneNode[] {
  const { store } = editor;
  const owner = store.get(ownerId);
  const mains = isComponentSet(owner) ? variantsOf(store, ownerId) : isComponent(owner) ? [owner] : [];
  const out: SceneNode[] = [];
  const visit = (id: NodeId): void => {
    for (const child of store.children(id)) {
      const ref = child.propRefs?.[key];
      if (ref === propId || (typeof ref === 'object' && Object.values(ref).includes(propId))) out.push(child);
      visit(child.id);
    }
  };
  mains.forEach((m) => visit(m.id));
  return out;
}

/**
 * 改组件属性：改名；布尔属性改默认值时，主组件里绑定它的对象一起显示或藏起来；数字属性改默认值时，
 * 主组件里绑定它的那几项数值一起改（主组件就是默认的样子）
 */
export const updateComponentProp: Command<{
  ownerId: NodeId;
  propId: string;
  name?: string;
  default?: boolean | number;
}> = {
  id: 'component.updateProp',
  enabled: (editor, args) => !!propList(editor.store.get(args?.ownerId ?? ''))?.some((p) => p.id === args?.propId),
  run(editor, { ownerId, propId, name, default: value }) {
    const list = propList(editor.store.get(ownerId));
    const prop = list?.find((p) => p.id === propId);
    if (!list || !prop) return;
    const boolean = typeof value === 'boolean' && prop.type === 'boolean';
    const number = typeof value === 'number' && Number.isFinite(value) && prop.type === 'number';
    const next: ComponentProp = {
      ...prop,
      ...(name !== undefined && name.trim() ? { name: name.trim() } : {}),
      ...(boolean || number ? { default: value } : {}),
    };
    editor.store.transact('edit component property', (tx) => {
      tx.update(ownerId, { componentProps: list.map((p) => (p.id === propId ? next : p)) });
      if (boolean) {
        for (const layer of boundLayers(editor, ownerId, propId, 'visible')) tx.update(layer.id, { visible: value });
      }
      if (number) {
        for (const layer of boundLayers(editor, ownerId, propId, 'numbers')) {
          let current = tx.get(layer.id)!;
          for (const [target, id] of Object.entries(layer.propRefs?.numbers ?? {}) as [NumberTarget, string][]) {
            if (id !== propId) continue;
            const patch = numberTargetPatch(current, target, value);
            if (patch) {
              tx.update(layer.id, patch);
              current = tx.get(layer.id)!;
            }
          }
        }
      }
    });
    editor.store.sealHistory();
  },
};

/** 删掉组件属性：绑定它的对象解绑（样子不变），实例上的值留着不管（用不上了） */
export const removeComponentProp: Command<{ ownerId: NodeId; propId: string }> = {
  id: 'component.removeProp',
  enabled: (editor, args) => !!propList(editor.store.get(args?.ownerId ?? ''))?.some((p) => p.id === args?.propId),
  run(editor, { ownerId, propId }) {
    const list = propList(editor.store.get(ownerId));
    if (!list) return;
    editor.store.transact('remove component property', (tx) => {
      const rest = list.filter((p) => p.id !== propId);
      tx.update(ownerId, { componentProps: rest.length > 0 ? rest : undefined });
      for (const key of ['visible', 'text', 'swap', 'numbers'] as const) {
        for (const layer of boundLayers(editor, ownerId, propId, key)) {
          const current = tx.get(layer.id)!;
          const refs: PropRefs = { ...current.propRefs };
          if (key === 'numbers') {
            const numbers = Object.fromEntries(Object.entries(refs.numbers ?? {}).filter(([, id]) => id !== propId));
            if (Object.keys(numbers).length > 0) refs.numbers = numbers;
            else delete refs.numbers;
          } else delete refs[key];
          tx.update(layer.id, { propRefs: Object.keys(refs).length > 0 ? refs : undefined });
        }
      }
    });
    editor.store.sealHistory();
  },
};

/**
 * 把主组件里的一个对象绑到（或者解绑）一个组件属性上。type 是绑哪种（数字属性再给 target：绑哪一项）；
 * 绑的属性要是这一种
 */
export const bindComponentProp: Command<{
  layerId: NodeId;
  type: ComponentPropType;
  target?: NumberTarget;
  propId: string | null;
}> = {
  id: 'component.bindProp',
  enabled: (editor, args) => ownerMain(editor, editor.store.get(args?.layerId ?? '')) !== null,
  run(editor, { layerId, type, target, propId }) {
    const layer = editor.store.get(layerId);
    const main = ownerMain(editor, layer);
    if (!layer || !main || !canBind(layer, type, target)) return;
    if (propId && !propsOf(editor.store, main.id).some((p) => p.id === propId && p.type === type)) return;
    editor.store.transact('bind component property', (tx) =>
      tx.update(layerId, { propRefs: withRef(layer.propRefs, type, propId, target) }),
    );
    editor.store.sealHistory();
  },
};

/**
 * 主组件里的嵌套实例在外层实例的组件面板里列不列出来（Figma 的"暴露嵌套实例"）
 */
export const setExposedInstance: Command<{ layerId: NodeId; exposed: boolean }> = {
  id: 'component.setExposed',
  enabled: (editor, args) => {
    const layer = editor.store.get(args?.layerId ?? '');
    return isInstance(layer) && ownerMain(editor, layer) !== null && ownerMain(editor, layer)?.id !== layer.id;
  },
  run(editor, { layerId, exposed }) {
    const layer = editor.store.get(layerId);
    if (!isInstance(layer)) return;
    editor.store.transact('expose nested instance', (tx) =>
      tx.update(layerId, { exposed: exposed ? true : undefined }),
    );
    editor.store.sealHistory();
  },
};

/** 实例里绑着这个换组件属性的嵌套实例（副本） */
function swapTargets(editor: Editor, instanceId: NodeId, propId: string): NodeId[] {
  const { store } = editor;
  const out: NodeId[] = [];
  const visit = (id: NodeId): void => {
    for (const child of store.children(id)) {
      const source = child.source ? store.get(child.source) : undefined;
      if (isInstance(child) && source?.propRefs?.swap === propId) out.push(child.id);
      visit(child.id);
    }
  };
  visit(instanceId);
  return out;
}

/** 选中的（或者 ids 指定的）实例（最外层的或者嵌套的）里，主组件有这个属性的 */
function instancesWithProp(editor: Editor, propId: string, ids?: readonly NodeId[]): GroupNode[] {
  return targetNodes(editor, ids).filter(
    (n): n is GroupNode => isInstance(n) && propsOf(editor.store, n.instanceOf).some((p) => p.id === propId),
  );
}

/**
 * 实例设组件属性的值（几个实例一起设）。ids 给了时设的是它们（外层实例的组件面板里列出来的嵌套实例，记成那一层的覆盖）。
 * 换组件属性的值是组件的 id，要是能换过去的组件（不会套住自己）
 */
export const setComponentPropValue: Command<{
  propId: string;
  value: boolean | string | number;
  mergeKey?: string;
  ids?: readonly NodeId[];
}> = {
  id: 'component.setPropValue',
  enabled: (editor, args) => instancesWithProp(editor, args?.propId ?? '', args?.ids).length > 0,
  run(editor, { propId, value, mergeKey, ids }) {
    const targets = instancesWithProp(editor, propId, ids);
    // 换组件属性：换过去的组件不能套住自己（实例里绑着这个属性的嵌套实例都要能换过去）
    const first = targets[0];
    const prop = first?.instanceOf ? propsOf(editor.store, first.instanceOf).find((p) => p.id === propId) : null;
    if (prop?.type === 'instance') {
      if (typeof value !== 'string') return;
      const ok = targets.every((instance) =>
        swapTargets(editor, instance.id, propId).every((id) => {
          const node = editor.store.get(id);
          return (isInstance(node) && node.instanceOf === value) || canSwapInstance(editor.store, id, value);
        }),
      );
      if (!ok) return;
    }
    if (targets.length === 0) return;
    editor.store.transact(
      'component property value',
      (tx) => {
        for (const instance of targets) {
          const current = tx.get(instance.id) as GroupNode;
          tx.update(instance.id, { propValues: { ...current.propValues, [propId]: value } });
        }
      },
      mergeKey ? { mergeKey } : undefined,
    );
    if (!mergeKey) editor.store.sealHistory();
  },
};
