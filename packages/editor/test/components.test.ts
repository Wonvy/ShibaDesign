import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DocStore,
  applyToPoint,
  colorStyles,
  components,
  effectStyles,
  gridStyles,
  createNode,
  descendants,
  isComponent,
  isInstance,
  multiply,
  rgba,
  slides,
  solid,
  textStyles,
  translation,
  worldTransform,
  type ArtboardNode,
  type GroupNode,
  type NodeId,
  type RectNode,
  type SceneNode,
  type TextNode,
} from '@shiba/core';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import {
  captureOriginals,
  createEditor,
  importLibrary,
  libraryId,
  libraryNames,
  masterOfSlide,
  resizeLocal,
  slideMasters,
  slidesUsingMaster,
  type Editor,
} from '../src';
import { addInterFont } from './helpers';

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

const GREY = rgba(0.5, 0.5, 0.5);
const RED = rgba(1, 0, 0);

function setup(): { editor: Editor; store: DocStore; board: NodeId } {
  const store = DocStore.create();
  const board = store.transact('board', (tx) =>
    tx.create(
      createNode('artboard', {
        parent: store.root.id,
        index: 'a0',
        seq: 1,
        size: [1280, 720],
        fill: solid(rgba(1, 1, 1)),
        deck: { order: 'a0', notes: '' },
      }),
    ),
  ).id;
  const editor = createEditor({
    ck,
    store,
    theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
    defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
  });
  editor.viewport = { width: 1600, height: 1000 };
  return { editor, store, board };
}

function addRect(store: DocStore, parent: NodeId, x: number, y: number, w = 100, h = 50): RectNode {
  return store.transact('rect', (tx) =>
    tx.create(
      createNode('rect', {
        parent,
        index: store.indexOnTop(parent),
        seq: 1,
        transform: translation(x, y),
        size: [w, h],
        fill: solid(GREY),
        stroke: { color: RED, width: 2 },
        cornerRadius: 0,
      }),
    ),
  );
}

function addText(store: DocStore, parent: NodeId, x: number, y: number): TextNode {
  return store.transact('text', (tx) =>
    tx.create(
      createNode('text', {
        parent,
        index: store.indexOnTop(parent),
        seq: 1,
        transform: translation(x, y),
        text: '按钮',
        style: {
          fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
          fontSize: 20,
          fontWeight: 400,
          lineHeight: 1.4,
          letterSpacing: 0,
        },
        align: 'left',
        sizing: 'auto',
        fill: solid(rgba(0, 0, 0)),
      }),
    ),
  );
}

/** 选中两个对象做成组件，再放一个实例，返回主组件和实例 */
function makeComponent(editor: Editor, store: DocStore, board: NodeId): { main: GroupNode; instance: GroupNode } {
  const a = addRect(store, board, 100, 100);
  const b = addRect(store, board, 120, 160, 40, 20);
  editor.select([a.id, b.id]);
  expect(editor.commands.run('component.create')).toBe(true);
  const main = store.get(editor.selection[0]!) as GroupNode;
  editor.commands.run('component.place', { componentId: main.id, at: { x: 800, y: 400 } });
  const instance = store.get(editor.selection[0]!) as GroupNode;
  return { main, instance };
}

