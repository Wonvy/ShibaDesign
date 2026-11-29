import { describe, expect, it } from 'vitest';
import {
  DocStore,
  KEYFRAMES_EFFECT,
  bezierEase,
  createNode,
  cssEasingFunction,
  easingCss,
  getEffect,
  isRestPose,
  removeTrackKey,
  scheduleAnimations,
  setTrackKey,
  slidePoseAt,
  slideTimeline,
  trackFrames,
  trackValueAt,
  tracksOf,
  updateTrackKey,
  validateDocument,
  type KeyframeTracks,
  type SlideAnimation,
} from '../src';

const SLIDE = { width: 1280, height: 720 };
const boxes = new Map([
  ['a', { x: 100, y: 100, w: 200, h: 100 }],
  ['b', { x: 500, y: 300, w: 100, h: 100 }],
]);

function animation(patch: Partial<SlideAnimation> = {}): SlideAnimation {
  return { id: '1', target: 'a', effect: KEYFRAMES_EFFECT, start: 'onClick', duration: 1000, delay: 0, ...patch };
}

describe('关键帧的属性轨道（#199）', () => {
  it('贝塞尔缓动和浏览器的 cubic-bezier 一样：两头是 0 和 1，匀速的是对角线，回弹的会超出', () => {
    const ease = bezierEase([0.42, 0, 0.58, 1]);
    expect(ease(0)).toBe(0);
    expect(ease(1)).toBe(1);
    expect(ease(0.5)).toBeCloseTo(0.5, 5);
    expect(ease(0.25)).toBeCloseTo(0.129, 3);
    expect(bezierEase([0, 0, 1, 1])(0.3)).toBeCloseTo(0.3, 5);
    const back = bezierEase([0.34, 1.56, 0.64, 1]);
    expect(Math.max(...[0.5, 0.6, 0.7, 0.8].map(back))).toBeGreaterThan(1);
    expect(easingCss([0.1, 0.2, 0.3, 1.5])).toBe('cubic-bezier(0.1, 0.2, 0.3, 1.5)');
    expect(easingCss('hold')).toBe('steps(1, end)');
    expect(cssEasingFunction('steps(1, end)')(0.99)).toBe(0);
    expect(cssEasingFunction('ease-out')(0.5)).toBeGreaterThan(0.5);
  });

  it('轨道的值：第一帧之前、最后一帧之后是两头的值，中间按前一帧的缓动；定格的停到下一帧才跳', () => {
    const keys = [
      { at: 0.2, value: 10, easing: 'linear' as const },
      { at: 0.6, value: 50, easing: 'hold' as const },
      { at: 1, value: 0 },
    ];
    expect(trackValueAt(keys, 0, 0)).toBe(10);
    expect(trackValueAt(keys, 0.4, 0)).toBeCloseTo(30);
    expect(trackValueAt(keys, 0.99, 0)).toBe(50);
    expect(trackValueAt(keys, 1, 0)).toBe(0);
    expect(trackValueAt(undefined, 0.5, 1)).toBe(1);
  });

  it('以前的关键帧换成轨道：只给变了的属性开轨道，缩放分成宽、高两条，缓动照搬', () => {
    const tracks = tracksOf({
      keyframes: [{ at: 0.5, x: 10, scale: 2, easing: 'easeIn' }, { at: 1 }],
    });
    expect(Object.keys(tracks).sort()).toEqual(['scaleX', 'scaleY', 'x']);
    expect(tracks.x).toEqual([
      { at: 0, value: 10, easing: 'easeIn' },
      { at: 0.5, value: 10, easing: 'easeIn' },
      { at: 1, value: 0 },
    ]);
    expect(tracks.scaleY!.map((k) => k.value)).toEqual([2, 2, 1]);
    // 有 tracks 时不看 keyframes
    expect(tracksOf({ tracks: {}, keyframes: [{ at: 0, x: 3 }] })).toEqual({});
  });

  it('记一帧、改一帧、删一帧：同一位置改值，新加的照前一帧的缓动，位置不越过两边，删光了整条轨道去掉', () => {
    let tracks: KeyframeTracks = {};
    tracks = setTrackKey(tracks, 'x', 0, 0);
    tracks = setTrackKey(tracks, 'x', 1, 100);
    tracks = updateTrackKey(tracks, 'x', 0, { easing: [0.2, 0, 0.2, 1] });
    tracks = setTrackKey(tracks, 'x', 0.5, 30);
    expect(tracks.x!.map((k) => [k.at, k.value])).toEqual([
      [0, 0],
      [0.5, 30],
      [1, 100],
    ]);
    expect(tracks.x![1]!.easing).toEqual([0.2, 0, 0.2, 1]);
    tracks = setTrackKey(tracks, 'x', 0.5004, 40);
    expect(tracks.x!.length).toBe(3);
    expect(tracks.x![1]!.value).toBe(40);
    tracks = updateTrackKey(tracks, 'x', 1, { at: 2 });
    expect(tracks.x![1]!.at).toBe(0.999);
    // 不透明度夹到 0–1
    expect(setTrackKey({}, 'opacity', 0, 3).opacity![0]!.value).toBe(1);
    tracks = removeTrackKey(tracks, 'x', 0);
    tracks = removeTrackKey(tracks, 'x', 0);
    tracks = removeTrackKey(tracks, 'x', 0);
    expect(tracks).toEqual({});
  });

  it('对得齐的轨道一帧编一帧（缓动写在帧上）；对不齐时按时长取点、点间匀速，各属性按自己的缓动算准', () => {
    const aligned = trackFrames(
      {
        x: [
          { at: 0, value: 0, easing: 'easeOut' },
          { at: 1, value: 100 },
        ],
        rotate: [
          { at: 0, value: 0, easing: 'easeOut' },
          { at: 1, value: 90 },
        ],
      },
      1000,
    );
    expect(aligned.fx.map((f) => f.offset)).toEqual([0, 1]);
    expect(aligned.fx[0]!.easing).toBe('cubic-bezier(0, 0, 0.58, 1)');
    expect(aligned.fx[1]!.transform).toBe('rotate(90deg) scale(1)');
    expect(aligned.move!.map((f) => f.translate)).toEqual(['0px 0px', '100px 0px']);

    const free = trackFrames(
      {
        x: [
          { at: 0, value: 0, easing: 'linear' },
          { at: 1, value: 100 },
        ],
        scaleX: [
          { at: 0.25, value: 1, easing: [0.5, 0, 0.5, 1] },
          { at: 0.75, value: 2 },
        ],
      },
      1000,
    );
    // 一秒 60 个点（加上 0.25、0.75 本来就在格子上）
    expect(free.fx.length).toBe(61);
    expect(free.fx.every((f) => f.easing === 'linear')).toBe(true);
    const at = (offset: number) => free.fx.find((f) => Math.abs((f.offset as number) - offset) < 1e-9)!;
    expect(at(0.5).transform).toBe('rotate(0deg) scale(1.5, 1)');
    expect(free.move!.find((f) => f.offset === 0.5)!.translate).toBe('50px 0px');
    // 没有挪动时没有平移的一组
    expect(trackFrames({ opacity: [{ at: 0, value: 0 }] }, 500).move).toBeUndefined();
  });

  it('关键帧效果用轨道编：有 tracks 时按它，取点的密度按动画的时长', () => {
    const { steps } = scheduleAnimations(
      [
        animation({
          duration: 2000,
          tracks: {
            y: [
              { at: 0, value: 0, easing: 'linear' },
              { at: 1, value: -50 },
            ],
            opacity: [
              { at: 0.5, value: 1, easing: 'linear' },
              { at: 1, value: 0 },
            ],
          },
        }),
      ],
      { slide: SLIDE, boxes },
    );
    const item = steps[1]![0]!;
    expect(item.source).toBe('1');
    expect(item.fx!.length).toBe(121);
    expect(item.move!.at(-1)!.translate).toBe('0px -50px');
    expect(getEffect(KEYFRAMES_EFFECT)!.defaultTracks!().tracks.scaleX!.map((k) => k.value)).toEqual([1, 1.1, 1]);
  });

  it('时间轴：一步接一步排开，每条动画的起止；某个时刻的样子按后开始的盖过先开始的', () => {
    const schedule = scheduleAnimations(
      [
        { id: 'in', target: 'a', effect: 'entrance.fade', start: 'onClick', duration: 400, delay: 0 },
        animation({
          id: 'kf',
          start: 'afterPrevious',
          duration: 1000,
          tracks: {
            x: [
              { at: 0, value: 0, easing: 'linear' },
              { at: 1, value: 200 },
            ],
            rotate: [
              { at: 0, value: 0, easing: 'linear' },
              { at: 1, value: 90 },
            ],
          },
        }),
        { id: 'out', target: 'b', effect: 'exit.fade', start: 'onClick', duration: 500, delay: 100 },
      ],
      { slide: SLIDE, boxes },
    );
    const timeline = slideTimeline(schedule);
    expect(timeline.steps).toEqual([
      { start: 0, end: 0 },
      { start: 0, end: 1400 },
      { start: 1400, end: 2000 },
    ]);
    expect(timeline.spans.get('kf')).toMatchObject({ start: 400, end: 1400, step: 1 });
    expect(timeline.spans.get('out')).toMatchObject({ start: 1500, end: 2000, step: 2 });
    expect(timeline.duration).toBe(2000);

    // 时刻 0：淡入刚开始，完全透明；在它开始之前（负的时刻）藏着
    expect(slidePoseAt(schedule, timeline, 0).get('a')!.opacity).toBe(0);
    expect(slidePoseAt(schedule, timeline, -1).get('a')!.visible).toBe(false);
    // 淡入到一半
    const fading = slidePoseAt(schedule, timeline, 200).get('a')!;
    expect(fading.visible).toBe(true);
    expect(fading.opacity).toBeGreaterThan(0.3);
    expect(fading.opacity).toBeLessThan(1);
    // 关键帧走到一半：匀速挪了 100、转了 45°，不透明度回到 1（关键帧的那组盖过淡入的）
    const mid = slidePoseAt(schedule, timeline, 900).get('a')!;
    expect(mid.x).toBeCloseTo(100);
    expect(mid.rotate).toBeCloseTo(45);
    expect(mid.opacity).toBe(1);
    // 播完停在终点；另一个对象淡出播完藏起来
    const end = slidePoseAt(schedule, timeline, 2000);
    expect(end.get('a')!.x).toBeCloseTo(200);
    expect(end.get('b')!.visible).toBe(false);
    expect(slidePoseAt(schedule, timeline, 1400).get('b')).toBeUndefined();
    expect(isRestPose({ x: 0, y: 0, rotate: 0, scaleX: 1, scaleY: 1, opacity: 1, visible: true })).toBe(true);
  });

  it('飞入这类的平移、重复几遍的进度也按播放器的算', () => {
    const schedule = scheduleAnimations(
      [
        {
          id: 'fly',
          target: 'a',
          effect: 'entrance.fly',
          start: 'withPrevious',
          duration: 1000,
          delay: 0,
          direction: 'left',
        },
        { id: 'spin', target: 'b', effect: 'emphasis.spin', start: 'withPrevious', duration: 500, delay: 0, repeat: 2 },
      ],
      { slide: SLIDE, boxes },
    );
    const timeline = slideTimeline(schedule);
    expect(timeline.duration).toBe(1000);
    const start = slidePoseAt(schedule, timeline, 0).get('a')!;
    expect(start.x).toBe(-300);
    expect(start.visible).toBe(true);
    expect(slidePoseAt(schedule, timeline, 1000).get('a')!.x).toBe(0);
    // 转第二遍转到一半（缓入缓出，一半正好 180°）
    expect(slidePoseAt(schedule, timeline, 750).get('b')!.rotate).toBeCloseTo(180);
  });

  it('文件校验：属性只认那几个，位置 0–1，值在范围里，缓动是预设的或合法的贝塞尔曲线', () => {
    const store = DocStore.create();
    const good: KeyframeTracks = {
      x: [{ at: 0, value: 5, easing: [0.3, -0.5, 0.7, 1.5] }],
      opacity: [{ at: 1, value: 0, easing: 'hold' }],
    };
    const board = store.transact('board', (tx) =>
      tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [100, 100],
          fill: null,
          deck: { order: 'a0', notes: '', animations: [animation({ tracks: good })] },
        }),
      ),
    );
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    for (const bad of [
      { color: [{ at: 0, value: 1 }] },
      { x: [{ at: 1.5, value: 0 }] },
      { opacity: [{ at: 0, value: 2 }] },
      { x: [{ at: 0, value: 0, easing: [2, 0, 0, 1] }] },
      { x: [{ at: 0, value: 0, easing: 'bounce' }] },
      { x: 'oops' },
    ]) {
      const data = JSON.parse(JSON.stringify(store.toJSON()));
      data.nodes[board.id].deck.animations[0].tracks = bad;
      expect(() => validateDocument(data)).toThrow();
    }
  });
});
