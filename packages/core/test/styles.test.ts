import { describe, expect, it } from 'vitest';
import {
  DocStore,
  applyTextStyle,
  createNode,
  plainEffects,
  rgba,
  solid,
  translation,
  validateDocument,
  type ColorStyleDef,
  type PageNode,
  type RectNode,
  type TextNode,
  type TextStyle,
  type TextStyleDef,
} from '../src';

const RED = rgba(1, 0, 0);
const BLUE = rgba(0, 0, 1);

const BODY: TextStyle = {
  fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
  fontSize: 24,
  fontWeight: 400,
  lineHeight: 1.4,
  letterSpacing: 0,
};

function setup(): { store: DocStore; rect: RectNode; text: TextNode } {
  const store = DocStore.create();
  const root = store.root.id;
  const brand: ColorStyleDef = { id: 'brand', name: '品牌色', color: RED };
  const body: TextStyleDef = { id: 'body', name: '正文', style: BODY };
  store.transact('setup', (tx) => {
    tx.update(root, { colorStyles: [brand], textStyles: [body] });
    tx.create(
      createNode('rect', {
        id: 'r',
        parent: root,
        index: 'a0',
        seq: 1,
        size: [10, 10],
        fill: { type: 'solid', color: RED, colorStyle: 'brand' },
        stroke: { color: RED, width: 2, colorStyle: 'brand' },
        cornerRadius: 0,
      }),
    );
    tx.create(
      createNode('text', {
        id: 't',
        parent: root,
        index: 'a1',
        seq: 1,
        transform: translation(0, 40),
        text: '你好 world',
        style: BODY,
        align: 'left',
        sizing: 'auto',
        fill: solid(BLUE),
        textStyle: 'body',
        // "world" 单独加粗
        spans: [{ start: 3, end: 8, style: { fontWeight: 700 } }],
      }),
    );
  });
  store.sealHistory();
  return { store, rect: store.get('r') as RectNode, text: store.get('t') as TextNode };
}

function setColorStyle(store: DocStore, color: typeof RED): void {
  const page = store.root as PageNode;
  store.transact('style', (tx) =>
    tx.update(page.id, { colorStyles: page.colorStyles!.map((s) => (s.id === 'brand' ? { ...s, color } : s)) }),
  );
  store.sealHistory();
}

describe('颜色样式', () => {
  it('改样式时链接它的填充和描边一起改，是一步撤销', () => {
    const { store } = setup();
    setColorStyle(store, BLUE);
    const rect = store.get('r') as RectNode;
    expect(rect.fill).toEqual({ type: 'solid', color: BLUE, colorStyle: 'brand' });
    expect(rect.stroke?.color).toEqual(BLUE);
    store.undo();
    const back = store.get('r') as RectNode;
    expect(back.fill?.type === 'solid' && back.fill.color).toEqual(RED);
    expect(back.stroke?.color).toEqual(RED);
  });

  it('手动改了颜色就断开链接', () => {
    const { store } = setup();
    store.transact('color', (tx) => {
      const rect = tx.get('r') as RectNode;
      tx.update('r', { fill: { ...(rect.fill as { type: 'solid'; color: typeof RED }), color: BLUE } });
    });
    const rect = store.get('r') as RectNode;
    expect(rect.fill).toEqual({ type: 'solid', color: BLUE });
    // 描边没动，还链接着
    expect(rect.stroke?.colorStyle).toBe('brand');
    // 之后再改样式，断开的填充不跟着变
    setColorStyle(store, rgba(0, 1, 0));
    const after = store.get('r') as RectNode;
    expect(after.fill?.type === 'solid' && after.fill.color).toEqual(BLUE);
    expect(after.stroke?.color).toEqual(rgba(0, 1, 0));
  });

  it('删掉样式时链接断开，颜色留着', () => {
    const { store } = setup();
    store.transact('delete style', (tx) => tx.update(store.root.id, { colorStyles: [] }));
    const rect = store.get('r') as RectNode;
    expect(rect.fill).toEqual({ type: 'solid', color: RED });
    expect(rect.stroke).toEqual({ color: RED, width: 2 });
  });

  it('移动对象不影响链接', () => {
    const { store } = setup();
    store.transact('move', (tx) => tx.update('r', { transform: translation(5, 5) }));
    expect((store.get('r') as RectNode).fill).toEqual({ type: 'solid', color: RED, colorStyle: 'brand' });
  });
});

