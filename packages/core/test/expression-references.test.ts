import { describe, expect, it } from 'vitest';
import {
  DocStore,
  ExpressionEvaluator,
  KEYFRAMES_EFFECT,
  UNTIL_CLICK,
  compileExpression,
  createNode,
  cyclesFor,
  easingFunction,
  evaluateExpression,
  framesChannel,
  paintFrames,
  scheduleAnimations,
  slidePoseAt,
  slideTimeline,
  trackFrames,
  trackPropertyValue,
  tracksSource,
  validateDocument,
  type ExpressionContext,
  type ExpressionEnv,
  type Keyframe,
  type KeyframeTracks,
  type ScheduleInput,
  type SlideAnimation,
} from '../src';

const CONTEXT: ExpressionContext = {
  seed: 'anim',
  index: 1,
  layer: { width: 100, height: 100 },
  comp: { width: 1000, height: 600, numLayers: 2 },
};

/** 两个值的属性的环境：value 是 [10, 20] */
function vectorEnv(value: readonly number[] = [10, 20]): ExpressionEnv {
  return {
    time: 1,
    value,
    valueAtTime: () => value,
    keys: [],
    duration: 2,
    index: 1,
    layer: { width: 100, height: 50 },
    comp: { width: 1000, height: 600, numLayers: 3 },
    seed: 7,
  };
}

function run(source: string, env: ExpressionEnv = vectorEnv()): string | number | readonly number[] {
  const compiled = compileExpression(source);
  if (!compiled.ok) return `${compiled.error.code}:${compiled.error.detail}`;
  const result = evaluateExpression(compiled.program, env);
  if (!result.ok) return `${result.error.code}:${result.error.detail}`;
  const round = (v: number): number => Math.round(v * 10000) / 10000;
  return typeof result.value === 'number' ? round(result.value) : result.value.map(round);
}

const scalar = (): ExpressionEnv => ({ ...vectorEnv(), value: 5, valueAtTime: () => 5 });

const linearKeys = (from: number, to: number) => [
  { at: 0, value: from, easing: 'linear' as const },
  { at: 1, value: to },
];

/** 一帧里的旋转角度 */
const rotationOf = (frame: Keyframe | undefined): number =>
  framesChannel(frame ? [{ ...frame, offset: 0 }] : [], 'transform', 0)?.[0] ?? NaN;