describe('组件命令', () => {
  it('选中几个对象做成主组件，再放一个实例：实例的中心在指定的位置', () => {
    const { editor, store, board } = setup();
    const { main, instance } = makeComponent(editor, store, board);
    expect(isComponent(main)).toBe(true);
    expect(main.seq).toBe(1);
    expect(isInstance(instance)).toBe(true);
    expect(instance.parent).toBe(board);
    const bounds = editor.geometry.worldBounds(instance);
    expect(bounds.x + bounds.w / 2).toBeCloseTo(800);
    expect(bounds.y + bounds.h / 2).toBeCloseTo(400);
    expect(bounds.w).toBeCloseTo(editor.geometry.worldBounds(main).w);
  });

  it('只选一个普通编组时直接把它标成主组件', () => {
    const { editor, store, board } = setup();
    const a = addRect(store, board, 0, 0);
    editor.select([a.id]);
    editor.commands.run('group.create');
    const group = editor.selection[0]!;
    editor.commands.run('component.create');
    expect(editor.selection).toEqual([group]);
    expect(isComponent(store.get(group))).toBe(true);
  });

  it('实例里的东西不能编组、复制、调层序、转轮廓；删除等于隐藏', () => {
    const { editor, store, board } = setup();
    const { instance } = makeComponent(editor, store, board);
    const [first, second] = store.children(instance.id);
    editor.select([first!.id, second!.id]);
    expect(editor.commands.canRun('group.create')).toBe(false);
    expect(editor.commands.canRun('component.create')).toBe(false);
    expect(editor.commands.canRun('edit.duplicate')).toBe(false);
    expect(editor.commands.canRun('arrange.order', 'front')).toBe(false);
    expect(editor.commands.canRun('path.outlineStroke')).toBe(false);
    expect(editor.commands.canRun('boolean.create', 'union')).toBe(false);
    editor.commands.run('edit.delete');
    expect(store.children(instance.id)).toHaveLength(2);
    expect(store.get(first!.id)!.visible).toBe(false);
    expect(store.get(first!.id)!.overrides).toEqual(['visible']);
    // 重置之后回来
    editor.select([instance.id]);
    editor.commands.run('component.reset');
    expect(store.get(first!.id)!.visible).toBe(true);
  });

  it('主组件不能放进主组件，主组件里不能放自己的实例', () => {
    const { editor, store, board } = setup();
    const { main, instance } = makeComponent(editor, store, board);
    // 把实例和主组件里的东西编到一起：编组会把实例挪进主组件
    editor.select([store.children(main.id)[0]!.id, instance.id]);
    expect(editor.commands.canRun('group.create')).toBe(false);
    // 主组件和别的东西一起再做成组件
    const other = addRect(store, board, 600, 600);
    editor.select([main.id, other.id]);
    expect(editor.commands.canRun('component.create')).toBe(false);
    // 主组件里的东西不能再做组件
    editor.select([store.children(main.id)[0]!.id]);
    expect(editor.commands.canRun('component.create')).toBe(false);
  });

  it('按约束改大小的实例拖大：改的是框，左上角不动，底板（左右拉伸）变宽、描边不变粗', () => {
    const { editor, store, board } = setup();
    const { main, instance } = makeComponent(editor, store, board);
    const mainRect = store.children(main.id)[0]!;
    store.transact('constraints', (tx) => tx.update(mainRect.id, { constraints: { h: 'leftRight', v: 'top' } }));
    editor.select([instance.id]);
    editor.commands.run('component.resizeMode', { mode: 'constraints' });
    const box = editor.geometry.localBounds(store.get(instance.id)!);
    const left = applyToPoint(worldTransform(store, instance.id), box.x, box.y);
    const originals = captureOriginals(store, [instance.id]);
    store.transact('resize', (tx) => resizeLocal(tx, store, originals, instance.id, box, { ...box, w: box.w * 2 }));
    store.sealHistory();
    const root = store.get(instance.id) as GroupNode;
    expect(root.instanceBox?.[0]).toBeCloseTo(box.w * 2);
    expect(root.transform[0]).toBeCloseTo(1);
    const copy = store.children(instance.id)[0] as RectNode;
    expect(copy.size[0]).toBeCloseTo(box.w * 2);
    expect(copy.stroke?.width).toBe(2);
    const after = editor.geometry.localBounds(root);
    expect(applyToPoint(worldTransform(store, instance.id), after.x, after.y)).toEqual(left);
    store.undo();
    expect((store.get(instance.id) as GroupNode).instanceBox?.[0]).toBeCloseTo(box.w);
  });

  it('按约束改大小的实例里的自动布局画框按实例的大小排：子对象按画框的排法，不按自己的约束', () => {
    const { editor, store, board } = setup();
    // 一个横排、宽度固定、居中排的画框，里面两个 20 × 20 的方块；画框在主组件里左右拉伸
    const frame = store.transact('frame', (tx) =>
      tx.create(
        createNode('frame', {
          parent: board,
          index: store.indexOnTop(board),
          seq: 1,
          transform: translation(100, 100),
          size: [200, 40],
          fill: solid(GREY),
          stroke: null,
          cornerRadius: 0,
          clip: true,
          constraints: { h: 'leftRight', v: 'top' },
          layout: {
            direction: 'horizontal',
            gap: 10,
            padding: [10, 10, 10, 10],
            justify: 'center',
            align: 'center',
            sizing: { h: 'fixed', v: 'fixed' },
          },
        }),
      ),
    );
    const one = addRect(store, frame.id, 0, 0, 20, 20);
    addRect(store, frame.id, 0, 0, 20, 20);
    // 第二个方块宽度填满：实例变宽时它跟着变宽
    store.transact('fill', (tx) =>
      tx.update(store.children(frame.id)[1]!.id, { layoutSizing: { h: 'fill', v: 'fixed' } }),
    );
    editor.select([frame.id]);
    expect(editor.commands.run('component.create')).toBe(true);
    const main = store.get(editor.selection[0]!) as GroupNode;
    editor.commands.run('component.place', { componentId: main.id, at: { x: 800, y: 400 } });
    const instance = store.get(editor.selection[0]!) as GroupNode;
    editor.commands.run('component.resizeMode', { mode: 'constraints' });
    const box = editor.geometry.localBounds(store.get(instance.id)!);
    const originals = captureOriginals(store, [instance.id]);
    store.transact('resize', (tx) => resizeLocal(tx, store, originals, instance.id, box, { ...box, w: box.w + 100 }));
    store.sealHistory();
    const copyFrame = store.children(instance.id)[0]!;
    expect(copyFrame.size[0]).toBeCloseTo(300);
    const [a, b] = store.children(copyFrame.id);
    // 内宽 280：第一个 20、间距 10，第二个填满剩下的 250
    expect(a!.transform[4]).toBeCloseTo(10);
    expect(b!.size[0]).toBeCloseTo(250);
    expect(b!.transform[4]).toBeCloseTo(40);
    // 自动布局写出来的位置、大小不算覆盖：主组件里第一个方块变大，实例照样跟着、重新排
    expect(a!.overrides ?? []).toEqual([]);
    expect(b!.overrides ?? []).toEqual([]);
    store.transact('grow', (tx) => tx.update(one.id, { size: [40, 20] }));
    const [a2, b2] = store.children(copyFrame.id);
    expect(a2!.size[0]).toBeCloseTo(40);
    expect(b2!.size[0]).toBeCloseTo(230);
    expect(b2!.transform[4]).toBeCloseTo(60);
  });

  it('按约束改大小的实例放在自动布局画框里、宽度填满：画框变宽时实例的框跟着变，里面的东西按约束摆', () => {
    const { editor, store, board } = setup();
    const { main, instance } = makeComponent(editor, store, board);
    const mainRect = store.children(main.id)[0]!;
    store.transact('constraints', (tx) => tx.update(mainRect.id, { constraints: { h: 'leftRight', v: 'top' } }));
    editor.select([instance.id]);
    editor.commands.run('component.resizeMode', { mode: 'constraints' });
    const width = (store.get(instance.id) as GroupNode).instanceBox![0];
    // 把实例放进一个横排、宽度固定的自动布局画框，宽度填满
    const frame = store.transact('frame', (tx) =>
      tx.create(
        createNode('frame', {
          parent: board,
          index: store.indexOnTop(board),
          seq: 1,
          transform: translation(0, 400),
          size: [width + 20, 200],
          fill: null,
          stroke: null,
          cornerRadius: 0,
          clip: false,
          layout: {
            direction: 'horizontal',
            gap: 0,
            padding: [10, 10, 10, 10],
            justify: 'start',
            align: 'start',
            sizing: { h: 'fixed', v: 'fixed' },
          },
        }),
      ),
    );
    store.transact('move in', (tx) =>
      tx.update(instance.id, {
        parent: frame.id,
        index: store.indexOnTop(frame.id),
        layoutSizing: { h: 'fill', v: 'fixed' },
      }),
    );
    store.transact('widen', (tx) => tx.update(frame.id, { size: [width + 120, 200] }));
    const root = store.get(instance.id) as GroupNode;
    expect(root.instanceBox![0]).toBeCloseTo(width + 100);
    expect(root.transform[0]).toBeCloseTo(1);
    // 底板左右拉伸，跟着实例的框变宽
    expect((store.children(instance.id)[0] as RectNode).size[0]).toBeCloseTo(width + 100);
  });

  it('实例拖大一倍：写进变换矩阵，主组件改了照样同步，一步撤销', () => {
    const { editor, store, board } = setup();
    const { main, instance } = makeComponent(editor, store, board);
    const box = editor.geometry.localBounds(instance);
    const originals = captureOriginals(store, [instance.id]);
    store.transact(
      'resize',
      (tx) => resizeLocal(tx, store, originals, instance.id, box, { ...box, w: box.w * 2, h: box.h * 2 }),
      {},
    );
    store.sealHistory();
    const scaled = store.get(instance.id)!;
    expect(scaled.transform[0]).toBeCloseTo(2);
    expect(scaled.transform[3]).toBeCloseTo(2);
    // 左上角不动，大小翻倍
    const before = applyToPoint(worldTransform(store, instance.id), box.x, box.y);
    expect(editor.geometry.worldBounds(scaled).w).toBeCloseTo(box.w * 2);
    const copy = store.children(instance.id)[0] as RectNode;
    expect(copy.size).toEqual([100, 50]);
    expect(copy.stroke?.width).toBe(2);
    // 主组件改大小，实例的副本照样跟着改，画出来按 2 倍
    const mainRect = store.children(main.id)[0]!;
    store.transact('main', (tx) => tx.update(mainRect.id, { size: [150, 50] }));
    expect((store.children(instance.id)[0] as RectNode).size).toEqual([150, 50]);
    expect(applyToPoint(worldTransform(store, instance.id), box.x, box.y)).toEqual(before);
  });

  it('分离实例后不再同步；跳到主组件选中它', () => {
    const { editor, store, board } = setup();
    const { main, instance } = makeComponent(editor, store, board);
    editor.select([instance.id]);
    expect(editor.commands.run('component.goToMain')).toBe(true);
    expect(editor.selection).toEqual([main.id]);
    editor.select([instance.id]);
    editor.commands.run('component.detach');
    expect(isInstance(store.get(instance.id))).toBe(false);
    const mainRect = store.children(main.id)[0]!;
    store.transact('main', (tx) => tx.update(mainRect.id, { size: [10, 10] }));
    expect((store.children(instance.id)[0] as RectNode).size).toEqual([100, 50]);
  });

  it('取消实例的编组：里面的东西变成普通对象，留在原处', () => {
    const { editor, store, board } = setup();
    const { instance } = makeComponent(editor, store, board);
    const before = editor.geometry.worldBounds(store.children(instance.id)[0]!);
    editor.select([instance.id]);
    editor.commands.run('group.release');
    expect(store.has(instance.id)).toBe(false);
    const released = editor.selectedNodes();
    expect(released).toHaveLength(2);
    expect(released.every((n: SceneNode) => n.source === undefined && n.parent === board)).toBe(true);
    const after = editor.geometry.worldBounds(released[0]!);
    expect(after.x).toBeCloseTo(before.x);
    expect(after.y).toBeCloseTo(before.y);
  });
});

