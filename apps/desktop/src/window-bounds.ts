/**
 * 记住窗口的位置和大小，下次打开时放回原处。
 * 存的内容按不可信输入处理，屏幕也可能变了（拔掉了外接显示器）：放不回去时用默认的大小、让系统决定位置。
 *
 * 这个文件不依赖 Electron，在 Node 里单测。
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowState extends Rect {
  maximized: boolean;
}

export const DEFAULT_SIZE = { width: 1440, height: 900 };
export const MIN_SIZE = { width: 960, height: 600 };
/** 窗口至少要有这么大一块露在某个屏幕里，标题栏才抓得到 */
const MIN_VISIBLE = 120;

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 存下来的内容读成窗口状态；读不懂时是 null */
export function parseWindowState(data: unknown): WindowState | null {
  if (!data || typeof data !== 'object') return null;
  const { x, y, width, height, maximized } = data as Record<string, unknown>;
  if (!isNumber(x) || !isNumber(y) || !isNumber(width) || !isNumber(height)) return null;
  if (width < MIN_SIZE.width || height < MIN_SIZE.height || width > 20000 || height > 20000) return null;
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    maximized: maximized === true,
  };
}

function overlap(a: Rect, b: Rect): { width: number; height: number } {
  return {
    width: Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x),
    height: Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y),
  };
}

/**
 * 这次打开窗口用的位置和大小。displays 是现在各个屏幕能放窗口的范围。
 * 上次的位置还露在某个屏幕里时照旧（比屏幕大的缩到屏幕那么大）；不然只给大小，位置让系统定
 */
export function restoreWindow(
  saved: WindowState | null,
  displays: readonly Rect[],
): { bounds: Partial<Rect> & { width: number; height: number }; maximized: boolean } {
  if (!saved) return { bounds: { ...DEFAULT_SIZE }, maximized: false };
  const home = displays.find((display) => {
    const visible = overlap(saved, display);
    return visible.width >= MIN_VISIBLE && visible.height >= MIN_VISIBLE;
  });
  if (!home) {
    return { bounds: { width: saved.width, height: saved.height }, maximized: saved.maximized };
  }
  const width = Math.min(saved.width, home.width);
  const height = Math.min(saved.height, home.height);
  return {
    bounds: {
      // 标题栏不能跑到屏幕上边外面去
      x: Math.max(home.x - width + MIN_VISIBLE, Math.min(saved.x, home.x + home.width - MIN_VISIBLE)),
      y: Math.max(home.y, Math.min(saved.y, home.y + home.height - MIN_VISIBLE)),
      width,
      height,
    },
    maximized: saved.maximized,
  };
}
