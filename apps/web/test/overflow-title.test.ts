import { describe, expect, it } from 'vitest';
import { syncOverflowTitle, type OverflowTarget } from '../src/ui/overflow-title';

const target = (scrollWidth: number, clientWidth: number, text: string, title = ''): OverflowTarget => ({
  scrollWidth,
  clientWidth,
  textContent: text,
  title,
  dataset: {},
});

describe('字被截短时的悬停提示', () => {
  it('截短了就加上完整的字，不截短了去掉自己加的', () => {
    const button = target(80, 52, ' Auto width ');
    syncOverflowTitle(button);
    expect(button.title).toBe('Auto width');
    button.clientWidth = 90;
    syncOverflowTitle(button);
    expect(button.title).toBe('');
    expect(button.dataset.overflowTitle).toBeUndefined();
  });

  it('不动控件本来就有的提示；差一个像素不算截短；没有字时不加', () => {
    const own = target(80, 52, 'Auto width', 'Fit the text');
    syncOverflowTitle(own);
    expect(own.title).toBe('Fit the text');
    const rounding = target(53, 52, 'Hug');
    syncOverflowTitle(rounding);
    expect(rounding.title).toBe('');
    const icon = target(30, 20, '');
    syncOverflowTitle(icon);
    expect(icon.title).toBe('');
  });
});