describe('阴影颜色链接颜色样式', () => {
  const shadow = (color: typeof RED, colorStyle?: string) => ({
    type: 'dropShadow' as const,
    color,
    x: 0,
    y: 4,
    blur: 8,
    spread: 0,
    ...(colorStyle ? { colorStyle } : {}),
  });
  const effectsOf = (store: DocStore) => (store.get('r') as RectNode).effects;

  it('改样式时阴影跟着改；手动改了阴影颜色断开；删掉样式断开、颜色留着', () => {
    const { store } = setup();
    store.transact('link', (tx) => tx.update('r', { effects: [shadow(RED, 'brand'), shadow(BLUE)] }));
    store.sealHistory();
    setColorStyle(store, rgba(0, 1, 0));
    expect(effectsOf(store)).toEqual([shadow(rgba(0, 1, 0), 'brand'), shadow(BLUE)]);

    store.transact('edit', (tx) => tx.update('r', { effects: [{ ...shadow(RED, 'brand') }, shadow(BLUE)] }));
    expect(effectsOf(store)?.[0]).toEqual(shadow(RED));

    store.undo();
    store.transact('delete style', (tx) => tx.update(store.root.id, { colorStyles: [] }));
    expect(effectsOf(store)?.[0]).toEqual(shadow(rgba(0, 1, 0)));
  });

  it('文件校验：阴影的 colorStyle 要是字符串，模糊效果不能带', () => {
    const { store } = setup();
    store.transact('ok', (tx) => tx.update('r', { effects: [shadow(RED, 'brand')] }));
    expect(() => validateDocument(JSON.parse(JSON.stringify(store.toJSON())))).not.toThrow();
  });
});

describe('网格样式', () => {
  it('文件校验：样式里的网格要合法，节点上的链接要是字符串', () => {
    const store = DocStore.create();
    const grid = { type: 'columns', count: 12, gutter: 20, margin: 20, color: rgba(1, 0, 0, 0.1) } as const;
    store.transact('ok', (tx) => tx.update(store.root.id, { gridStyles: [{ id: 'g', name: '12 列', grids: [grid] }] }));
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    const data = store.toJSON() as unknown as { nodes: Record<string, Record<string, unknown>>; rootId: string };
    data.nodes[data.rootId]!.gridStyles = [{ id: 'g', name: '坏', grids: [{ type: 'columns', count: 'x' }] }];
    expect(() => validateDocument(data)).toThrow();
  });
});

describe('效果样式', () => {
  const card = (blur: number) =>
    [{ type: 'dropShadow', color: rgba(0, 0, 0, 0.25), x: 0, y: 4, blur, spread: 0 }] as const;

  it('改样式时链接它的对象跟着换效果；手动改了效果断开；删掉样式断开、效果留着', () => {
    const { store } = setup();
    store.transact('effect style', (tx) => {
      tx.update(store.root.id, { effectStyles: [{ id: 'card', name: '卡片', effects: card(8) }] });
      tx.update('r', { effects: card(8), effectStyle: 'card' });
    });
    store.transact('edit style', (tx) =>
      tx.update(store.root.id, { effectStyles: [{ id: 'card', name: '卡片', effects: card(16) }] }),
    );
    const rect = () => store.get('r') as RectNode;
    expect(rect().effects).toEqual(card(16));
    expect(rect().effectStyle).toBe('card');
    // 一步撤销：样式和对象一起回去
    store.undo();
    expect(rect().effects).toEqual(card(8));
    store.redo();
    // 手动改了效果：断开
    store.transact('edit effects', (tx) => tx.update('r', { effects: card(30) }));
    expect(rect().effectStyle).toBeUndefined();
    expect(rect().effects).toEqual(card(30));
    // 再链接上，删掉样式：断开、效果留着
    store.transact('link', (tx) => tx.update('r', { effects: card(16), effectStyle: 'card' }));
    store.transact('remove style', (tx) => tx.update(store.root.id, { effectStyles: undefined }));
    expect(rect().effectStyle).toBeUndefined();
    expect(rect().effects).toEqual(card(16));
  });

  it('存成样式时去掉阴影颜色上的颜色样式链接；文件校验', () => {
    const linked = [{ ...card(8)[0], colorStyle: 'brand' }];
    expect(plainEffects(linked as never)).toEqual(card(8));
    const store = DocStore.create();
    store.transact('bad', (tx) =>
      tx.update(store.root.id, { effectStyles: [{ id: 'x', name: 'y', effects: card(4) }] }),
    );
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    const data = store.toJSON() as unknown as { nodes: Record<string, Record<string, unknown>>; rootId: string };
    data.nodes[data.rootId]!.effectStyles = [{ id: 'x', name: 'y', effects: [{ type: 'nope' }] }];
    expect(() => validateDocument(data)).toThrow();
  });
});

