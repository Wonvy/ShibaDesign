/**
 * 自己画的鼠标指针。系统给的那些（crosshair、text、grab……）够用的就用系统的，
 * 只有一眼看不出在干什么的才自己画——现在是取色（吸管）。
 *
 * 做法：一张 SVG 当光标（`cursor: url(…) x y, 退路`）。图形和工具栏上的图标一样（lucide 的 Pipette），
 * 画两遍：先白色粗描边衬一层，再深色描一遍，这样在浅色的画布和深色的图片上都看得见。
 * 热点（真正取色的那一点）在吸管的尖上。浏览器不认 SVG 光标时退回逗号后面的那个（十字）。
 */

/** lucide 的 Pipette，24 × 24 */
const PIPETTE = [
  'm2 22 1-1h3l9-9',
  'M3 21v-3l9-9',
  'm15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z',
];

/** 光标图片周围留出来的地方：白色衬底是 4.5 粗的描边，不留会被切掉 */
const PAD = 2;
const BOX = 24 + PAD * 2;

function strokes(color: string, width: number): string {
  return `<g stroke="${color}" stroke-width="${width}">${PIPETTE.map((d) => `<path d="${d}"/>`).join('')}</g>`;
}

const SVG =
  `<svg xmlns="http://www.w3.org/2000/svg" width="${BOX}" height="${BOX}" viewBox="0 0 ${BOX} ${BOX}">` +
  `<g transform="translate(${PAD} ${PAD})" fill="none" stroke-linecap="round" stroke-linejoin="round">` +
  `${strokes('#ffffff', 4.5)}${strokes('#1b1e23', 2)}` +
  `</g></svg>`;

/** 取色时的指针（CSS cursor）。吸管的尖是热点：lucide 里在 (2, 22)，加上留白是 (4, 24) */
export const EYEDROPPER_CURSOR = `url("data:image/svg+xml,${encodeURIComponent(SVG)}") ${PAD + 2} ${PAD + 22}, crosshair`;
