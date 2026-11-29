import { describe, expect, it } from 'vitest';
import { parseInline, parseNotes, toggleList, toggleWrap } from '../src/present/notes-format';

describe('演讲者备注的简单格式', () => {
  it('分成段落、小标题、项目列表、编号列表；空行分开段落', () => {
    const blocks = parseNotes('# 开场\n先问个问题\n接着说\n\n- 第一点\n- 第二点\n3. 三\n4. 四\n\n收尾');
    expect(blocks).toEqual([
      { type: 'h', text: '开场' },
      { type: 'p', lines: ['先问个问题', '接着说'] },
      { type: 'ul', items: ['第一点', '第二点'] },
      { type: 'ol', items: ['三', '四'], start: 3 },
      { type: 'p', lines: ['收尾'] },
    ]);
  });

  it('粗体、斜体、删除线可以套着用；没配对的标记照原样留着；不认 HTML', () => {
    expect(parseInline('说 **重点 *这里*** 再 ~~删~~')).toEqual([
      { text: '说 ' },
      { text: '重点 ', bold: true },
      { text: '这里', bold: true, italic: true },
      { text: ' 再 ' },
      { text: '删', strike: true },
    ]);
    expect(parseInline('3 * 4 = 12，**没收尾')).toEqual([{ text: '3 * 4 = 12，**没收尾' }]);
    expect(parseInline('<b>x</b>')).toEqual([{ text: '<b>x</b>' }]);
  });

  it('格式按钮：加上、再点去掉；列表按钮给几行加上、去掉开头', () => {
    const bold = toggleWrap('说重点吧', 1, 3, '**');
    expect(bold).toEqual({ text: '说**重点**吧', start: 3, end: 5 });
    expect(toggleWrap(bold.text, bold.start, bold.end, '**')).toEqual({ text: '说重点吧', start: 1, end: 3 });
    const list = toggleList('开头\n甲\n乙\n结尾', 3, 6, 'ol');
    expect(list.text).toBe('开头\n1. 甲\n2. 乙\n结尾');
    expect(toggleList(list.text, list.start, list.end, 'ol').text).toBe('开头\n甲\n乙\n结尾');
    expect(toggleList('一行', 1, 1, 'ul').text).toBe('- 一行');
  });
});