describe('文字样式', () => {
  it('改样式时只换整段的默认样式，单独加粗的字保留', () => {
    const { store } = setup();
    const page = store.root as PageNode;
    store.transact('style', (tx) =>
      tx.update(page.id, {
        textStyles: [{ id: 'body', name: '正文', style: { ...BODY, fontSize: 32, italic: true } }],
      }),
    );
    const text = store.get('t') as TextNode;
    expect(text.style.fontSize).toBe(32);
    expect(text.style.italic).toBe(true);
    expect(text.textStyle).toBe('body');
    expect(text.spans).toEqual([{ start: 3, end: 8, style: { fontWeight: 700 } }]);
    // 颜色不归文字样式管
    expect(text.fill?.color).toEqual(BLUE);
  });

  it('样式改成和单独设的一样时，区间里那一项去掉', () => {
    const { store } = setup();
    store.transact('style', (tx) =>
      tx.update(store.root.id, { textStyles: [{ id: 'body', name: '正文', style: { ...BODY, fontWeight: 700 } }] }),
    );
    expect((store.get('t') as TextNode).spans).toBeUndefined();
  });

  it('套用样式时整段换成样式的值，单独设过的同一项也换掉', () => {
    const { store, text } = setup();
    const heading: TextStyleDef = { id: 'h1', name: '标题', style: { ...BODY, fontSize: 64, fontWeight: 600 } };
    store.transact('apply', (tx) => {
      tx.update(store.root.id, { textStyles: [heading] });
      tx.update('t', applyTextStyle(text, heading));
    });
    const after = store.get('t') as TextNode;
    expect(after.textStyle).toBe('h1');
    expect(after.style.fontSize).toBe(64);
    expect(after.style.fontWeight).toBe(600);
    expect(after.spans).toBeUndefined();
  });

  it('手动改了整段的字号就断开链接，改个别字的不断开', () => {
    const { store } = setup();
    store.transact('spans', (tx) => tx.update('t', { spans: [{ start: 0, end: 2, style: { fontSize: 40 } }] }));
    expect((store.get('t') as TextNode).textStyle).toBe('body');
    store.transact('size', (tx) => tx.update('t', { style: { ...BODY, fontSize: 30 } }));
    expect((store.get('t') as TextNode).textStyle).toBeUndefined();
  });
});

describe('样式的校验', () => {
  it('合法的样式和链接能通过，类型不对的拒绝', () => {
    const { store } = setup();
    const data = store.toJSON();
    expect(() => validateDocument(JSON.parse(JSON.stringify(data)))).not.toThrow();
    const bad = JSON.parse(JSON.stringify(data));
    bad.nodes[data.rootId].colorStyles = [{ id: 'x', name: 'x', color: 'red' }];
    expect(() => validateDocument(bad)).toThrow();
    const badLink = JSON.parse(JSON.stringify(data));
    badLink.nodes.r.fill.colorStyle = 3;
    expect(() => validateDocument(badLink)).toThrow();
    const badText = JSON.parse(JSON.stringify(data));
    badText.nodes[data.rootId].textStyles = [{ id: 'x', name: 'x', style: { fontSize: 1 } }];
    expect(() => validateDocument(badText)).toThrow();
  });
});

