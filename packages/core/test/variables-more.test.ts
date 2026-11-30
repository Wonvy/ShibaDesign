import { describe, expect, it } from 'vitest';
import {
  DocStore,
  addModePatch,
  createNode,
  nodeMode,
  removeModePatch,
  rgba,
  switchModePatch,
  translation,
  validateDocument,
  type ArtboardNode,
  type NodeId,
  type PageNode,
  type RectNode,
  type TextNode,
} from '../src';

const WHITE = rgba(1, 1, 1);
const BLACK = rgba(0, 0, 0);
const BLUE = rgba(0, 0, 1);
const NAVY = rgba(0, 0, 0.3);
const RED = rgba(1, 0, 0);

const page = (store: DocStore): PageNode => store.root as PageNode;

function rect(store: DocStore, parent: NodeId, colorStyle: string, extra: Partial<RectNode> = {}): RectNode {
  return store.transact('rect', (tx) =>
    tx.create(
      createNode('rect', {
        parent,
        index: store.indexOnTop(parent),
        seq: 1,
        size: [100, 50],
        cornerRadius: 0,
        fill: { type: 'solid', color: WHITE, colorStyle },
        stroke: null,
        ...extra,
      }),
    ),
  ) as RectNode;
}

function board(store: DocStore, x: number): ArtboardNode {
  return store.transact('board', (tx) =>
    tx.create(
      createNode('artboard', {
        parent: store.root.id,
        index: store.indexOnTop(store.root.id),
        seq: 1,
        transform: translation(x, 0),
        size: [400, 300],
        fill: null,
        deck: null,
      }),
    ),
  ) as ArtboardNode;
}

/** 亮色、暗色两个模式；颜色样式 bg（白 / 黑），数字变量 r（4 / 12） */
function withModes() {
  const store = DocStore.create();
  store.transact('vars', (tx) =>
    tx.update(store.root.id, {
      colorStyles: [{ id: 'bg', name: 'Background', color: WHITE }],
      numberVariables: [{ id: 'r', name: 'Radius', value: 4 }],
    }),
  );
  store.transact('modes', (tx) =>
    tx.update(store.root.id, addModePatch(page(store), { id: 'dark', name: 'Dark' }, { id: 'light', name: 'Light' })),
  );
  store.transact('dark values', (tx) =>
    tx.update(store.root.id, {
      colorStyles: [{ ...page(store).colorStyles![0]!, values: { light: WHITE, dark: BLACK } }],
      numberVariables: [{ ...page(store).numberVariables![0]!, values: { light: 4, dark: 12 } }],
    }),
  );
  store.sealHistory();
  return store;
}

const fill = (store: DocStore, id: NodeId) => (store.get(id) as RectNode).fill;
const radius = (store: DocStore, id: NodeId) => (store.get(id) as RectNode).cornerRadius;
const switchTo = (store: DocStore, mode: string) =>
  store.transact('switch', (tx) => tx.update(store.root.id, switchModePatch(page(store), mode)!));

