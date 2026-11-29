import { describe, expect, it } from 'vitest';
import {
  DocStore,
  UNTIL_CLICK,
  animationClicks,
  animationStep,
  createNode,
  finestTextUnit,
  groupOf,
  partFx,
  repeatOf,
  scheduleAnimations,
  stepDuration,
  textSegments,
  validateDocument,
  type Rect,
  type SlideAnimation,
  type TextPartBox,
} from '../src';

const SLIDE = { width: 1280, height: 720 };
const slice = (text: string, ranges: { start: number; end: number }[]) => ranges.map((r) => text.slice(r.start, r.end));

let counter = 0;
function anim(target: string, effect: string, patch: Partial<SlideAnimation> = {}): SlideAnimation {
  return { id: `t${counter++}`, target, effect, start: 'onClick', duration: 500, delay: 0, ...patch };
}

describe('文字按单位拆开', () => {
  it('段落：去掉两头的空白，空段不算', () => {
    const text = '  第一段 \n\n第二段\n   \nlast';
    expect(slice(text, textSegments(text, 'paragraph'))).toEqual(['第一段', '第二段', 'last']);
  });

  it('逐字：一个表情、一个带组合符号的字不劈开，空白不算', () => {
    const text = 'a b👍🏽é\n中';
    expect(slice(text, textSegments(text, 'char'))).toEqual(['a', 'b', '👍🏽', 'é', '中']);
  });

  it('按词：英文按空格，标点贴在紧挨着的词上，中文按词典切', () => {
    const text = 'Hello, world! "Quoted" ok';
    expect(slice(text, textSegments(text, 'word'))).toEqual(['Hello,', 'world!', '"Quoted"', 'ok']);
    const chinese = textSegments('今天天气很好。', 'word');
    // 切成了好几个词，最后的句号贴在最后一个词上，合起来还是原文
    expect(chinese.length).toBeGreaterThan(1);
    expect(slice('今天天气很好。', chinese).join('')).toBe('今天天气很好。');
    expect(slice('今天天气很好。', chinese).at(-1)!.endsWith('。')).toBe(true);
  });

  it('每部分属于哪一组：按开头落在哪一组里，哪组都不在的自己一组', () => {
    expect(
      groupOf(
        [
          { start: 0, end: 1 },
          { start: 1, end: 2 },
          { start: 5, end: 6 },
          { start: 9, end: 10 },
        ],
        [
          { start: 0, end: 3 },
          { start: 4, end: 8 },
        ],
      ),
    ).toEqual([0, 0, 1, 2]);
  });
});

