/**
 * 中英文之间自动加空隙（文本节点的 autoSpace）：汉字（以及假名、注音）和西文字母、数字挨着时，中间留一点空，
 * 不用手动打空格。量是四分之一个字宽，按前一个字的字号算，和 W3C《中文排版需求》的建议、Word 的
 * "自动调整中文与西文的间距"差不多。挨着空格、标点的不加。
 *
 * 排版时把空隙加在前一个字的字距上（见渲染器的 text/layout.ts），所以导出 PDF、SVG、网页都一样，文字本身不变。
 */

/** 空隙占字号的比例 */
export const AUTO_SPACE_EM = 0.25;

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Bopomofo}]/u;
const WESTERN = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Nd}]/u;

type Kind = 'cjk' | 'western' | null;

function kindOf(char: string): Kind {
  if (CJK.test(char)) return 'cjk';
  if (WESTERN.test(char)) return 'western';
  return null;
}

/**
 * 要在后面加空隙的字：index 是它在文字里的下标（UTF-16），length 是它占几个单元（扩展区的汉字是 2）。
 * 只看相邻的两个字：一个是汉字、另一个是西文字母或数字
 */
export function autoSpaceGaps(text: string): { index: number; length: number }[] {
  const out: { index: number; length: number }[] = [];
  let prev: { index: number; length: number; kind: Kind } | null = null;
  for (let i = 0; i < text.length;) {
    const code = text.codePointAt(i)!;
    const length = code > 0xffff ? 2 : 1;
    const kind = kindOf(String.fromCodePoint(code));
    if (prev && prev.kind && kind && prev.kind !== kind) out.push({ index: prev.index, length: prev.length });
    prev = { index: i, length, kind };
    i += length;
  }
  return out;
}