describe('画板单独用某个模式（#195）', () => {
  it('画板里的对象按画板的模式取颜色和数字变量；切换文档的模式时它不跟着变；挪进来的对象按它的模式重新取', () => {
    const store = withModes();
    const a = board(store, 0);
    const b = board(store, 500);
    const r1 = rect(store, a.id, 'bg', { numberVars: { cornerRadius: 'r' } });
    const r2 = rect(store, b.id, 'bg', { numberVars: { cornerRadius: 'r' } });
    expect(fill(store, r1.id)).toMatchObject({ color: WHITE, colorStyle: 'bg' });
    expect(radius(store, r1.id)).toBe(4);
    // 画板 b 单独用暗色
    store.transact('board mode', (tx) => tx.update(b.id, { variableMode: 'dark' }));
    expect(nodeMode(store, store.get(r2.id)!, page(store))).toBe('dark');
    expect(fill(store, r2.id)).toMatchObject({ color: BLACK, colorStyle: 'bg' });
    expect(radius(store, r2.id)).toBe(12);
    expect(fill(store, r1.id)).toMatchObject({ color: WHITE });
    // 文档切到暗色：a 跟着变黑，b 本来就是暗色；切回亮色：a 变白，b 还是黑
    switchTo(store, 'dark');
    expect(fill(store, r1.id)).toMatchObject({ color: BLACK });
    switchTo(store, 'light');
    expect(fill(store, r1.id)).toMatchObject({ color: WHITE, colorStyle: 'bg' });
    expect(fill(store, r2.id)).toMatchObject({ color: BLACK, colorStyle: 'bg' });
    expect(radius(store, r2.id)).toBe(12);
    // 改暗色下的值：b 里的跟着变，a 里的不变
    store.transact('dark value', (tx) =>
      tx.update(store.root.id, {
        colorStyles: [{ ...page(store).colorStyles![0]!, values: { light: WHITE, dark: RED } }],
        numberVariables: [{ ...page(store).numberVariables![0]!, values: { light: 4, dark: 20 } }],
      }),
    );
    expect(fill(store, r2.id)).toMatchObject({ color: RED, colorStyle: 'bg' });
    expect(radius(store, r2.id)).toBe(20);
    expect(fill(store, r1.id)).toMatchObject({ color: WHITE });
    // 挪动 b 里的对象（不是改颜色）：链接不断
    store.transact('move', (tx) => tx.update(r2.id, { transform: translation(10, 10) }));
    expect(fill(store, r2.id)).toMatchObject({ colorStyle: 'bg' });
    expect(store.get(r2.id)!.numberVars).toEqual({ cornerRadius: 'r' });
    // 把 a 里的挪进 b：按暗色重新取
    store.transact('reparent', (tx) => tx.update(r1.id, { parent: b.id, index: store.indexOnTop(b.id) }));
    expect(fill(store, r1.id)).toMatchObject({ color: RED, colorStyle: 'bg' });
    expect(radius(store, r1.id)).toBe(20);
    // 画板跟回文档的模式
    store.transact('follow', (tx) => tx.update(b.id, { variableMode: undefined }));
    expect(fill(store, r1.id)).toMatchObject({ color: WHITE, colorStyle: 'bg' });
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });
});

describe('画框单独用某个模式（#216）', () => {
  function frame(store: DocStore, parent: NodeId, extra: Record<string, unknown> = {}) {
    return store.transact('frame', (tx) =>
      tx.create(
        createNode('frame', {
          parent,
          index: store.indexOnTop(parent),
          seq: 1,
          size: [200, 100],
          cornerRadius: 0,
          fill: { type: 'solid', color: WHITE, colorStyle: 'bg' },
          stroke: null,
          clip: true,
          ...extra,
        }),
      ),
    );
  }

  it('画框和里面的对象按画框的模式取值，套着的画框以里面的为准；旁边的对象不受影响；挪出来按画板的模式重新取', () => {
    const store = withModes();
    const a = board(store, 0);
    const card = frame(store, a.id);
    const inside = rect(store, card.id, 'bg', { numberVars: { cornerRadius: 'r' } });
    const beside = rect(store, a.id, 'bg');
    const inner = frame(store, card.id);
    const deep = rect(store, inner.id, 'bg');
    // 画框单独用暗色：画框自己的填充、里面的（连同套着的画框里的）都按暗色；兄弟还是亮色
    store.transact('frame mode', (tx) => tx.update(card.id, { variableMode: 'dark' }));
    expect(nodeMode(store, store.get(inside.id)!, page(store))).toBe('dark');
    expect(fill(store, card.id)).toMatchObject({ color: BLACK, colorStyle: 'bg' });
    expect(fill(store, inside.id)).toMatchObject({ color: BLACK, colorStyle: 'bg' });
    expect(radius(store, inside.id)).toBe(12);
    expect(fill(store, deep.id)).toMatchObject({ color: BLACK });
    expect(fill(store, beside.id)).toMatchObject({ color: WHITE });
    // 里面的画框单独用亮色：以它为准
    store.transact('inner mode', (tx) => tx.update(inner.id, { variableMode: 'light' }));
    expect(fill(store, deep.id)).toMatchObject({ color: WHITE, colorStyle: 'bg' });
    expect(fill(store, inner.id)).toMatchObject({ color: WHITE });
    // 画板单独用暗色、画框单独用亮色：画框里的按亮色
    store.transact('board dark', (tx) => tx.update(a.id, { variableMode: 'dark' }));
    store.transact('card light', (tx) => tx.update(card.id, { variableMode: 'light' }));
    expect(fill(store, beside.id)).toMatchObject({ color: BLACK });
    expect(fill(store, inside.id)).toMatchObject({ color: WHITE, colorStyle: 'bg' });
    expect(radius(store, inside.id)).toBe(4);
    // 挪出画框：按画板的暗色重新取
    store.transact('out', (tx) => tx.update(inside.id, { parent: a.id, index: store.indexOnTop(a.id) }));
    expect(fill(store, inside.id)).toMatchObject({ color: BLACK, colorStyle: 'bg' });
    expect(radius(store, inside.id)).toBe(12);
    // 画框跟回外面：按画板的暗色
    store.transact('follow', (tx) => tx.update(card.id, { variableMode: undefined }));
    expect(fill(store, card.id)).toMatchObject({ color: BLACK });
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    // 校验：模式 id 太长、不是字符串的不收
    const bad = store.toJSON();
    (bad.nodes[card.id] as { variableMode?: unknown }).variableMode = 3;
    expect(() => validateDocument(bad)).toThrow();
  });
});

