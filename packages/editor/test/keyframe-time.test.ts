import { beforeAll, describe, expect, it } from 'vitest';
import {
  KEYFRAMES_EFFECT,
  applyToPoint,
  tracksOf,
  type ArtboardNode,
  type KeyframeTracks,
  type SlideAnimation,
} from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import { keyframeTarget, keyframeTargets, positionInSpan } from '../src';
import { canvasKit, pointer, scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

/** 矩形 (100, 100) 100 × 100 上一条关键帧动画：1 秒里往右挪 200（匀速），前面先有一条 400 毫秒的淡入 */
function setup(tracks?: KeyframeTracks) {
  const s = scene(ck, [[100, 100, 100, 100]]);
  const rect = s.rects[0]!;
  const animations: SlideAnimation[] = [
    { id: 'in', target: rect, effect: 'entrance.fade', start: 'onClick', duration: 400, delay: 0 },
    {
      id: 'kf',
      target: rect,
      effect: KEYFRAMES_EFFECT,
      start: 'afterPrevious',
      duration: 1000,
      delay: 0,
      tracks: tracks ?? {
        x: [
          { at: 0, value: 0, easing: 'linear' },
          { at: 1, value: 200 },
        ],
      },
    },
  ];
  s.store.transact('animations', (tx) => {
    const board = s.store.get(s.board) as ArtboardNode;
    tx.update(s.board, { deck: { ...board.deck!, animations } });
  });
  s.store.sealHistory();
  s.editor.select([rect]);
  const kf = (): SlideAnimation => (s.store.get(s.board) as ArtboardNode).deck!.animations!.find((a) => a.id === 'kf')!;
  return { ...s, rect, kf };
}

/** 测试里没有覆盖层：换一个只会说"点中了这个控制柄"的假覆盖层 */
function grab(s: ReturnType<typeof setup>, hit: { kind: 'resize'; handle: string } | { kind: 'rotate' }): void {
  const fake = new Proxy({ hitHandle: () => hit }, { get: (t, k) => (k in t ? t[k as 'hitHandle'] : () => null) });
  (s.editor as unknown as { overlay: unknown }).overlay = fake;
}

describe('在画布上看某个时刻、拖对象记关键帧（#199）', () => {
  it('看着某个时刻时对象按那时的样子画、选区框跟着；关键帧动画走到一半挪了 100', () => {
    const s = setup();
    expect(s.editor.animationScene()).toBeNull();
    s.editor.setAnimationTime({ slideId: s.board, time: 900 });
    const scene = s.editor.animationScene()!;
    expect(scene.timeline.spans.get('kf')).toMatchObject({ start: 400, end: 1400 });
    const pose = scene.poses.get(s.rect)!;
    expect(pose.hidden).toBe(false);
    expect(applyToPoint(pose.transform, 0, 0)).toEqual([200, 100]);
    expect(s.editor.selectionFrame({ display: true })!.corners[0]).toEqual({ x: 200, y: 100 });
    // 属性栏、命令用的还是对象本身；文档本身没变
    expect(s.editor.selectionFrame()!.corners[0]).toEqual({ x: 100, y: 100 });
    expect(s.store.get(s.rect)!.transform[4]).toBe(100);
    // 时刻 0：淡入刚开始，完全透明
    s.editor.setAnimationTime({ slideId: s.board, time: 0 });
    expect(s.editor.animationScene()!.poses.get(s.rect)!.opacity).toBe(0);
    s.editor.setAnimationTime(null);
    expect(s.editor.animationScene()).toBeNull();
  });

  it('点的是画出来的位置：原来的位置点不中，挪过去的位置点得中', () => {
    const s = setup();
    s.editor.setAnimationTime({ slideId: s.board, time: 1400 });
    expect(s.editor.pick({ x: 350, y: 150 }).node?.id).toBe(s.rect);
    expect(s.editor.pick({ x: 150, y: 150 }).node).toBeNull();
  });

  it('时刻在关键帧动画的时间里时，拖对象记成那个时刻的关键帧，一步撤销；对象本身不动', () => {
    const s = setup();
    s.editor.setAnimationTime({ slideId: s.board, time: 900 });
    const target = keyframeTarget(s.editor)!;
    expect(target.at).toBe(0.5);
    const select = s.editor.tools.get('select')!;
    select.onPointerDown!(pointer({ x: 250, y: 150 }), s.editor);
    select.onPointerMove!(pointer({ x: 270, y: 160 }), s.editor);
    select.onPointerMove!(pointer({ x: 290, y: 190 }), s.editor);
    select.onPointerUp!(pointer({ x: 290, y: 190 }, { down: false }), s.editor);
    const tracks = s.kf().tracks!;
    expect(tracks.x!.map((k) => [k.at, k.value])).toEqual([
      [0, 0],
      [0.5, 140],
      [1, 200],
    ]);
    // y 原来没有轨道：开头补一帧原来的值，从原来的样子变过去
    expect(tracks.y!.map((k) => [k.at, k.value])).toEqual([
      [0, 0],
      [0.5, 40],
    ]);
    expect(s.store.get(s.rect)!.transform[4]).toBe(100);
    // 画出来的位置跟着到了鼠标那里
    expect(s.editor.selectionFrame({ display: true })!.corners[0]).toEqual({ x: 240, y: 140 });
    s.store.undo();
    expect(s.kf().tracks!.y).toBeUndefined();
  });

  it('转、缩放（按控制柄）记成旋转、宽高的关键帧；以前的关键帧换成轨道存', () => {
    const s = setup();
    // 换成以前那种关键帧
    s.store.transact('legacy', (tx) => {
      const board = s.store.get(s.board) as ArtboardNode;
      const animations = board.deck!.animations!.map((a) => {
        if (a.id !== 'kf') return a;
        const { tracks: _t, ...rest } = a;
        return { ...rest, keyframes: [{ at: 0 }, { at: 1, x: 200 }] };
      });
      tx.update(s.board, { deck: { ...board.deck!, animations } });
    });
    s.store.sealHistory();
    s.editor.setAnimationTime({ slideId: s.board, time: 400 });
    const select = s.editor.tools.get('select')!;
    // 中心在 (150, 150)；从正右边转到正下边：90°
    grab(s, { kind: 'rotate' });
    select.onPointerDown!(pointer({ x: 250, y: 150 }), s.editor);
    select.onPointerMove!(pointer({ x: 150, y: 250 }), s.editor);
    select.onPointerUp!(pointer({ x: 150, y: 250 }, { down: false }), s.editor);
    let kf = s.kf();
    expect(kf.keyframes).toBeUndefined();
    expect(kf.tracks!.rotate).toEqual([{ at: 0, value: 90 }]);
    // 时刻离关键帧不到 25 毫秒时记在那一帧上（这里是开头，本来就在）
    // 原来的 x 轨道换过来了
    expect(tracksOf(kf).x!.map((k) => k.value)).toEqual([0, 200]);
    // 右下角往外拖：中心到角从 (50, 50) 变成 (75, 100)（转了 90° 以后本地的 x 朝下）
    grab(s, { kind: 'resize', handle: 'se' });
    const shown = s.editor.displayTransform(s.rect);
    const corner = applyToPoint(shown, 100, 100);
    const to = applyToPoint(shown, 125, 150);
    select.onPointerDown!(pointer({ x: corner[0], y: corner[1] }), s.editor);
    select.onPointerMove!(pointer({ x: to[0], y: to[1] }), s.editor);
    select.onPointerUp!(pointer({ x: to[0], y: to[1] }, { down: false }), s.editor);
    kf = s.kf();
    expect(kf.tracks!.scaleX).toEqual([{ at: 0, value: 1.5 }]);
    expect(kf.tracks!.scaleY).toEqual([{ at: 0, value: 2 }]);
  });

  it('方向键挪的也记成关键帧；不在关键帧动画的时间里时照常挪对象', () => {
    const s = setup();
    s.editor.setAnimationTime({ slideId: s.board, time: 1400 });
    s.editor.commands.run('edit.nudge', { dx: 10, dy: 0 });
    s.editor.commands.run('edit.nudge', { dx: 0, dy: -5 });
    expect(s.kf().tracks!.x!.at(-1)).toEqual({ at: 1, value: 210 });
    expect(s.kf().tracks!.y).toEqual([
      { at: 0, value: 0 },
      { at: 1, value: -5 },
    ]);
    expect(s.store.get(s.rect)!.transform[4]).toBe(100);
    // 淡入的时间里（关键帧动画还没开始）：挪的是对象本身
    s.editor.setAnimationTime({ slideId: s.board, time: 200 });
    expect(keyframeTarget(s.editor)).toBeNull();
    s.editor.commands.run('edit.nudge', { dx: 10, dy: 0 });
    expect(s.store.get(s.rect)!.transform[4]).toBe(110);
  });

  it('看着某个时刻时换了样子、又不是关键帧动画的对象不能按控制柄缩放（不会把动画的样子写进对象）', () => {
    const s = setup();
    s.editor.setAnimationTime({ slideId: s.board, time: 200 });
    grab(s, { kind: 'resize', handle: 'se' });
    const select = s.editor.tools.get('select')!;
    select.onPointerDown!(pointer({ x: 200, y: 200 }), s.editor);
    select.onPointerMove!(pointer({ x: 260, y: 260 }), s.editor);
    select.onPointerUp!(pointer({ x: 260, y: 260 }, { down: false }), s.editor);
    expect(s.store.get(s.rect)!.size).toEqual([100, 100]);
  });

  it('时刻离已有的关键帧不到 25 毫秒时（点刻度点不准）记在那一帧上，不在旁边另加一帧', () => {
    const s = setup({
      x: [
        { at: 0, value: 0, easing: 'linear' },
        { at: 0.5, value: 100, easing: 'linear' },
        { at: 1, value: 200 },
      ],
    });
    s.editor.setAnimationTime({ slideId: s.board, time: 400 + 485 });
    expect(keyframeTarget(s.editor)!.at).toBe(0.5);
    s.editor.commands.run('edit.nudge', { dx: 10, dy: 0 });
    expect(s.kf().tracks!.x!.map((k) => [k.at, k.value])).toEqual([
      [0, 0],
      [0.5, 110],
      [1, 200],
    ]);
    // 离得远就是新的一帧
    s.editor.setAnimationTime({ slideId: s.board, time: 400 + 700 });
    expect(keyframeTarget(s.editor)!.at).toBe(0.7);
  });

  it('关键帧改了宽高、颜色时画布上换一个改过的节点画：中心不动，选区框按改过的大小（#203）', () => {
    const s = setup({
      width: [
        { at: 0, value: 0, easing: 'linear' },
        { at: 1, value: 100 },
      ],
    });
    s.store.transact('color', (tx) => {
      const board = s.store.get(s.board) as ArtboardNode;
      const animations = board.deck!.animations!.map((a) =>
        a.id === 'kf' ? { ...a, colorTracks: { fill: [{ at: 0, value: { r: 0, g: 0, b: 1, a: 1 } }] } } : a,
      );
      tx.update(s.board, { deck: { ...board.deck!, animations } });
    });
    s.editor.setAnimationTime({ slideId: s.board, time: 1400 });
    const pose = s.editor.animationScene()!.poses.get(s.rect)!;
    expect(pose.node!.size).toEqual([200, 100]);
    expect((pose.node as { fill: { color: unknown } }).fill.color).toEqual({ r: 0, g: 0, b: 1, a: 1 });
    // 左上角往左挪 50，中心还在 (150, 150)
    expect(applyToPoint(pose.transform, 0, 0)).toEqual([50, 100]);
    expect(s.editor.displayNode(s.rect)!.size).toEqual([200, 100]);
    const frame = s.editor.selectionFrame({ display: true })!;
    expect(frame.corners[0]).toEqual({ x: 50, y: 100 });
    expect(frame.corners[2]).toEqual({ x: 250, y: 200 });
    // 文档里的节点没变
    expect(s.store.get(s.rect)!.size).toEqual([100, 100]);
  });

  it('时刻在一条动画里的位置：重复播的按第几遍里的位置，不在里面时没有', () => {
    const span = { start: 100, end: 1100, duration: 500, iterations: 2, step: 1 };
    expect(positionInSpan(span, 350)).toBe(0.5);
    expect(positionInSpan(span, 850)).toBe(0.5);
    expect(positionInSpan(span, 1100)).toBe(1);
    expect(positionInSpan(span, 50)).toBeNull();
  });
});

describe('选了几个对象时一起记关键帧（#205）', () => {
  /** 两个矩形各有一条关键帧动画，同时开始，1 秒 */
  function two() {
    const s = scene(ck, [
      [100, 100, 100, 100],
      [400, 100, 100, 100],
    ]);
    const [a, b] = s.rects as [string, string];
    const animations: SlideAnimation[] = [a, b].map((target, i) => ({
      id: `k${i}`,
      target,
      effect: KEYFRAMES_EFFECT,
      start: 'withPrevious',
      duration: 1000,
      delay: 0,
      tracks: {},
    }));
    s.store.transact('animations', (tx) => {
      const board = s.store.get(s.board) as ArtboardNode;
      tx.update(s.board, { deck: { ...board.deck!, animations } });
    });
    s.store.sealHistory();
    const tracksOfAnimation = (id: string): KeyframeTracks =>
      (s.store.get(s.board) as ArtboardNode).deck!.animations!.find((x) => x.id === id)!.tracks ?? {};
    return { ...s, a, b, tracksOfAnimation };
  }

  it('拖动、方向键给每个对象各记一帧，整个拖动一步撤销；有一个记不了时都不记', () => {
    const s = two();
    s.editor.setAnimationTime({ slideId: s.board, time: 500 });
    s.editor.select([s.a, s.b]);
    expect(keyframeTargets(s.editor).map((t) => t.animation.id)).toEqual(['k0', 'k1']);
    expect(keyframeTarget(s.editor)).toBeNull();
    const select = s.editor.tools.get('select')!;
    select.onPointerDown!(pointer({ x: 150, y: 150 }), s.editor);
    select.onPointerMove!(pointer({ x: 170, y: 160 }), s.editor);
    select.onPointerMove!(pointer({ x: 180, y: 170 }), s.editor);
    select.onPointerUp!(pointer({ x: 180, y: 170 }, { down: false }), s.editor);
    for (const id of ['k0', 'k1']) {
      expect(s.tracksOfAnimation(id).x!.map((k) => [k.at, k.value])).toEqual([
        [0, 0],
        [0.5, 30],
      ]);
    }
    // 对象本身没动
    expect(s.store.get(s.b)!.transform[4]).toBe(400);
    s.store.undo();
    expect(s.tracksOfAnimation('k0').x).toBeUndefined();
    expect(s.tracksOfAnimation('k1').x).toBeUndefined();

    s.editor.commands.run('edit.nudge', { dx: 0, dy: 10 });
    expect(s.tracksOfAnimation('k0').y!.at(-1)).toEqual({ at: 0.5, value: 10 });
    expect(s.tracksOfAnimation('k1').y!.at(-1)).toEqual({ at: 0.5, value: 10 });

    // 第二个对象的动画还没开始（晚 800 毫秒）：两个都不记
    s.store.transact('later', (tx) => {
      const board = s.store.get(s.board) as ArtboardNode;
      const animations = board.deck!.animations!.map((x) => (x.id === 'k1' ? { ...x, delay: 800 } : x));
      tx.update(s.board, { deck: { ...board.deck!, animations } });
    });
    expect(keyframeTargets(s.editor)).toEqual([]);
  });
});
