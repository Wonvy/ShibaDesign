import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DocStore,
  createNode,
  isComponentSet,
  propsOf,
  rgba,
  solid,
  translation,
  validateDocument,
  variantProperties,
  variantsOf,
  worldTransform,
  type FrameNode,
  type GroupNode,
  type NodeId,
  type SceneNode,
  type TextNode,
} from '@shiba/core';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { createEditor, type Editor } from '../src';

const require = createRequire(import.meta.url);
let ck: CanvasKit;
beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

function setup(): { editor: Editor; store: DocStore; page: NodeId } {
  const store = DocStore.create();
  const editor = createEditor({
    ck,
    store,
    theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
    defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
  });
  editor.viewport = { width: 1600, height: 1000 };
  return { editor, store, page: store.root.id };
}

/** 一个按钮组件：底板、图标、文字，放在 (x, 0)，名字 name */
function button(editor: Editor, store: DocStore, page: NodeId, x: number, name: string): GroupNode {
  const ids = store.transact('button', (tx) => {
    const bg = tx.create(
      createNode('rect', {
        parent: page,
        index: store.indexOnTop(page),
        seq: 1,
        name: 'bg',
        transform: translation(x, 0),
        size: [120, 40],
        fill: solid(rgba(0.2, 0.4, 0.9)),
        stroke: null,
        cornerRadius: 6,
      }),
    );
    const icon = tx.create(
      createNode('rect', {
        parent: page,
        index: store.indexOnTop(page),
        seq: 2,
        name: 'Icon',
        transform: translation(x + 8, 12),
        size: [16, 16],
        fill: solid(rgba(1, 1, 1)),
        stroke: null,
        cornerRadius: 0,
      }),
    );
    const label = tx.create(
      createNode('text', {
        parent: page,
        index: store.indexOnTop(page),
        seq: 3,
        name: 'Label',
        transform: translation(x + 30, 10),
        text: '确定',
        style: {
          fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
          fontSize: 16,
          fontWeight: 400,
          lineHeight: 1.2,
          letterSpacing: 0,
        },
        align: 'left',
        sizing: 'auto',
        fill: solid(rgba(1, 1, 1)),
      }),
    );
    return [bg.id, icon.id, label.id];
  });
  editor.select(ids);
  editor.commands.run('component.create');
  const main = editor.selectedNodes()[0] as GroupNode;
  store.transact('name', (tx) => tx.update(main.id, { name }));
  return store.get(main.id) as GroupNode;
}

function child(store: DocStore, parent: NodeId, name: string): SceneNode {
  const found = store.children(parent).find((n) => n.name === name);
  if (!found) throw new Error(name);
  return found;
}

