/**
 * 中文标点的两条排版规矩：标点挤压、行首行尾禁则。排版引擎（ICU 的断行）已经管了大部分禁则，这里补上剩下的。
 */

/**
 * 字面在左半边、右半边空着的标点（句末标点、点号和后括号、后书名号）。大陆的写法里逗号、句号、顿号、分号、冒号、
 * 问号、叹号都靠左
 */
const CLOSING = new Set([...'，。、；：？！）」』】》〉〕〗〙〛']);
/** 字面在右半边、左半边空着的标点（前括号、前书名号） */
const OPENING = new Set([...'（「『【《〈〔〖〘〚']);

/**
 * 标点挤压（"。」""，「""（「"这类连着的两个全角标点）：中间的空白各占半个字，合起来太宽，挤掉半个字。
 * 返回要挤的那个字的位置（连着的两个里的前一个）：前一个靠左（右边空着）、后一个是任何这两类标点，
 * 或者两个都靠右（第二个左边空着）。弯引号（“”‘’）不算：西文字体里它们是半角的，没有可挤的空白
 */
export function squeezeIndices(text: string): number[] {
  const out: number[] = [];
  for (let i = 0; i + 1 < text.length; i++) {
    const a = text[i]!;
    const b = text[i + 1]!;
    if ((CLOSING.has(a) && (CLOSING.has(b) || OPENING.has(b))) || (OPENING.has(a) && OPENING.has(b))) out.push(i);
  }
  return out;
}

/** 挤掉多少（字号的倍数） */
export const SQUEEZE_EM = 0.5;

/**
 * 不能出现在行首、而排版引擎（ICU 的默认规则）放过了的字：间隔号、波浪号，日文的长音和小假名。
 * 句号、逗号、后括号这些排版引擎已经不会放在行首
 */
const NO_START = new Set([...'·～〜ーぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ']);

/**
 * 行首禁则：在这些字前面放一个不可断的连接符（U+2060），排版引擎就不会在它前面折行，前一个字会跟着它到下一行。
 * 返回要放连接符的位置（这个字的位置）；一段的开头不用放
 */
export function noBreakBefore(text: string): number[] {
  const out: number[] = [];
  for (let i = 1; i < text.length; i++) if (NO_START.has(text[i]!) && text[i - 1] !== '\n') out.push(i);
  return out;
}
