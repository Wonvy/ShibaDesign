/**
 * 自己画的鼠标指针。系统给的那些（text、grab、move……）够用的就用系统的，
 * 钢笔家族、锚点工具、铅笔、吸管以及 Caps Lock 精确十字准星都按 Adobe Illustrator 的样式自己画。
 *
 * 做法：28 × 28 的 SVG 当光标（`cursor: url(…) x y, crosshair`）。所有图形都带精致白色外衬和纯黑主线，
 * 浅色画板和深色背景上都锐利清楚；钢笔主体在各种状态（新建 `*`、绘制中、闭合 `○`、尾点转换 `^`、
 * 端点续画 `/`、加锚点 `+`、删锚点 `-`）下大小恒定不变，只切换右下角角标。
 *
 * **精确模式（Caps Lock）**：打开时图形光标切换为 Illustrator 风格的中空十字准星（中心 1px 靶心 +
 * 四向刀锋细准星，不遮挡锚点），且钢笔各状态在精确模式下仍保留右下角角标；系统自带指针不受影响。
 */

/** 光标画布边长，CSS 像素 */
const BOX = 28;
/** 吸管、铅笔用的 24 × 24 lucide 图标四周留白 */
const PAD = 2;

function strokeGroup(
  paths: readonly string[],
  color: string,
  width: number,
  cap: 'round' | 'butt' | 'square' = 'butt',
  join: 'round' | 'miter' = 'miter',
): string {
  return `<g stroke="${color}" stroke-width="${width}" stroke-linejoin="${join}" stroke-miterlimit="4" stroke-linecap="${cap}">${paths.map((d) => `<path d="${d}"/>`).join('')}</g>`;
}

function toCursorUrl(inner: string, hotspot: readonly [number, number]): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${BOX}" height="${BOX}" viewBox="0 0 ${BOX} ${BOX}" fill="none">${inner}</svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${hotspot[0]} ${hotspot[1]}, crosshair`;
}

/** 24 × 24 lucide 线条图标画成光标（吸管、铅笔用） */
function lucideCursor(paths: readonly string[], hotspot: readonly [number, number]): string {
  const inner =
    `<g transform="translate(${PAD} ${PAD})">` +
    `${strokeGroup(paths, '#ffffff', 4.5, 'round', 'round')}${strokeGroup(paths, '#1b1e23', 2, 'round', 'round')}` +
    `</g>`;
  return toCursorUrl(inner, [PAD + hotspot[0], PAD + hotspot[1]]);
}

/**
 * Adobe Illustrator 原版钢笔主体（热点在左上锐利笔尖 (3, 3)）：
 * 锐利对称的白填黑边钢笔尖 + 内部斜中缝与气孔圆点 + 紧凑的实心黑色笔环底座。
 * 主体只占左上 3..16.5，与右下 19..25.5 的角标区留足空隙，暗色背景下白边也不粘连，切状态时笔身不跳动
 */
const AI_PEN_BODY =
  // 白色外衬底（笔尖 + 笔环）
  `<path d="M3 3L12.5 5.8L14.3 11.5L11.5 14.3L5.8 12.5Z" fill="#ffffff" stroke="#ffffff" stroke-width="2.4" stroke-linejoin="miter" stroke-miterlimit="4"/>` +
  `<path d="M14.3 11.5L16.7 13.9L13.9 16.7L11.5 14.3Z" fill="#ffffff" stroke="#ffffff" stroke-width="2.2" stroke-linejoin="miter" stroke-miterlimit="4"/>` +
  // 金属笔尖（纯白填充 + 锐利黑边）
  `<path d="M3 3L12.5 5.8L14.3 11.5L11.5 14.3L5.8 12.5Z" fill="#ffffff" stroke="#111111" stroke-width="1.25" stroke-linejoin="miter" stroke-miterlimit="4"/>` +
  // 笔尖中缝 + 气孔圆点
  `<path d="M3.2 3.2L8.8 8.8" stroke="#111111" stroke-width="1.1"/>` +
  `<circle cx="9.4" cy="9.4" r="1.35" fill="#111111"/>` +
  // 实心黑色笔环底座
  `<path d="M14.3 11.5L16.7 13.9L13.9 16.7L11.5 14.3Z" fill="#111111" stroke="#111111" stroke-width="0.5" stroke-linejoin="miter"/>`;

/** 钢笔各状态的右下角角标（统一位于 (19..25.5, 19..25.5)，不与笔身或精确十字重叠） */
type PenBadge = 'start' | 'add' | 'remove' | 'close' | 'convert' | 'continue';