describe('变体', () => {
  it('合并为变体：放进一个框住它们的变体集，位置不变，每个取一个值；一步撤销', () => {
    const { editor, store, page } = setup();
    const a = button(editor, store, page, 0, 'Primary');
    const b = button(editor, store, page, 200, 'Secondary');
    const before = [a, b].map((n) => worldTransform(store, n.id));
    editor.select([a.id, b.id]);
    editor.commands.run('component.combineVariants', {
      name: 'Button',
      property: 'Type',
      values: ['Primary', 'Secondary'],
    });
    const set = editor.selectedNodes()[0] as FrameNode;
    expect(isComponentSet(set)).toBe(true);
    expect(set.name).toBe('Button');
    expect(variantsOf(store, set.id).map((v) => v.id)).toEqual([a.id, b.id]);
    expect(variantProperties(store, set.id)).toEqual([{ name: 'Type', values: ['Primary', 'Secondary'] }]);
    // 位置不变，集四周留 20
    expect([a, b].map((n) => worldTransform(store, n.id))).toEqual(before);
    expect(set.transform[4]).toBe(-20);
    expect(set.size[0]).toBe(320 + 40);
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    store.undo();
    expect(store.get(set.id)).toBeUndefined();
    expect((store.get(a.id) as GroupNode).variant).toBeUndefined();
  });

  it('加变体、改值、属性改名、加删属性；实例换变体时按属性找，覆盖按图层名保留', () => {
    const { editor, store, page } = setup();
    const a = button(editor, store, page, 0, 'Primary');
    const b = button(editor, store, page, 200, 'Secondary');
    editor.select([a.id, b.id]);
    editor.commands.run('component.combineVariants', {
      name: 'Button',
      property: 'Type',
      values: ['Primary', 'Secondary'],
    });
    const setId = editor.selection[0]!;
    editor.commands.run('component.addVariantProperty', { setId, name: 'State', value: 'Normal' });
    // 复制第一个变体：值加上序号，放在最右边，集跟着变宽
    editor.select([a.id]);
    editor.commands.run('component.addVariant');
    const added = editor.selectedNodes()[0] as GroupNode;
    expect(added.variant).toEqual({ Type: 'Primary 2', State: 'Normal' });
    expect(store.get(setId)!.size[0]).toBeGreaterThan(360);
    editor.commands.run('component.setVariantValue', { id: added.id, property: 'Type', value: 'Primary' });
    editor.commands.run('component.setVariantValue', { id: added.id, property: 'State', value: 'Disabled' });
    store.transact('grey', (tx) => tx.update(child(store, added.id, 'bg').id, { fill: solid(rgba(0.6, 0.6, 0.6)) }));
    expect(variantProperties(store, setId)).toEqual([
      { name: 'Type', values: ['Primary', 'Secondary'] },
      { name: 'State', values: ['Normal', 'Disabled'] },
    ]);
    // 实例：从 Primary/Normal 换成 Disabled，覆盖（文字）按图层名留着
    editor.commands.run('component.place', { componentId: a.id, at: { x: 600, y: 400 } });
    const instance = editor.selectedNodes()[0] as GroupNode;
    const label = child(store, instance.id, 'Label');
    store.transact('text', (tx) => tx.update(label.id, { text: '保存' }));
    editor.select([instance.id]);
    editor.commands.run('component.setInstanceVariant', { property: 'State', value: 'Disabled' });
    expect((store.get(instance.id) as GroupNode).instanceOf).toBe(added.id);
    expect((child(store, instance.id, 'Label') as TextNode).text).toBe('保存');
    const bg = child(store, instance.id, 'bg');
    expect('fill' in bg && bg.fill?.type === 'solid' ? bg.fill.color : null).toEqual(rgba(0.6, 0.6, 0.6));
    // 换 Type：Secondary 没有 Disabled，挑最接近的 Secondary/Normal
    editor.commands.run('component.setInstanceVariant', { property: 'Type', value: 'Secondary' });
    expect((store.get(instance.id) as GroupNode).instanceOf).toBe(b.id);
    // 属性改名、删掉
    editor.commands.run('component.renameVariantProperty', { setId, from: 'State', to: 'Status' });
    expect(variantProperties(store, setId).map((p) => p.name)).toEqual(['Type', 'Status']);
    editor.commands.run('component.removeVariantProperty', { setId, name: 'Status' });
    expect(variantProperties(store, setId)).toEqual([{ name: 'Type', values: ['Primary', 'Secondary'] }]);
    expect(editor.commands.canRun('component.removeVariantProperty', { setId, name: 'Type' })).toBe(false);
  });
});

