import { describe, expect, it } from 'vitest';
import {
  DocStore,
  createNode,
  findVariant,
  instanceNodes,
  propsOf,
  resetOverrides,
  rgba,
  solid,
  swapInstance,
  translation,
  validateDocument,
  variantProperties,
  type ComponentProp,
  type GroupNode,
  type NodeId,
  type SceneNode,
  type TextNode,
} from '../src';

function rect(id: string, parent: string, index: string, name?: string): SceneNode {
  return createNode('rect', {
    id,
    parent,
    index,
    seq: 1,
    size: [10, 10],
    fill: solid(rgba(1, 0, 0)),
    stroke: null,
    cornerRadius: 0,
    ...(name ? { name } : {}),
  });
}

function text(id: string, parent: string, index: string, value: string, name?: string): TextNode {
  return createNode('text', {
    id,
    parent,
    index,
    seq: 1,
    transform: translation(0, 20),
    text: value,
    spans: [{ start: 0, end: 1, style: { fontWeight: 700 } }],
    style: {
      fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
      fontSize: 16,
      fontWeight: 400,
      lineHeight: 1.4,
      letterSpacing: 0,
    },
    align: 'left',
    sizing: 'auto',
    fill: solid(rgba(0, 0, 1)),
    ...(name ? { name } : {}),
  });
}

const PROPS: ComponentProp[] = [
  { id: 'pShow', name: '显示图标', type: 'boolean', default: true },
  { id: 'pLabel', name: '文字', type: 'text' },
];

/** 按钮组件 B：底板、图标（绑定"显示图标"）、文字（绑定"文字"） */
function button(store: DocStore, id: string, parent: NodeId, index: string, extra: Partial<GroupNode> = {}): void {
  store.transact('button', (tx) => {
    tx.create(createNode('group', { id, parent, index, seq: 1, component: true, ...extra }));
    tx.create(rect(`${id}.bg`, id, 'a0', 'bg'));
    tx.create({ ...rect(`${id}.icon`, id, 'a1', 'Icon'), propRefs: { visible: 'pShow' } });
    tx.create({ ...text(`${id}.t`, id, 'a2', '确定', 'Label'), propRefs: { text: 'pLabel' } });
  });
  store.sealHistory();
}

function place(store: DocStore, componentId: NodeId, parent: NodeId): NodeId {
  const nodes = instanceNodes(store, componentId, {
    parent,
    index: store.indexOnTop(parent),
    transform: translation(100, 0),
    seq: 1,
  });
  store.transact('instance', (tx) => nodes.forEach((n) => tx.create(n)));
  store.sealHistory();
  return nodes[0]!.id;
}

/** 实例里名字叫 name 的副本（往下找） */
function byName(store: DocStore, parent: NodeId, name: string): SceneNode {
  for (const child of store.children(parent)) {
    if (child.name === name) return child;
    try {
      return byName(store, child.id, name);
    } catch {
      // 接着找
    }
  }
  throw new Error(`找不到 ${name}`);
}

