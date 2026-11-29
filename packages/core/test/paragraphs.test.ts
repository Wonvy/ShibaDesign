import { describe, expect, it } from 'vitest';
import {
  listMarkers,
  noBreakBefore,
  normalizeParagraphs,
  paragraphGeometry,
  paragraphIndexAt,
  paragraphRanges,
  paragraphsAfterEdit,
  paragraphStyles,
  rangeParagraphStyle,
  setParagraphStyle,
  squeezeIndices,
  validateDocument,
  type ParagraphStyle,
  type TextNode,
} from '../src';

type Node = Pick<TextNode, 'text' | 'align' | 'paragraphs'> & { style: { lineHeight: number } };
const node = (text: string, paragraphs?: TextNode['paragraphs'], align: TextNode['align'] = 'left'): Node => ({
  text,
  align,
  paragraphs,
  style: { lineHeight: 1.2 },
});
const LEFT = { align: 'left' as const, style: { lineHeight: 1.2 } };

describe('段落', () => {
  it('按换行分段；空文本、末尾的换行也各算一段', () => {
    expect(paragraphRanges('ab\ncd\n')).toEqual([
      { start: 0, end: 2 },
      { start: 3, end: 5 },
      { start: 6, end: 6 },
    ]);
    expect(paragraphRanges('')).toEqual([{ start: 0, end: 0 }]);
    expect(paragraphIndexAt('ab\ncd', 2)).toBe(0);
    expect(paragraphIndexAt('ab\ncd', 3)).toBe(1);
  });

  it('只给选区碰到的段落设样式；碰到全部段落时对齐改成整段的默认值', () => {
    const n = node('一\n二\n三');
    const middle = setParagraphStyle(n, 3, 3, { align: 'center', spaceAfter: 12 });
    expect(middle).toEqual({ align: 'left', paragraphs: [null, { align: 'center', spaceAfter: 12 }] });

    const all = setParagraphStyle({ ...n, ...middle } as Node, 0, n.text.length, { align: 'right' });
    expect(all.align).toBe('right');
    expect(all.paragraphs).toEqual([null, { spaceAfter: 12 }]);
    // 和默认值一样的项不存
    expect(setParagraphStyle(n, 0, 0, { indent: 0, list: null })).toEqual({ align: 'left', paragraphs: undefined });
  });

  it('行高按段设置；碰到全部段落时改的是整个文本的行高', () => {
    const n = { ...node('一\n二'), style: { lineHeight: 1.2, fontSize: 12 } };
    const second = setParagraphStyle(n, 2, 2, { lineHeight: 2 });
    expect(second).toEqual({ align: 'left', paragraphs: [null, { lineHeight: 2 }] });
    expect(paragraphStyles({ ...n, ...second } as Node).map((p) => p.lineHeight)).toEqual([1.2, 2]);

    const all = setParagraphStyle({ ...n, ...second } as Node, 0, 3, { lineHeight: 1.5 });
    expect(all).toEqual({ align: 'left', paragraphs: undefined, style: { lineHeight: 1.5, fontSize: 12 } });
  });

  it('选区跨了几段时，不一致的项算作 mixed', () => {
    const n = node('一\n二\n三', [{ list: 'bullet' }, { list: 'bullet', level: 1 }]);
    const { style, mixed } = rangeParagraphStyle(n, 0, 3);
    expect(style.list).toBe('bullet');
    expect([...mixed]).toEqual(['level']);
    expect(rangeParagraphStyle(n, 0, n.text.length).mixed.has('list')).toBe(true);
  });

  it('打字时段落样式跟着走：回车分出的新段接着原来的样式，删掉换行合并时用前一段的样式', () => {
    const n = node('一\n二\n三', [null, { list: 'number' }]);
    // 在第二段末尾按回车
    expect(paragraphsAfterEdit(n, '一\n二\n\n三', 4)).toEqual([null, { list: 'number' }, { list: 'number' }]);
    // 在第三段开头按回车：新分出的空段接着第三段的样式
    expect(paragraphsAfterEdit(n, '一\n二\n\n三', 5)).toEqual([null, { list: 'number' }]);
    // 删掉第一段和第二段之间的换行
    expect(paragraphsAfterEdit(n, '一二\n三')).toBeUndefined();
    // 删掉第二段和第三段之间的换行
    expect(paragraphsAfterEdit(n, '一\n二三')).toEqual([null, { list: 'number' }]);
    // 在第三段里打字，前面的不受影响
    expect(paragraphsAfterEdit(n, '一\n二\n三四')).toEqual([null, { list: 'number' }]);
    // 一次粘贴进好几段
    expect(paragraphsAfterEdit(n, '一\n二a\nb\nc\n三')).toEqual([
      null,
      { list: 'number' },
      { list: 'number' },
      { list: 'number' },
    ]);
  });

  it('回车分出的新一项不继承起始编号，接着往下数', () => {
    const n = node('一\n二', [{ list: 'number', listStart: 5 }, { list: 'number' }]);
    const paragraphs = paragraphsAfterEdit(n, '一\n\n二', 2);
    expect(paragraphs).toEqual([{ list: 'number', listStart: 5 }, { list: 'number' }, { list: 'number' }]);
    expect(listMarkers(paragraphStyles({ ...n, text: '一\n\n二', paragraphs }))).toEqual(['5.', '6.', '7.']);
  });

  it('整理：数值夹到范围里，层级取整，末尾的空项去掉', () => {
    expect(normalizeParagraphs([{ indent: -5, level: 2.6, list: 'bullet' }, {}, null], 3, LEFT)).toEqual([
      { level: 3, list: 'bullet' },
    ]);
    expect(normalizeParagraphs([{ align: 'left' }], 1, LEFT)).toBeUndefined();
    expect(normalizeParagraphs([{ align: 'left' }], 1, { ...LEFT, align: 'center' })).toEqual([{ align: 'left' }]);
    expect(
      normalizeParagraphs(
        [
          { lineHeight: 1.2, listStart: 0, bullet: ' \n ' },
          { lineHeight: 40, listStart: 3.4, bullet: '★★★★★★★★★★' },
        ],
        2,
        LEFT,
      ),
    ).toEqual([{ listStart: 1 }, { lineHeight: 10, listStart: 3, bullet: '★★★★★★★★' }]);
  });

  it('列表符号：编号连续，里一级重新数，碰到普通段落从头数，层级换样式', () => {
    const n = node('a\nb\nc\nd\ne\nf\ng\nh', [
      { list: 'number' },
      { list: 'number' },
      { list: 'number', level: 1 },
      { list: 'number', level: 1 },
      { list: 'number' },
      { list: 'bullet', level: 1 },
      null,
      { list: 'number' },
    ]);
    expect(listMarkers(paragraphStyles(n))).toEqual(['1.', '2.', 'a.', 'b.', '3.', '◦', null, '1.']);
    const deep = paragraphStyles(node('x', [{ list: 'number', level: 2 }]));
    expect(listMarkers(deep)).toEqual(['i.']);
  });

  it('编号可以从某一项起重新从几数，项目符号可以换成自己的字', () => {
    const n = node('a\nb\nc\nd\ne', [
      { list: 'number', listStart: 5 },
      { list: 'number' },
      { list: 'number', listStart: 2 },
      { list: 'bullet', bullet: '★' },
      { list: 'bullet', level: 1 },
    ]);
    expect(listMarkers(paragraphStyles(n))).toEqual(['5.', '6.', '2.', '★', '◦']);
    // 里一级从 3 开始，用字母
    const inner = node('a\nb\nc', [
      { list: 'number' },
      { list: 'number', level: 1, listStart: 3 },
      { list: 'number', level: 1 },
    ]);
    expect(listMarkers(paragraphStyles(inner))).toEqual(['1.', 'c.', 'd.']);
  });

  it('列表项的文字缩进一档，符号右边留半个字', () => {
    const style: ParagraphStyle = {
      align: 'left',
      lineHeight: 1.2,
      spaceBefore: 0,
      spaceAfter: 0,
      indent: 10,
      indentRight: 6,
      firstLine: 24,
      list: 'bullet',
      level: 1,
      listStart: null,
      bullet: null,
      listWrap: 'text',
    };
    expect(paragraphGeometry(style, 20)).toEqual({
      left: 10 + 2 * 1.8 * 20,
      right: 6,
      firstLine: 0,
      markerRight: 10 + 72 - 10,
    });
    expect(paragraphGeometry({ ...style, list: null }, 20)).toEqual({
      left: 10,
      right: 6,
      firstLine: 24,
      markerRight: null,
    });
  });

  it('续行退回到符号的位置：整段往左让一档，第一行再缩进一档，符号的位置不变', () => {
    const base = {
      ...paragraphStyles({ text: 'a', align: 'left', style: { lineHeight: 1 } } as never)[0]!,
      list: 'number' as const,
    };
    const normal = paragraphGeometry(base, 20);
    const wrap = paragraphGeometry({ ...base, listWrap: 'marker' }, 20);
    expect(wrap.left).toBeCloseTo(normal.left - 1.8 * 20, 6);
    expect(wrap.firstLine).toBeCloseTo(1.8 * 20, 6);
    expect(wrap.markerRight).toBe(normal.markerRight);
  });

  it('打开文件时检查段落样式', () => {
    const doc = (paragraphs: unknown) => ({
      version: 1,
      rootId: 'r',
      nodes: {
        r: { id: 'r', type: 'page', parent: null, index: 'a0', ...common() },
        t: {
          id: 't',
          type: 'text',
          parent: 'r',
          index: 'a0',
          ...common(),
          text: 'a\nb',
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
            fontSize: 12,
            fontWeight: 400,
            lineHeight: 1.2,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'auto',
          fill: null,
          paragraphs,
        },
      },
    });
    expect(() => validateDocument(doc([null, { list: 'bullet', level: 2, indent: 10 }]))).not.toThrow();
    expect(() => validateDocument(doc([null, null, { indent: 1 }]))).toThrow();
    expect(() => validateDocument(doc([{ list: 'star' }]))).toThrow();
    expect(() => validateDocument(doc([{ level: 99 }]))).toThrow();
    expect(() => validateDocument(doc([{ indent: -1 }]))).toThrow();
    expect(() => validateDocument(doc([{ color: 'red' }]))).toThrow();
    expect(() =>
      validateDocument(doc([{ indentRight: 4, lineHeight: 2, listStart: 3, bullet: '★', list: 'bullet' }])),
    ).not.toThrow();
    expect(() => validateDocument(doc([{ lineHeight: 0 }]))).toThrow();
    expect(() => validateDocument(doc([{ listStart: 0 }]))).toThrow();
    expect(() => validateDocument(doc([{ listStart: 1.5 }]))).toThrow();
    expect(() => validateDocument(doc([{ bullet: '' }]))).toThrow();
    expect(() => validateDocument(doc([{ bullet: 'a\nb' }]))).toThrow();
    expect(() => validateDocument(doc([{ bullet: 'x'.repeat(20) }]))).toThrow();
  });
});