describe('文本动画的时间安排', () => {
  const box: Rect = { x: 100, y: 100, w: 400, h: 100 };
  // 两段，第一段两个字、第二段一个字
  const parts: TextPartBox[] = [
    { id: 'p0', box: { x: 100, y: 100, w: 50, h: 40 }, paragraph: 0, word: 0 },
    { id: 'p1', box: { x: 150, y: 100, w: 50, h: 40 }, paragraph: 0, word: 0 },
    { id: 'p2', box: { x: 100, y: 160, w: 50, h: 40 }, paragraph: 1, word: 1 },
  ];
  const input = { slide: SLIDE, boxes: new Map([['t', box]]), parts: new Map([['t', parts]]) };

  it('逐字：每部分错开间隔，先藏起来的是各部分，不是整个对象', () => {
    const schedule = scheduleAnimations(
      [anim('t', 'entrance.fade', { start: 'withPrevious', textUnit: 'char', textDelay: 100 })],
      input,
    );
    expect(schedule.steps[0]!.map((a) => [a.part, a.start])).toEqual([
      ['p0', 0],
      ['p1', 100],
      ['p2', 200],
    ]);
    expect(schedule.hiddenAtStart).toEqual([]);
    expect(schedule.hiddenPartsAtStart).toEqual(['p0', 'p1', 'p2']);
    // 最后一部分开始 200 毫秒、播 500 毫秒
    expect(stepDuration(schedule.steps[0]!)).toBe(700);
  });

  it('按段落：同一段的几部分一起播，飞入按这一段的外框算；"上一动画之后"等最后一组播完', () => {
    const schedule = scheduleAnimations(
      [
        anim('t', 'entrance.fly', { start: 'withPrevious', textUnit: 'paragraph', direction: 'left' }),
        anim('t', 'emphasis.pulse', { start: 'afterPrevious' }),
      ],
      input,
    );
    const step = schedule.steps[0]!;
    expect(step.slice(0, 3).map((a) => [a.part, a.start])).toEqual([
      ['p0', 0],
      ['p1', 0],
      ['p2', 300],
    ]);
    // 第一段的外框是 x 100–200：从左边飞进来要挪 200；两部分挪得一样多
    expect(step[0]!.move![0]!.translate).toBe('-200px 0px');
    expect(step[1]!.move![0]!.translate).toBe('-200px 0px');
    // 整体的强调在最后一段（300 开始）播完以后：800；它作用于整个对象
    expect(step[3]!.part).toBeUndefined();
    expect(step[3]!.start).toBe(800);
    // 同一段的两部分记着一起播的是哪几部分；第二段只有一部分，不记
    expect(step[0]!.group).toEqual(['p0', 'p1']);
    expect(step[2]!.group).toBeUndefined();
  });

  it('一组一起播的几部分：缩放旋转绕整组的中心，擦除按整组的范围', () => {
    const part = { x: 50, y: 0, w: 50, h: 40 };
    const group = { x: 0, y: 0, w: 100, h: 40 };
    const zoom = partFx(
      [
        { transform: 'scale(0.3)', opacity: 0 },
        { transform: 'scale(1)', opacity: 1 },
      ],
      part,
      group,
    );
    // 整组的中心 (50, 20) 在这一部分的左边缘上
    expect(zoom.map((f) => f.transformOrigin)).toEqual(['0px 20px', '0px 20px']);
    expect(zoom[0]!.opacity).toBe(0);
    // 从左擦入：整组从全裁掉到全显示。左边一直伸出到整组的左边缘（-50）；右边一开始裁掉 100，
    // 和左边加起来正好是这一部分的宽度（看不见），最后裁掉 0。线性插值到一半时右边裁掉 50，露出 -50～0，
    // 这一部分还看不见——和整组擦到一半、只露出左边那一部分一致
    const wipe = partFx([{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }], part, group);
    expect(wipe.map((f) => f.clipPath)).toEqual(['inset(0px 100px 0px -50px)', 'inset(0px 0px 0px -50px)']);
    // 不是一组时原点写成自己的中心，擦除不变
    const alone = partFx([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], part, null);
    expect(alone.map((f) => f.transformOrigin)).toEqual(['50% 50%', '50% 50%']);
    expect(partFx([{ clipPath: 'inset(0 100% 0 0)' }], part, null)[0]!.clipPath).toBe('inset(0 100% 0 0)');
    // 只有透明度的效果不加原点
    expect(partFx([{ opacity: 0 }, { opacity: 1 }], part, group)[0]!.transformOrigin).toBeUndefined();
  });

  it('没有拆开的部分（不是文本、拆不了）时整体播放；动作路径不拆', () => {
    const plain = scheduleAnimations([anim('t', 'entrance.fade', { textUnit: 'char' })], {
      slide: SLIDE,
      boxes: input.boxes,
    });
    expect(plain.steps[1]!.map((a) => a.part)).toEqual([undefined]);
    expect(plain.hiddenAtStart).toEqual(['t']);
    const motion = anim('t', 'motion.line', {
      textUnit: 'char',
      path: {
        closed: false,
        anchors: [
          { x: 0, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
          { x: 100, y: 0, inX: 100, inY: 0, outX: 100, outY: 0 },
        ],
      },
    });
    expect(scheduleAnimations([motion], input).steps[1]!.map((a) => a.part)).toEqual([undefined]);
    expect(finestTextUnit([motion], 't')).toBeNull();
    expect(
      finestTextUnit(
        [anim('t', 'entrance.fade', { textUnit: 'word' }), anim('t', 'exit.fade', { textUnit: 'char' })],
        't',
      ),
    ).toBe('char');
  });

  it('重复：播几遍算进时长，一直重复到单击时按一遍排时间', () => {
    expect(repeatOf(anim('t', 'emphasis.pulse', { repeat: 3 }))).toEqual({ iterations: 3, loop: false });
    expect(repeatOf(anim('t', 'emphasis.pulse', { repeat: UNTIL_CLICK }))).toEqual({ iterations: 1, loop: true });
    const schedule = scheduleAnimations(
      [
        anim('t', 'emphasis.pulse', { start: 'withPrevious', repeat: 3 }),
        anim('t', 'emphasis.spin', { start: 'afterPrevious', repeat: UNTIL_CLICK }),
        anim('t', 'emphasis.flash', { start: 'afterPrevious' }),
        anim('t', 'entrance.appear', { start: 'afterPrevious', repeat: 5 }),
      ],
      { slide: SLIDE, boxes: input.boxes },
    );
    const [pulse, spin, flash, appear] = schedule.steps[0]!;
    expect(pulse).toMatchObject({ start: 0, duration: 500, iterations: 3 });
    expect(spin).toMatchObject({ start: 1500, loop: true });
    expect(flash!.start).toBe(2000);
    // 瞬间完成的效果不重复
    expect(appear!.iterations).toBeUndefined();
    expect(stepDuration([pulse!])).toBe(1500);
  });
});

describe('文件校验', () => {
  function documentWith(patch: Record<string, unknown>, deckPatch: Record<string, unknown> = {}) {
    const store = DocStore.create();
    const board = store.transact('board', (tx) =>
      tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [100, 100],
          fill: null,
          deck: { order: 'a0', notes: '' },
        }),
      ),
    );
    const data = JSON.parse(JSON.stringify(store.toJSON()));
    data.nodes[board.id].deck = {
      ...data.nodes[board.id].deck,
      ...deckPatch,
      animations: [
        { id: 'a', target: 'x', effect: 'entrance.fade', start: 'onClick', duration: 1, delay: 0, ...patch },
      ],
    };
    return data;
  }

  it('认得文字单位、间隔、重复和自动翻页', () => {
    expect(() =>
      validateDocument(documentWith({ textUnit: 'char', textDelay: 80, repeat: UNTIL_CLICK }, { advance: 5000 })),
    ).not.toThrow();
    expect(() => validateDocument(documentWith({ repeat: 4 }))).not.toThrow();
    for (const bad of [
      { textUnit: 'line' },
      { textDelay: -1 },
      { repeat: 0 },
      { repeat: 2.5 },
      { repeat: 'forever' },
    ]) {
      expect(() => validateDocument(documentWith(bad))).toThrow(/badNode/);
    }
    expect(() => validateDocument(documentWith({}, { advance: -5 }))).toThrow(/badNode/);
    expect(() => validateDocument(documentWith({}, { advance: 'soon' }))).toThrow(/badNode/);
  });
});