describe('样式命令', () => {
  it('效果样式：从选中对象的效果新建并链接，套到别的对象上，重新定义时都跟着变，断开、删除', () => {
    const { editor, store, board } = setup();
    const a = addRect(store, board, 0, 0);
    const b = addRect(store, board, 200, 0);
    const shadow = (blur: number) => ({
      type: 'dropShadow' as const,
      color: rgba(0, 0, 0, 0.3),
      x: 0,
      y: 2,
      blur,
      spread: 0,
    });
    store.transact('fx', (tx) => tx.update(a.id, { effects: [shadow(6)] }));
    editor.select([a.id]);
    expect(editor.commands.canRun('style.effect.add', { name: '卡片' })).toBe(true);
    editor.commands.run('style.effect.add', { id: 'fx1', name: ' 卡片 ' });
    expect(effectStyles(store)).toEqual([{ id: 'fx1', name: '卡片', effects: [shadow(6)] }]);
    expect(store.get(a.id)!.effectStyle).toBe('fx1');
    editor.select([b.id]);
    editor.commands.run('style.effect.apply', { id: 'fx1' });
    expect(store.get(b.id)!.effects).toEqual([shadow(6)]);
    // 用改过效果的 b 重新定义：a 也跟着变
    store.transact('edit', (tx) => tx.update(b.id, { effects: [shadow(20)] }));
    expect(store.get(b.id)!.effectStyle).toBeUndefined();
    editor.commands.run('style.effect.redefine', { id: 'fx1' });
    expect(store.get(a.id)!.effects).toEqual([shadow(20)]);
    expect(store.get(b.id)!.effectStyle).toBe('fx1');
    editor.commands.run('style.effect.update', { id: 'fx1', name: '浮起' });
    expect(effectStyles(store)[0]!.name).toBe('浮起');
    editor.commands.run('style.effect.detach');
    expect(store.get(b.id)!.effectStyle).toBeUndefined();
    editor.commands.run('style.effect.remove', { id: 'fx1' });
    expect(effectStyles(store)).toEqual([]);
    expect(store.get(a.id)!.effectStyle).toBeUndefined();
    expect(store.get(a.id)!.effects).toEqual([shadow(20)]);
  });

  it('网格样式：从画板的网格新建并链接，套到别的画板、画框上，改了样式都跟着变，手动改了断开，删掉留着网格', () => {
    const { editor, store, board } = setup();
    const columns = (count: number) => ({
      type: 'columns' as const,
      count,
      gutter: 20,
      margin: 20,
      color: rgba(1, 0, 0, 0.1),
    });
    const other = store.transact('board2', (tx) =>
      tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: store.indexOnTop(store.root.id),
          seq: 2,
          transform: translation(2000, 0),
          size: [800, 600],
          fill: solid(rgba(1, 1, 1)),
          deck: null,
        }),
      ),
    );
    store.transact('grid', (tx) => tx.update(board, { layoutGrids: [columns(12)] }));
    editor.select([board]);
    editor.commands.run('style.grid.add', { id: 'g1', name: ' 12 列桌面 ' });
    expect(gridStyles(store)).toEqual([{ id: 'g1', name: '12 列桌面', grids: [columns(12)] }]);
    expect((store.get(board) as ArtboardNode).gridStyle).toBe('g1');
    editor.select([other.id]);
    editor.commands.run('style.grid.apply', { id: 'g1' });
    expect((store.get(other.id) as ArtboardNode).layoutGrids).toEqual([columns(12)]);
    // 改成 8 列再重新定义：两张画板都变成 8 列
    store.transact('edit', (tx) => tx.update(other.id, { layoutGrids: [columns(8)] }));
    expect((store.get(other.id) as ArtboardNode).gridStyle).toBeUndefined();
    editor.commands.run('style.grid.redefine', { id: 'g1' });
    expect((store.get(board) as ArtboardNode).layoutGrids).toEqual([columns(8)]);
    expect((store.get(other.id) as ArtboardNode).gridStyle).toBe('g1');
    // 删掉样式：链接断开，网格留着
    editor.commands.run('style.grid.remove', { id: 'g1' });
    expect((store.get(board) as ArtboardNode).gridStyle).toBeUndefined();
    expect((store.get(board) as ArtboardNode).layoutGrids).toEqual([columns(8)]);
    // 文件校验认这两个字段
    expect(() => DocStore.fromJSON(store.toJSON())).not.toThrow();
  });

  it('从选中对象的颜色新建颜色样式并链接；改样式时对象跟着变；删样式断开', () => {
    const { editor, store, board } = setup();
    const a = addRect(store, board, 0, 0);
    const b = addRect(store, board, 200, 0);
    editor.select([a.id]);
    editor.commands.run('style.color.add', { id: 's1', name: '  主色  ', color: GREY, link: 'fill' });
    expect(colorStyles(store)).toEqual([{ id: 's1', name: '主色', color: GREY }]);
    editor.select([b.id]);
    editor.commands.run('style.color.apply', { id: 's1', target: 'stroke' });
    expect((store.get(b.id) as RectNode).stroke).toEqual({ color: GREY, width: 2, colorStyle: 's1' });

    const key = editor.newMergeKey('style');
    editor.commands.run('style.color.update', { id: 's1', color: rgba(0, 0.5, 0), mergeKey: key });
    editor.commands.run('style.color.update', { id: 's1', color: rgba(0, 0, 1), mergeKey: key });
    store.sealHistory();
    expect((store.get(a.id) as RectNode).fill).toEqual({ type: 'solid', color: rgba(0, 0, 1), colorStyle: 's1' });
    expect((store.get(b.id) as RectNode).stroke?.color).toEqual(rgba(0, 0, 1));
    // 拖取色器的过程是一步撤销
    store.undo();
    expect((store.get(a.id) as RectNode).fill).toEqual({ type: 'solid', color: GREY, colorStyle: 's1' });
    store.redo();

    editor.commands.run('style.color.remove', { id: 's1' });
    expect(colorStyles(store)).toEqual([]);
    expect((store.get(a.id) as RectNode).fill).toEqual({ type: 'solid', color: rgba(0, 0, 1) });
  });

  it('从选中的文字新建文字样式，套给另一段，重新定义后两段都变', () => {
    const { editor, store, board } = setup();
    const a = addText(store, board, 0, 0);
    const b = addText(store, board, 0, 100);
    editor.select([a.id]);
    editor.commands.run('style.text.add', { id: 't1', name: '正文', link: true });
    expect(textStyles(store)[0]!.style.fontSize).toBe(20);
    expect((store.get(a.id) as TextNode).textStyle).toBe('t1');

    editor.select([b.id]);
    editor.commands.run('style.text.apply', { id: 't1' });
    expect((store.get(b.id) as TextNode).textStyle).toBe('t1');

    // 改了 b 的字号就断开了；用它重新定义样式，a 跟着变，b 重新链接上
    store.transact('size', (tx) =>
      tx.update(b.id, { style: { ...(store.get(b.id) as TextNode).style, fontSize: 36 } }),
    );
    expect((store.get(b.id) as TextNode).textStyle).toBeUndefined();
    editor.commands.run('style.text.redefine', { id: 't1' });
    expect((store.get(a.id) as TextNode).style.fontSize).toBe(36);
    expect((store.get(b.id) as TextNode).textStyle).toBe('t1');

    editor.select([a.id]);
    editor.commands.run('style.text.detach');
    expect((store.get(a.id) as TextNode).textStyle).toBeUndefined();
  });

  it('改颜色样式时主组件和实例里链接它的颜色一起变', () => {
    const { editor, store, board } = setup();
    const { main, instance } = makeComponent(editor, store, board);
    editor.select([store.children(main.id)[0]!.id]);
    editor.commands.run('style.color.add', { id: 's', name: '主色', color: RED, link: 'fill' });
    const copy = store.children(instance.id)[0] as RectNode;
    expect(copy.fill).toEqual({ type: 'solid', color: RED, colorStyle: 's' });
    editor.commands.run('style.color.update', { id: 's', color: rgba(0, 1, 0) });
    expect((store.get(copy.id) as RectNode).fill).toEqual({ type: 'solid', color: rgba(0, 1, 0), colorStyle: 's' });
    expect(store.get(copy.id)!.overrides).toBeUndefined();
  });
});

