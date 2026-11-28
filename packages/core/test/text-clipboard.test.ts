import { describe, expect, it } from 'vitest';
import {
  copyTextRange,
  listMarkers,
  paragraphStyles,
  parseTextClipboard,
  pasteTextClipboard,
  rgba,
  setCharacterStyle,
  solid,
  styleOfChar,
  type TextNode,
} from '../src';

type Node = Pick<TextNode, 'text' | 'style' | 'fill' | 'spans' | 'align' | 'paragraphs'>;

const node = (text: string, patch: Partial<Node> = {}): Node => ({
  text,
  style: {
    fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
    fontSize: 20,
    fontWeight: 400,
    lineHeight: 1.4,
    letterSpacing: 0,
  },
  fill: solid(rgba(0, 0, 0)),
  align: 'left',
  ...patch,
});

describe('复制粘贴带样式', () => {
  it('加粗的字复制到另一段默认样式不同的文字里，还是原来的样子（粗、原来的字号）', () => {
    const source = node('普通加粗普通');
    const bold = { ...source, ...setCharacterStyle(source, 2, 4, { fontWeight: 700 }) } as Node;
    const clip = copyTextRange(bold, 1, 5);
    expect(clip.text).toBe('通加粗普');
    expect(clip.runs.map((r) => [r.start, r.end, r.style.fontWeight])).toEqual([
      [0, 1, 400],
      [1, 3, 700],
      [3, 4, 400],
    ]);

    const target = node('AB', { style: { ...node('').style, fontSize: 40 }, fill: solid(rgba(1, 0, 0)) });
    const result = pasteTextClipboard(target, 1, 1, clip);
    expect(result.text).toBe('A通加粗普B');
    expect(result.caret).toBe(5);
    const pasted = { ...target, ...result } as Node;
    expect(styleOfChar(pasted, 0).fontSize).toBe(40);
    expect(styleOfChar(pasted, 1)).toMatchObject({ fontSize: 20, fontWeight: 400, color: rgba(0, 0, 0) });
    expect(styleOfChar(pasted, 2).fontWeight).toBe(700);
    expect(styleOfChar(pasted, 5)).toMatchObject({ fontSize: 40, color: rgba(1, 0, 0) });
  });

  it('复制好几段：粘进来的第二段起带着原来的段落样式（列表），第一段接在光标所在的段落里', () => {
    const source = node('甲\n乙\n丙', { paragraphs: [null, { list: 'number' }, { list: 'number' }] });
    const clip = copyTextRange(source, 1, source.text.length);
    expect(clip.paragraphs.map((p) => p.list)).toEqual([null, 'number', 'number']);
    const target = node('开头结尾');
    const result = pasteTextClipboard(target, 2, 2, clip);
    expect(result.text).toBe('开头\n乙\n丙结尾');
    const pasted = { ...target, ...result } as Node;
    expect(listMarkers(paragraphStyles(pasted))).toEqual([null, '1.', '2.']);
  });

  it('替换选中的字；粘贴空的剪贴板等于删掉', () => {
    const target = node('0123456789');
    const clip = copyTextRange(node('ab'), 0, 2);
    expect(pasteTextClipboard(target, 2, 5, clip).text).toBe('01ab56789');
    expect(pasteTextClipboard(target, 2, 5, copyTextRange(target, 0, 0)).text).toBe('0156789');
  });

  it('读剪贴板按不可信输入检查：格式不对整个不认；个别样式不对的那几个字不带样式', () => {
    const clip = copyTextRange(node('ab'), 0, 2);
    expect(parseTextClipboard(JSON.stringify(clip))).toEqual(clip);
    expect(parseTextClipboard('not json')).toBeNull();
    expect(parseTextClipboard(JSON.stringify({ text: 5 }))).toBeNull();
    expect(parseTextClipboard(JSON.stringify({ ...clip, runs: [{ start: 1, end: 9, style: {} }] }))).toBeNull();
    const bad = parseTextClipboard(
      JSON.stringify({ ...clip, runs: [{ start: 0, end: 2, style: { ...clip.runs[0]!.style, fontSize: 'big' } }] }),
    );
    expect(bad).toMatchObject({ text: 'ab', runs: [] });
    // 段落样式里不认识、类型不对的项丢掉
    const para = parseTextClipboard(
      JSON.stringify({ text: 'a\nb', runs: [], paragraphs: [{}, { list: 'star', indent: 'x', align: 'center' }] }),
    );
    expect(para!.paragraphs[1]).toEqual({ align: 'center' });
  });
});