describe('按段落每段单击一次', () => {
  const box: Rect = { x: 100, y: 100, w: 400, h: 200 };
  const parts: TextPartBox[] = [0, 1, 2].map((i) => ({
    id: `p${i}`,
    box: { x: 100, y: 100 + i * 60, w: 300, h: 40 },
    paragraph: i,
    word: i,
  }));
  const input = {
    slide: SLIDE,
    boxes: new Map([
      ['t', box],
      ['r', box],
    ]),
    parts: new Map([['t', parts]]),
  };

  it('第一段按自己的开始方式，后面每段各占一步、都先等延迟；后面"与上一动画同时"跟着最后一段', () => {
    const schedule = scheduleAnimations(
      [
        anim('t', 'entrance.fade', { textUnit: 'paragraph', paragraphClick: true, delay: 100 }),
        anim('r', 'emphasis.pulse', { start: 'withPrevious' }),
        anim('r', 'emphasis.spin', { start: 'afterPrevious' }),
      ],
      input,
    );
    // 第 0 步空着；第 1 步第一段；第 2 步第二段；第 3 步第三段，连同跟着它的两条
    expect(schedule.steps).toHaveLength(4);
    expect(schedule.steps[1]!.map((a) => [a.part, a.start])).toEqual([['p0', 100]]);
    expect(schedule.steps[2]!.map((a) => [a.part, a.start])).toEqual([['p1', 100]]);
    expect(schedule.steps[3]!.map((a) => [a.part ?? a.target, a.start])).toEqual([
      ['p2', 100],
      ['r', 100],
      ['r', 600],
    ]);
  });

  it('只对按段落有用；不是文本（拆不开）时整体占一步', () => {
    expect(animationClicks(anim('t', 'entrance.fade', { textUnit: 'paragraph', paragraphClick: true }), 3)).toBe(3);
    expect(animationClicks(anim('t', 'entrance.fade', { textUnit: 'char', paragraphClick: true }), 3)).toBe(1);
    expect(animationClicks(anim('t', 'entrance.fade', { textUnit: 'paragraph' }), 3)).toBe(1);
    expect(animationClicks(anim('t', 'entrance.fade', { textUnit: 'paragraph', paragraphClick: true }), 0)).toBe(1);
    const whole = scheduleAnimations([anim('t', 'entrance.fade', { textUnit: 'paragraph', paragraphClick: true })], {
      slide: SLIDE,
      boxes: input.boxes,
    });
    expect(whole.steps).toHaveLength(2);
  });

  it('算第几步时把前面动画多占的单击算上', () => {
    const list = [
      anim('t', 'entrance.fade', { id: 'a', textUnit: 'paragraph', paragraphClick: true }),
      anim('r', 'emphasis.pulse', { id: 'b' }),
      anim('r', 'emphasis.spin', { id: 'c', start: 'withPrevious' }),
    ];
    const clicks = (a: SlideAnimation) => animationClicks(a, a.target === 't' ? 3 : 0);
    expect(animationStep(list, 'a', () => true, clicks)).toBe(1);
    // 第一条占第 1–3 次单击，第二条是第 4 次
    expect(animationStep(list, 'b', () => true, clicks)).toBe(4);
    expect(animationStep(list, 'c', () => true, clicks)).toBe(4);
    // 不给 clicks 时和以前一样
    expect(animationStep(list, 'b', () => true)).toBe(2);
    // 和排出来的步骤一致
    const schedule = scheduleAnimations(list, input);
    expect(schedule.steps[4]!.map((a) => a.target)).toEqual(['r', 'r']);
  });

  it('文件校验：每段单击一次、循环播放', () => {
    const store = DocStore.create();
    const data = JSON.parse(JSON.stringify(store.toJSON()));
    data.nodes[data.rootId].loop = true;
    expect(() => validateDocument(data)).not.toThrow();
    data.nodes[data.rootId].loop = 'yes';
    expect(() => validateDocument(data)).toThrow(/badNode/);
  });
});
