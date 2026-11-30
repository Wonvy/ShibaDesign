import { describe, expect, it } from 'vitest';
import {
  DocStore,
  activeModeOf,
  addModePatch,
  createNode,
  removeModePatch,
  rgba,
  solid,
  switchModePatch,
  translation,
  validateDocument,
  type FrameNode,
  type PageNode,
  type RectNode,
  type TextNode,
} from '../src';

const WHITE = rgba(1, 1, 1);
const BLACK = rgba(0, 0, 0);
const GREY = rgba(0.1, 0.1, 0.12);

function page(store: DocStore): PageNode {
  return store.root as PageNode;
}

function setup() {
  const store = DocStore.create();
  const root = store.root.id;
  store.transact('styles', (tx) =>
    tx.update(root, {
      colorStyles: [
        { id: 'bg', name: '背景', color: WHITE },
        { id: 'fg', name: '文字', color: BLACK },
      ],
      numberVariables: [
        { id: 'r', name: '圆角', value: 8 },
        { id: 'space', name: '间距', value: 16 },
      ],
    }),
  );
  const rect = store.transact('rect', (tx) =>
    tx.create(
      createNode('rect', {
        parent: root,
        index: 'a0',
        seq: 1,
        size: [100, 50],
        cornerRadius: 0,
        fill: { type: 'solid', color: WHITE, colorStyle: 'bg' },
        stroke: { color: BLACK, width: 1, colorStyle: 'fg' },
      }),
    ),
  ) as RectNode;
  store.sealHistory();
  return { store, root, rect };
}

const mode = (store: DocStore, id: string) => {
  const patch = switchModePatch(page(store), id);
  if (patch) store.transact('mode', (tx) => tx.update(store.root.id, patch));
};

