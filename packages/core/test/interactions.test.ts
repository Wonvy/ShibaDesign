import { describe, expect, it } from 'vitest';
import { clickInteraction, isInteractionList, isSafeLinkUrl, normalizeLinkUrl } from '../src';

describe('原型的交互', () => {
  it('点击跳到某一页或者返回；过渡效果可选', () => {
    expect(
      isInteractionList([
        { trigger: 'click', action: { type: 'navigate', target: 'abc' } },
        {
          trigger: 'click',
          action: { type: 'back' },
          transition: { effect: 'push', duration: 300, direction: 'left' },
        },
      ]),
    ).toBe(true);
    expect(isInteractionList([{ trigger: 'hover', action: { type: 'back' } }])).toBe(false);
    expect(isInteractionList([{ trigger: 'click', action: { type: 'navigate' } }])).toBe(false);
    expect(
      isInteractionList([{ trigger: 'click', action: { type: 'back' }, transition: { effect: 'spin', duration: 1 } }]),
    ).toBe(false);
    expect(
      isInteractionList([{ trigger: 'click', action: { type: 'back' }, transition: { effect: 'fade', duration: -1 } }]),
    ).toBe(false);
  });

  it('取第一条点击交互', () => {
    const back = { trigger: 'click' as const, action: { type: 'back' as const } };
    expect(clickInteraction({ interactions: [back] })).toBe(back);
    expect(clickInteraction({})).toBeNull();
  });

  it('打开链接：只认 http、https、mailto、tel，javascript:、data: 这类不认；填的网址没写协议时当成 https', () => {
    const link = (url: unknown) => [{ trigger: 'click', action: { type: 'url', url } }];
    expect(isInteractionList(link('https://example.com'))).toBe(true);
    expect(isInteractionList(link('mailto:a@b.c'))).toBe(true);
    expect(isInteractionList(link('javascript:alert(1)'))).toBe(false);
    expect(isInteractionList(link('data:text/html,<b>x</b>'))).toBe(false);
    expect(isInteractionList(link(''))).toBe(false);
    expect(isInteractionList(link(42))).toBe(false);
    expect(isInteractionList(link(`https://e.com/${'x'.repeat(3000)}`))).toBe(false);
    expect(isSafeLinkUrl('tel:+8610')).toBe(true);
    expect(normalizeLinkUrl('  example.com/path ')).toBe('https://example.com/path');
    expect(normalizeLinkUrl('http://a.b')).toBe('http://a.b');
    expect(normalizeLinkUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeLinkUrl('   ')).toBeNull();
  });
});
