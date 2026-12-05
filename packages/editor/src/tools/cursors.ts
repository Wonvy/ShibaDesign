/**
 * 自己画的鼠标指针。系统给的那些（crosshair、text、grab……）够用的就用系统的，
 * 只有一眼看不出在干什么的才自己画：取色（吸管）、钢笔、铅笔。
 *
 * 做法：一张 SVG 当光标（`cursor: url(…) x y, 退路`）。图形和工具栏上的图标一样（lucide 的 Pipette、
 * PenTool、Pencil），画两遍：先白色粗描边衬一层，再深色描一遍，这样在浅色的画布和深色的图片上都看得见。
 * 热点（真正落笔、取色的那一点）在笔尖、吸管尖上。浏览器不认 SVG 光标时退回逗号后面的那个（十字）。
 *
 * **精确模式**：Caps Lock 打开时，这些图形光标一律换成十字（和 Photoshop、Illustrator 一样：
 * 图形光标好认，但挡住了笔尖底下的东西，要对准时换成十字）。见 PRECISE_CURSOR 和 preciseCursor。
 */

/** 精确模式和认不了 SVG 光标时用的指针 */
export const PRECISE_CURSOR = 'crosshair';

/** 光标图片周围留出来的地方：白色衬底是 4.5 粗的描边，不留会被切掉 */
const PAD = 2;
const BOX = 24 + PAD * 2;

function strokes(paths: readonly string[], color: string, width: number): string {
  return `<g stroke="${color}" stroke-width="${width}">${paths.map((d) => `<path d="${d}"/>`).join('')}</g>`;
}

/**
 * 一组 24 × 24 的路径画成光标。hotspot 是热点在这 24 × 24 里的位置。
 * 有填充的地方（钢笔的那个小圆）另外给 fills
 */
function imageCursor(
  paths: readonly string[],
  hotspot: readonly [number, number],
  fills: readonly string[] = [],
): string {
  const filled = fills.map((d) => `<path d="${d}" fill="#1b1e23" stroke="none"/>`).join('');
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${BOX}" height="${BOX}" viewBox="0 0 ${BOX} ${BOX}">` +
    `<g transform="translate(${PAD} ${PAD})" fill="none" stroke-linecap="round" stroke-linejoin="round">` +
    `${strokes(paths, '#ffffff', 4.5)}${strokes(paths, '#1b1e23', 2)}${filled}` +
    `</g></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${PAD + hotspot[0]} ${PAD + hotspot[1]}, ${PRECISE_CURSOR}`;
}

/** lucide 的 Pipette，热点在吸管的尖上 */
export const EYEDROPPER_CURSOR = imageCursor(
  [
    'm2 22 1-1h3l9-9',
    'M3 21v-3l9-9',
    'm15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z',
  ],
  [2, 22],
);

/** lucide 的 PenTool，热点在笔尖（左上角那个尖）上 */
export const PEN_CURSOR = imageCursor(
  [
    'M15.7 21.3a1 1 0 0 1-1.4 0l-1.6-1.6a1 1 0 0 1 0-1.4l5.6-5.6a1 1 0 0 1 1.4 0l1.6 1.6a1 1 0 0 1 0 1.4z',
    'm18 13-1.4-6.9a1 1 0 0 0-.7-.8L3.2 2a1 1 0 0 0-1.2 1.2l3.3 12.6a1 1 0 0 0 .8.8L13 18',
    'm2.3 2.3 7.3 7.3',
  ],
  [2, 2],
  ['M13 11a2 2 0 1 1-4 0 2 2 0 0 1 4 0z'],
);

/** lucide 的 Pencil，热点在笔尖（左下角）上 */
export const PENCIL_CURSOR = imageCursor(
  ['M21.2 6.8a1 1 0 0 0-4-4L3.8 16.2a2 2 0 0 0-.5.8l-1.3 4.4a.5.5 0 0 0 .6.6l4.4-1.3a2 2 0 0 0 .8-.5z', 'm15 5 4 4'],
  [2, 22],
);

/**
 * 按 Caps Lock 的状态挑指针：打开时图形光标换成十字（精确模式），系统自带的那些（text、grab……）不动。
 * 怎么知道 Caps Lock 开着：键盘、鼠标事件上的 `getModifierState('CapsLock')`，见 input.ts
 */
export function preciseCursor(cursor: string, capsLock: boolean): string {
  return capsLock && cursor.startsWith('url(') ? PRECISE_CURSOR : cursor;
}