describe('颜色别名（#195）', () => {
  it('没有模式：引用另一个颜色样式，被引用的改了跟着改；直接改引用者的颜色就断开', () => {
    const store = DocStore.create();
    store.transact('styles', (tx) =>
      tx.update(store.root.id, {
        colorStyles: [
          { id: 'blue', name: 'Blue', color: BLUE },
          { id: 'primary', name: 'Primary', color: WHITE, aliases: { '': 'blue' } },
        ],
      }),
    );
    expect(page(store).colorStyles![1]!.color).toEqual(BLUE);
    const r = rect(store, store.root.id, 'primary');
    store.transact('relink', (tx) => tx.update(r.id, { fill: { type: 'solid', color: BLUE, colorStyle: 'primary' } }));
    store.transact('blue', (tx) =>
      tx.update(store.root.id, {
        colorStyles: [{ id: 'blue', name: 'Blue', color: NAVY }, page(store).colorStyles![1]!],
      }),
    );
    expect(page(store).colorStyles![1]!.color).toEqual(NAVY);
    expect(fill(store, r.id)).toMatchObject({ color: NAVY, colorStyle: 'primary' });
    // 直接改 Primary：断开引用，Blue 再改不影响它
    store.transact('own', (tx) =>
      tx.update(store.root.id, {
        colorStyles: [page(store).colorStyles![0]!, { ...page(store).colorStyles![1]!, color: RED }],
      }),
    );
    expect(page(store).colorStyles![1]!.aliases).toBeUndefined();
    store.transact('blue again', (tx) =>
      tx.update(store.root.id, {
        colorStyles: [{ id: 'blue', name: 'Blue', color: BLUE }, page(store).colorStyles![1]!],
      }),
    );
    expect(page(store).colorStyles![1]!.color).toEqual(RED);
  });

  it('有模式：每个模式引用不同的样式；加第一个模式时没有模式时的引用每个模式都用；绕回自己时用自己的颜色', () => {
    const store = DocStore.create();
    store.transact('styles', (tx) =>
      tx.update(store.root.id, {
        colorStyles: [
          { id: 'blue', name: 'Blue', color: BLUE },
          { id: 'navy', name: 'Navy', color: NAVY },
          { id: 'primary', name: 'Primary', color: WHITE, aliases: { '': 'blue' } },
        ],
      }),
    );
    store.transact('modes', (tx) =>
      tx.update(store.root.id, addModePatch(page(store), { id: 'dark', name: 'Dark' }, { id: 'light', name: 'Light' })),
    );
    const primary = () => page(store).colorStyles!.find((s) => s.id === 'primary')!;
    expect(primary().aliases).toEqual({ light: 'blue', dark: 'blue' });
    // 暗色引用 Navy
    store.transact('alias dark', (tx) =>
      tx.update(store.root.id, {
        colorStyles: page(store).colorStyles!.map((s) =>
          s.id === 'primary' ? { ...s, aliases: { light: 'blue', dark: 'navy' } } : s,
        ),
      }),
    );
    expect(primary().values).toEqual({ light: BLUE, dark: NAVY });
    switchTo(store, 'dark');
    expect(primary().color).toEqual(NAVY);
    // 绕回自己（A 引用 B、B 引用 A）不会卡住
    store.transact('cycle', (tx) =>
      tx.update(store.root.id, {
        colorStyles: page(store).colorStyles!.map((s) =>
          s.id === 'navy' ? { ...s, aliases: { light: 'primary', dark: 'primary' } } : s,
        ),
      }),
    );
    expect(page(store).colorStyles!.find((s) => s.id === 'navy')!.color).toEqual(NAVY);
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });
});