describe('变量和模式', () => {
  it('加模式：现在这套记成第一个模式，新模式先取一样的值；切换模式时颜色样式和链接它的对象一起换，一步撤销', () => {
    const { store, rect } = setup();
    store.transact('modes', (tx) =>
      tx.update(store.root.id, addModePatch(page(store), { id: 'dark', name: '暗色' }, { id: 'light', name: '亮色' })),
    );
    expect(page(store).variableModes?.map((m) => m.id)).toEqual(['light', 'dark']);
    expect(activeModeOf(page(store))).toBe('light');
    expect(page(store).colorStyles![0]!.values).toEqual({ light: WHITE, dark: WHITE });
    expect(page(store).numberVariables![0]!.values).toEqual({ light: 8, dark: 8 });
    // 切到暗色，在暗色下改背景的颜色：记成暗色的值，对象跟着变
    mode(store, 'dark');
    store.transact('edit bg', (tx) =>
      tx.update(store.root.id, {
        colorStyles: page(store).colorStyles!.map((s) => (s.id === 'bg' ? { ...s, color: GREY } : s)),
      }),
    );
    expect(page(store).colorStyles![0]!.values).toEqual({ light: WHITE, dark: GREY });
    expect((store.get(rect.id) as RectNode).fill).toEqual({ type: 'solid', color: GREY, colorStyle: 'bg' });
    // 切回亮色：白的；再切到暗色：灰的
    mode(store, 'light');
    expect((store.get(rect.id) as RectNode).fill).toEqual({ type: 'solid', color: WHITE, colorStyle: 'bg' });
    expect(page(store).colorStyles![0]!.values).toEqual({ light: WHITE, dark: GREY });
    mode(store, 'dark');
    expect((store.get(rect.id) as RectNode).fill?.type === 'solid' && (store.get(rect.id) as RectNode).fill).toEqual({
      type: 'solid',
      color: GREY,
      colorStyle: 'bg',
    });
    // 撤销切换：回到亮色，对象也回去
    store.undo();
    expect(activeModeOf(page(store))).toBe('light');
    expect((store.get(rect.id) as RectNode).fill).toEqual({ type: 'solid', color: WHITE, colorStyle: 'bg' });
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });

  it('数字变量：绑上时取变量的值；变量改了跟着变；各模式不同的值；手动改了那一项就断开', () => {
    const { store, rect } = setup();
    store.transact('bind', (tx) => tx.update(rect.id, { numberVars: { cornerRadius: 'r' } }));
    expect((store.get(rect.id) as RectNode).cornerRadius).toBe(8);
    store.transact('var', (tx) =>
      tx.update(store.root.id, {
        numberVariables: page(store).numberVariables!.map((v) => (v.id === 'r' ? { ...v, value: 12 } : v)),
      }),
    );
    expect((store.get(rect.id) as RectNode).cornerRadius).toBe(12);
    // 模式：暗色下圆角 20
    store.transact('modes', (tx) =>
      tx.update(store.root.id, addModePatch(page(store), { id: 'b', name: 'B' }, { id: 'a', name: 'A' })),
    );
    mode(store, 'b');
    store.transact('var b', (tx) =>
      tx.update(store.root.id, {
        numberVariables: page(store).numberVariables!.map((v) => (v.id === 'r' ? { ...v, value: 20 } : v)),
      }),
    );
    expect((store.get(rect.id) as RectNode).cornerRadius).toBe(20);
    mode(store, 'a');
    expect((store.get(rect.id) as RectNode).cornerRadius).toBe(12);
    // 手动改圆角：断开，以后变量变了它不变
    store.transact('manual', (tx) => tx.update(rect.id, { cornerRadius: 3 }));
    expect((store.get(rect.id) as RectNode).numberVars).toBeUndefined();
    mode(store, 'b');
    expect((store.get(rect.id) as RectNode).cornerRadius).toBe(3);
    // 删掉变量：绑定它的断开
    store.transact('bind again', (tx) => tx.update(rect.id, { numberVars: { cornerRadius: 'r' } }));
    expect((store.get(rect.id) as RectNode).cornerRadius).toBe(20);
    store.transact('remove var', (tx) =>
      tx.update(store.root.id, { numberVariables: page(store).numberVariables!.filter((v) => v.id !== 'r') }),
    );
    expect((store.get(rect.id) as RectNode).numberVars).toBeUndefined();
    expect((store.get(rect.id) as RectNode).cornerRadius).toBe(20);
  });

  it('能绑的几项：描边粗细、自动布局的间距和内边距（四边一样）、字号', () => {
    const { store, rect, root } = setup();
    const frame = store.transact('frame', (tx) =>
      tx.create(
        createNode('frame', {
          parent: root,
          index: 'a1',
          seq: 1,
          size: [200, 100],
          cornerRadius: 0,
          clip: false,
          fill: null,
          stroke: null,
          layout: {
            direction: 'horizontal',
            gap: 4,
            padding: [1, 2, 3, 4],
            justify: 'start',
            align: 'start',
            sizing: { h: 'fixed', v: 'fixed' },
          },
        }),
      ),
    ) as FrameNode;
    const text = store.transact('text', (tx) =>
      tx.create(
        createNode('text', {
          parent: root,
          index: 'a2',
          seq: 1,
          transform: translation(0, 200),
          text: 'Hi',
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
            fontSize: 14,
            fontWeight: 400,
            lineHeight: 1.4,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'auto',
          fill: solid(BLACK),
        }),
      ),
    ) as TextNode;
    store.transact('bind', (tx) => {
      tx.update(rect.id, { numberVars: { strokeWidth: 'space' } });
      tx.update(frame.id, { numberVars: { gap: 'space', padding: 'r' } });
      tx.update(text.id, { numberVars: { fontSize: 'space' } });
    });
    expect((store.get(rect.id) as RectNode).stroke?.width).toBe(16);
    const layout = (store.get(frame.id) as FrameNode).layout!;
    expect(layout.gap).toBe(16);
    expect(layout.padding).toEqual([8, 8, 8, 8]);
    expect((store.get(text.id) as TextNode).style.fontSize).toBe(16);
    // 只改一边的内边距：断开内边距的绑定，间距的还在
    store.transact('pad', (tx) =>
      tx.update(frame.id, { layout: { ...(store.get(frame.id) as FrameNode).layout!, padding: [8, 0, 8, 8] } }),
    );
    expect((store.get(frame.id) as FrameNode).numberVars).toEqual({ gap: 'space' });
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });

  it('删模式（至少留一个，删的是当前的先切走）；文件校验', () => {
    const { store, rect } = setup();
    store.transact('modes', (tx) =>
      tx.update(store.root.id, addModePatch(page(store), { id: 'b', name: 'B' }, { id: 'a', name: 'A' })),
    );
    mode(store, 'b');
    store.transact('edit', (tx) =>
      tx.update(store.root.id, {
        colorStyles: page(store).colorStyles!.map((s) => (s.id === 'bg' ? { ...s, color: GREY } : s)),
      }),
    );
    const removed = removeModePatch(page(store), 'b')!;
    store.transact('remove mode', (tx) => tx.update(store.root.id, removed));
    expect(page(store).variableModes?.map((m) => m.id)).toEqual(['a']);
    expect(activeModeOf(page(store))).toBe('a');
    expect(page(store).colorStyles![0]!.values).toEqual({ a: WHITE });
    expect((store.get(rect.id) as RectNode).fill).toEqual({ type: 'solid', color: WHITE, colorStyle: 'bg' });
    expect(removeModePatch(page(store), 'a')).toBeNull();
    const bad = (mutate: (data: { nodes: Record<string, Record<string, unknown>>; rootId: string }) => void) => {
      const data = JSON.parse(JSON.stringify(store.toJSON()));
      mutate(data);
      expect(() => validateDocument(data)).toThrow();
    };
    bad((d) => (d.nodes[d.rootId]!.variableModes = [{ id: 1 }]));
    bad((d) => (d.nodes[d.rootId]!.numberVariables = [{ id: 'x', name: 'x', value: 'big' }]));
    bad((d) => (d.nodes[d.rootId]!.colorStyles = [{ id: 'x', name: 'x', color: WHITE, values: { a: 'red' } }]));
    bad((d) => (d.nodes[rect.id]!.numberVars = { rotation: 'r' }));
  });
});
