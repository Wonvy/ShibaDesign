import { describe, expect, it } from 'vitest';
import {
  KEYFRAMES_EFFECT,
  getEffect,
  keyframeAt,
  scheduleAnimations,
  tidyKeyframes,
  validateDocument,
  DocStore,
  createNode,
  type SlideAnimation,
} from '../src';

const SLIDE = { width: 1280, height: 720 };
const boxes = new Map([['a', { x: 100, y: 100, w: 200, h: 100 }]]);

function animation(patch: Partial<SlideAnimation> = {}): SlideAnimation {
  return { id: '1', target: 'a', effect: KEYFRAMES_EFFECT, start: 'onClick', duration: 1000, delay: 0, ...patch };
}

describe('关键帧（#52）', () => {
  it('每一帧变成一帧动画：位置、缩放旋转、不透明度、到下一帧的缓动；有挪动时另有平移的一组', () => {
    const { steps } = scheduleAnimations(
      [
        animation({
          keyframes: [
            { at: 0 },
            { at: 0.25, x: 80, y: -20, scale: 1.5, easing: 'linear' },
            { at: 1, rotate: 90, opacity: 0.5 },
          ],
        }),
      ],
      { slide: SLIDE, boxes },
    );
    const item = steps[1]![0]!;
    expect(item.duration).toBe(1000);
    expect(item.easing).toBe('linear');
    expect(item.fx).toEqual([
      { offset: 0, transform: 'rotate(0deg) scale(1)', opacity: 1, easing: 'cubic-bezier(0.42, 0, 0.58, 1)' },
      { offset: 0.25, transform: 'rotate(0deg) scale(1.5)', opacity: 1, easing: 'linear' },
      { offset: 1, transform: 'rotate(90deg) scale(1)', opacity: 0.5, easing: 'cubic-bezier(0.42, 0, 0.58, 1)' },
    ]);
    expect(item.move!.map((k) => k.translate)).toEqual(['0px 0px', '80px -20px', '0px 0px']);
    // 关键帧是强调效果：开始前不藏起来，结束后不藏
    expect(item.show).toBe(false);
    expect(item.hide).toBe(false);
  });

  it('只有缩放、透明度时没有平移；开头结尾缺的帧补上；中间插一帧按两边插值', () => {
    const frames = getEffect(KEYFRAMES_EFFECT)!.build({
      box: { x: 0, y: 0, w: 10, h: 10 },
      slide: SLIDE,
      direction: 'left',
      keyframes: [{ at: 0.5, scale: 2 }],
    });
    expect(frames.move).toBeUndefined();
    expect(frames.fx!.map((k) => k.offset)).toEqual([0, 0.5, 1]);
    expect(tidyKeyframes([{ at: 1.5 }, { at: -1, x: 3 }]).map((k) => k.at)).toEqual([0, 1]);
    expect(tidyKeyframes(undefined)).toEqual([{ at: 0 }, { at: 1 }]);
    const mid = keyframeAt([{ at: 0 }, { at: 1, x: 100, scale: 3, opacity: 0 }], 0.25);
    expect(mid).toMatchObject({ at: 0.25, x: 25, y: 0, scale: 1.5, rotate: 0, opacity: 0.75 });
    // 默认的几帧：跳一下
    const defaults = getEffect(KEYFRAMES_EFFECT)!.defaultKeyframes!();
    expect(defaults.duration).toBe(1200);
    expect(defaults.keyframes.map((k) => k.at)).toEqual([0, 0.5, 1]);
  });

  it('文件校验：位置要在 0–1，缩放大于 0，不透明度 0–1，缓动只认那几种', () => {
    const store = DocStore.create();
    const board = store.transact('board', (tx) =>
      tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [100, 100],
          fill: null,
          deck: { order: 'a0', notes: '', animations: [animation({ keyframes: [{ at: 0 }, { at: 1, y: 10 }] })] },
        }),
      ),
    );
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    for (const bad of [[{ at: 2 }], [{ at: 0, scale: 0 }], [{ at: 0, opacity: 3 }], [{ at: 0, easing: 'bounce' }]]) {
      const data = JSON.parse(JSON.stringify(store.toJSON()));
      data.nodes[board.id].deck.animations[0].keyframes = bad;
      expect(() => validateDocument(data)).toThrow();
    }
  });
});