describe('数字变量能绑的新项（#195）', () => {
  it('不透明度（百分数）、宽高、行高、字距', () => {
    const store = DocStore.create();
    store.transact('vars', (tx) =>
      tx.update(store.root.id, {
        numberVariables: [
          { id: 'o', name: 'Opacity', value: 50 },
          { id: 'w', name: 'Width', value: 240 },
          { id: 'lh', name: 'Line height', value: 1.6 },
          { id: 'ls', name: 'Tracking', value: -0.5 },
        ],
      }),
    );
    const r = rect(store, store.root.id, 'none', { numberVars: { opacity: 'o', width: 'w', height: 'w' } });
    const node = store.get(r.id) as RectNode;
    expect(node.opacity).toBe(0.5);
    expect(node.size).toEqual([240, 240]);
    const t = store.transact('text', (tx) =>
      tx.create(
        createNode('text', {
          parent: store.root.id,
          index: store.indexOnTop(store.root.id),
          seq: 1,
          text: 'Hi',
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
            fontSize: 16,
            fontWeight: 400,
            lineHeight: 1.2,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'auto',
          fill: { type: 'solid', color: BLACK },
          numberVars: { lineHeight: 'lh', letterSpacing: 'ls' },
        }),
      ),
    ) as TextNode;
    expect((store.get(t.id) as TextNode).style).toMatchObject({ lineHeight: 1.6, letterSpacing: -0.5 });
    // 变量改了跟着变；手动改了不透明度断开
    store.transact('w', (tx) =>
      tx.update(store.root.id, {
        numberVariables: page(store).numberVariables!.map((v) => (v.id === 'w' ? { ...v, value: 300 } : v)),
      }),
    );
    expect((store.get(r.id) as RectNode).size).toEqual([300, 300]);
    store.transact('manual', (tx) => tx.update(r.id, { opacity: 0.9 }));
    expect(store.get(r.id)!.numberVars).toEqual({ width: 'w', height: 'w' });
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });
});