describe('组件属性', () => {
  it('加属性顺便绑定；实例设值时图标藏起来、文字换掉；改默认值时主组件和没设值的实例一起变；删属性时解绑', () => {
    const { editor, store, page } = setup();
    const main = button(editor, store, page, 0, 'Button');
    const icon = child(store, main.id, 'Icon');
    const label = child(store, main.id, 'Label');
    editor.commands.run('component.addProp', { type: 'boolean', name: 'Show icon', layerId: icon.id });
    editor.commands.run('component.addProp', { type: 'text', name: 'Label', layerId: label.id });
    // 文字属性只能绑文本
    editor.commands.run('component.addProp', { type: 'text', name: 'Bad', layerId: icon.id });
    const [show, text] = propsOf(store, main.id);
    expect(propsOf(store, main.id)).toHaveLength(2);
    expect(show).toMatchObject({ name: 'Show icon', type: 'boolean', default: true });
    expect(store.get(icon.id)!.propRefs).toEqual({ visible: show!.id });
    expect(store.get(label.id)!.propRefs).toEqual({ text: text!.id });

    editor.commands.run('component.place', { componentId: main.id, at: { x: 600, y: 400 } });
    const one = editor.selectedNodes()[0] as GroupNode;
    editor.commands.run('component.setPropValue', { propId: show!.id, value: false });
    editor.commands.run('component.setPropValue', { propId: text!.id, value: '取消' });
    expect(child(store, one.id, 'Icon').visible).toBe(false);
    expect((child(store, one.id, 'Label') as TextNode).text).toBe('取消');
    expect(child(store, one.id, 'Label').overrides).toBeUndefined();

    editor.commands.run('component.place', { componentId: main.id, at: { x: 900, y: 400 } });
    const two = editor.selectedNodes()[0] as GroupNode;
    // 默认值改成 false：主组件里的图标藏起来，没设值的实例也藏，设了 false 的不变
    editor.commands.run('component.updateProp', { ownerId: main.id, propId: show!.id, default: false });
    expect(store.get(icon.id)!.visible).toBe(false);
    expect(child(store, two.id, 'Icon').visible).toBe(false);
    editor.commands.run('component.updateProp', { ownerId: main.id, propId: show!.id, name: 'Icon' });
    expect(propsOf(store, main.id)[0]!.name).toBe('Icon');

    editor.commands.run('component.removeProp', { ownerId: main.id, propId: text!.id });
    expect(propsOf(store, main.id)).toHaveLength(1);
    expect(store.get(label.id)!.propRefs).toBeUndefined();
    // 解绑、再绑
    editor.commands.run('component.bindProp', { layerId: icon.id, key: 'visible', propId: null });
    expect(store.get(icon.id)!.propRefs).toBeUndefined();
    editor.commands.run('component.bindProp', { layerId: icon.id, key: 'visible', propId: show!.id });
    expect(store.get(icon.id)!.propRefs).toEqual({ visible: show!.id });
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });

  it('变体集上的属性：合并时各自的属性合到集上，换变体时值留着', () => {
    const { editor, store, page } = setup();
    const a = button(editor, store, page, 0, 'Primary');
    const b = button(editor, store, page, 200, 'Secondary');
    editor.commands.run('component.addProp', { type: 'text', name: 'Label', layerId: child(store, a.id, 'Label').id });
    const propId = propsOf(store, a.id)[0]!.id;
    editor.select([a.id, b.id]);
    editor.commands.run('component.combineVariants', {
      name: 'Button',
      property: 'Type',
      values: ['Primary', 'Secondary'],
    });
    const setId = editor.selection[0]!;
    expect((store.get(setId) as FrameNode).componentProps?.map((p) => p.id)).toEqual([propId]);
    expect((store.get(a.id) as GroupNode).componentProps).toBeUndefined();
    // 第二个变体的文字也绑上集的属性
    editor.commands.run('component.bindProp', { layerId: child(store, b.id, 'Label').id, key: 'text', propId });
    editor.commands.run('component.place', { componentId: a.id, at: { x: 600, y: 400 } });
    const instance = editor.selectedNodes()[0] as GroupNode;
    editor.commands.run('component.setPropValue', { propId, value: 'Go' });
    editor.commands.run('component.setInstanceVariant', { property: 'Type', value: 'Secondary' });
    expect((store.get(instance.id) as GroupNode).instanceOf).toBe(b.id);
    expect((child(store, instance.id, 'Label') as TextNode).text).toBe('Go');
  });
});
