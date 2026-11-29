import { describe, expect, it } from 'vitest';
import {
  DocStore,
  createNode,
  localToVertical,
  rgba,
  solid,
  textAppearanceBasis,
  uprightInVertical,
  validateDocument,
  verticalToLocal,
  type TextNode,
} from '@shiba/core';

/** 一份只有一个文本的文档，文本上的某个字段换成 value（模拟打开别人的文件） */
function docWith(key: string, value: unknown) {
  const store = DocStore.create();
  store.transact('t', (tx) =>
    tx.create(
      createNode('text', {
        parent: store.root.id,
        index: 'a0',
        seq: 1,
        text: '竖排',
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
  text[key] = value;
  return data;
}

describe('竖排', () => {
  it('立着的字：汉字、假名、全角标点和字母、竖排标点、带圈数字、表情；西文、数字、半角标点横过来', () => {
    for (const char of [...'中あア한，。「」！？Ａ１︐①★😀']) expect(uprightInVertical(char)).toBe(true);
    for (const char of [...'Aa1,.!?-—…“']) expect(uprightInVertical(char)).toBe(false);
  });

  it('排版坐标和本地坐标：顺时针转 90 度，互为反函数', () => {
    expect(verticalToLocal(10, 30)).toEqual({ x: -30, y: 10 });
    expect(localToVertical(-30, 10)).toEqual({ x: 10, y: 30 });
  });

  it('打开文件时 vertical 只能是布尔值；竖排改变排版指纹', () => {
    expect(() => validateDocument(docWith('vertical', true))).not.toThrow();
    expect(() => validateDocument(docWith('vertical', 'yes'))).toThrow(/vertical/);
    const base = {
      text: '竖排',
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
    } as unknown as TextNode;
    expect(textAppearanceBasis({ ...base, vertical: true })).not.toBe(textAppearanceBasis(base));
  });
});

describe('沿路径排列', () => {
  const anchor = (x: number, y: number) => ({ x, y, inX: x, inY: y, outX: x, outY: y });
  it('打开文件时检查路径：至少一条子路径，锚点是有限的数，起点偏移是数', () => {
    const path = { subpaths: [{ closed: false, anchors: [anchor(0, 0), anchor(100, 0)] }], offset: 10 };
    expect(() => validateDocument(docWith('onPath', path))).not.toThrow();
    expect(() => validateDocument(docWith('onPath', { subpaths: [] }))).toThrow(/onPath/);
    expect(() => validateDocument(docWith('onPath', { ...path, offset: 'x' }))).toThrow(/onPath/);
    expect(() =>
      validateDocument(docWith('onPath', { subpaths: [{ closed: false, anchors: [{ ...anchor(0, 0), x: null }] }] })),
    ).toThrow(/onPath/);
  });
});
