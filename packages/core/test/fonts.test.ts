import { describe, expect, it } from 'vitest';
import {
  DocStore,
  assetIdsOf,
  createNode,
  fontsInUse,
  replaceFontFamily,
  rgba,
  solid,
  validateDocument,
  type DocumentFont,
  type PageNode,
  type TextNode,
} from '../src';

function addText(store: DocStore, latin: string, cjk = 'Noto Sans SC', spans?: TextNode['spans']): TextNode {
  return store.transact('text', (tx) =>
    tx.create(
      createNode('text', {
        parent: store.root.id,
        index: store.indexOnTop(store.root.id),
        seq: 1,
        text: 'Hello 世界',
        style: { fontFamily: { latin, cjk }, fontSize: 20, fontWeight: 400, lineHeight: 1.4, letterSpacing: 0 },
        align: 'left',
        sizing: 'auto',
        fill: solid(rgba(0, 0, 0)),
        ...(spans ? { spans } : {}),
      }),
    ),
  );
}

const FONT: DocumentFont = { family: 'Bebas Neue', assetId: 'a'.repeat(40), weight: 400, italic: false };

describe('文档里带的字体', () => {
  it('存在根节点上，校验通过；资源算文档用到的（保存时带上）', () => {
    const store = DocStore.create();
    store.transact('add fonts', (tx) =>
      tx.update(store.root.id, {
        fonts: [FONT, { ...FONT, assetId: 'b'.repeat(40), weight: 700, aliases: ['别名'], weightRange: [100, 900] }],
      }),
    );
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    expect(assetIdsOf(store.root)).toEqual(['a'.repeat(40), 'b'.repeat(40)]);
  });

  it.each([
    ['不是数组', 'x'],
    ['家族名是空的', [{ ...FONT, family: ' ' }]],
    ['字重越界', [{ ...FONT, weight: 2000 }]],
    ['斜体不是布尔', [{ ...FONT, italic: 'yes' }]],
    ['资源 id 太长', [{ ...FONT, assetId: 'x'.repeat(100) }]],
    ['别名不是字符串', [{ ...FONT, aliases: [1] }]],
    ['粗细轴的范围反了', [{ ...FONT, weightRange: [700, 400] }]],
    ['粗细轴的范围越界', [{ ...FONT, weightRange: [0, 2000] }]],
  ])('打开的文件里写坏了（%s）时报错', (_label, fonts) => {
    const store = DocStore.create();
    const data = store.toJSON();
    (data.nodes[data.rootId] as unknown as Record<string, unknown>).fonts = fonts;
    expect(() => validateDocument(data)).toThrow();
  });
});

describe('用到的字体', () => {
  it('文字样式里的、整段的、按字设的，按第一次出现的先后；记下用在哪一格', () => {
    const store = DocStore.create();
    addText(store, 'Inter');
    addText(store, 'Helvetica', 'Noto Sans SC', [
      { start: 0, end: 2, style: { fontFamily: { latin: 'Bebas Neue', cjk: '微软雅黑' } } },
    ]);
    store.transact('style', (tx) =>
      tx.update(store.root.id, {
        textStyles: [
          {
            id: 's1',
            name: 'Title',
            style: {
              fontFamily: { latin: 'Avenir', cjk: 'Noto Sans SC' },
              fontSize: 30,
              fontWeight: 700,
              lineHeight: 1.2,
              letterSpacing: 0,
            },
          },
        ],
      } as Partial<PageNode>),
    );
    const usage = fontsInUse(store);
    // 根节点（文字样式在它身上）最先
    expect(usage.map((u) => u.family)).toEqual([
      'Avenir',
      'Noto Sans SC',
      'Inter',
      'Helvetica',
      'Bebas Neue',
      '微软雅黑',
    ]);
    const by = (name: string) => usage.find((u) => u.family === name)!;
    expect(by('Noto Sans SC')).toMatchObject({ texts: 2, styles: 1 });
    expect([...by('微软雅黑').slots]).toEqual(['cjk']);
    expect(by('Avenir')).toMatchObject({ texts: 0, styles: 1 });
  });

  it('整份文档换掉一个字体：整段、按字设的、文字样式都换，一步撤销', () => {
    const store = DocStore.create();
    const a = addText(store, 'Bebas Neue');
    const b = addText(store, 'Inter', 'Noto Sans SC', [
      { start: 0, end: 2, style: { fontFamily: { latin: 'Bebas Neue', cjk: 'Bebas Neue' } } },
    ]);
    const c = addText(store, 'Inter');
    store.sealHistory();
    expect(replaceFontFamily(store, 'Bebas Neue', 'Oswald')).toBe(2);
    expect((store.get(a.id) as TextNode).style.fontFamily.latin).toBe('Oswald');
    expect((store.get(b.id) as TextNode).spans![0]!.style.fontFamily).toEqual({ latin: 'Oswald', cjk: 'Oswald' });
    expect(store.get(c.id)).toBe(c);
    expect(fontsInUse(store).some((u) => u.family === 'Bebas Neue')).toBe(false);
    store.undo();
    expect((store.get(a.id) as TextNode).style.fontFamily.latin).toBe('Bebas Neue');
    expect((store.get(b.id) as TextNode).spans![0]!.style.fontFamily!.latin).toBe('Bebas Neue');
    // 没有用到的字体：什么都不改，不留撤销记录
    expect(replaceFontFamily(store, 'Nope', 'Inter')).toBe(0);
  });
});
