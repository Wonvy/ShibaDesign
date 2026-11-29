/**
 * 竖排的几条规矩。排版的做法见渲染器的 layout.ts：先按"一列是一行"横着排，再整体顺时针转 90 度，
 * 列就从右往左排开了；转过来以后西文、数字是横躺着的（竖排里本来就这样），汉字、假名、全角标点再一个个转回来立着。
 *
 * 排版的坐标（横着排时的 x 沿着列往下，y 是第几列往下数）和节点本地坐标的关系：本地 = (−y, x)。
 * 第一列在 x ∈ [−列宽, 0]，往后的列往左排，所以本地坐标的原点是文本框的右上角。
 */

/**
 * 竖排时立着的字（Unicode 的竖排方向 UAX #50 里的 U、Tu，简化过）：汉字、假名、谚文、注音、全角字符、
 * 中日文标点和符号、竖排专用的标点、带圈的数字、几何图形和杂项符号、表情。别的字（西文、数字、半角标点）横过来。
 * 标点（，。「」……）立着画的是字体按 vert 特性换过的竖排字形，位置和方向都是竖排的样子
 */
export function uprightInVertical(char: string): boolean {
  const cp = char.codePointAt(0);
  if (cp === undefined) return false;
  return (
    (cp >= 0x1100 && cp <= 0x11ff) || // 谚文字母
    (cp >= 0x2460 && cp <= 0x24ff) || // 带圈的数字、字母
    (cp >= 0x25a0 && cp <= 0x27bf) || // 几何图形、杂项符号、装饰符号
    (cp >= 0x2e80 && cp <= 0xa4cf) || // 部首、中日文标点、假名、注音、汉字、彝文
    (cp >= 0xac00 && cp <= 0xd7af) || // 谚文音节
    (cp >= 0xf900 && cp <= 0xfaff) || // 兼容汉字
    (cp >= 0xfe10 && cp <= 0xfe1f) || // 竖排标点
    (cp >= 0xfe30 && cp <= 0xfe6f) || // 兼容形式、小写变体
    (cp >= 0xff00 && cp <= 0xffef) || // 全角、半角字符
    (cp >= 0x1f000 && cp <= 0x1faff) || // 麻将、扑克、表情
    (cp >= 0x20000 && cp <= 0x3ffff) // 扩展区的汉字
  );
}

/**
 * 立着的字在竖排的一格里怎么摆：汉字字体的"表意字框"从基线往上 0.88 个字、往下 0.12 个字，
 * 框的中心在基线上方 0.38 个字。立着画时让这个中心落在列的中线上
 */
export const VERTICAL_EM_CENTER = 0.38;

/** 竖排时排版坐标 → 节点本地坐标（顺时针转 90 度） */
export function verticalToLocal(x: number, y: number): { x: number; y: number } {
  return { x: -y, y: x };
}

/** 竖排时节点本地坐标 → 排版坐标 */
export function localToVertical(x: number, y: number): { x: number; y: number } {
  return { x: y, y: -x };
}
