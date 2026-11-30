/**
 * 多窗口（#214）的几条规则，不依赖 Electron，在 Node 里单测。
 *
 * 每个窗口有一个编号：界面按它分开存草稿（1 是第一个窗口，用以前那一份草稿；2、3… 各用各的，见
 * apps/web/src/storage/draft.ts 的 draftSlot），网址上带着 ?window=编号。退出时开着哪几个窗口记在 windows.json，
 * 下次打开时照样开、各自接着做；平时关掉一个窗口（还有别的开着）时它的草稿扔掉，编号空出来给下一个新窗口用。
 */

export const MAX_WINDOWS = 20;

/** 新窗口的编号：没在用的最小的正整数 */
export function nextWindowId(open: Iterable<number>): number {
  const used = new Set(open);
  let id = 1;
  while (used.has(id)) id++;
  return id;
}

/** windows.json（上次退出时开着的窗口），按不可信输入读：读不懂的当作只有第一个窗口 */
export function parseWindowList(data: unknown): number[] {
  if (!Array.isArray(data)) return [1];
  const out: number[] = [];
  for (const item of data) {
    if (Number.isInteger(item) && item >= 1 && item <= 999 && !out.includes(item as number)) out.push(item as number);
    if (out.length >= MAX_WINDOWS) break;
  }
  return out.length > 0 ? out.sort((a, b) => a - b) : [1];
}

/** 窗口加载的网址：第一个窗口和以前一样，别的带上 ?window=编号 */
export function windowUrl(base: string, id: number): string {
  if (id === 1) return base;
  const url = new URL(base);
  url.searchParams.set('window', String(id));
  return url.toString();
}

/**
 * 系统交来的文件（双击、拖到图标上）在哪个窗口打开：当前的窗口没有没保存的修改就在它里面打开（和以前一个窗口时一样），
 * 有的话开一个新窗口，不打断正在改的那份
 */
export function openTarget(focused: { dirty: boolean } | null): 'focused' | 'new' {
  return focused && !focused.dirty ? 'focused' : 'new';
}

/** 新窗口比当前的往右下错开一点，免得正好盖住 */
export function cascade(
  bounds: { x: number; y: number; width: number; height: number },
  area: { x: number; y: number; width: number; height: number },
  step = 28,
): { x: number; y: number; width: number; height: number } {
  let x = bounds.x + step;
  let y = bounds.y + step;
  if (x + bounds.width > area.x + area.width) x = area.x;
  if (y + bounds.height > area.y + area.height) y = area.y;
  return { x, y, width: bounds.width, height: bounds.height };
}
