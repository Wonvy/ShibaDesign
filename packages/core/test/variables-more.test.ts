import { describe, expect, it } from 'vitest';
import {
  DocStore,
  addModePatch,
  createNode,
  nodeMode,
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
