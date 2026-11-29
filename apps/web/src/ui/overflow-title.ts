/**
 * 字放不下、被省略号截短时，鼠标停上去显示完整的字（比如属性面板很窄时分段按钮里的"Auto wi…"）。
 *
 * 不用每个控件自己加：整个页面听一次 mouseover，指到的元素（和它往上的几层）里字被截掉了、又没有自己的悬停提示，
 * 就把它的文字放进 title；不再截短时（面板拉宽了）把自己加的去掉。自己加的用 data-overflow-title 标出来，
 * 不会去动控件本来就有的提示。
 */

/** 判断用到的几样东西，单独拿出来方便测试 */
export interface OverflowTarget {
  scrollWidth: number;
  clientWidth: number;
  title: string;
  textContent: string | null;
  dataset: DOMStringMap;
}

const MARK = 'overflowTitle';

/** 根据现在截没截短，给元素加上、更新或去掉自己加的悬停提示 */
export function syncOverflowTitle(element: OverflowTarget): void {
  const ours = element.dataset[MARK] !== undefined;
  // 有别人给的提示时不管
  if (element.title && !ours) return;
  const text = (element.textContent ?? '').trim();
  // 差一个像素以内是取整的误差，不算截短
  const clipped = element.scrollWidth > element.clientWidth + 1 && text.length > 0;
  if (clipped) {
    element.title = text;
    element.dataset[MARK] = '';
  } else if (ours) {
    element.title = '';
    delete element.dataset[MARK];
  }
}

/** 往上找几层：指到的常常是按钮里面的图标或文字的 span */
const DEPTH = 3;

export function installOverflowTitles(root: Document = document): void {
  root.addEventListener(
    'mouseover',
    (event) => {
      let element = event.target instanceof HTMLElement ? event.target : null;
      for (let i = 0; element && i < DEPTH; i++, element = element.parentElement) {
        if (element.scrollWidth > element.clientWidth + 1 || element.dataset[MARK] !== undefined) {
          syncOverflowTitle(element);
          return;
        }
      }
    },
    { passive: true },
  );
}