describe('组件属性', () => {
  function setup() {
    const store = DocStore.create();
    const root = store.root.id;
    button(store, 'B', root, 'a0', { componentProps: PROPS });
    return { store, root, instance: place(store, 'B', root) };
  }

  it('实例按自己的取值显示：布尔属性管显示隐藏，文字属性换文字（按字记的样式去掉），不算覆盖；没写的用默认', () => {
    const { store, instance } = setup();
    expect(propsOf(store, 'B')).toEqual(PROPS);
    // 新放的实例：都是默认
    expect(byName(store, instance, 'Icon').visible).toBe(true);
    expect((byName(store, instance, 'Label') as TextNode).text).toBe('确定');
    // 实例自己不带主组件的属性定义
    expect((store.get(instance) as GroupNode).componentProps).toBeUndefined();
    store.transact('values', (tx) => tx.update(instance, { propValues: { pShow: false, pLabel: '取消' } }));
    const icon = byName(store, instance, 'Icon');
    const label = byName(store, instance, 'Label') as TextNode;
    expect(icon.visible).toBe(false);
    expect(label.text).toBe('取消');
    expect(label.spans).toBeUndefined();
    expect(icon.overrides).toBeUndefined();
    expect(label.overrides).toBeUndefined();
    // 主组件改了文字：写了值的实例不变，另一个没写的跟着变
    const other = place(store, 'B', store.root.id);
    store.transact('main text', (tx) => tx.update('B.t', { text: '好的' }));
    expect((byName(store, instance, 'Label') as TextNode).text).toBe('取消');
    expect((byName(store, other, 'Label') as TextNode).text).toBe('好的');
    // 布尔属性的默认值改成 false：没写值的实例跟着藏起来
    store.transact('default', (tx) =>
      tx.update('B', { componentProps: [{ ...PROPS[0]!, default: false }, PROPS[1]!] }),
    );
    expect(byName(store, other, 'Icon').visible).toBe(false);
  });

  it('在实例里直接改绑定的文字、显示隐藏：改的是属性的值，不记覆盖；重置回到默认', () => {
    const { store, instance } = setup();
    const label = byName(store, instance, 'Label');
    store.transact('type', (tx) => tx.update(label.id, { text: '提交', spans: undefined }));
    expect((store.get(instance) as GroupNode).propValues).toEqual({ pLabel: '提交' });
    expect(store.get(label.id)!.overrides).toBeUndefined();
    const icon = byName(store, instance, 'Icon');
    store.transact('hide', (tx) => tx.update(icon.id, { visible: false }));
    expect((store.get(instance) as GroupNode).propValues).toEqual({ pLabel: '提交', pShow: false });
    expect(store.get(icon.id)!.overrides).toBeUndefined();
    // 主组件改了文字，实例照样是自己的值
    store.transact('main', (tx) => tx.update('B.t', { text: '确认' }));
    expect((store.get(label.id) as TextNode).text).toBe('提交');
    // 改没绑定的（底板的颜色）照常记覆盖
    const bg = byName(store, instance, 'bg');
    store.transact('color', (tx) => tx.update(bg.id, { fill: solid(rgba(0, 1, 0)) }));
    expect(store.get(bg.id)!.overrides).toEqual(['fill']);
    // 重置：值和覆盖都去掉
    store.transact('reset', (tx) => resetOverrides(tx, store, instance));
    expect((store.get(instance) as GroupNode).propValues).toBeUndefined();
    expect((byName(store, instance, 'Label') as TextNode).text).toBe('确认');
    expect(byName(store, instance, 'Icon').visible).toBe(true);
    // 一步撤销回到重置前
    store.undo();
    expect((byName(store, instance, 'Label') as TextNode).text).toBe('提交');
  });

  it('嵌套：主组件里的实例写了值，外面的实例照着显示；在外面的实例里改嵌套的文字，记成嵌套那一层的值', () => {
    const store = DocStore.create();
    const root = store.root.id;
    button(store, 'B', root, 'a0', { componentProps: PROPS });
    store.transact('card', (tx) =>
      tx.create(createNode('group', { id: 'K', parent: root, index: 'a1', seq: 1, component: true })),
    );
    const inner = place(store, 'B', 'K');
    store.transact('inner value', (tx) => tx.update(inner, { name: 'Btn', propValues: { pLabel: '内' } }));
    const card = place(store, 'K', root);
    const nested = byName(store, card, 'Btn') as GroupNode;
    expect((byName(store, nested.id, 'Label') as TextNode).text).toBe('内');
    // 在卡片的实例里改按钮的文字
    const label = byName(store, nested.id, 'Label');
    store.transact('type', (tx) => tx.update(label.id, { text: '外' }));
    const after = store.get(nested.id) as GroupNode;
    expect(after.propValues).toEqual({ pLabel: '外' });
    expect(after.overrides).toContain('propValues');
    expect((store.get(label.id) as TextNode).text).toBe('外');
    // 主组件里的按钮再改值：卡片实例里的保留自己的
    store.transact('inner again', (tx) => tx.update(inner, { propValues: { pLabel: '新' } }));
    expect((store.get(label.id) as TextNode).text).toBe('外');
  });

  it('文件校验认得属性的定义、绑定和取值', () => {
    const { store, instance } = setup();
    store.transact('values', (tx) => tx.update(instance, { propValues: { pShow: false, pLabel: 'x' } }));
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    const bad = (mutate: (data: Record<string, Record<string, Record<string, unknown>>>) => void) => {
      const data = JSON.parse(JSON.stringify(store.toJSON()));
      mutate(data);
      expect(() => validateDocument(data)).toThrow();
    };
    bad((d) => (d.nodes!['B.icon']!.propRefs = { visible: 3 }));
    bad((d) => (d.nodes!['B']!.componentProps = [{ id: 'x', name: 'n', type: 'color' }]));
    bad((d) => (d.nodes![instance]!.propValues = { pShow: 1 }));
    bad((d) => (d.nodes!['B']!.variant = { 类型: 2 }));
  });
});

