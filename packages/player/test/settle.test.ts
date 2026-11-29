import { describe, expect, it } from 'vitest';
import { followPlayer, settlePlayer } from '../src/settle';
import type { PlayerHandle, PlayerState } from '../src/types';

/**
 * 按播放器的规则模拟翻页：进一页先自动播第 0 步；前进时有动画在播就先播完，否则播下一步，这一页播完了翻到下一页。
 * 每一步都有动画（播的时候 busy），这样最能看出 settlePlayer 有没有把每一步播完
 */
function fakePlayer(steps: number[]): PlayerHandle & { calls: string[] } {
  let state: PlayerState = { slide: 0, slides: steps.length, step: 0, steps: steps[0]!, busy: true };
  const calls: string[] = [];
  const show = (slide: number): void => {
    state = { ...state, slide, step: 0, steps: steps[slide]!, busy: true };
  };
  return {
    calls,
    next() {
      calls.push('next');
      if (state.busy) state = { ...state, busy: false };
      else if (state.step + 1 < state.steps) state = { ...state, step: state.step + 1, busy: true };
      else if (state.slide + 1 < state.slides) show(state.slide + 1);
    },
    previous() {},
    goTo(slide) {
      calls.push(`goTo ${slide}`);
      show(slide);
    },
    state: () => state,
    advance() {},
    destroy() {},
  };
}

describe('演讲者视图的镜像播放器', () => {
  it('跳到指定的页，一步步播到指定的步骤，每一步都播完', () => {
    const player = fakePlayer([1, 4, 2]);
    settlePlayer(player, 1, 2);
    expect(player.state()).toMatchObject({ slide: 1, step: 2, busy: false });
  });

  it('已经在这一步上、播完了：什么都不做', () => {
    const player = fakePlayer([3]);
    settlePlayer(player, 0, 1);
    player.calls.length = 0;
    settlePlayer(player, 0, 1);
    expect(player.calls).toEqual([]);
  });

  it('观众那边往前播了一步：接着往前，不重新进这一页', () => {
    const player = fakePlayer([3]);
    settlePlayer(player, 0, 1);
    player.calls.length = 0;
    settlePlayer(player, 0, 2);
    expect(player.calls).not.toContain('goTo 0');
    expect(player.state()).toMatchObject({ step: 2, busy: false });
  });

  it('观众那边退回了这一页开头：重新进这一页', () => {
    const player = fakePlayer([3, 1]);
    settlePlayer(player, 0, 2);
    settlePlayer(player, 0, 0);
    expect(player.state()).toMatchObject({ slide: 0, step: 0, busy: false });
  });

  it('要的步骤超过了这一页的步数：停在最后一步，不翻到下一页', () => {
    const player = fakePlayer([2, 3]);
    settlePlayer(player, 0, 9);
    expect(player.state()).toMatchObject({ slide: 0, step: 1, busy: false });
  });
});

describe('镜像跟着观众那边带着动画播', () => {
  /** 观众那边：同样的规则，按几下 next，看最后的状态 */
  const audience = (steps: number[], presses: number) => {
    const player = fakePlayer(steps);
    settlePlayer(player, 0, 0);
    for (let i = 0; i < presses; i++) player.next();
    return player.state();
  };

  it('正好往前走了一步：这边也往前走一步、正在播', () => {
    const mirror = fakePlayer([3]);
    settlePlayer(mirror, 0, 0);
    mirror.calls.length = 0;
    followPlayer(mirror, 0, 1, true);
    expect(mirror.calls).toEqual(['next']);
    expect(mirror.state()).toMatchObject({ step: 1, busy: true });
  });

  it('一下往前走了好几步、观众那边正在播最后一步：前面几步播完，最后一步这边也在播', () => {
    const target = audience([5], 5);
    expect(target).toMatchObject({ step: 3, busy: true });
    const mirror = fakePlayer([5]);
    settlePlayer(mirror, 0, 0);
    followPlayer(mirror, 0, target.step, target.busy);
    expect(mirror.state()).toMatchObject({ slide: 0, step: 3, busy: true });
    expect(mirror.calls).not.toContain('goTo 0');
    // 观众那边播完了：这边也播完
    followPlayer(mirror, 0, 3, false);
    expect(mirror.state()).toMatchObject({ step: 3, busy: false });
  });

  it('这一页没播完就翻到了下一页：这一页先播完，再带着切换效果翻过去（不是直接跳过去）', () => {
    const mirror = fakePlayer([4, 2]);
    settlePlayer(mirror, 0, 1);
    mirror.calls.length = 0;
    followPlayer(mirror, 1, 0, true);
    expect(mirror.calls).not.toContain('goTo 1');
    expect(mirror.calls[mirror.calls.length - 1]).toBe('next');
    expect(mirror.state()).toMatchObject({ slide: 1, step: 0, busy: true });
  });

  it('跳到别的页：开头时照播进页的动画；跳到中间某一步时前面的播完、这一步在播；观众那边播完了时直接停在播完的样子', () => {
    const mirror = fakePlayer([2, 3, 3]);
    settlePlayer(mirror, 0, 0);
    followPlayer(mirror, 2, 0, true);
    expect(mirror.state()).toMatchObject({ slide: 2, step: 0, busy: true });
    followPlayer(mirror, 1, 2, true);
    expect(mirror.state()).toMatchObject({ slide: 1, step: 2, busy: true });
    followPlayer(mirror, 0, 1, false);
    expect(mirror.state()).toMatchObject({ slide: 0, step: 1, busy: false });
  });
});