describe('渐变样式、一部分字的颜色样式、文字样式的段落参数', () => {
  const sunset = (end: number) => ({
    type: 'gradient' as const,
    kind: 'linear' as const,
    start: { x: 0, y: 0.5 },
    end: { x: end, y: 0.5 },
    stops: [
      { offset: 0, color: RED },
      { offset: 1, color: BLUE },
    ],
  });

  it('渐变样式：改样式时链接的填充跟着变；手动改了断开；删掉样式断开、渐变留着；文件校验', () => {
    const { store } = setup();
    store.transact('gradient style', (tx) => {
      tx.update(store.root.id, { gradientStyles: [{ id: 'g', name: '日落', gradient: sunset(1) }] });
      tx.update('r', { fill: { ...sunset(1), gradientStyle: 'g' } });
    });
    store.transact('edit', (tx) =>
      tx.update(store.root.id, { gradientStyles: [{ id: 'g', name: '日落', gradient: sunset(0.5) }] }),
    );
    const fill = () => (store.get('r') as RectNode).fill;
    expect(fill()).toEqual({ ...sunset(0.5), gradientStyle: 'g' });
    store.transact('manual', (tx) => tx.update('r', { fill: { ...sunset(0.8), gradientStyle: 'g' } }));
    expect(fill()).toEqual(sunset(0.8));
    store.transact('relink', (tx) => tx.update('r', { fill: { ...sunset(0.5), gradientStyle: 'g' } }));
    store.transact('remove', (tx) => tx.update(store.root.id, { gradientStyles: undefined }));
    expect(fill()).toEqual(sunset(0.5));
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    const data = store.toJSON() as unknown as { nodes: Record<string, Record<string, unknown>>; rootId: string };
    data.nodes[data.rootId]!.gradientStyles = [{ id: 'x', name: 'y', gradient: { type: 'solid', color: RED } }];
    expect(() => validateDocument(data)).toThrow();
  });

  it('一部分字的颜色链接颜色样式：样式改了跟着变，手动改了颜色断开', () => {
    const { store } = setup();
    store.transact('span', (tx) =>
      tx.update('t', { spans: [{ start: 0, end: 2, style: { color: RED, colorStyle: 'brand' } }] }),
    );
    const span = () => (store.get('t') as TextNode).spans?.[0];
    store.transact('brand', (tx) =>
      tx.update(store.root.id, { colorStyles: [{ id: 'brand', name: '品牌色', color: rgba(0, 1, 0) }] }),
    );
    expect(span()?.style).toEqual({ color: rgba(0, 1, 0), colorStyle: 'brand' });
    store.transact('manual', (tx) =>
      tx.update('t', { spans: [{ start: 0, end: 2, style: { color: RED, colorStyle: 'brand' } }] }),
    );
    expect(span()?.style).toEqual({ color: RED });
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });

  it('文字样式的段落参数：套用时改对齐和每段的段距；样式改了跟着变；只改段落不断开', () => {
    const { store } = setup();
    const heading: TextStyleDef = {
      id: 'h',
      name: '标题',
      style: BODY,
      paragraph: { align: 'center', spaceAfter: 12 },
    };
    store.transact('two paragraphs', (tx) => tx.update('t', { text: '第一段\n第二段' }));
    store.transact('style', (tx) => tx.update(store.root.id, { textStyles: [heading] }));
    store.transact('apply', (tx) => tx.update('t', applyTextStyle(store.get('t') as TextNode, heading)));
    const text = () => store.get('t') as TextNode;
    expect(text().align).toBe('center');
    expect(text().paragraphs?.map((p) => p?.spaceAfter)).toEqual([12, 12]);
    store.transact('edit style', (tx) =>
      tx.update(store.root.id, { textStyles: [{ ...heading, paragraph: { align: 'right', spaceAfter: 4 } }] }),
    );
    expect(text().align).toBe('right');
    expect(text().paragraphs?.map((p) => p?.spaceAfter)).toEqual([4, 4]);
    expect(text().textStyle).toBe('h');
    // 只改对齐：链接还在
    store.transact('align', (tx) => tx.update('t', { align: 'left' }));
    expect(text().textStyle).toBe('h');
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    const data = store.toJSON() as unknown as { nodes: Record<string, Record<string, unknown>>; rootId: string };
    data.nodes[data.rootId]!.textStyles = [{ ...heading, paragraph: { align: 'diagonal' } }];
    expect(() => validateDocument(data)).toThrow();
  });
});