const BADGE_PATHS: Record<PenBadge, readonly string[]> = {
  // 开始新路径：Illustrator 标志性六芒星号 *
  start: ['M22.2 18.8V25.6', 'M19.3 20.5L25.1 23.9', 'M25.1 20.5L19.3 23.9'],
  // 在线段上加锚点：+
  add: ['M22.2 19V25.4', 'M19 22.2H25.4'],
  // 删除锚点：-
  remove: ['M19 22.2H25.4'],
  // 闭合路径：空心圆圈 ○
  close: ['M25 22.2A2.8 2.8 0 1 1 19.4 22.2A2.8 2.8 0 1 1 25 22.2Z'],
  // 当前尾点转换/收回出控制柄：Illustrator 折角 ^
  convert: ['M19.5 25L22.2 19.4L24.9 25'],
  // 开放路径端点继续绘制：斜杠 /
  continue: ['M19.6 25.2L24.8 19.2'],
};

function renderBadge(badge: PenBadge): string {
  const paths = BADGE_PATHS[badge];
  const outer = badge === 'start' ? 2.1 : 2.3;
  const inner = badge === 'start' ? 1.05 : 1.25;
  const outerCap = badge === 'close' ? 'round' : 'square';
  const innerCap = badge === 'close' ? 'round' : 'butt';
  return `${strokeGroup(paths, '#ffffff', outer, outerCap, 'miter')}${strokeGroup(paths, '#111111', inner, innerCap, 'miter')}`;
}

/**
 * Adobe Illustrator 风格中空精确十字准星（热点在正中心 (14, 14)）：
 * 四条刀锋细短线向中心指向，中心留透明空隙和 1px 精准靶心，在明暗背景上都锐利不遮挡锚点
 */
const PRECISE_CROSSHAIR_PATHS = ['M14 4V10.5', 'M14 17.5V24', 'M4 14H10.5', 'M17.5 14H24'] as const;

function preciseCrosshairCursor(badge?: PenBadge): string {
  const cross =
    `${strokeGroup(PRECISE_CROSSHAIR_PATHS, '#ffffff', 2.4, 'square', 'miter')}` +
    `${strokeGroup(PRECISE_CROSSHAIR_PATHS, '#111111', 1.1, 'butt', 'miter')}` +
    `<rect x="13" y="13" width="2" height="2" fill="#ffffff"/>` +
    `<rect x="13.4" y="13.4" width="1.2" height="1.2" fill="#111111"/>`;
  return toCursorUrl(badge ? `${cross}${renderBadge(badge)}` : cross, [14, 14]);
}

function penWithBadge(badge?: PenBadge): string {
  return toCursorUrl(badge ? `${AI_PEN_BODY}${renderBadge(badge)}` : AI_PEN_BODY, [3, 3]);
}

/** 精确模式（Caps Lock 开启）时的 Illustrator 中空十字准星 */
export const PRECISE_CURSOR = preciseCrosshairCursor();

/** lucide 的 Pipette，热点在吸管的尖上 */
export const EYEDROPPER_CURSOR = lucideCursor(
  [
    'm2 22 1-1h3l9-9',
    'M3 21v-3l9-9',
    'm15 6 3.4-3.4a2.1 2.1 0 1 1 3 3L18 9l.4.4a2.1 2.1 0 1 1-3 3l-3.8-3.8a2.1 2.1 0 1 1 3-3l.4.4Z',
  ],
  [2, 22],
);

/** 钢笔：绘制中移到空白处准备落下一个锚点（纯钢笔，无角标），热点在笔尖 */
export const PEN_CURSOR = penWithBadge();

/** 钢笔 + 星号 *：尚未开始画路径、准备新建一条路径（Illustrator 默认态），热点在笔尖 */
export const PEN_START_CURSOR = penWithBadge('start');

/** 钢笔 + 加号 +：停在选中路径的线段上准备加锚点 */
export const PEN_ADD_CURSOR = penWithBadge('add');

/** 钢笔 + 减号 -：停在选中路径的非端点锚点上准备删锚点 */
export const PEN_REMOVE_CURSOR = penWithBadge('remove');

/** 钢笔 + 圆圈 ○：停在当前路径起点上准备闭合 */
export const PEN_CLOSE_CURSOR = penWithBadge('close');

/** 钢笔 + 折角 ^：停在当前路径最后一个锚点上准备收回或重拉出控制柄 */
export const PEN_CONVERT_CURSOR = penWithBadge('convert');

/** 钢笔 + 斜杠 /：停在已有开放路径端点上准备接着画 */
export const PEN_CONTINUE_CURSOR = penWithBadge('continue');

/** 锚点工具（Shift+C）及钢笔按住 Alt 时的 Illustrator 倾斜尖角折角光标 ^，热点在左上尖端 (4, 4) */
export const ANCHOR_POINT_CURSOR = toCursorUrl(
  `<path d="M9 18L4 4L18 9" stroke="#ffffff" stroke-width="2.8" stroke-linejoin="miter" stroke-miterlimit="4" stroke-linecap="square"/>` +
    `<path d="M9 18L4 4L18 9" stroke="#111111" stroke-width="1.35" stroke-linejoin="miter" stroke-miterlimit="4" stroke-linecap="butt"/>`,
  [4, 4],
);