describe('按版式新建幻灯片', () => {
  it('沿用当前页的大小和背景，摆好版式里的对象，是一步撤销', () => {
    const { editor, store, board } = setup();
    store.transact('dark', (tx) => tx.update(board, { fill: solid(rgba(0.1, 0.1, 0.15)) }));
    editor.setActiveArtboard(board);
    editor.commands.run('artboard.add', { layout: 'titleContent', texts: { title: '议程', body: '一\n二' } });
    const created = editor.activeArtboard!;
    expect(created.id).not.toBe(board);
    expect(created.size).toEqual([1280, 720]);
    expect(created.fill).toEqual(solid(rgba(0.1, 0.1, 0.15)));
    const kids = store.children(created.id) as TextNode[];
    expect(kids.map((k) => k.text)).toEqual(['议程', '一\n二']);
    // 深色背景上默认用白字
    expect(kids[0]!.fill?.color).toEqual(rgba(1, 1, 1));
    store.undo();
    expect(store.has(created.id)).toBe(false);
    expect(kids.every((k) => !store.has(k.id))).toBe(true);
  });

  it('新建幻灯片时文字是占位提示：文本框是空的，提示记在 placeholder；图片占位框带提示；标题折行时下面的往下推', async () => {
    const { editor, store, board } = setup();
    // 要真的排字：装上 Inter，先在这一页上放一段同样的字把字体加载好
    addInterFont(editor);
    const long = 'A very long slide title that cannot fit on a single line and has to wrap onto several lines';
    store.transact('probe', (tx) =>
      tx.create(
        createNode('text', {
          parent: board,
          index: 'z0',
          seq: 99,
          text: long,
          style: { ...editor.defaultTextStyle, fontWeight: 700 },
          align: 'left',
          sizing: 'auto',
          fill: solid(rgba(0, 0, 0)),
        }),
      ),
    );
    await editor.fontsReady(board);
    editor.setActiveArtboard(board);
    editor.commands.run('artboard.add', {
      layout: 'imageText',
      texts: { title: '单击添加标题', body: '单击添加正文', image: '图片', imageHint: '双击添加图片' },
      placeholders: true,
    });
    const kids = store.children(editor.activeArtboard!.id);
    const [image, title, body] = kids as [SceneNode, TextNode, TextNode];
    expect(image.placeholder).toBe('双击添加图片');
    expect(title.text).toBe('');
    expect(title.placeholder).toBe('单击添加标题');
    expect(body.text).toBe('');
    expect(body.paragraphs).toEqual([{ list: 'bullet' }]);
    // 不当占位时是真的字（模板的示例内容），标题很长折成好几行：正文被推到标题下面
    editor.commands.run('artboard.add', { layout: 'titleContent', texts: { title: long, body: '一\n二' } });
    const [t, b] = store.children(editor.activeArtboard!.id) as [TextNode, TextNode];
    const tBox = editor.geometry.worldBounds(t);
    const bBox = editor.geometry.worldBounds(b);
    expect(tBox.h).toBeGreaterThan(t.style.fontSize * t.style.lineHeight * 1.5);
    expect(bBox.y).toBeGreaterThanOrEqual(tBox.y + tBox.h);
  });

  it('按版式新建以后打了很长的标题：正文跟着往下让开，最多让标题长高的那么多；和打字是同一步撤销；删短了往回收，被人挪过的不收', async () => {
    const { editor, store, board } = setup();
    addInterFont(editor);
    const long = 'A very long slide title that cannot fit on a single line and has to wrap onto several lines';
    store.transact('probe', (tx) =>
      tx.create(
        createNode('text', {
          parent: board,
          index: 'z0',
          seq: 99,
          text: long,
          style: { ...editor.defaultTextStyle, fontWeight: 700 },
          align: 'left',
          sizing: 'auto',
          fill: solid(rgba(0, 0, 0)),
        }),
      ),
    );
    await editor.fontsReady(board);
    editor.setActiveArtboard(board);
    editor.commands.run('artboard.add', {
      layout: 'titleContent',
      texts: { title: '单击添加标题', body: '单击添加正文' },
      placeholders: true,
    });
    const [title, body] = store.children(editor.activeArtboard!.id) as [TextNode, TextNode];
    const box = (id: string) => editor.geometry.worldBounds(store.get(id)!);
    const bodyTop = box(body.id).y;
    const titleHeight = box(title.id).h;
    // 打一个短标题：一行放得下，正文不动
    store.transact('type', (tx) => tx.update(title.id, { text: 'Short' }));
    expect(box(body.id).y).toBe(bodyTop);
    // 打成很长的标题：标题折成几行，正文让开到标题下面，让开的距离不超过标题长高的
    store.transact('type', (tx) => tx.update(title.id, { text: long }));
    const grown = box(title.id).h - titleHeight;
    expect(grown).toBeGreaterThan(title.style.fontSize);
    const moved = box(body.id).y - bodyTop;
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThanOrEqual(grown + 1e-6);
    expect(box(body.id).y).toBeGreaterThanOrEqual(box(title.id).y + box(title.id).h);
    // 一步撤销：标题和正文一起回去
    store.undo();
    expect((store.get(title.id) as TextNode).text).toBe('Short');
    expect(box(body.id).y).toBe(bodyTop);
    store.redo();
    // 删短了往回收（PROD-2）：推了多少收回多少，正文回到原来的位置；也是一步撤销
    store.transact('type', (tx) => tx.update(title.id, { text: '' }));
    expect(box(body.id).y).toBeCloseTo(bodyTop, 6);
    store.undo();
    expect(box(body.id).y).toBeCloseTo(bodyTop + moved, 6);
    store.redo();
    expect(box(body.id).y).toBeCloseTo(bodyTop, 6);
    // 推开以后被人挪过的不收
    store.transact('type', (tx) => tx.update(title.id, { text: long }));
    const pushedTop = box(body.id).y;
    expect(pushedTop).toBeCloseTo(bodyTop + moved, 6);
    store.transact('nudge', (tx) =>
      tx.update(body.id, { transform: multiply(translation(0, 5), store.get(body.id)!.transform) }),
    );
    store.transact('type', (tx) => tx.update(title.id, { text: '' }));
    expect(box(body.id).y).toBeCloseTo(pushedTop + 5, 6);
    // 不是占位框的文本（模板里的示例内容）不管
    store.transact('plain', (tx) => tx.update(title.id, { placeholder: undefined, text: '' }));
    const before = box(body.id).y;
    store.transact('type', (tx) => tx.update(title.id, { text: long }));
    expect(box(body.id).y).toBe(before);
  });

  it('文档里有"背景"颜色样式时，新幻灯片的背景链接它', () => {
    const { editor, store } = setup();
    editor.commands.run('style.color.add', { id: 'bg', name: '背景', color: rgba(0.9, 0.95, 1) });
    store.transact('role', (tx) =>
      tx.update(store.root.id, { colorStyles: colorStyles(store).map((s) => ({ ...s, role: 'background' as const })) }),
    );
    editor.commands.run('artboard.add');
    expect(editor.activeArtboard!.fill).toEqual({ type: 'solid', color: rgba(0.9, 0.95, 1), colorStyle: 'bg' });
    expect(store.children(editor.activeArtboard!.id)).toHaveLength(0);
  });

  it('在当前选中的幻灯片后面新建，也支持用 after 指定插在哪一页后面', () => {
    const { editor, store, board: s1 } = setup();
    editor.setActiveArtboard(s1);
    editor.commands.run('artboard.add');
    const s2 = editor.activeArtboard!.id;
    editor.commands.run('artboard.add');
    const s3 = editor.activeArtboard!.id;
    expect(slides(store).map((s) => s.id)).toEqual([s1, s2, s3]);

    // 选中第 1 页新建：插在第 1 页后面，而不是最后
    editor.setActiveArtboard(s1);
    editor.commands.run('artboard.add');
    const s4 = editor.activeArtboard!.id;
    expect(slides(store).map((s) => s.id)).toEqual([s1, s4, s2, s3]);

    // 按版式新建同样插在当前页后面
    editor.setActiveArtboard(s2);
    editor.commands.run('artboard.add', { layout: 'title', texts: { title: '插在中间' } });
    const s5 = editor.activeArtboard!.id;
    expect(slides(store).map((s) => s.id)).toEqual([s1, s4, s2, s5, s3]);

    // 传 after 时插在指定页后面，并沿用指定页的背景
    store.transact('tint', (tx) => tx.update(s1, { fill: solid(rgba(0.2, 0.3, 0.4)) }));
    editor.setActiveArtboard(s3);
    editor.commands.run('artboard.add', { after: s1 });
    const s6 = editor.activeArtboard!;
    expect(slides(store).map((s) => s.id)).toEqual([s1, s6.id, s4, s2, s5, s3]);
    expect(s6.fill).toEqual(solid(rgba(0.2, 0.3, 0.4)));
  });
});

