import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DocStore,
  activeModeOf,
  createNode,
  rgba,
  translation,
  validateDocument,
  type PageNode,
  type RectNode,
  type GroupNode,
} from '@shiba/core';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { createEditor, importLibrary, libraryId } from '../src';

const require = createRequire(import.meta.url);
let ck: CanvasKit;
beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

function setup() {
  const store = DocStore.create();
  const editor = createEditor({
    ck,
    store,
    theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
    defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
  });
  const rect = store.transact('rect', (tx) =>
    tx.create(
      createNode('rect', {
        parent: store.root.id,
        index: 'a0',
        seq: 1,
        transform: translation(10, 10),
        size: [100, 40],
        cornerRadius: 0,
        fill: { type: 'solid', color: rgba(1, 1, 1) },
        stroke: null,
      }),
    ),
  ) as RectNode;
  store.sealHistory();
  return { editor, store, rect };
}

describe('变量的命令', () => {
  it('加一套暗色、切换、在暗色下改颜色样式；数字变量绑定、改值、换模式；改名、删除', () => {
    const { editor, store, rect } = setup();
    const page = () => store.root as PageNode;
    editor.select([rect.id]);
    editor.commands.run('style.color.add', { id: 'bg', name: 'Surface', color: rgba(1, 1, 1), link: 'fill' });
    editor.commands.run('variables.addMode', { name: 'Dark', baseName: 'Light' });
    const [light, dark] = page().variableModes!;
    expect([light!.name, dark!.name]).toEqual(['Light', 'Dark']);
    editor.commands.run('variables.setMode', dark!.id);
    editor.commands.run('style.color.update', { id: 'bg', color: rgba(0.1, 0.1, 0.1) });
    expect((store.get(rect.id) as RectNode).fill).toMatchObject({ color: rgba(0.1, 0.1, 0.1) });
    editor.commands.run('variables.setMode', light!.id);
    expect((store.get(rect.id) as RectNode).fill).toMatchObject({ color: rgba(1, 1, 1) });

    editor.commands.run('variables.addNumber', { name: 'Radius', value: 6 });
    const radius = page().numberVariables![0]!;
    expect(radius.values).toEqual({ [light!.id]: 6, [dark!.id]: 6 });
    editor.commands.run('variables.bind', { target: 'cornerRadius', variableId: radius.id });
    expect((store.get(rect.id) as RectNode).cornerRadius).toBe(6);
    editor.commands.run('variables.setMode', dark!.id);
    editor.commands.run('variables.updateNumber', { id: radius.id, value: 14 });
    expect((store.get(rect.id) as RectNode).cornerRadius).toBe(14);
    editor.commands.run('variables.setMode', light!.id);
    expect((store.get(rect.id) as RectNode).cornerRadius).toBe(6);
    // 一步撤销切换
    store.undo();
    expect(activeModeOf(page())).toBe(dark!.id);
    expect((store.get(rect.id) as RectNode).cornerRadius).toBe(14);
    // 没有这一项的对象（矩形没有间距）不能绑
    expect(editor.commands.canRun('variables.bind', { target: 'gap', variableId: radius.id })).toBe(false);
    editor.commands.run('variables.renameMode', { id: dark!.id, name: 'Night' });
    expect(page().variableModes![1]!.name).toBe('Night');
    editor.commands.run('variables.removeMode', dark!.id);
    expect(page().variableModes!.map((m) => m.id)).toEqual([light!.id]);
    expect((store.get(rect.id) as RectNode).cornerRadius).toBe(6);
    expect(editor.commands.canRun('variables.removeMode', light!.id)).toBe(false);
    editor.commands.run('variables.bind', { target: 'cornerRadius', variableId: null });
    expect((store.get(rect.id) as RectNode).numberVars).toBeUndefined();
    editor.commands.run('variables.removeNumber', radius.id);
    expect(page().numberVariables).toBeUndefined();
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });

  it('画板单独用一个模式；颜色样式在当前模式下引用别的样式，不能引用自己', () => {
    const { editor, store, rect } = setup();
    const page = () => store.root as PageNode;
    const board = store.transact('board', (tx) =>
      tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a1',
          seq: 2,
          transform: translation(300, 0),
          size: [200, 200],
          fill: { type: 'solid', color: rgba(1, 1, 1) },
          deck: null,
        }),
      ),
    );
    const inner = store.transact('inner', (tx) =>
      tx.create(
        createNode('rect', {
          parent: board.id,
          index: 'a0',
          seq: 3,
          transform: translation(10, 10),
          size: [50, 50],
          cornerRadius: 0,
          fill: { type: 'solid', color: rgba(1, 1, 1) },
          stroke: null,
        }),
      ),
    ) as RectNode;
    store.sealHistory();
    editor.select([rect.id, inner.id]);
    editor.commands.run('style.color.add', { id: 'bg', name: 'Surface', color: rgba(1, 1, 1), link: 'fill' });
    editor.commands.run('style.color.add', { id: 'brand', name: 'Brand', color: rgba(0, 0, 1) });
    editor.commands.run('variables.addMode', { name: 'Dark', baseName: 'Light' });
    const [light, dark] = page().variableModes!;
    editor.commands.run('variables.setMode', dark!.id);
    editor.commands.run('style.color.update', { id: 'bg', color: rgba(0, 0, 0) });
    editor.commands.run('variables.setMode', light!.id);

    // 没选画板时不能设
    expect(editor.commands.canRun('variables.setBoardMode', { modeId: dark!.id })).toBe(false);
    editor.select([board.id]);
    editor.commands.run('variables.setBoardMode', { modeId: dark!.id });
    expect((store.get(inner.id) as RectNode).fill).toMatchObject({ color: rgba(0, 0, 0) });
    expect((store.get(rect.id) as RectNode).fill).toMatchObject({ color: rgba(1, 1, 1) });
    editor.commands.run('variables.setBoardMode', { modeId: null });
    expect((store.get(inner.id) as RectNode).fill).toMatchObject({ color: rgba(1, 1, 1) });
    store.undo();
    expect((store.get(inner.id) as RectNode).fill).toMatchObject({ color: rgba(0, 0, 0) });

    // 画框也能单独设（#216）：画板是暗色，画框里的按画框的亮色
    const card = store.transact('card', (tx) =>
      tx.create(
        createNode('frame', {
          parent: board.id,
          index: 'a5',
          seq: 4,
          size: [80, 80],
          cornerRadius: 0,
          fill: null,
          stroke: null,
          clip: true,
        }),
      ),
    );
    store.transact('into card', (tx) => tx.update(inner.id, { parent: card.id, index: 'a0' }));
    expect((store.get(inner.id) as RectNode).fill).toMatchObject({ color: rgba(0, 0, 0) });
    editor.select([card.id]);
    expect(editor.commands.canRun('variables.setBoardMode', { modeId: light!.id })).toBe(true);
    editor.commands.run('variables.setBoardMode', { modeId: light!.id });
    expect(store.get(card.id)).toMatchObject({ variableMode: light!.id });
    expect((store.get(inner.id) as RectNode).fill).toMatchObject({ color: rgba(1, 1, 1) });
    store.undo();
    store.undo();
    expect((store.get(inner.id) as RectNode).fill).toMatchObject({ color: rgba(0, 0, 0) });

    // 亮色下 Surface 引用 Brand：亮色的对象跟着 Brand 变，暗色画板不受影响
    expect(editor.commands.canRun('style.color.alias', { id: 'bg', targetId: 'bg' })).toBe(false);
    editor.commands.run('style.color.alias', { id: 'bg', targetId: 'brand' });
    expect(page().colorStyles!.find((s) => s.id === 'bg')!.aliases).toEqual({ [light!.id]: 'brand' });
    expect((store.get(rect.id) as RectNode).fill).toMatchObject({ color: rgba(0, 0, 1) });
    expect((store.get(inner.id) as RectNode).fill).toMatchObject({ color: rgba(0, 0, 0) });
    editor.commands.run('style.color.update', { id: 'brand', color: rgba(1, 0, 0) });
    expect((store.get(rect.id) as RectNode).fill).toMatchObject({ color: rgba(1, 0, 0) });
    editor.commands.run('style.color.alias', { id: 'bg', targetId: null });
    expect(page().colorStyles!.find((s) => s.id === 'bg')!.aliases).toBeUndefined();
    expect((store.get(rect.id) as RectNode).fill).toMatchObject({ color: rgba(1, 0, 0) });
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });

  it('导入组件库：模式按名字对上，没有的加上；颜色样式（连同引用）、数字变量按这份文档的模式取值，绑定换成新的 id', () => {
    const { editor, store } = setup();
    const page = () => store.root as PageNode;
    editor.commands.run('style.color.add', { id: 'own', name: 'Own', color: rgba(0, 1, 0) });
    editor.commands.run('variables.addMode', { name: 'Sepia', baseName: 'Light' });
    const [light, sepia] = page().variableModes!;

    const lib = DocStore.create();
    lib.transact('lib', (tx) => {
      tx.update(lib.root.id, {
        variableModes: [
          { id: 'L', name: 'Light' },
          { id: 'D', name: 'Dark' },
        ],
        activeMode: 'L',
        colorStyles: [
          {
            id: 'bg',
            name: 'Bg',
            color: rgba(1, 1, 1),
            values: { L: rgba(1, 1, 1), D: rgba(0, 0, 0) },
            aliases: { D: 'ink' },
          },
          { id: 'ink', name: 'Ink', color: rgba(0, 0, 0.2), values: { L: rgba(0, 0, 0.2), D: rgba(0.2, 0.2, 0.2) } },
        ],
        numberVariables: [{ id: 'r', name: 'Radius', value: 4, values: { L: 4, D: 10 } }],
      });
      tx.create(createNode('group', { id: 'card', parent: lib.root.id, index: 'a0', seq: 1, component: true }));
      tx.create(
        createNode('rect', {
          id: 'card.bg',
          parent: 'card',
          index: 'a0',
          seq: 2,
          size: [100, 60],
          cornerRadius: 4,
          fill: { type: 'solid', color: rgba(1, 1, 1), colorStyle: 'bg' },
          stroke: null,
          numberVars: { cornerRadius: 'r' },
        }),
      );
    });
    importLibrary(editor, { name: 'Kit', boardName: 'Library', document: lib.toJSON(), assets: [] });

    const dark = libraryId('Kit', 'D');
    expect(page().variableModes!.map((m) => m.name)).toEqual(['Light', 'Sepia', 'Dark']);
    expect(page().variableModes![2]!.id).toBe(dark);
    const bg = page().colorStyles!.find((st) => st.id === libraryId('Kit', 'bg'))!;
    expect(bg.values).toEqual({ [light!.id]: rgba(1, 1, 1), [sepia!.id]: rgba(1, 1, 1), [dark]: rgba(0.2, 0.2, 0.2) });
    // 暗色下引用 Ink：值就是 Ink 的暗色值
    expect(bg.aliases).toEqual({ [dark]: libraryId('Kit', 'ink') });
    const own = page().colorStyles!.find((st) => st.id === 'own')!;
    expect(own.values![dark]).toEqual(rgba(0, 1, 0));
    const radius = page().numberVariables!.find((v) => v.id === libraryId('Kit', 'r'))!;
    expect(radius.values).toEqual({ [light!.id]: 4, [sepia!.id]: 4, [dark]: 10 });
    const rectId = libraryId('Kit', 'card.bg');
    expect((store.get(rectId) as RectNode).numberVars).toEqual({ cornerRadius: radius.id });

    editor.commands.run('variables.setMode', dark);
    // 暗色下 Bg 引用 Ink：取 Ink 的暗色值
    expect((store.get(rectId) as RectNode).fill).toMatchObject({ color: rgba(0.2, 0.2, 0.2) });
    expect((store.get(rectId) as RectNode).cornerRadius).toBe(10);
    expect((store.get(libraryId('Kit', 'card')) as GroupNode).component).toBe(true);
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });

  it('数字变量引用别的数字变量（#216）：命令只管当前模式，不能引用自己；组件库带着引用', () => {
    const { editor, store } = setup();
    const page = () => store.root as PageNode;
    editor.commands.run('variables.addNumber', { name: 'Unit', value: 4 });
    editor.commands.run('variables.addNumber', { name: 'Gap', value: 10 });
    const [unit, gap] = page().numberVariables!;
    expect(editor.commands.canRun('variables.number.alias', { id: gap!.id, targetId: gap!.id })).toBe(false);
    editor.commands.run('variables.number.alias', { id: gap!.id, targetId: unit!.id });
    expect(page().numberVariables![1]).toMatchObject({ value: 4, aliases: { '': unit!.id } });
    editor.commands.run('variables.updateNumber', { id: unit!.id, value: 6 });
    expect(page().numberVariables![1]!.value).toBe(6);
    editor.commands.run('variables.number.alias', { id: gap!.id, targetId: null });
    expect(page().numberVariables![1]!.aliases).toBeUndefined();
    expect(page().numberVariables![1]!.value).toBe(6);
    store.undo();
    expect(page().numberVariables![1]!.aliases).toEqual({ '': unit!.id });

    // 组件库里 Space 在暗色下引用 Radius
    const lib = DocStore.create();
    lib.transact('lib', (tx) =>
      tx.update(lib.root.id, {
        variableModes: [
          { id: 'L', name: 'Light' },
          { id: 'D', name: 'Dark' },
        ],
        activeMode: 'L',
        numberVariables: [
          { id: 'r', name: 'Radius', value: 4, values: { L: 4, D: 10 } },
          { id: 's', name: 'Space', value: 2, values: { L: 2, D: 10 }, aliases: { D: 'r' } },
        ],
      }),
    );
    importLibrary(editor, { name: 'Kit', boardName: 'Library', document: lib.toJSON(), assets: [] });
    const dark = page().variableModes!.find((m) => m.name === 'Dark')!.id;
    const space = page().numberVariables!.find((v) => v.id === libraryId('Kit', 's'))!;
    expect(space.aliases).toEqual({ [dark]: libraryId('Kit', 'r') });
    expect(space.values![dark]).toBe(10);
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });

  it('更新组件库：库里改了名的模式跟着改名，删掉的跟着删；按名字对上的这份文档自己的模式不改名、不删，库里改了名也还认得', () => {
    const { editor, store } = setup();
    const page = () => store.root as PageNode;
    editor.commands.run('variables.addMode', { name: 'Dark', baseName: 'Light' });
    const [ownLight, ownDark] = page().variableModes!;
    const library = (modes: { id: string; name: string }[]) => {
      const lib = DocStore.create();
      lib.transact('lib', (tx) =>
        tx.update(lib.root.id, {
          variableModes: modes,
          activeMode: modes[0]!.id,
          numberVariables: [
            { id: 'r', name: 'Radius', value: 4, values: Object.fromEntries(modes.map((m, i) => [m.id, 4 + i])) },
          ],
        }),
      );
      return lib.toJSON();
    };
    importLibrary(editor, {
      name: 'Kit',
      boardName: 'Library',
      document: library([
        { id: 'L', name: 'Light' },
        { id: 'D', name: 'Dark' },
        { id: 'C', name: 'Contrast' },
      ]),
      assets: [],
    });
    expect(page().variableModes!.map((m) => m.name)).toEqual(['Light', 'Dark', 'Contrast']);
    expect(page().variableModes![0]).toMatchObject({ id: ownLight!.id, sources: [libraryId('Kit', 'L')] });
    expect(page().variableModes![2]).toMatchObject({ id: libraryId('Kit', 'C'), library: 'Kit' });
    // 库里：Dark 改名 Night，Contrast 改名 High contrast
    importLibrary(editor, {
      name: 'Kit',
      boardName: 'Library',
      document: library([
        { id: 'L', name: 'Light' },
        { id: 'D', name: 'Night' },
        { id: 'C', name: 'High contrast' },
      ]),
      assets: [],
    });
    // 自己的 Dark 不改名，但还对着库里的 D（没有多出一个 Night）；库加进来的 Contrast 跟着改名
    expect(page().variableModes!.map((m) => m.name)).toEqual(['Light', 'Dark', 'High contrast']);
    const radius = () => page().numberVariables!.find((v) => v.id === libraryId('Kit', 'r'))!;
    expect(radius().values).toEqual({ [ownLight!.id]: 4, [ownDark!.id]: 5, [libraryId('Kit', 'C')]: 6 });
    // 库里删掉 C、D：库加进来的 High contrast 跟着删；自己的 Dark 留着（取库里第一个模式的值）
    importLibrary(editor, {
      name: 'Kit',
      boardName: 'Library',
      document: library([{ id: 'L', name: 'Light' }]),
      assets: [],
    });
    expect(page().variableModes!.map((m) => m.name)).toEqual(['Light', 'Dark']);
    expect(radius().values).toEqual({ [ownLight!.id]: 4, [ownDark!.id]: 4 });
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });
});
