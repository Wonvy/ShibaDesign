import { describe, expect, it } from 'vitest';
import {
  DocStore,
  KEYFRAMES_EFFECT,
  createNode,
  isRestPose,
  paintFrames,
  paintNode,
  paintOfFrame,
  paintSupport,
  restColorOf,
  restStroke,
  rgba,
  samePaint,
  scheduleAnimations,
  slidePoseAt,
  slideTimeline,
  solid,
  translation,
  validateDocument,
  type RectNode,
  type SlideAnimation,
} from '../src';

const RED = rgba(1, 0, 0);
const BLUE = rgba(0, 0, 1);
const GREEN = rgba(0, 1, 0);

function rect(patch: Partial<RectNode> = {}): RectNode {
  return createNode('rect', {
    parent: 'p',
    index: 'a0',
    seq: 1,
    transform: translation(100, 50),
    size: [200, 100],
    cornerRadius: 10,
    fill: solid(RED),
    stroke: { color: BLUE, width: 4 },
    ...patch,
  }) as RectNode;
}

describe('关键帧的补充（#205）', () => {
  it('描边：有描边的对象能动描边的颜色和粗细（粗细加上去不小于 0，渐变描边只改粗细）', () => {
    expect(paintSupport(rect()).stroke).toBe(true);
    expect(paintSupport(rect({ stroke: null })).stroke).toBe(false);
    expect(restStroke(rect())).toEqual(BLUE);
    expect(restColorOf(rect(), 'fill')).toEqual(RED);
    const painted = paintNode(rect(), { width: 0, height: 0, cornerRadius: 0, strokeWidth: 6, stroke: GREEN });
    expect(painted.type === 'rect' && painted.stroke).toEqual({ color: GREEN, width: 10 });
    const thin = paintNode(rect(), { width: 0, height: 0, cornerRadius: 0, strokeWidth: -10 });
    expect(thin.type === 'rect' && thin.stroke!.width).toBe(0);
    const gradient = rect({
      stroke: {
        color: BLUE,
        width: 4,
        gradient: {
          type: 'gradient',
          kind: 'linear',
          start: { x: 0, y: 0 },
          end: { x: 1, y: 0 },
          stops: [
            { offset: 0, color: RED },
            { offset: 1, color: BLUE },
          ],
        },
      },
    } as Partial<RectNode>);
    expect(restStroke(gradient)).toBeNull();
    const grown = paintNode(gradient, { width: 0, height: 0, cornerRadius: 0, strokeWidth: 2, stroke: GREEN });
    expect(grown.type === 'rect' && [grown.stroke!.width, grown.stroke!.color]).toEqual([6, BLUE]);
  });

  it('编成胶片：描边的颜色、粗细也记进每一格；一样的帧比得出来；画布上某个时刻按它画', () => {
    const frames = paintFrames(
      {
        strokeWidth: [
          { at: 0, value: 0, easing: 'linear' },
          { at: 1, value: 8 },
        ],
      },
      {
        stroke: [
          { at: 0, value: RED, easing: 'linear' },
          { at: 1, value: BLUE },
        ],
      },
      1000,
    )!;
    const half = frames.find((f) => f.offset === 0.5)!;
    expect(half.stroke).toBe('rgba(128, 0, 128, 1)');
    expect(paintOfFrame(half)).toMatchObject({ strokeWidth: 4, stroke: { r: 128 / 255, g: 0, b: 128 / 255, a: 1 } });
    expect(samePaint(paintOfFrame(half), paintOfFrame(frames[0]!))).toBe(false);
    const boxes = new Map([['a', { x: 0, y: 0, w: 100, h: 100 }]]);
    const animation: SlideAnimation = {
      id: 'k',
      target: 'a',
      effect: KEYFRAMES_EFFECT,
      start: 'withPrevious',
      duration: 1000,
      delay: 0,
      tracks: { strokeWidth: [{ at: 0, value: 3 }] },
    };
    const schedule = scheduleAnimations([animation], { slide: { width: 1000, height: 600 }, boxes });
    const pose = slidePoseAt(schedule, slideTimeline(schedule), 500).get('a')!;
    expect(pose.paint!.strokeWidth).toBe(3);
    expect(isRestPose(pose)).toBe(false);
  });

  it('胶片的密度：每秒 60 帧，一共最多 120 格（2 秒以内 60 帧，4 秒 30 帧）', () => {
    const width = {
      width: [
        { at: 0, value: 0, easing: 'linear' as const },
        { at: 1, value: 100 },
      ],
    };
    expect(paintFrames(width, undefined, 500)!.length).toBe(31);
    expect(paintFrames(width, undefined, 2000)!.length).toBe(121);
    expect(paintFrames(width, undefined, 4000)!.length).toBe(121);
  });

  it('文件校验：描边颜色的轨道、描边粗细的轨道能存', () => {
    const store = DocStore.create();
    const animation: SlideAnimation = {
      id: '1',
      target: 'a',
      effect: KEYFRAMES_EFFECT,
      start: 'onClick',
      duration: 1000,
      delay: 0,
      tracks: { strokeWidth: [{ at: 0.5, value: 2 }] },
      colorTracks: { stroke: [{ at: 0, value: GREEN }] },
    };
    store.transact('board', (tx) =>
      tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [100, 100],
          fill: null,
          deck: { order: 'a0', notes: '', animations: [animation] },
        }),
      ),
    );
    expect(() => validateDocument(store.toJSON())).not.toThrow();
  });
});