describe('换主组件', () => {
  /** 第二个组件：一个矩形加一段文字（文字起名"标签"），以及第一个组件的实例 */
  function twoComponents() {
    const env = setup();
    const { editor, store, board } = env;
    const { main, instance } = makeComponent(editor, store, board);
    const rect = addRect(store, board, 400, 100, 120, 40);
    const label = addText(store, board, 410, 108);
    store.transact('name', (tx) => tx.update(label.id, { name: '标签' }));
    editor.select([rect.id, label.id]);
    editor.commands.run('component.create');
    const other = store.get(editor.selection[0]!) as GroupNode;
    return { ...env, main, instance, other };
  }

  it('换成另一个主组件：副本换成新组件的，内容的左上角不动；能撤销', () => {
    const { editor, store, instance, other } = twoComponents();
    const before = editor.geometry.worldBounds(store.get(instance.id)!);
    editor.select([instance.id]);
    expect(editor.commands.canRun('component.swap', other.id)).toBe(true);
    expect(editor.commands.run('component.swap', other.id)).toBe(true);
    const swapped = store.get(instance.id) as GroupNode;
    expect(swapped.instanceOf).toBe(other.id);
    const kids = store.children(instance.id);
    expect(kids.map((k) => k.type)).toEqual(['rect', 'text']);
    expect(kids.map((k) => k.source)).toEqual(store.children(other.id).map((m) => m.id));
    // 两个主组件的内容在各自坐标里的位置不同（100 和 400），换完左上角还在原来的地方
    const now = editor.geometry.worldBounds(store.get(instance.id)!);
    expect([now.x, now.y]).toEqual([before.x, before.y]);
    // 新主组件改了，换过来的实例照着改
    const mainRect = store.children(other.id)[0]!;
    store.transact('recolor', (tx) => tx.update(mainRect.id, { fill: solid(rgba(0, 0, 1)) }));
    expect((store.children(instance.id)[0] as RectNode).fill).toEqual(solid(rgba(0, 0, 1)));
    store.undo();
    store.undo();
    expect((store.get(instance.id) as GroupNode).instanceOf).not.toBe(other.id);
    expect(store.children(instance.id)).toHaveLength(2);
  });

  it('按图层位置保留覆盖：同类型、同位置名的节点搬过去；对不上的丢掉', () => {
    const { editor, store, instance, other } = twoComponents();
    // 旧实例里第一个矩形改了颜色（没起名：按"第几个矩形"对）
    const [first] = store.children(instance.id);
    store.transact('override', (tx) => tx.update(first!.id, { fill: solid(rgba(0, 1, 0)) }));
    expect(store.get(first!.id)!.overrides).toEqual(['fill']);
    editor.select([instance.id]);
    editor.commands.run('component.swap', other.id);
    const [rect, text] = store.children(instance.id);
    expect((rect as RectNode).fill).toEqual(solid(rgba(0, 1, 0)));
    expect(rect!.overrides).toEqual(['fill']);
    expect(text!.overrides).toBeUndefined();
  });

  it('不能换成自己现在的组件，也不能让主组件用到自己', () => {
    const { editor, store, board, main, other } = twoComponents();
    // 在 other 里放一个 main 的实例，再试着把它换成 other
    editor.commands.run('component.place', { componentId: main.id, at: { x: 450, y: 120 } });
    const inner = editor.selection[0]!;
    store.transact('move in', (tx) => tx.update(inner, { parent: other.id, index: store.indexOnTop(other.id) }));
    editor.select([inner]);
    expect(editor.commands.canRun('component.swap', other.id)).toBe(false);
    expect(editor.commands.canRun('component.swap', main.id)).toBe(false);
    expect(board).toBeTruthy();
  });
});

