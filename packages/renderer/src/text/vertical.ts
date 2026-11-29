import { VERTICAL_EM_CENTER } from '@shiba/core';

/**
 * 竖排时每个字画在哪里、转多少度。排版是"一列是一行"横着排的（见 core 的 vertical.ts），
 * 排版坐标 (x, y) 到本地坐标是 (−y, x)：整体顺时针转 90 度。
 *
 * - 横躺着的字（西文、数字）跟着整体转 90 度，但不按横排的基线摆，而是让字的中线（上下沿的正中）落在列的中线上，
 *   和 CSS 竖排里西文的摆法一样，混在汉字里才居中；
 * - 立着的字（汉字、假名、全角标点）转回来，表意字框的中心落在列的中线、这个字那一格的正中。
 * 画布、导出 PDF 和 SVG、转轮廓用的都是这里算出来的位置，所以几处画出来一样。
 */

/** 一个字的画法：原点（节点本地坐标）和转角（弧度，顺时针为正），字形绕原点转 */
export interface GlyphPlace {
  x: number;
  y: number;
  angle: number;
}

/**
 * @param x 字在排版坐标里的起点（沿着列）
 * @param advance 字宽（沿着列）
 * @param size 字号
 * @param upright 立着画（见 core 的 uprightInVertical）
 * @param center 这一列的中线在排版坐标里的 y
 * @param central 横躺着画时字的中线在基线上方多少（字体的上下沿取平均，正数）
 * @param shift 上标、下标抬高（负数）或降低的量，排版坐标
 */
export function placeVertical(
  x: number,
  advance: number,
  size: number,
  upright: boolean,
  center: number,
  central: number,
  shift = 0,
): GlyphPlace {
  if (upright) {
    // 这一格的中心在排版坐标里是 (x + advance / 2, center)，本地坐标是 (−center, x + advance / 2)；
    // 字不转，原点在中心往左半个字宽、往下（表意字框中心到基线的距离）
    return {
      x: -(center + shift) - advance / 2,
      y: x + advance / 2 + VERTICAL_EM_CENTER * size,
      angle: 0,
    };
  }
  // 横躺着：基线放在中线往下 central 处，再整体转 90 度
  return { x: -(center + central + shift), y: x, angle: Math.PI / 2 };
}

/**
 * 竖排时一条下划线或删除线（排版坐标里从 x0 到 x1、中心在 y 的横线）在本地坐标里的矩形：竖着的一条
 * @param y 线的中心（排版坐标，已经按横躺着的字的摆法挪过）
 */
export function verticalLineRect(
  x0: number,
  x1: number,
  y: number,
  thickness: number,
): { x: number; y: number; w: number; h: number } {
  return { x: -y - thickness / 2, y: Math.min(x0, x1), w: thickness, h: Math.abs(x1 - x0) };
}

/**
 * 设了纵中横（字符样式的 tcy）的一段字按多大的字号排：两个字以内照原样（和自动的两位数一样），三个字以上按字数缩小，
 * 整组不超过一个字宽（按一个字 0.65 个字宽估，数字和大多数西文字母都不比这宽）
 */
export function tateChuYokoScale(count: number): number {
  return count <= 2 ? 1 : Math.min(1, 1 / (0.65 * count));
}

/**
 * 纵中横：竖排时前后都不是数字的两位数（"12 月"里的 12）横着排成一个字的样子：两个数字立着、并排，
 * 整组的中心落在列的中线上、这两个字占的那一段的正中（沿着列占的地方不变，后面的字照旧往下排）。
 * 自动的只认两位（三位并排太宽，会伸到列外面；要的话按字设纵中横，见 tateChuYokoScale）。返回每个字所在的组（组里第一个字的下标和个数）；不是纵中横的字不在里面
 */
export function tateChuYokoGroups(chars: readonly string[]): Map<number, { start: number; count: number }> {
  const out = new Map<number, { start: number; count: number }>();
  const digit = (c: string | undefined): boolean => c !== undefined && /^[0-9]$/.test(c);
  for (let i = 0; i < chars.length; i++) {
    if (!digit(chars[i]) || digit(chars[i - 1])) continue;
    let end = i;
    while (digit(chars[end + 1])) end += 1;
    const count = end - i + 1;
    if (count === 2) for (let k = i; k <= end; k++) out.set(k, { start: i, count });
    i = end;
  }
  return out;
}

/**
 * 纵中横一组字的画法：立着、从左到右并排，整组的中心在列的中线上、在这一组沿列那一段的正中
 * @param x0 组里第一个字在排版坐标里的起点（沿着列）
 * @param advances 组里每个字的字宽
 */
export function placeTateChuYoko(
  x0: number,
  advances: readonly number[],
  size: number,
  center: number,
  shift = 0,
): GlyphPlace[] {
  const total = advances.reduce((sum, a) => sum + a, 0);
  const along = x0 + total / 2;
  let left = -(center + shift) - total / 2;
  return advances.map((advance) => {
    const place = { x: left, y: along + VERTICAL_EM_CENTER * size, angle: 0 };
    left += advance;
    return place;
  });
}