/** 路径段重塑光标（Illustrator 样式：左上尖角折角 + 右下带两小空心方锚点的弧线），热点在 (4, 4) */
export const PATH_RESHAPE_CURSOR = toCursorUrl(
  `<path d="M7.5 13.5L4 4L13.5 7.5" stroke="#ffffff" stroke-width="2.6" stroke-linejoin="miter" stroke-miterlimit="4" stroke-linecap="square"/>` +
    `<path d="M7.5 13.5L4 4L13.5 7.5" stroke="#111111" stroke-width="1.3" stroke-linejoin="miter" stroke-miterlimit="4" stroke-linecap="butt"/>` +
    `<path d="M14.5 23.5Q19.8 16.5 25 23.5" stroke="#ffffff" stroke-width="2.5" stroke-linecap="square"/>` +
    `<path d="M14.5 23.5Q19.8 16.5 25 23.5" stroke="#111111" stroke-width="1.2" stroke-linecap="butt"/>` +
    `<rect x="13" y="22" width="3" height="3" fill="#ffffff" stroke="#ffffff" stroke-width="1.2"/>` +
    `<rect x="23.5" y="22" width="3" height="3" fill="#ffffff" stroke="#ffffff" stroke-width="1.2"/>` +
    `<rect x="13.4" y="22.4" width="2.2" height="2.2" fill="#ffffff" stroke="#111111" stroke-width="1"/>` +
    `<rect x="23.9" y="22.4" width="2.2" height="2.2" fill="#ffffff" stroke="#111111" stroke-width="1"/>`,
  [4, 4],
);

/** lucide 的 Pencil，热点在笔尖（左下角）上 */
export const PENCIL_CURSOR = lucideCursor(
  ['M21.2 6.8a1 1 0 0 0-4-4L3.8 16.2a2 2 0 0 0-.5.8l-1.3 4.4a.5.5 0 0 0 .6.6l4.4-1.3a2 2 0 0 0 .8-.5z', 'm15 5 4 4'],
  [2, 22],
);

/** 钢笔各状态光标在精确模式（Caps Lock 开启）下保留对应右下角角标的精准十字准星 */
const PRECISE_BY_CURSOR = new Map<string, string>([
  [PEN_START_CURSOR, preciseCrosshairCursor('start')],
  [PEN_ADD_CURSOR, preciseCrosshairCursor('add')],
  [PEN_REMOVE_CURSOR, preciseCrosshairCursor('remove')],
  [PEN_CLOSE_CURSOR, preciseCrosshairCursor('close')],
  [PEN_CONVERT_CURSOR, preciseCrosshairCursor('convert')],
  [PEN_CONTINUE_CURSOR, preciseCrosshairCursor('continue')],
]);

const ROTATE_CURSORS = new Map<number, string>();
const ROTATE_CURSOR_SET = new Set<string>();

/**
 * 旋转光标（Figma / Illustrator 风格的双头弯箭头，带白色描边外衬与黑色主体，热点在中心 (14, 14)）。
 * `outwardRad` 是从选区中心指向当前角点或旋转手柄的屏幕方向弧度，按 15° 量化缓存。
 */
export function rotateCursor(outwardRad: number): string {
  const raw = Math.round(((outwardRad * 180) / Math.PI + 90) / 15) * 15;
  const deg = ((raw % 360) + 360) % 360;
  const cached = ROTATE_CURSORS.get(deg);
  if (cached) return cached;
  // 默认 0° 对应顶部（outward = -90°）：弧线向上微凸，两端箭头分别指向左下方与右下方
  const arc = 'M 7.5 16.5 A 7.8 7.8 0 0 1 20.5 16.5';
  const leftHead = 'M 5.4 13.4 L 7.4 16.8 L 10.9 15.6';
  const rightHead = 'M 22.6 13.4 L 20.6 16.8 L 17.1 15.6';
  const paths = [arc, leftHead, rightHead];
  const inner = `<g transform="rotate(${deg} 14 14)">${strokeGroup(paths, '#ffffff', 3.4, 'round', 'round')}${strokeGroup(paths, '#111111', 1.6, 'round', 'round')}</g>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${BOX}" height="${BOX}" viewBox="0 0 ${BOX} ${BOX}" fill="none">${inner}</svg>`;
  const value = `url("data:image/svg+xml,${encodeURIComponent(svg)}") 14 14, grab`;
  ROTATE_CURSORS.set(deg, value);
  ROTATE_CURSOR_SET.add(value);
  return value;
}

/**
 * 按 Caps Lock 的状态挑指针：打开时图形光标换成精确中空十字准星（钢笔各状态保留对应右下角角标），
 * 系统自带的那些（text、grab、default……）以及旋转光标不动。
 * 怎么知道 Caps Lock 开着：键盘、鼠标事件上的 `getModifierState('CapsLock')`，见 input.ts
 */
export function preciseCursor(cursor: string, capsLock: boolean): string {
  if (!capsLock || !cursor.startsWith('url(') || ROTATE_CURSOR_SET.has(cursor)) return cursor;
  return PRECISE_BY_CURSOR.get(cursor) ?? PRECISE_CURSOR;
}
