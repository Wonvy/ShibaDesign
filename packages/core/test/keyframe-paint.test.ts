import { describe, expect, it } from 'vitest';
import {
  DocStore,
  KEYFRAMES_EFFECT,
  colorValueAt,
  createNode,
  isRestPose,
  paintFrames,
  paintNode,
  paintOfFrame,
  paintSupport,
  removeColorKey,
  rgba,
  samePaint,
  scheduleAnimations,
  setColorKey,
  slidePoseAt,
  slideTimeline,
  solid,
  trackFrames,
  translation,
  updateColorKey,
  validateDocument,
  type ColorTracks,
  type RectNode,
  type SlideAnimation,
} from '../src';

const RED = rgba(1, 0, 0);
const BLUE = rgba(0, 0, 1);

function rect(patch: Partial<RectNode> = {}): RectNode {
  return createNode('rect', {
    parent: 'p',
    index: 'a0',
    seq: 1,
    transform: translation(100, 50),
    size: [200, 100],
    cornerRadius: 10,
    fill: solid(RED),
    stroke: null,
    ...patch,
  }) as RectNode;
}

describe('颜色、大小、圆角的关键帧（#203）', () => {
  it('哪些对象能动哪几样：形状、画框能改宽高，矩形画框多边形有圆角，纯色填充和文字能换色', () => {
    expect(paintSupport(rect())).toEqual({ size: true, cornerRadius: true, fill: true, stroke: false });
    expect(paintSupport(rect({ fill: null }))).toMatchObject({ fill: false });
    const ellipse = createNode('ellipse', {
      parent: 'p',
      index: 'a0',
      seq: 1,
      size: [10, 10],
      fill: solid(RED),
      stroke: null,
    });
    expect(paintSupport(ellipse)).toEqual({ size: true, cornerRadius: false, fill: true, stroke: false });
    const group = createNode('group', { parent: 'p', index: 'a0', seq: 1 });
    expect(paintSupport(group)).toEqual({ size: false, cornerRadius: false, fill: false, stroke: false });
    expect(paintSupport(undefined).size).toBe(false);
  });

  it('按某一刻的样子改节点：宽高以中心为准往两边长（变换跟着挪），圆角加上去不小于 0，换颜色；不能动的不管', () => {
    const node = rect({ cornerRadii: [10, 0, 5, 20] });
    const painted = paintNode(node, { width: 100, height: -20, cornerRadius: -8, fill: BLUE }) as RectNode;
    expect(painted.size).toEqual([300, 80]);
    // 原来的中心 (200, 100) 不动：左上角挪到 (50, 60)
    expect(painted.transform).toEqual([1, 0, 0, 1, 50, 60]);
    expect(painted.cornerRadius).toBe(2);
    expect(painted.cornerRadii).toEqual([2, 0, 0, 12]);
    expect(painted.fill).toEqual(solid(BLUE));
    expect(node.size).toEqual([200, 100]);
    const group = createNode('group', { parent: 'p', index: 'a0', seq: 1 });
    expect(paintNode(group, { width: 50, height: 50, cornerRadius: 5, fill: BLUE })).toBe(group);
    expect(paintNode(node, { width: 0, height: 0, cornerRadius: 0 })).toBe(node);
  });

  it('颜色轨道：记一帧、改、删，两帧之间按缓动在 RGB 和透明度上过渡', () => {
    let tracks: ColorTracks = {};
    tracks = setColorKey(tracks, 'fill', 0, RED);
    tracks = setColorKey(tracks, 'fill', 1, BLUE);
    tracks = updateColorKey(tracks, 'fill', 0, { easing: 'linear' });
    const mid = colorValueAt(tracks.fill, 0.5, RED);
    expect(mid).toEqual({ r: 0.5, g: 0, b: 0.5, a: 1 });
    expect(colorValueAt(tracks.fill, -1, RED)).toEqual(RED);
    tracks = updateColorKey(tracks, 'fill', 1, { at: 0 });
    expect(tracks.fill![1]!.at).toBe(0.001);
    tracks = removeColorKey(removeColorKey(tracks, 'fill', 0), 'fill', 0);
    expect(tracks).toEqual({});
  });

  it('编成胶片：没有这几样时没有；有时按每秒 60 帧取点（#205 以前是 30），加上关键帧的位置，记下宽高圆角加多少和颜色；表达式也算', () => {
    expect(paintFrames({ x: [{ at: 0, value: 5 }] }, undefined, 1000)).toBeUndefined();
    const frames = paintFrames(
      {
        width: [
          { at: 0, value: 0, easing: 'linear' },
          { at: 1, value: 100 },
        ],
      },
      {
        fill: [
          { at: 0, value: RED, easing: 'linear' },
          { at: 1, value: BLUE },
        ],
      },
      1000,
      { expressions: { cornerRadius: 'time * 20' } },
    )!;
    expect(frames.length).toBe(61);
    const half = frames.find((f) => f.offset === 0.5)!;
    expect(paintOfFrame(half)).toEqual({
      width: 50,
      height: 0,
      cornerRadius: 10,
      fill: { r: 128 / 255, g: 0, b: 128 / 255, a: 1 },
    });
    expect(half.fill).toBe('rgba(128, 0, 128, 1)');
    // 变换那一组不带宽高
    expect(trackFrames({ width: [{ at: 0, value: 5 }] }, 1000).move).toBeUndefined();
    expect(samePaint(paintOfFrame(frames[0]!), paintOfFrame(frames[0]!))).toBe(true);
    expect(samePaint(paintOfFrame(frames[0]!), paintOfFrame(frames[1]!))).toBe(false);
  });

  it('排时间带上胶片；某个时刻的样子一格一格地换（取进度到了的最后一格）', () => {
    const boxes = new Map([['a', { x: 0, y: 0, w: 100, h: 100 }]]);
    const animation: SlideAnimation = {
      id: 'k',
      target: 'a',
      effect: KEYFRAMES_EFFECT,
      start: 'withPrevious',
      duration: 1000,
      delay: 0,
      tracks: {
        height: [
          { at: 0, value: 0, easing: 'linear' },
          { at: 1, value: 60 },
        ],
      },
      colorTracks: { fill: [{ at: 0, value: BLUE }] },
    };
    const schedule = scheduleAnimations([animation], { slide: { width: 1000, height: 600 }, boxes });
    const item = schedule.steps[0]![0]!;
    expect(item.paint!.length).toBe(61);
    const timeline = slideTimeline(schedule);
    const pose = slidePoseAt(schedule, timeline, 510).get('a')!;
    // 510 毫秒：落在第 30 格（0.5）上，不在两格之间插值
    expect(pose.paint).toEqual({ width: 0, height: 30, cornerRadius: 0, fill: BLUE });
    expect(isRestPose(pose)).toBe(false);
    expect(slidePoseAt(schedule, timeline, 1000).get('a')!.paint!.height).toBe(60);
  });

  it('文件校验：颜色轨道只认 fill、stroke，颜色、位置、缓动要合法；宽高圆角的轨道能存', () => {
    const store = DocStore.create();
    const animation: SlideAnimation = {
      id: '1',
      target: 'a',
      effect: KEYFRAMES_EFFECT,
      start: 'onClick',
      duration: 1000,
      delay: 0,
      tracks: { width: [{ at: 0, value: -50 }], cornerRadius: [{ at: 1, value: 30 }] },
      colorTracks: { fill: [{ at: 0.5, value: BLUE, easing: [0.2, 0, 0.8, 1] }] },
    };
    const board = store.transact('board', (tx) =>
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
    for (const bad of [
      { outline: [{ at: 0, value: BLUE }] },
      { fill: [{ at: 2, value: BLUE }] },
      { fill: [{ at: 0, value: { r: 1 } }] },
      { fill: [{ at: 0, value: BLUE, easing: 'wobble' }] },
      { fill: 'red' },
    ]) {
      const data = JSON.parse(JSON.stringify(store.toJSON()));
      data.nodes[board.id].deck.animations[0].colorTracks = bad;
      expect(() => validateDocument(data)).toThrow();
    }
  });
});