function common() {
  return {
    lineageId: 'l',
    seq: 1,
    transform: [1, 0, 0, 1, 0, 0],
    size: [0, 0],
    opacity: 1,
    blendMode: 'normal',
    visible: true,
    locked: false,
  };
}

describe('中文标点的排版规矩', () => {
  it('挤压：靠左的标点后面跟着标点、两个靠右的连着；空括号、弯引号不挤', () => {
    expect(squeezeIndices('好。」')).toEqual([1]);
    expect(squeezeIndices('说，「好」。')).toEqual([1, 4]);
    expect(squeezeIndices('（「')).toEqual([0]);
    expect(squeezeIndices('「」')).toEqual([]);
    expect(squeezeIndices('。“')).toEqual([]);
  });

  it('行首禁则：间隔号、波浪号、长音、小假名前面放连接符；段首不用', () => {
    expect(noBreakBefore('约翰·史密斯')).toEqual([2]);
    expect(noBreakBefore('·开头\n～也是')).toEqual([]);
    expect(noBreakBefore('ちょっと')).toEqual([1, 2]);
  });

  it('首行缩进可以是负的（悬挂缩进），夹在 ±10000 以内', () => {
    expect(
      normalizeParagraphs([{ firstLine: -40 }], 1, { align: 'left', style: { lineHeight: 1.4 } } as never),
    ).toEqual([{ firstLine: -40 }]);
    expect(
      normalizeParagraphs([{ firstLine: -1e9 }], 1, { align: 'left', style: { lineHeight: 1.4 } } as never),
    ).toEqual([{ firstLine: -10000 }]);
  });
});
