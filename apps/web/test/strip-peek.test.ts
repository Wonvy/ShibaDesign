import { describe, expect, it } from 'vitest';
import {
  NO_PEEK,
  clickPanel,
  hoverPanel,
  initialPeek,
  keepPanel,
  leavePanels,
  pointerOutside,
  shownPanel,
  type PeekState,
} from '../src/dock/strip-peek';

const TABS = ['properties', 'text', 'icons'];

describe('图标条上弹出的面板', () => {
  it('鼠标停一下：显示它，挪开就收；没钉住什么都不留', () => {
    const hover = hoverPanel(NO_PEEK, 'text');
    expect(hover).toEqual({ pinned: null, peek: 'text' });
    expect(shownPanel(hover, TABS)).toBe('text');
    expect(leavePanels(hover)).toEqual(NO_PEEK);
  });

  it('点一下固定住：挪开、在外面点都不收，再点一下才收', () => {
    const pinned = clickPanel(NO_PEEK, 'properties');
    expect(pinned).toEqual({ pinned: 'properties', peek: null });
    expect(shownPanel(pinned, TABS)).toBe('properties');
    // 鼠标挪开、在画布上点别处：还在
    expect(leavePanels(pinned)).toBe(pinned);
    expect(pointerOutside(pinned)).toBe(pinned);
    // 再点一下同一个图标：收起来
    expect(clickPanel(pinned, 'properties')).toEqual(NO_PEEK);
    // 点别的图标：换成它，还是固定着
    expect(clickPanel(pinned, 'icons')).toEqual({ pinned: 'icons', peek: null });
  });

  it('固定着的时候停到别的图标上临时换，挪开回到固定的那个', () => {
    const pinned = clickPanel(NO_PEEK, 'properties');
    const peeking = hoverPanel(pinned, 'icons');
    expect(peeking).toEqual({ pinned: 'properties', peek: 'icons' });
    expect(shownPanel(peeking, TABS)).toBe('icons');
    // 挪开、在外面点：回到固定的那个，不是收起来
    expect(leavePanels(peeking)).toEqual({ pinned: 'properties', peek: null });
    expect(pointerOutside(peeking)).toEqual({ pinned: 'properties', peek: null });
    // 停回固定的那个图标上：临时看的收回去
    expect(hoverPanel(peeking, 'properties')).toEqual({ pinned: 'properties', peek: null });
    // 停在同一个图标上不来回变（同一个对象，不白重画）
    expect(hoverPanel(peeking, 'icons')).toBe(peeking);
    expect(leavePanels(pinned)).toBe(pinned);
  });

  it('在临时看的面板里点过：把它固定下来', () => {
    const peeking = hoverPanel(clickPanel(NO_PEEK, 'properties'), 'icons');
    expect(keepPanel(peeking, TABS)).toEqual({ pinned: 'icons', peek: null });
    // 只是停着看（没钉住过）的也一样
    expect(keepPanel(hoverPanel(NO_PEEK, 'text'), TABS)).toEqual({ pinned: 'text', peek: null });
    // 什么都没显示时不变
    expect(keepPanel(NO_PEEK, TABS)).toBe(NO_PEEK);
    const pinned = clickPanel(NO_PEEK, 'text');
    expect(keepPanel(pinned, TABS)).toBe(pinned);
  });

  it('面板被挪走、关掉了（不在这个停靠区里）：当没有', () => {
    const state: PeekState = { pinned: '挪走了', peek: null };
    expect(shownPanel(state, TABS)).toBeNull();
    expect(shownPanel({ pinned: 'text', peek: '挪走了' }, TABS)).toBe('text');
    expect(shownPanel(NO_PEEK, TABS)).toBeNull();
  });

  it('首次启动时右栏默认点开属性；记住关掉过或者别的面板时按记的来', () => {
    expect(initialPeek('right', TABS)).toEqual({ pinned: 'properties', peek: null });
    expect(initialPeek('left', ['slides', 'layers'])).toEqual(NO_PEEK);
    expect(initialPeek('right', ['text', 'icons'])).toEqual(NO_PEEK);
    // 明确关掉过（saved = null）不再默认打开
    expect(initialPeek('right', TABS, null)).toEqual(NO_PEEK);
    // 记住过别的面板：打开它；不在当前组里时当没有
    expect(initialPeek('right', TABS, 'text')).toEqual({ pinned: 'text', peek: null });
    expect(initialPeek('right', TABS, 'removed')).toEqual(NO_PEEK);
  });
});