describe('母版', () => {
  it('把这一页做成母版：页上的东西搬进母版画板上的主组件，这一页换成按约束的实例，看起来不变；用母版新建一页；改母版各页跟着变；页上改字是覆盖', () => {
    const { editor, store, board } = setup();
    const title = store.transact('title', (tx) =>
      tx.create(
        createNode('text', {
          parent: board,
          index: 'a5',
          seq: 50,
          transform: translation(100, 80),
          text: '标题',
          style: editor.defaultTextStyle,
          align: 'left',
          sizing: 'auto',
          fill: solid(rgba(0, 0, 0)),
        }),
      ),
    );
    const before = editor.geometry.worldBounds(store.get(title.id)!);
    store.transact('anim', (tx) => {
      const slide = store.get(board) as ArtboardNode;
      tx.update(board, {
        deck: {
          ...slide.deck!,
          animations: [
            { id: 'a', target: title.id, effect: 'entrance.fade', start: 'onClick', duration: 500, delay: 0 },
          ],
        },
      });
    });
    editor.setActiveArtboard(board);
    editor.commands.run('slide.makeMaster', { boardName: '母版', name: '母版 1' });
    const [master] = slideMasters(editor);
    expect(master).toBeDefined();
    const masterBoard = store.get(master!.parent!) as ArtboardNode;
    expect(masterBoard.deck).toBeNull();
    // 这一页只剩一个实例，框是页的大小；标题的副本在原来的位置
    const kids = store.children(board);
    expect(kids).toHaveLength(1);
    const instance = kids[0] as GroupNode;
    expect(instance.instanceOf).toBe(master!.id);
    expect(instance.instanceBox).toEqual([1280, 720]);
    const copy = descendants(store, instance.id).find((n) => n.source === title.id)!;
    const after = editor.geometry.worldBounds(copy);
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
    // 动画改成作用在副本上
    expect((store.get(board) as ArtboardNode).deck!.animations![0]!.target).toBe(copy.id);
    expect(masterOfSlide(editor, board)?.id).toBe(master!.id);
    // 一步撤销
    store.undo();
    expect(store.children(board).map((n) => n.id)).toContain(title.id);
    store.redo();

    // 用母版新建一页；改母版里的标题颜色，两页都跟着变；在页上改字是覆盖，留着自己的
    editor.commands.run('slide.addFromMaster', { masterId: master!.id });
    const second = editor.activeArtboard!;
    expect(slidesUsingMaster(editor, master!.id).map((s) => s.id)).toEqual([board, second.id]);
    const copyIn = (slideId: string) => descendants(store, slideId).find((n) => n.source === title.id) as TextNode;
    store.transact('edit page', (tx) => tx.update(copyIn(second.id).id, { text: '第二页的标题' }));
    store.transact('master color', (tx) => tx.update(title.id, { fill: solid(rgba(1, 0, 0)) }));
    expect(copyIn(board).fill?.color).toEqual(rgba(1, 0, 0));
    expect(copyIn(second.id).fill?.color).toEqual(rgba(1, 0, 0));
    expect(copyIn(second.id).text).toBe('第二页的标题');
    expect(copyIn(board).text).toBe('标题');
  });
});

