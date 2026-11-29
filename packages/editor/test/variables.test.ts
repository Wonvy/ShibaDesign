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
} from '@shiba/core';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { createEditor } from '../src';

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
});
