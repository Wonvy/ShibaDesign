/**
 * 彩色表情。排版、转轮廓用的是单色的 Noto Emoji（后备字体，见 fonts.ts 的 setFallbacks）：它的字形决定表情占多宽、
 * 墨迹在哪里。画的时候（画布、导出 PNG、PDF、SVG）把这些字形换成彩色的位图，位图由外面提供
 * （网页里用浏览器自带的彩色表情字体画，见 apps/web/src/fonts.ts）。没提供时照旧画单色的字形。
 *
 * 只换"默认按表情显示"的字：带 Emoji_Presentation 属性的（😀）、后面跟着变体选择符 U+FE0F 的（☀️）、
 * 国旗（两个区域指示符）。★、☀ 这类默认按文字显示的符号还是跟着文字颜色走的单色字形。
 */

/** 彩色表情从哪来 */
export interface ColorEmojiSource {
  /**
   * 一个表情（一个字形代表的文字，可能是几个码位连成的序列）画成正方形的 PNG：表情的墨迹居中、
   * 较长的一边正好占满正方形。画不出来时返回 null（照旧画单色的字形）。同一个表情会反复问，调用方会缓存
   */
  png(cluster: string): Uint8Array | null;
}

const EMOJI = /\p{Emoji_Presentation}|\p{Extended_Pictographic}️|\p{Regional_Indicator}/u;

/** 这个字（一个字形代表的文字）要不要画成彩色表情 */
export function isColorEmoji(cluster: string): boolean {
  return cluster.length > 0 && EMOJI.test(cluster);
}

/**
 * 彩色表情画在哪：以字形原点为原点、基线向右为 x 轴的坐标里的正方形。中心对上单色字形墨迹的中心，
 * 边长取墨迹较长的一边，彩色的和单色的一样大、在同一个位置。单色字形没有墨迹（字体里没有这个字）时
 * 按字宽居中、边长一个字号，中心在基线上方 0.35 个字号（大致是表情字体的墨迹中心）
 * @param bounds 单色字形的墨迹框 [左, 上, 右, 下]
 */
export function emojiSquare(
  bounds: ArrayLike<number> | null,
  advance: number,
  size: number,
): { x: number; y: number; side: number } {
  const [l, t, r, b] = bounds ? [bounds[0]!, bounds[1]!, bounds[2]!, bounds[3]!] : [0, 0, 0, 0];
  if (!(r > l && b > t)) return { x: advance / 2 - size / 2, y: -0.35 * size - size / 2, side: size };
  const side = Math.max(r - l, b - t);
  return { x: (l + r) / 2 - side / 2, y: (t + b) / 2 - side / 2, side };
}

/** 摆好的一个彩色表情：字形原点、转角（和那个字一样），以及在字形坐标里的正方形 */
export interface EmojiPlace {
  cluster: string;
  x: number;
  y: number;
  angle: number;
  square: { x: number; y: number; side: number };
}

/** 一个区域指示符（国旗由两个组成） */
export function isRegionalIndicator(char: string | undefined): boolean {
  return !!char && /^\p{Regional_Indicator}$/u.test(char);
}

/**
 * 国旗：单色字体里没有连好的国旗，两个区域指示符各是一个字形（画出来是两个带框的字母）。
 * 合成一个表情：中心取两个字形的正方形中心的正中，边长取大的那个，转角跟第一个字
 */
export function mergeFlag(
  first: Omit<EmojiPlace, 'cluster'>,
  second: Omit<EmojiPlace, 'cluster'>,
): Omit<EmojiPlace, 'cluster'> {
  const center = (place: Omit<EmojiPlace, 'cluster'>): { x: number; y: number } => {
    const cx = place.square.x + place.square.side / 2;
    const cy = place.square.y + place.square.side / 2;
    const cos = Math.cos(place.angle);
    const sin = Math.sin(place.angle);
    return { x: place.x + cos * cx - sin * cy, y: place.y + sin * cx + cos * cy };
  };
  const a = center(first);
  const b = center(second);
  const side = Math.max(first.square.side, second.square.side);
  return {
    x: (a.x + b.x) / 2,
    y: (a.y + b.y) / 2,
    angle: first.angle,
    square: { x: -side / 2, y: -side / 2, side },
  };
}
