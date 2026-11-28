import { describe, expect, it } from 'vitest';
import {
  copyTextRange,
  listMarkers,
  paragraphStyles,
  baseCharacterStyle,
  parseTextClipboard,
  parseTextHtml,
  pasteTextClipboard,
  textClipboardHtml,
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

describe('和别的软件互相复制（HTML）', () => {
  it('复制时写成 HTML：每段样式一个 span，样式写成行内 CSS，上标用 sup，换行写成 br，特殊字符转义', () => {
    let source = node('a<b> & c\nE=mc2');
    source = {
      ...source,
      ...(setCharacterStyle(source, 0, 1, { fontWeight: 700, color: rgba(1, 0, 0) }) as Partial<Node>),
    };
    source = { ...source, ...(setCharacterStyle(source, 13, 14, { script: 'super' }) as Partial<Node>) };
    const html = textClipboardHtml(copyTextRange(source, 0, source.text.length));
    expect(html.startsWith('<meta charset="utf-8"><div>')).toBe(true);
    expect(html).toContain(
      'font-family: Inter, &quot;Noto Sans SC&quot;; font-size: 20px; font-weight: 700; color: rgba(255, 0, 0, 1)',
    );
    expect(html).toContain('&lt;b&gt; &amp; c<br>E=mc');
    expect(html).toMatch(/<sup><span[^>]*>2<\/span><\/sup><\/div>$/);
  });

  it('读别的软件的 HTML：认粗细、斜体、下划线、删除线、颜色、上标；字体字号按粘贴处的；段落一类的标签换行', () => {
    const base = baseCharacterStyle(node(''));
    const paragraph = paragraphStyles(node(''))[0]!;
    const html = `<html><head><style>p { color: red }</style></head><body><!--StartFragment-->
      <p><b>Bold</b>   and <span style="color:#00ff00; font-size: 40px; font-family: Arial">green</span></p>
      <p><i>it</i><u>under</u><s>gone</s> H<sub>2</sub>O x<sup>2</sup>&nbsp;&amp;&#x4e2d;</p>
      <script>alert(1)</script><div>line1<br>line2</div><!--EndFragment--></body></html>`;
    const clip = parseTextHtml(html, base, paragraph)!;
    expect(clip.text).toBe('Bold and green\nitundergone H2O x2 &中\nline1\nline2');
    const at = (i: number) => clip.runs.find((r) => r.start <= i && i < r.end)!.style;
    expect(at(0).fontWeight).toBe(700);
    expect(at(5).fontWeight).toBe(400);
    expect(at(9).color).toEqual(rgba(0, 1, 0));
    // 字号、字体不跟着网页走
    expect(at(9).fontSize).toBe(20);
    expect(at(9).fontFamily).toEqual(base.fontFamily);
    const second = clip.text.indexOf('it');
    expect(at(second).italic).toBe(true);
    expect(at(second + 2).underline).toBe(true);
    expect(at(second + 7).strikethrough).toBe(true);
    expect(at(clip.text.indexOf('2O')).script).toBe('sub');
    expect(at(clip.text.indexOf('x2') + 1).script).toBe('super');
    expect(clip.paragraphs).toHaveLength(4);
  });

  it('自己复制的 HTML 读回来样式不变（字体字号除外）；没有字、太大的不认', () => {
    let source = node('one two');
    source = {
      ...source,
      ...(setCharacterStyle(source, 4, 7, { italic: true, underline: true, color: rgba(0, 0, 1) }) as Partial<Node>),
    };
    const base = baseCharacterStyle(source);
    const back = parseTextHtml(textClipboardHtml(copyTextRange(source, 0, 7)), base, paragraphStyles(source)[0]!)!;
    expect(back.text).toBe('one two');
    const last = back.runs[back.runs.length - 1]!;
    expect(last).toMatchObject({ start: 4, end: 7 });
    expect(last.style).toMatchObject({ italic: true, underline: true, color: rgba(0, 0, 1) });
    expect(parseTextHtml('<p>  </p><script>x</script>', base, paragraphStyles(source)[0]!)).toBeNull();
    // 一截字末尾的空格留着
    expect(parseTextHtml('<b>red</b> ', base, paragraphStyles(source)[0]!)!.text).toBe('red ');
    expect(parseTextHtml('<b>'.repeat(30_000), base, paragraphStyles(source)[0]!)).toBeNull();
  });
});