describe('变体', () => {
  /** 变体集 S：B1 主要/正常、B2 次要/正常、B3 主要/禁用；组件属性定义在集上 */
  function set() {
    const store = DocStore.create();
    const root = store.root.id;
    store.transact('set', (tx) =>
      tx.create(
        createNode('frame', {
          id: 'S',
          parent: root,
          index: 'a0',
          seq: 1,
          size: [400, 200],
          cornerRadius: 0,
          clip: false,
          fill: null,
          stroke: null,
          componentSet: true,
          componentProps: PROPS,
        }),
      ),
    );
    button(store, 'B1', 'S', 'a0', { variant: { 类型: '主要', 状态: '正常' } });
    button(store, 'B2', 'S', 'a1', { variant: { 类型: '次要', 状态: '正常' } });
    button(store, 'B3', 'S', 'a2', { variant: { 类型: '主要', 状态: '禁用' } });
    store.transact('b3 color', (tx) => tx.update('B3.bg', { fill: solid(rgba(0.5, 0.5, 0.5)) }));
    return { store, root };
  }

  it('属性和可选的值从变体里收集；换一个值时找取值对得上的变体，对不上时找最接近的', () => {
    const { store } = set();
    expect(variantProperties(store, 'S')).toEqual([
      { name: '类型', values: ['主要', '次要'] },
      { name: '状态', values: ['正常', '禁用'] },
    ]);
    expect(findVariant(store, 'S', { 类型: '主要', 状态: '正常' }, '状态', '禁用')?.id).toBe('B3');
    expect(findVariant(store, 'S', { 类型: '主要', 状态: '禁用' }, '类型', '次要')?.id).toBe('B2');
    expect(findVariant(store, 'S', { 类型: '次要', 状态: '正常' }, '状态', '禁用')?.id).toBe('B3');
    expect(findVariant(store, 'S', { 类型: '主要', 状态: '正常' }, '状态', '没有')).toBeNull();
    // 组件属性是集上的，几个变体共用
    expect(propsOf(store, 'B2')).toEqual(PROPS);
  });

  it('实例换变体：组件属性的值留着、照新变体显示，覆盖按图层名保留，实例上不带变体的取值', () => {
    const { store, root } = set();
    const instance = place(store, 'B1', root);
    expect((store.get(instance) as GroupNode).variant).toBeUndefined();
    store.transact('values', (tx) => tx.update(instance, { propValues: { pLabel: '保存', pShow: false } }));
    const bg = byName(store, instance, 'bg');
    store.transact('opacity', (tx) => tx.update(bg.id, { opacity: 0.5 }));
    store.transact('swap', (tx) => swapInstance(tx, store, instance, 'B3'));
    const after = store.get(instance) as GroupNode;
    expect(after.instanceOf).toBe('B3');
    expect(after.propValues).toEqual({ pLabel: '保存', pShow: false });
    expect((byName(store, instance, 'Label') as TextNode).text).toBe('保存');
    expect(byName(store, instance, 'Icon').visible).toBe(false);
    const newBg = byName(store, instance, 'bg');
    expect(newBg.opacity).toBe(0.5);
    expect('fill' in newBg && newBg.fill?.type === 'solid' ? newBg.fill.color : null).toEqual(rgba(0.5, 0.5, 0.5));
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });
});