describe('数字变量的别名（#216）', () => {
  /** 基础单位 unit（4），大间距 gap 引用它，一个矩形的圆角绑 gap */
  function withAlias() {
    const store = DocStore.create();
    store.transact('vars', (tx) =>
      tx.update(store.root.id, {
        numberVariables: [
          { id: 'unit', name: 'Unit', value: 4 },
          { id: 'gap', name: 'Gap', value: 0, aliases: { '': 'unit' } },
        ],
      }),
    );
    const r = rect(store, store.root.id, 'none', { fill: null, numberVars: { cornerRadius: 'gap' } });
    store.sealHistory();
    return { store, r };
  }
  const variable = (store: DocStore, id: string) => page(store).numberVariables!.find((v) => v.id === id)!;
  const setValue = (store: DocStore, id: string, value: number) =>
    store.transact('value', (tx) =>
      tx.update(store.root.id, {
        numberVariables: page(store).numberVariables!.map((v) => (v.id === id ? { ...v, value } : v)),
      }),
    );

  it('没有模式：引用的值跟着被引用的变，绑它的对象也跟着变；直接改引用者的值就断开', () => {
    const { store, r } = withAlias();
    expect(variable(store, 'gap').value).toBe(4);
    expect(radius(store, r.id)).toBe(4);
    setValue(store, 'unit', 8);
    expect(variable(store, 'gap').value).toBe(8);
    expect(radius(store, r.id)).toBe(8);
    // 一步撤销：被引用的、引用者、绑着的对象一起回去
    store.undo();
    expect(variable(store, 'gap').value).toBe(4);
    expect(radius(store, r.id)).toBe(4);
    // 直接改 gap：断开，unit 再改不影响它
    setValue(store, 'gap', 20);
    expect(variable(store, 'gap').aliases).toBeUndefined();
    expect(radius(store, r.id)).toBe(20);
    setValue(store, 'unit', 2);
    expect(variable(store, 'gap').value).toBe(20);
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });

  it('有模式：加第一个模式时每个模式都引用；每个模式可以引用不同的；删掉模式时引用跟着删；绕回自己时用自己的值', () => {
    const { store, r } = withAlias();
    store.transact('third', (tx) =>
      tx.update(store.root.id, {
        numberVariables: [...page(store).numberVariables!, { id: 'big', name: 'Big', value: 16 }],
      }),
    );
    store.transact('modes', (tx) =>
      tx.update(store.root.id, addModePatch(page(store), { id: 'dark', name: 'Dark' }, { id: 'light', name: 'Light' })),
    );
    expect(variable(store, 'gap').aliases).toEqual({ light: 'unit', dark: 'unit' });
    // 暗色下引用 big
    store.transact('alias dark', (tx) =>
      tx.update(store.root.id, {
        numberVariables: page(store).numberVariables!.map((v) =>
          v.id === 'gap' ? { ...v, aliases: { light: 'unit', dark: 'big' } } : v,
        ),
      }),
    );
    expect(variable(store, 'gap').values).toEqual({ light: 4, dark: 16 });
    expect(radius(store, r.id)).toBe(4);
    switchTo(store, 'dark');
    expect(variable(store, 'gap').value).toBe(16);
    expect(radius(store, r.id)).toBe(16);
    // 暗色下改 big：只影响暗色
    setValue(store, 'big', 24);
    expect(variable(store, 'gap').values).toEqual({ light: 4, dark: 24 });
    expect(radius(store, r.id)).toBe(24);
    // 绕回来：unit 在暗色下引用 gap（gap 引用 big，不绕）；big 引用 gap 就绕回来了，各自用存的值
    store.transact('cycle', (tx) =>
      tx.update(store.root.id, {
        numberVariables: page(store).numberVariables!.map((v) =>
          v.id === 'big' ? { ...v, aliases: { dark: 'gap' } } : v,
        ),
      }),
    );
    expect(variable(store, 'gap').value).toBe(24);
    expect(variable(store, 'big').value).toBe(24);
    // 删掉暗色：暗色的引用一起删
    store.transact('remove dark', (tx) => tx.update(store.root.id, removeModePatch(page(store), 'dark')!));
    expect(variable(store, 'gap').aliases).toEqual({ light: 'unit' });
    expect(variable(store, 'big').aliases).toBeUndefined();
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    const bad = store.toJSON();
    (bad.nodes[bad.rootId] as unknown as { numberVariables: unknown[] }).numberVariables[0] = {
      id: 'x',
      name: 'X',
      value: 1,
      aliases: { '': 3 },
    };
    expect(() => validateDocument(bad)).toThrow();
  });
});
