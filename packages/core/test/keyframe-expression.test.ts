import { describe, expect, it } from 'vitest';
import {
  DocStore,
  KEYFRAMES_EFFECT,
  compileExpression,
  createNode,
  effectEasing,
  evaluateExpression,
  expressionEnv,
  scheduleAnimations,
  trackFrames,
  trackPropertyValue,
  validateDocument,
  type ExpressionContext,
  type ExpressionEnv,
  type KeyframeTracks,
  type SlideAnimation,
} from '../src';

const CONTEXT: ExpressionContext = {
  seed: 'anim',
  index: 3,
  layer: { width: 200, height: 100 },
  comp: { width: 1280, height: 720, numLayers: 5 },
};

/** x 轨道：0 秒 0、1 秒 100（匀速），动画 2 秒 */
const TRACKS: KeyframeTracks = {
  x: [
    { at: 0, value: 0, easing: 'linear' },
    { at: 0.5, value: 100 },
  ],
};

function env(time: number, tracks: KeyframeTracks = TRACKS, duration = 2000): ExpressionEnv {
  const keys = tracks.x ?? [];
  return expressionEnv(keys, 'x', time / (duration / 1000), duration, CONTEXT);
}

function run(source: string, time = 0, tracks?: KeyframeTracks): number | string {
  const compiled = compileExpression(source);
  if (!compiled.ok) return `${compiled.error.code}:${compiled.error.detail}`;
  const result = evaluateExpression(compiled.program, env(time, tracks));
  if (!result.ok) return `${result.error.code}:${result.error.detail}`;
  return typeof result.value === 'number' ? Math.round(result.value * 10000) / 10000 : `[${result.value.join(', ')}]`;
}

