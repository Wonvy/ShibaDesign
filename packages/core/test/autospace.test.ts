import { describe, expect, it } from 'vitest';
import {
  DocStore,
  autoSpaceGaps,
  createNode,
  solid,
  rgba,
  textAppearanceBasis,
  validateDocument,
  type TextNode,
} from '../src';

describe('中英文之间自动加空隙', () => {
  it('汉字和西文字母、数字挨着时，在前一个字后面加；挨着空格、标点的不加', () => {
    expect(autoSpaceGaps('用Figma做UI')).toEqual([
      { index: 0, length: 1 },
      { index: 5, length: 1 },
      { index: 6, length: 1 },
    ]);
    expect(autoSpaceGaps('共3个')).toEqual([
      { index: 0, length: 1 },
      { index: 1, length: 1 },
    ]);
    expect(autoSpaceGaps('中文 English')).toEqual([]);
    expect(autoSpaceGaps('中文，English。')).toEqual([]);
    expect(autoSpaceGaps('纯中文')).toEqual([]);
    expect(autoSpaceGaps('plain text')).toEqual([]);
  });

  it('日文假名也算；扩展区的汉字（两个 UTF-16 单元）整个算一个字', () => {
    expect(autoSpaceGaps('カタカナABC')).toEqual([{ index: 3, length: 1 }]);
    expect(autoSpaceGaps('𠀀A')).toEqual([{ index: 0, length: 2 }]);
  });

  it('打开自动间距会改变排版指纹（保真外观的文字不再按原字形显示）；不开时指纹和以前一样', () => {
    const node: Pick<TextNode, 'text' | 'style' | 'align' | 'sizing' | 'size' | 'spans' | 'paragraphs'> = {
      text: '中A',
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 12,
        fontWeight: 400,
        lineHeight: 1.2,
        letterSpacing: 0,
      },
      align: 'left',
      sizing: 'auto',
      size: [0, 0],
    };
    expect(textAppearanceBasis({ ...node, autoSpace: false })).toBe(textAppearanceBasis(node));
    expect(textAppearanceBasis({ ...node, autoSpace: true })).not.toBe(textAppearanceBasis(node));
  });

  it('打开文件时 autoSpace 只能是布尔值', () => {
    const doc = (autoSpace: unknown) => {
      const store = DocStore.create();
      store.transact('t', (tx) =>
        tx.create(
          createNode('text', {
            parent: store.root.id,
            index: 'a0',
            seq: 1,
            text: '中A',
            style: {
              fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
              fontSize: 12,
              fontWeight: 400,
              lineHeight: 1.2,
              letterSpacing: 0,
            },
            align: 'left',
            sizing: 'auto',
            fill: solid(rgba(0, 0, 0)),
          }),
        ),
      );
      const data = JSON.parse(JSON.stringify(store.toJSON()));
      const text = Object.values(data.nodes).find((n) => (n as { type: string }).type === 'text') as Record<
        string,
        unknown
      >;
      text.autoSpace = autoSpace;
      return data;
    };
    expect(() => validateDocument(doc(true))).not.toThrow();
    expect(() => validateDocument(doc('yes'))).toThrow(/autoSpace/);
  });
});