describe('表达式的补充（#204）', () => {
  it('数组：字面量、取一位、长度，按位加减、乘除一个数；结果按属性的位数（一个数时每一位都是它）', () => {
    expect(run('[value[0] + 5, value[1] * 2]')).toEqual([15, 40]);
    expect(run('value + [1, 2]')).toEqual([11, 22]);
    expect(run('value * 2')).toEqual([20, 40]);
    expect(run('2 * value')).toEqual([20, 40]);
    expect(run('value / 2')).toEqual([5, 10]);
    expect(run('-value')).toEqual([-10, -20]);
    expect(run('7')).toEqual([7, 7]);
    expect(run('[1, 2, 3]')).toEqual([1, 2]);
    expect(run('[1]')).toBe('notNumber:');
    expect(run('[3, 4].length', scalar())).toBe(2);
    expect(run('[1, 2] == [1, 2]', scalar())).toBe(1);
    expect(run('[1, 2][5]', scalar())).toBe('badArgument:[]');
    expect(run('[1, 2]', scalar())).toBe('notNumber:');
    expect(run('[1, 2] < 3', scalar())).toBe('badArgument:<');
  });

  it('向量的函数：add、sub、mul、div、length、normalize、dot；linear、clamp、random 认数组', () => {
    expect(run('add([1, 2], [3])')).toEqual([4, 2]);
    expect(run('sub([5, 5], [1, 2])')).toEqual([4, 3]);
    expect(run('mul([1, 2], 3)')).toEqual([3, 6]);
    expect(run('div([3, 6], 3)')).toEqual([1, 2]);
    expect(run('length([3, 4])', scalar())).toBe(5);
    expect(run('length([1, 1], [4, 5])', scalar())).toBe(5);
    expect(run('normalize([3, 4])')).toEqual([0.6, 0.8]);
    expect(run('dot([1, 2], [3, 4])', scalar())).toBe(11);
    expect(run('linear(0.5, [0, 0], [10, 20])')).toEqual([5, 10]);
    expect(run('linear(time, 0, 2, [0, 0], [10, 20])')).toEqual([5, 10]);
    expect(run('clamp([-5, 50], 0, 10)')).toEqual([0, 10]);
    const r = run('random([10, 20])') as number[];
    expect(r[0]).toBeGreaterThanOrEqual(0);
    expect(r[0]).toBeLessThan(10);
    expect(r[1]).toBeLessThan(20);
    // 抖动：两位各抖各的，都在幅度以内
    const w = run('wiggle(1, 10)') as number[];
    expect(Math.abs(w[0]! - 10)).toBeLessThanOrEqual(10);
    expect(Math.abs(w[1]! - 20)).toBeLessThanOrEqual(10);
    expect(w[0]! - 10).not.toBeCloseTo(w[1]! - 20, 3);
  });

  it('两个值的属性：位置一起写时 value 是 [x, y]，X、Y 各自的表达式不算；大小的表达式改宽高', () => {
    const tracks: KeyframeTracks = { x: linearKeys(0, 100), y: linearKeys(0, 50), width: linearKeys(0, 100) };
    const expressions = { position: '[value[0] + 10, value[1] * 2]', x: 'value + 999' };
    expect(trackPropertyValue(tracks, expressions, 'x', 0.5, 1000)).toBe(60);
    expect(trackPropertyValue(tracks, expressions, 'y', 0.5, 1000)).toBe(50);
    const frames = trackFrames(tracks, 1000, { expressions });
    expect(frames.move!.find((f) => f.offset === 0.5)!.translate).toBe('60px 50px');
    // 写错时照关键帧
    expect(trackPropertyValue(tracks, { position: '[1' }, 'x', 0.5, 1000)).toBe(50);
    const paint = paintFrames(tracks, undefined, 1000, { expressions: { size: 'value * 2' } })!;
    expect(paint.find((f) => f.offset === 0.5)).toMatchObject({ width: 100, height: 0 });
  });

  it('自己的别的属性：rotation、thisLayer.transform.scale[0]；互相引用时两个都照关键帧，报 cycle', () => {
    const tracks: KeyframeTracks = { rotate: linearKeys(0, 90) };
    const expressions = { scaleX: '1 + rotation / 90', scaleY: 'thisLayer.transform.scale[0] * 2' };
    expect(trackPropertyValue(tracks, expressions, 'scaleX', 0.5, 1000, CONTEXT)).toBe(1.5);
    expect(trackPropertyValue(tracks, expressions, 'scaleY', 0.5, 1000, CONTEXT)).toBe(3);
    const loop = { rotate: 'transform.scale[0] * 10', scaleX: 'rotation / 10' };
    expect(trackPropertyValue(tracks, loop, 'rotate', 0.5, 1000, CONTEXT)).toBe(45);
    expect(trackPropertyValue(tracks, loop, 'scaleX', 0.5, 1000, CONTEXT)).toBe(1);
    const evaluator = new ExpressionEvaluator(tracksSource(tracks), loop, 1000, CONTEXT);
    expect(evaluator.error('rotate', 0.5)?.code).toBe('cycle');
    expect(evaluator.error('scaleX', 0.5)?.code).toBe('cycle');
  });

  describe('别的对象（thisComp.layer）', () => {
    const input: ScheduleInput = {
      slide: { width: 1000, height: 600 },
      boxes: new Map([
        ['a', { x: 0, y: 0, w: 100, h: 100 }],
        ['b', { x: 200, y: 0, w: 50, h: 50 }],
        ['c', { x: 400, y: 0, w: 50, h: 50 }],
      ]),
      layers: {
        index: new Map([
          ['b', 1],
          ['a', 2],
          ['c', 3],
        ]),
        count: 3,
      },
      names: new Map([
        ['a', 'Alpha'],
        ['b', 'Beta'],
        ['c', 'Gamma'],
      ]),
    };
    const keyframes = (id: string, target: string, patch: Partial<SlideAnimation>): SlideAnimation => ({
      id,
      target,
      effect: KEYFRAMES_EFFECT,
      start: 'withPrevious',
      duration: 1000,
      delay: 0,
      tracks: {},
      ...patch,
    });
    const spinB = keyframes('kb', 'b', { tracks: { rotate: linearKeys(0, 360) } });
    const fxOf = (animations: SlideAnimation[], id: string): Keyframe[] =>
      scheduleAnimations(animations, input)
        .steps.flat()
        .find((s) => s.source === id)!.fx!;
    const at = (frames: Keyframe[], offset: number): number =>
      rotationOf(frames.find((f) => Math.abs((f.offset as number) - offset) < 1e-6));

    it('按名字、按层序拿到同一时刻的值（列表里排在前面也行）；晚开始的对上它开始以后的时刻；valueAtTime 往前看', () => {
      const follow = keyframes('ka', 'a', { expressions: { rotate: 'thisComp.layer("Beta").transform.rotation' } });
      expect(at(fxOf([follow, spinB], 'ka'), 0.5)).toBe(180);
      const byIndex = { ...follow, expressions: { rotate: 'thisComp.layer(1).rotation + 1' } };
      expect(at(fxOf([byIndex, spinB], 'ka'), 0.25)).toBe(91);
      // 晚 0.5 秒开始：它的 0 秒是 Beta 的 0.5 秒；Beta 转完以后停在 360
      const late = { ...follow, delay: 500 };
      expect(at(fxOf([spinB, late], 'ka'), 0)).toBe(180);
      expect(at(fxOf([spinB, late], 'ka'), 1)).toBe(360);
      const echo = {
        ...follow,
        expressions: { rotate: 'thisComp.layer("Beta").transform.rotation.valueAtTime(time - 0.25)' },
      };
      expect(at(fxOf([echo, spinB], 'ka'), 0.5)).toBe(90);
      // 名字和大小
      const sized = {
        ...follow,
        expressions: { rotate: 'thisComp.layer("Beta").width + thisComp.layer("Beta").index' },
      };
      expect(at(fxOf([sized, spinB], 'ka'), 0)).toBe(51);
    });

    it('别的效果挪动的也算（飞入）；找不到对象时照关键帧', () => {
      const fly: SlideAnimation = { ...keyframes('fb', 'b', {}), effect: 'entrance.fly', direction: 'left' };
      const follow = keyframes('ka', 'a', { expressions: { x: 'thisComp.layer("Beta").position[0]' } });
      const { steps } = scheduleAnimations([fly, follow], input);
      const flyMove = steps[0]!.find((s) => s.source === 'fb')!.move!;
      const move = steps[0]!.find((s) => s.source === 'ka')!.move!;
      const xOf = (frame: Keyframe): number => framesChannel([{ ...frame, offset: 0 }], 'translate', 0)![0]!;
      expect(xOf(move[0]!)).toBe(xOf(flyMove[0]!));
      expect(xOf(move[move.length - 1]!)).toBe(0);
      const missing = keyframes('ka', 'a', { expressions: { rotate: 'thisComp.layer("Delta").rotation + 5' } });
      expect(fxOf([missing], 'ka').every((f) => rotationOf(f) === 0)).toBe(true);
    });

    it('一个接一个地引用（Gamma 跟 Beta、Beta 跟 Alpha）按依赖的先后编；互相引用的照关键帧', () => {
      const alpha = keyframes('ka', 'a', { tracks: { rotate: linearKeys(0, 90) } });
      const beta = keyframes('kb', 'b', { expressions: { rotate: 'thisComp.layer("Alpha").rotation' } });
      const gamma = keyframes('kc', 'c', { expressions: { rotate: 'thisComp.layer("Beta").rotation * 2' } });
      expect(at(fxOf([gamma, beta, alpha], 'kc'), 1)).toBe(180);
      expect(at(fxOf([gamma, beta, alpha], 'kb'), 0.5)).toBe(45);
      const a = keyframes('ka', 'a', {
        tracks: { rotate: [{ at: 0, value: 30 }] },
        expressions: { rotate: 'thisComp.layer("Beta").rotation' },
      });
      const b = keyframes('kb', 'b', {
        tracks: { rotate: [{ at: 0, value: 60 }] },
        expressions: { rotate: 'thisComp.layer("Alpha").rotation' },
      });
      expect(fxOf([a, b], 'ka').every((f) => rotationOf(f) === 30)).toBe(true);
      expect(fxOf([a, b], 'kb').every((f) => rotationOf(f) === 60)).toBe(true);
      // 用名字找到自己：当成 thisLayer
      const own = keyframes('ka', 'a', {
        tracks: { rotate: linearKeys(0, 90) },
        expressions: { scaleX: '1 + thisComp.layer("Alpha").rotation / 90' },
      });
      const half = fxOf([own], 'ka').find((f) => f.offset === 0.5)!;
      expect(half.transform).toBe('rotate(45deg) scale(1.5, 1)');
    });
  });

  describe('重复播放时 time 接着走', () => {
    const boxes = new Map([['a', { x: 0, y: 0, w: 100, h: 100 }]]);
    const spin: SlideAnimation = {
      id: 's',
      target: 'a',
      effect: KEYFRAMES_EFFECT,
      start: 'withPrevious',
      duration: 1000,
      delay: 0,
      tracks: {},
      expressions: { rotate: 'time * 90' },
      repeat: 3,
    };
    const input = { slide: { width: 1000, height: 600 }, boxes };

    it('几遍连着编成一段：最后转到 270°，画布上 2.5 秒时是 225°；没有表达式时照旧一遍一遍地播', () => {
      const schedule = scheduleAnimations([spin], input);
      const item = schedule.steps[0]![0]!;
      expect(item).toMatchObject({ cycles: 3, iterations: 3, duration: 1000, easing: 'linear' });
      expect(rotationOf(item.fx![item.fx!.length - 1])).toBe(270);
      const timeline = slideTimeline(schedule);
      expect(timeline.spans.get('s')).toMatchObject({ duration: 1000, iterations: 3, end: 3000 });
      expect(slidePoseAt(schedule, timeline, 2500).get('a')!.rotate).toBeCloseTo(225, 2);
      expect(slidePoseAt(schedule, timeline, 3000).get('a')!.rotate).toBeCloseTo(270, 2);
      const plain = scheduleAnimations(
        [{ ...spin, expressions: undefined, tracks: { rotate: linearKeys(0, 90) } }],
        input,
      );
      expect(plain.steps[0]![0]!.cycles).toBeUndefined();
    });

    it('一直重复到单击：编一段 30 秒的，画布上第一遍末尾是 90°；每一遍的速度曲线算进去', () => {
      const schedule = scheduleAnimations([{ ...spin, repeat: UNTIL_CLICK }], input);
      expect(schedule.steps[0]![0]!).toMatchObject({ cycles: 30, loop: true });
      const timeline = slideTimeline(schedule);
      expect(slidePoseAt(schedule, timeline, 500).get('a')!.rotate).toBeCloseTo(45, 2);
      expect(slidePoseAt(schedule, timeline, 1000).get('a')!.rotate).toBeCloseTo(90, 2);
      const curved: SlideAnimation = {
        ...spin,
        tracks: { x: linearKeys(0, 100) },
        expressions: { x: 'value' },
        easing: 'easeIn',
        repeat: 2,
      };
      const item = scheduleAnimations([curved], input).steps[0]![0]!;
      expect(item.easing).toBe('linear');
      const quarter = item.move!.find((f) => f.offset === 0.25)!;
      expect(quarter.translate).toBe(`${Math.round(easingFunction('easeIn')(0.5) * 10000) / 100}px 0px`);
    });

    it('cyclesFor：能全编进 30 秒就全编，不能时分成能整除的几段，分不了不连着编', () => {
      expect(cyclesFor(500, 3, false)).toBe(3);
      expect(cyclesFor(1000, 50, false)).toBe(25);
      expect(cyclesFor(1000, 97, false)).toBe(1);
      expect(cyclesFor(1000, 1, true)).toBe(30);
      expect(cyclesFor(40000, 2, false)).toBe(1);
      expect(cyclesFor(1000, 1, false)).toBe(1);
    });
  });

  describe('别的效果上的表达式', () => {
    const boxes = new Map([['a', { x: 100, y: 100, w: 100, h: 100 }]]);
    const input = { slide: { width: 1000, height: 600 }, boxes };
    const effect = (id: string, expressions: SlideAnimation['expressions'], patch: Partial<SlideAnimation> = {}) =>
      scheduleAnimations(
        [{ id: 'e', target: 'a', effect: id, start: 'withPrevious', duration: 1000, delay: 0, expressions, ...patch }],
        input,
      ).steps[0]![0]!;

    it('value 是效果本来的值：旋转加 10°、淡入减半；效果自带的缓动照样套在整串上', () => {
      const spin = effect('emphasis.spin', { rotate: 'value + 10' });
      expect(rotationOf(spin.fx!.find((f) => f.offset === 0.5))).toBe(190);
      expect(spin.easing).toBe(effect('emphasis.spin', undefined).easing);
      const fade = effect('entrance.fade', { opacity: 'value * 0.5' });
      expect(fade.fx!.find((f) => f.offset === 0.5)!.opacity).toBe(0.25);
      expect(fade.fx!.every((f) => f.transform === undefined)).toBe(true);
    });

    it('飞入加旋转：挪动照旧，多了旋转；擦除加不透明度：裁剪在新的点上照原来的插出来', () => {
      const fly = effect('entrance.fly', { rotate: 'time * 90' }, { direction: 'left' });
      const plain = effect('entrance.fly', undefined, { direction: 'left' });
      expect(fly.move![0]!.translate).toBe(plain.move![0]!.translate);
      expect(rotationOf(fly.fx!.find((f) => f.offset === 1))).toBe(90);
      const wipe = effect('entrance.wipe', { opacity: '0.5' }, { direction: 'left' });
      expect(wipe.fx!.find((f) => f.offset === 0.5)).toMatchObject({ clipPath: 'inset(0% 50% 0% 0%)', opacity: 0.5 });
      // 宽高、圆角的表达式在别的效果上不算
      expect(effect('entrance.fade', { width: 'value + 10' }).fx!.length).toBe(2);
    });

    it('重复播放时几遍连着编，缓动算进去', () => {
      const spin = effect('emphasis.spin', { rotate: 'value + time * 10' }, { repeat: 2 });
      expect(spin).toMatchObject({ cycles: 2, easing: 'linear' });
      expect(rotationOf(spin.fx![spin.fx!.length - 1])).toBe(380);
    });
  });

  it('文件校验：位置、缩放、大小的表达式能存', () => {
    const store = DocStore.create();
    const animation: SlideAnimation = {
      id: '1',
      target: 'a',
      effect: 'entrance.fly',
      start: 'onClick',
      duration: 1000,
      delay: 0,
      expressions: { position: 'wiggle(2, 10)', scale: '[1, 1]', size: 'value' },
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

describe('表达式的再补充（#208）：坐标和朝向', () => {
  /** 外框在 (50, 20)、100 × 100 的对象 */
  const PLACED: ExpressionContext = { ...CONTEXT, layer: { width: 100, height: 100, x: 50, y: 20 } };
  const constant = (v: number) => [
    { at: 0, value: v, easing: 'linear' as const },
    { at: 1, value: v },
  ];

  it('toComp：对象里的一点换到这一页上，算上位移、绕中心的缩放和旋转；fromComp 换回来', () => {
    // 往右挪 10、横向放大一倍、顺时针转 90°：右边中点 (100, 50) 离中心 (50, 0) → 放大 (100, 0) → 转成 (0, 100)
    const tracks: KeyframeTracks = { x: constant(10), scaleX: constant(2), rotate: constant(90) };
    const at = (expression: string) =>
      trackPropertyValue(tracks, { cornerRadius: expression }, 'cornerRadius', 0.5, 1000, PLACED);
    expect(at('toComp([100, 50])[0]')).toBeCloseTo(110, 6);
    expect(at('toComp([100, 50])[1]')).toBeCloseTo(170, 6);
    // 写在最外面和 thisLayer.toComp 一样
    expect(at('thisLayer.toComp([0, 0])[0]')).toBeCloseTo(at('toComp([0, 0])[0]'), 6);
    expect(at('fromComp(toComp([30, 40]))[0]')).toBeCloseTo(30, 6);
    expect(at('fromComp(toComp([30, 40]))[1]')).toBeCloseTo(40, 6);
    // 没有动画、没给位置时就是外框里的点
    expect(trackPropertyValue({}, { cornerRadius: 'toComp([5, 6])[1]' }, 'cornerRadius', 0, 1000, CONTEXT)).toBe(6);
  });

  it('sourceRectAtTime：左上角 0、宽高算上大小的动画；lookAt：从一点看向另一点的角度', () => {
    const tracks: KeyframeTracks = { width: linearKeys(0, 100) };
    const at = (expression: string) =>
      trackPropertyValue(tracks, { cornerRadius: expression }, 'cornerRadius', 0.5, 1000, PLACED);
    expect(at('sourceRectAtTime().width')).toBe(150);
    expect(at('sourceRectAtTime(time).height + sourceRectAtTime().left')).toBe(100);
    expect(at('sourceRectAtTime(1).width')).toBe(200);
    expect(run('lookAt([0, 0], [10, 10])', scalar())).toBe(45);
    expect(run('lookAt([0, 0], [-5, 0])', scalar())).toBe(180);
    expect(run('lookAt(1, [1, 2])', scalar())).toBe('badArgument:lookAt');
  });

  it('别的对象的 toComp：按它在这一页上的位置算（指针转向另一个对象这类）', () => {
    const input: ScheduleInput = {
      slide: { width: 1000, height: 600 },
      boxes: new Map([
        ['a', { x: 0, y: 0, w: 100, h: 100 }],
        ['b', { x: 200, y: 50, w: 50, h: 50 }],
      ]),
      layers: {
        index: new Map([
          ['b', 1],
          ['a', 2],
        ]),
        count: 2,
      },
      names: new Map([
        ['a', 'Arrow'],
        ['b', 'Ball'],
      ]),
    };
    const point: SlideAnimation = {
      id: 'ka',
      target: 'a',
      effect: KEYFRAMES_EFFECT,
      start: 'withPrevious',
      duration: 1000,
      delay: 0,
      tracks: {},
      // 箭头的中心看向球的中心：(50, 50) → (225, 75)
      expressions: {
        rotate: 'lookAt(toComp([50, 50]), thisComp.layer("Ball").toComp([25, 25]))',
      },
    };
    const fx = scheduleAnimations([point], input)
      .steps.flat()
      .find((s) => s.source === 'ka')!.fx!;
    const expected = (Math.atan2(25, 175) * 180) / Math.PI;
    expect(rotationOf(fx[0])).toBeCloseTo(expected, 1);
  });
});