describe('关键帧的表达式', () => {
  it('算式：优先级、** 右结合、比较、逻辑、三元、字符串拼接比较', () => {
    expect(run('1 + 2 * 3')).toBe(7);
    expect(run('(1 + 2) * 3')).toBe(9);
    expect(run('2 ** 3 ** 2')).toBe(512);
    expect(run('-2 ** 2')).toBe(4);
    expect(run('7 % 3 + 10 / 4')).toBe(3.5);
    expect(run('3 > 2 && 2 >= 2 ? 10 : 20')).toBe(10);
    expect(run('0 || 5')).toBe(5);
    expect(run('!0 + true')).toBe(2);
    expect(run('"a" + 1 === "a1" ? 1 : 0')).toBe(1);
  });

  it('time、value、index、duration 这些名字，Math、thisComp、thisLayer', () => {
    expect(run('time', 0.5)).toBe(0.5);
    expect(run('value', 0.5)).toBe(50);
    expect(run('value + Math.sin(time * 2 * Math.PI) * 10', 0.25)).toBe(35);
    expect(run('index * 10 + duration')).toBe(32);
    expect(run('thisComp.width / 2 + thisComp.numLayers')).toBe(645);
    expect(run('thisLayer.height + thisLayer.index')).toBe(103);
    expect(run('Math.max(1, 5, 3) + Math.round(2.6) + Math.PI', 0)).toBe(11.1416);
    expect(run('degreesToRadians(180) - Math.PI')).toBe(0);
    expect(run('framesToTime(30) + timeToFrames(1)')).toBe(60.5);
  });

  it('语句：var / let / const、赋值和 +=、if else、块、return、注释、省掉的分号；值是最后算的那个', () => {
    expect(
      run(
        `
        // 先算一个振幅
        var amp = 20
        let speed = 2; amp += 5
        /* 多行
           注释 */
        if (time > 1) { amp = 0 } else amp *= 2
        value + amp * speed
      `,
        0.5,
      ),
    ).toBe(150);
    expect(run('const a = 1, b = 2; a + b')).toBe(3);
    expect(run('if (time < 1) return 7; 8', 0.5)).toBe(7);
    expect(run('x = 3\n(x)')).toBe('notFunction:');
  });

  it('linear、ease、easeIn、easeOut：五个参数和三个参数两种写法，超出两头夹住', () => {
    expect(run('linear(time, 0, 2, 0, 100)', 0.5)).toBe(25);
    expect(run('linear(time, 0, 2, 0, 100)', 5)).toBe(100);
    expect(run('linear(0.5, 10, 20)')).toBe(15);
    expect(run('ease(time, 0, 2, 0, 100)', 1)).toBe(50);
    expect(run('ease(time, 0, 2, 0, 100)', 0.5)).toBe(15.625);
    expect(run('easeIn(0.5, 0, 100)')).toBe(37.5);
    expect(run('easeOut(0.5, 0, 100)')).toBe(62.5);
    expect(run('clamp(150, 0, 100) + clamp(-3, 0, 100)')).toBe(100);
  });

  it('wiggle：同一份文件每次一样、幅度不超过给的、平滑、不同属性不一样', () => {
    const at = (t: number, seed = 'anim') =>
      trackPropertyValue(TRACKS, { x: 'wiggle(3, 20)' }, 'x', t / 2, 2000, { ...CONTEXT, seed });
    const values = Array.from({ length: 121 }, (_, i) => at(i / 60) - (i / 60 <= 1 ? (i / 60) * 100 : 100));
    expect(Math.max(...values.map(Math.abs))).toBeLessThanOrEqual(20);
    expect(Math.max(...values.map(Math.abs))).toBeGreaterThan(5);
    // 平滑：相邻两帧差得不多
    for (let i = 1; i < values.length; i++) expect(Math.abs(values[i]! - values[i - 1]!)).toBeLessThan(4);
    expect(at(0.7)).toBe(at(0.7));
    // 不会每 1/3 秒准时回到关键帧的值（梯度噪声在整数点上是 0，wiggle 用的是值噪声）
    const offsets = [1, 2, 3, 4].map((k) => Math.abs(at(k / 3) - Math.min(100, (k / 3) * 100)));
    expect(offsets.filter((d) => d > 0.5).length).toBeGreaterThanOrEqual(3);
    expect(at(0.7, 'other')).not.toBeCloseTo(at(0.7), 3);
  });

  it('loopOut / loopIn：cycle、pingpong、offset、continue；只循环最后几段', () => {
    // 关键帧在 0 秒 0、1 秒 100（动画 2 秒）
    expect(run('loopOut()', 1.25)).toBe(25);
    expect(run('loopOut("cycle")', 1.75)).toBe(75);
    expect(run('loopOut("pingpong")', 1.25)).toBe(75);
    expect(run('loopOut("offset")', 1.5)).toBe(150);
    expect(run('loopOut("continue")', 1.5)).toBe(150);
    expect(run('loopOut()', 0.5)).toBe(50);
    const three: KeyframeTracks = {
      x: [
        { at: 0, value: 0, easing: 'linear' },
        { at: 0.25, value: 100, easing: 'linear' },
        { at: 0.5, value: 50 },
      ],
    };
    // 只循环最后一段（100 → 50）
    expect(run('loopOut("cycle", 1)', 1.25, three)).toBe(75);
    const late: KeyframeTracks = {
      x: [
        { at: 0.5, value: 0, easing: 'linear' },
        { at: 1, value: 100 },
      ],
    };
    expect(run('loopIn("cycle")', 0.5, late)).toBe(50);
    expect(run('loopIn("offset")', 0.5, late)).toBe(-50);
    expect(run('loopOut("bounce")', 1.5)).toBe('badArgument:loopOut');
  });

  it('关键帧：numKeys、key(n).time / value、nearestKey、valueAtTime、velocity', () => {
    expect(run('numKeys')).toBe(2);
    expect(run('key(2).time + key(2).value')).toBe(101);
    expect(run('nearestKey(0.8).index')).toBe(2);
    expect(run('valueAtTime(0.3)')).toBe(30);
    expect(run('velocity', 0.5)).toBe(100);
    expect(run('key(3).value')).toBe('badArgument:key');
  });

  it('random：同一帧同一个值、换一帧换一个；seedRandom(n, true) 每帧都一样；在给的范围里', () => {
    const a = run('random()', 0.5);
    expect(a).toBe(run('random()', 0.5));
    expect(a).not.toBe(run('random()', 0.5 + 1 / 60));
    expect(run('seedRandom(4, true); random(10)', 0.1)).toBe(run('seedRandom(4, true); random(10)', 0.9));
    for (let i = 0; i < 20; i++) {
      const v = run('random(5, 8)', i / 7) as number;
      expect(v).toBeGreaterThanOrEqual(5);
      expect(v).toBeLessThan(8);
    }
    const n = run('noise(time)', 0.4) as number;
    expect(Math.abs(n)).toBeLessThanOrEqual(1);
  });

  it('出错：语法、不认识的名字、不是函数、没有的属性、参数不对、结果不是数、太长、太复杂', () => {
    const syntax = compileExpression('value +');
    expect(syntax.ok).toBe(false);
    if (!syntax.ok) expect(syntax.error).toMatchObject({ code: 'syntax', at: 7 });
    expect(run('1 +* 2')).toBe('syntax:*');
    expect(run('wigle(1, 2)')).toBe('unknownName:wigle');
    expect(run('time(1)')).toBe('notFunction:time');
    expect(run('Math.foo(1)')).toBe('unknownMember:foo');
    expect(run('Math.sin("a")')).toBe('badArgument:Math.sin');
    expect(run('"abc"')).toBe('notNumber:');
    expect(run('1 / 0')).toBe('notNumber:');
    expect(run('1'.repeat(5000))).toBe('tooLong:');
    expect(run('('.repeat(300) + '1' + ')'.repeat(300))).toBe('tooComplex:');
    expect(run('-'.repeat(500) + '1')).toBe('tooComplex:');
    expect(run('('.repeat(50) + '1' + ')'.repeat(50))).toBe(1);
  });

  it('碰不到网页里的东西：没有 eval、window、构造函数、原型', () => {
    expect(run('eval("1")')).toBe('unknownName:eval');
    expect(run('window.alert(1)')).toBe('unknownName:window');
    expect(run('globalThis')).toBe('unknownName:globalThis');
    expect(run('this')).toBe('unknownName:this');
    expect(run('Function("return 1")()')).toBe('unknownName:Function');
    expect(run('Math.constructor')).toBe('unknownMember:constructor');
    expect(run('thisComp.__proto__')).toBe('unknownMember:__proto__');
    expect(run('Math.sin.call(null, 1)')).toBe('unknownMember:call');
    expect(run('key(1).toString()')).toBe('unknownMember:toString');
  });

  it('编成关键帧：有表达式时按时长取点，值按表达式算；只有表达式的 x 也有平移；写错时照关键帧走', () => {
    const frames = trackFrames({}, 1000, { expressions: { x: 'time * 100', rotate: 'wigle(1, 2)' }, context: CONTEXT });
    expect(frames.fx.length).toBe(61);
    expect(frames.move!.find((f) => f.offset === 0.5)!.translate).toBe('50px 0px');
    // rotate 的表达式写错：照关键帧（没有关键帧就是 0）
    expect(frames.fx.every((f) => f.transform === 'rotate(0deg) scale(1)')).toBe(true);
    // 没有表达式、对得齐时照旧一帧编一帧
    expect(
      trackFrames(
        {
          x: [
            { at: 0, value: 0 },
            { at: 1, value: 5 },
          ],
        },
        1000,
      ).fx.length,
    ).toBe(2);
  });

  it('排时间：关键帧效果带上表达式和层序；速度曲线代替效果自带的缓动', () => {
    const boxes = new Map([['a', { x: 0, y: 0, w: 100, h: 100 }]]);
    const base: SlideAnimation = {
      id: 'k',
      target: 'a',
      effect: KEYFRAMES_EFFECT,
      start: 'withPrevious',
      duration: 1000,
      delay: 0,
      tracks: {},
      expressions: { y: 'index * 10' },
    };
    const { steps } = scheduleAnimations([base], {
      slide: { width: 1000, height: 600 },
      boxes,
      layers: { index: new Map([['a', 4]]), count: 6 },
    });
    expect(steps[0]![0]!.move![0]!.translate).toBe('0px 40px');
    expect(steps[0]![0]!.easing).toBe('linear');

    const fly: SlideAnimation = { ...base, effect: 'entrance.fly', expressions: undefined };
    const plain = scheduleAnimations([fly], { slide: { width: 1000, height: 600 }, boxes });
    expect(plain.steps[0]![0]!.easing).toBe(effectEasing('entrance.fly'));
    const curved = scheduleAnimations([{ ...fly, easing: [0.2, 0.8, 0.3, 1.2] }], {
      slide: { width: 1000, height: 600 },
      boxes,
    });
    expect(curved.steps[0]![0]!.easing).toBe('cubic-bezier(0.2, 0.8, 0.3, 1.2)');
    const linear = scheduleAnimations([{ ...base, easing: 'easeIn' }], { slide: { width: 1000, height: 600 }, boxes });
    expect(linear.steps[0]![0]!.easing).toBe('cubic-bezier(0.42, 0, 1, 1)');
    expect(effectEasing('entrance.appear')).toBeNull();
  });

  it('文件校验：表达式只认那几个属性、是字符串、不超长；速度曲线要合法', () => {
    const store = DocStore.create();
    const animation: SlideAnimation = {
      id: '1',
      target: 'a',
      effect: KEYFRAMES_EFFECT,
      start: 'onClick',
      duration: 1000,
      delay: 0,
      expressions: { x: 'wiggle(2, 10)', opacity: 'oops(' },
      easing: [0.1, 0.5, 0.9, 1],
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
    for (const [key, bad] of [
      ['expressions', { color: 'value' }],
      ['expressions', { x: 3 }],
      ['expressions', { x: 'v'.repeat(5000) }],
      ['easing', 'bounce'],
      ['easing', [2, 0, 0, 1]],
    ] as const) {
      const data = JSON.parse(JSON.stringify(store.toJSON()));
      data.nodes[board.id].deck.animations[0][key] = bad;
      expect(() => validateDocument(data)).toThrow();
    }
  });
});