describe('组件库', () => {
  /** 库：一个按钮组件（底板链接颜色样式"主色"，一段文字） */
  function library(color: [number, number, number], label: string) {
    const lib = DocStore.create();
    const root = lib.root.id;
    lib.transact('lib', (tx) => {
      tx.update(root, { colorStyles: [{ id: 'brand', name: '主色', color: rgba(...color) }] });
      tx.create(createNode('group', { id: 'btn', parent: root, index: 'a0', seq: 1, name: '按钮', component: true }));
      tx.create(
        createNode('rect', {
          id: 'btn.bg',
          parent: 'btn',
          index: 'a0',
          seq: 1,
          size: [120, 40],
          cornerRadius: 8,
          fill: { type: 'solid', color: rgba(...color), colorStyle: 'brand' },
          stroke: null,
        }),
      );
      tx.create(
        createNode('text', {
          id: 'btn.t',
          parent: 'btn',
          index: 'a1',
          seq: 2,
          transform: translation(20, 10),
          text: label,
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
            fontSize: 16,
            fontWeight: 400,
            lineHeight: 1.4,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'auto',
          fill: solid(rgba(1, 1, 1)),
        }),
      );
    });
    return lib.toJSON();
  }

  it('导入：主组件放在组件库画板上、样式带过来、引用换成新的 id；再导入同一个库是更新：实例跟着变、覆盖留着、不重复', () => {
    const { editor, store, board } = setup();
    const first = importLibrary(editor, {
      name: '设计规范',
      boardName: '组件库',
      document: library([0, 0, 1], '确定'),
      assets: [],
    });
    expect(first).toEqual({ components: 1, styles: 1, updated: false });
    const mainId = libraryId('设计规范', 'btn');
    const main = store.get(mainId) as GroupNode;
    expect(main.component).toBe(true);
    expect(main.library).toBe('设计规范');
    expect((store.get(main.parent!) as ArtboardNode).library).toBe('设计规范');
    const style = colorStyles(store).find((s) => s.library === '设计规范')!;
    expect(style.id).toBe(libraryId('设计规范', 'brand'));
    const bg = store.get(libraryId('设计规范', 'btn.bg')) as RectNode;
    expect(bg.fill).toEqual({ type: 'solid', color: rgba(0, 0, 1), colorStyle: style.id });
    expect(libraryNames(editor)).toEqual(['设计规范']);

    // 放一个实例，在实例上改字（覆盖）
    editor.select([]);
    editor.commands.run('component.place', { componentId: mainId, at: { x: 300, y: 300 } });
    const instance = editor.selection[0]!;
    store.transact('move into board', (tx) => tx.update(instance, { parent: board }));
    const label = () => store.children(instance).find((n) => n.type === 'text') as TextNode;
    store.transact('override', (tx) => tx.update(label().id, { text: '提交' }));

    // 库更新了：主色换成红色，文字改了
    const second = importLibrary(editor, {
      name: '设计规范',
      boardName: '组件库',
      document: library([1, 0, 0], '好的'),
      assets: [],
    });
    expect(second.updated).toBe(true);
    expect(components(store).filter((c) => c.library === '设计规范')).toHaveLength(1);
    expect(colorStyles(store).filter((s) => s.library === '设计规范')).toHaveLength(1);
    expect(colorStyles(store).find((s) => s.id === style.id)!.color).toEqual(rgba(1, 0, 0));
    const copyBg = store.children(instance).find((n) => n.type === 'rect') as RectNode;
    expect(copyBg.fill?.type === 'solid' && copyBg.fill.color).toEqual(rgba(1, 0, 0));
    // 实例上改过的字留着
    expect(label().text).toBe('提交');
    // 一步撤销回到更新前
    store.undo();
    expect(colorStyles(store).find((s) => s.id === style.id)!.color).toEqual(rgba(0, 0, 1));
  });
});
