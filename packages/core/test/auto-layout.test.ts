import { describe, expect, it } from 'vitest';
import {
  computeLayout,
  inferLayout,
  isAutoLayout,
  isItemSizing,
  isLayoutLimits,
  type AutoLayout,
  type LayoutItem,
} from '../src';

const layout = (patch: Partial<AutoLayout> = {}): AutoLayout => ({
  direction: 'horizontal',
  gap: 10,
  padding: [5, 20, 5, 20],
  justify: 'start',
  align: 'start',
  sizing: { h: 'fixed', v: 'fixed' },
  ...patch,
});
const item = (id: string, width: number, height: number, sizing: Partial<LayoutItem['sizing']> = {}): LayoutItem => ({
  id,
  width,
  height,
  sizing: { h: 'fixed', v: 'fixed', ...sizing },
});
const items = [item('a', 40, 20), item('b', 60, 30), item('c', 20, 10)];

describe('自动布局的计算', () => {
  it('横排：从左内边距开始，一个接一个，间距 10；交叉轴靠上', () => {
    const r = computeLayout([300, 100], layout(), items);
    expect(r.size).toEqual([300, 100]);
    expect(r.boxes.get('a')).toEqual({ x: 20, y: 5, w: 40, h: 20 });
    expect(r.boxes.get('b')).toEqual({ x: 70, y: 5, w: 60, h: 30 });
    expect(r.boxes.get('c')).toEqual({ x: 140, y: 5, w: 20, h: 10 });
  });

  it('包住内容：画框的大小等于内容加内边距', () => {
    const r = computeLayout([300, 100], layout({ sizing: { h: 'hug', v: 'hug' } }), items);
    // 40 + 60 + 20 + 两个间距 20 + 左右内边距 40；高 30 + 上下 10
    expect(r.size).toEqual([180, 40]);
  });

  it('竖排、居中对齐、主轴靠后', () => {
    const r = computeLayout([100, 200], layout({ direction: 'vertical', align: 'center', justify: 'end' }), items);
    // 主轴可用 190，内容 20 + 30 + 10 + 20 = 80，从 5 + 110 = 115 开始
    expect(r.boxes.get('a')).toEqual({ x: 20 + (60 - 40) / 2, y: 115, w: 40, h: 20 });
    expect(r.boxes.get('c')!.y).toBe(115 + 20 + 10 + 30 + 10);
  });

  it('两端对齐：间距撑开到填满', () => {
    const r = computeLayout([300, 100], layout({ justify: 'spaceBetween' }), items);
    expect(r.boxes.get('a')!.x).toBe(20);
    expect(r.boxes.get('c')!.x + 20).toBe(280);
    // 可用 260，内容 120，两个空隙各 70
    expect(r.boxes.get('b')!.x).toBe(20 + 40 + 70);
  });

  it('填满：剩下的空间平分给填满的；交叉轴填满等于画框里的高度', () => {
    const r = computeLayout([300, 100], layout(), [item('a', 40, 20), item('b', 10, 30, { h: 'fill', v: 'fill' })]);
    // 可用 260 - 40 - 间距 10 = 210
    expect(r.boxes.get('b')).toEqual({ x: 70, y: 5, w: 210, h: 90 });
  });

  it('包住内容的方向上填满按固定算', () => {
    const r = computeLayout([300, 100], layout({ sizing: { h: 'hug', v: 'fixed' } }), [
      item('a', 40, 20, { h: 'fill' }),
    ]);
    expect(r.boxes.get('a')!.w).toBe(40);
    expect(r.size[0]).toBe(80);
  });

  it('交叉轴包住内容时填满的拉齐（CSS 的 stretch）：厚度按标了 hugs 的算，上次拉出来的不算，最小高度也拉到', () => {
    const row = layout({ padding: [0, 0, 0, 0], gap: 0, sizing: { h: 'fixed', v: 'hug' } });
    const cell = (id: string, h: number, hugs = true): LayoutItem => ({ ...item(id, 80, h, { v: 'fill' }), hugs });
    const tall = computeLayout([160, 30], row, [cell('a', 30), cell('b', 50)]);
    expect(tall.size).toEqual([160, 50]);
    expect(tall.boxes.get('a')!.h).toBe(50);
    // b 是上次拉到 50 的、现在没标 hugs：不算厚度，跟着 a 缩回 30
    const shrink = computeLayout([160, 50], row, [cell('a', 30), cell('b', 50, false)]);
    expect(shrink.size[1]).toBe(30);
    expect(shrink.boxes.get('b')!.h).toBe(30);
    // 最小高度 40：两格都拉到 40
    const min = computeLayout([160, 30], row, [cell('a', 30), cell('b', 20)], undefined, { minH: 40 });
    expect(min.size[1]).toBe(40);
    expect(min.boxes.get('b')!.h).toBe(40);
    // 都没标 hugs：按现在的大小算（以前的样子）
    const plain = computeLayout([160, 30], row, [cell('a', 30, false), cell('b', 50, false)]);
    expect(plain.size[1]).toBe(50);
  });

  it('宽度变了的子对象重新量高度（文字折行），包住内容的画框跟着变高', () => {
    const measure = (_: LayoutItem, width: number) => Math.ceil(400 / width) * 10;
    const r = computeLayout(
      [200, 50],
      layout({ direction: 'vertical', padding: [0, 0, 0, 0], sizing: { h: 'fixed', v: 'hug' } }),
      [item('t', 400, 10, { h: 'fill' })],
      measure,
    );
    expect(r.boxes.get('t')).toEqual({ x: 0, y: 0, w: 200, h: 20 });
    expect(r.size).toEqual([200, 20]);
  });

  it('按现在的摆放猜一套：竖着排的猜成竖排，间距取平均空隙，内边距取到四边的距离', () => {
    const guess = inferLayout(
      [100, 200],
      [
        { x: 10, y: 10, w: 80, h: 30 },
        { x: 10, y: 50, w: 80, h: 30 },
        { x: 10, y: 94, w: 80, h: 30 },
      ],
    );
    expect(guess).toMatchObject({ direction: 'vertical', gap: 12, padding: [10, 10, 76, 10] });
  });

  it('文件校验', () => {
    expect(isAutoLayout(layout())).toBe(true);
    expect(isAutoLayout({ ...layout(), direction: 'diagonal' })).toBe(false);
    expect(isAutoLayout({ ...layout(), padding: [1, 2, 3] })).toBe(false);
    expect(isAutoLayout({ ...layout(), padding: [1, 2, 3, -4] })).toBe(false);
    expect(isAutoLayout({ ...layout(), sizing: { h: 'fill', v: 'hug' } })).toBe(false);
    expect(isItemSizing({ h: 'fill', v: 'fixed' })).toBe(true);
    expect(isItemSizing({ h: 'hug', v: 'fixed' })).toBe(false);
  });
});

describe('换行', () => {
  // 内宽 300 - 40 = 260：a 40 + b 60 + c 20 + 两个间距 = 140，再放 d 100 就超了
  const four = [...items, item('d', 100, 50), item('e', 80, 20)];

  it('一行放不下就换行，每一行的高度是这一行最高的，行间距默认等于间距', () => {
    const r = computeLayout([300, 100], layout({ wrap: true }), four);
    expect(r.boxes.get('a')).toEqual({ x: 20, y: 5, w: 40, h: 20 });
    expect(r.boxes.get('c')).toEqual({ x: 140, y: 5, w: 20, h: 10 });
    expect(r.boxes.get('d')).toEqual({ x: 170, y: 5, w: 100, h: 50 });
    // 第一行 a b c d 宽 40+60+20+100+30 = 250 ≤ 260；e 放不下，第二行从 5 + 50 + 10 开始
    expect(r.boxes.get('e')).toEqual({ x: 20, y: 65, w: 80, h: 20 });
    expect(r.size).toEqual([300, 100]);
  });

  it('高度包住内容：画框高度等于所有行加行间距；行间距可以单独设；行里的东西按对齐方式在这一行里对齐', () => {
    const r = computeLayout(
      [300, 100],
      layout({ wrap: true, rowGap: 4, align: 'end', sizing: { h: 'fixed', v: 'hug' } }),
      four,
    );
    expect(r.size).toEqual([300, 5 + 50 + 4 + 20 + 5]);
    // 第一行高 50，a 高 20，靠下
    expect(r.boxes.get('a')!.y).toBe(5 + 30);
    expect(r.boxes.get('e')!.y).toBe(5 + 50 + 4);
  });

  it('每一行自己按主轴方式摆；高度固定时所有行合起来居中', () => {
    const r = computeLayout([300, 200], layout({ wrap: true, justify: 'center', align: 'center' }), four);
    // 第二行只有 e：(260 - 80) / 2 + 20
    expect(r.boxes.get('e')!.x).toBe(110);
    // 两行合计 50 + 10 + 20 = 80，内高 190，从 5 + 55 开始
    expect(r.boxes.get('d')!.y).toBe(60);
    expect(r.boxes.get('e')!.y).toBe(60 + 60);
  });

  it('一个就比一行宽时自己占一行；宽度包住内容时不换行', () => {
    const r = computeLayout([100, 100], layout({ wrap: true }), [item('a', 200, 10), item('b', 10, 10)]);
    expect(r.boxes.get('b')).toEqual({ x: 20, y: 25, w: 10, h: 10 });
    const hug = computeLayout([100, 100], layout({ wrap: true, sizing: { h: 'hug', v: 'fixed' } }), four);
    expect(hug.boxes.get('e')!.y).toBe(5);
  });
});

describe('竖排换列、行和行之间的对齐', () => {
  const four = [...items, item('d', 100, 50), item('e', 80, 20)];

  it('竖排、高度固定时一列放不下就换到下一列，列宽是这一列最宽的', () => {
    // 内高 100 - 10 = 90：a 20 + b 30 + c 10 + 两个间距 = 80，再放 d 50 就超了
    const r = computeLayout([300, 100], layout({ direction: 'vertical', wrap: true }), four);
    expect(r.boxes.get('a')).toEqual({ x: 20, y: 5, w: 40, h: 20 });
    expect(r.boxes.get('b')).toEqual({ x: 20, y: 35, w: 60, h: 30 });
    expect(r.boxes.get('c')).toEqual({ x: 20, y: 75, w: 20, h: 10 });
    // 第一列最宽 60，第二列从 20 + 60 + 10 开始；d 50 + 间距 + e 20 = 80，放得下
    expect(r.boxes.get('d')).toEqual({ x: 90, y: 5, w: 100, h: 50 });
    expect(r.boxes.get('e')).toEqual({ x: 90, y: 65, w: 80, h: 20 });
    expect(r.size).toEqual([300, 100]);
  });

  it('宽度包住内容时画框宽度等于所有列加列间距；高度包住内容时不换列', () => {
    const hugW = computeLayout(
      [300, 100],
      layout({ direction: 'vertical', wrap: true, rowGap: 4, sizing: { h: 'hug', v: 'fixed' } }),
      four,
    );
    expect(hugW.size).toEqual([20 + 60 + 4 + 100 + 20, 100]);
    expect(hugW.boxes.get('d')!.x).toBe(20 + 60 + 4);
    const hugH = computeLayout(
      [300, 100],
      layout({ direction: 'vertical', wrap: true, sizing: { h: 'fixed', v: 'hug' } }),
      four,
    );
    expect(hugH.boxes.get('e')!.x).toBe(20);
  });

  it('竖排换列时宽度填满的撑到这一列的宽度，文字按新宽度重新量高度；高度填满的平分这一列剩下的', () => {
    const r = computeLayout(
      [300, 100],
      layout({ direction: 'vertical', wrap: true }),
      [item('a', 60, 20), item('t', 30, 40, { h: 'fill' }), item('f', 10, 10, { v: 'fill' })],
      (_, width) => 1200 / width,
    );
    expect(r.boxes.get('t')).toEqual({ x: 20, y: 35, w: 60, h: 20 });
    // 内高 90 - 20 - 20 - 两个间距 = 30
    expect(r.boxes.get('f')!.h).toBe(30);
  });

  it('行和行之间单独设：靠后、居中、平分剩下的空间；省略时跟着 align', () => {
    // 两行合计 50 + 10 + 20 = 80，内高 190
    const at = (patch: Partial<AutoLayout>) => computeLayout([300, 200], layout({ wrap: true, ...patch }), four);
    expect(at({ alignContent: 'end' }).boxes.get('d')!.y).toBe(5 + 110);
    expect(at({ alignContent: 'end' }).boxes.get('e')!.y).toBe(5 + 110 + 60);
    expect(at({ alignContent: 'center' }).boxes.get('d')!.y).toBe(5 + 55);
    const between = at({ alignContent: 'spaceBetween' });
    expect(between.boxes.get('d')!.y).toBe(5);
    expect(between.boxes.get('e')!.y).toBe(200 - 5 - 20);
    // 行合起来靠上，行里的东西还是按 align 在这一行里靠下
    const split = at({ alignContent: 'start', align: 'end' });
    expect(split.boxes.get('d')!.y).toBe(5);
    expect(split.boxes.get('a')!.y).toBe(5 + 30);
    expect(at({ align: 'end' }).boxes.get('d')!.y).toBe(5 + 110);
    // 竖排换列也一样：列合起来靠右
    const columns = computeLayout([300, 100], layout({ direction: 'vertical', wrap: true, alignContent: 'end' }), four);
    // 两列合计 60 + 10 + 100 = 170，内宽 260
    expect(columns.boxes.get('a')!.x).toBe(20 + 90);
    expect(isAutoLayout({ ...layout(), alignContent: 'spaceBetween' })).toBe(true);
    expect(isAutoLayout({ ...layout(), alignContent: 'stretch' })).toBe(false);
  });
});

describe('最小、最大宽高', () => {
  it('填满的子对象按最小最大夹住，多出来或者缺的空间分给别的填满的', () => {
    const fill = { h: 'fill' as const };
    // 内宽 260，减去两个间距剩 240，三个平分是 80
    const r = computeLayout([300, 100], layout(), [
      { ...item('a', 10, 10, fill), limits: { maxW: 40 } },
      item('b', 10, 10, fill),
      { ...item('c', 10, 10, fill), limits: { minW: 150 } },
    ]);
    expect(r.boxes.get('a')!.w).toBe(40);
    expect(r.boxes.get('c')!.w).toBe(150);
    expect(r.boxes.get('b')!.w).toBe(240 - 40 - 150);
    // 交叉轴填满也夹住
    const cross = computeLayout([300, 100], layout(), [{ ...item('a', 10, 10, { v: 'fill' }), limits: { maxH: 30 } }]);
    expect(cross.boxes.get('a')!.h).toBe(30);
  });

  it('包住内容的画框按自己的最小最大夹住；固定的方向不管', () => {
    const hug = layout({ sizing: { h: 'hug', v: 'hug' } });
    expect(computeLayout([300, 100], hug, items, undefined, { minW: 300, maxH: 30 }).size).toEqual([300, 30]);
    expect(computeLayout([300, 100], layout(), items, undefined, { minW: 500 }).size).toEqual([300, 100]);
  });

  it('文件里的最小最大宽高、换行要是对的类型', () => {
    expect(isAutoLayout({ ...layout(), wrap: true, rowGap: 8 })).toBe(true);
    expect(isAutoLayout({ ...layout(), wrap: 'yes' })).toBe(false);
    expect(isLayoutLimits({ minW: 10, maxH: 20 })).toBe(true);
    expect(isLayoutLimits({ minW: -1 })).toBe(false);
    expect(isLayoutLimits({ width: 10 })).toBe(false);
  });
});

describe('负的间距', () => {
  it('间距是负的时相邻的互相压着，包住内容的画框跟着变窄', () => {
    const r = computeLayout([300, 100], layout({ gap: -10, sizing: { h: 'hug', v: 'hug' } }), items);
    expect(r.boxes.get('b')!.x).toBe(20 + 40 - 10);
    expect(r.boxes.get('c')!.x).toBe(20 + 40 - 10 + 60 - 10);
    expect(r.size[0]).toBe(20 + 40 + 60 + 20 - 20 + 20);
  });
});

describe('按文字基线对齐', () => {
  // a：字号大的文字，高 40、基线在 30；b：字号小的文字，高 20、基线在 15；c：图标，高 24，没有基线（按底边）
  const baseItems = [{ ...item('a', 50, 40), baseline: 30 }, { ...item('b', 50, 20), baseline: 15 }, item('c', 24, 24)];

  it('横排：基线以上最高的是 30（a）；每个的上沿 = 30 − 自己的基线；包住内容的高度 = 30 + 基线以下最深的 10', () => {
    const result = computeLayout(
      [0, 0],
      layout({ baseline: true, gap: 10, padding: [0, 0, 0, 0], sizing: { h: 'hug', v: 'hug' } }),
      baseItems,
    );
    expect(result.boxes.get('a')).toEqual({ x: 0, y: 0, w: 50, h: 40 });
    expect(result.boxes.get('b')).toEqual({ x: 60, y: 15, w: 50, h: 20 });
    expect(result.boxes.get('c')).toEqual({ x: 120, y: 6, w: 24, h: 24 });
    expect(result.size).toEqual([144, 40]);
    // 不按基线时（靠上对齐）都从 0 开始
    expect(
      computeLayout(
        [0, 0],
        layout({ gap: 10, padding: [0, 0, 0, 0], sizing: { h: 'hug', v: 'hug' } }),
        baseItems,
      ).boxes.get('b')!.y,
    ).toBe(0);
  });

  it('不看 align；竖排时不起作用', () => {
    const end = computeLayout(
      [0, 0],
      layout({ baseline: true, align: 'end', gap: 10, padding: [0, 0, 0, 0] }),
      baseItems,
    );
    expect(end.boxes.get('b')!.y).toBe(15);
    const vertical = computeLayout(
      [0, 0],
      layout({ baseline: true, direction: 'vertical', gap: 10, padding: [0, 0, 0, 0] }),
      baseItems,
    );
    expect(vertical.boxes.get('b')!.x).toBe(0);
  });

  it('换行：每一行按自己的基线对齐，行高是基线以上加基线以下', () => {
    const wrapped = computeLayout(
      [120, 0],
      layout({
        baseline: true,
        wrap: true,
        gap: 10,
        rowGap: 5,
        padding: [0, 0, 0, 0],
        sizing: { h: 'fixed', v: 'hug' },
      }),
      baseItems,
    );
    expect(wrapped.boxes.get('b')).toEqual({ x: 60, y: 15, w: 50, h: 20 });
    // c 换到第二行：一个人一行，上沿就是这一行的上沿（40 + 5）
    expect(wrapped.boxes.get('c')).toEqual({ x: 0, y: 45, w: 24, h: 24 });
    expect(wrapped.size).toEqual([120, 69]);
  });

  it('文件校验认 baseline', () => {
    expect(isAutoLayout(layout({ baseline: true }))).toBe(true);
    expect(isAutoLayout({ ...layout(), baseline: 'yes' })).toBe(false);
  });
});

describe('换行时的填满', () => {
  const wrapLayout = layout({
    wrap: true,
    gap: 10,
    rowGap: 10,
    padding: [0, 0, 0, 0],
    sizing: { h: 'fixed', v: 'hug' },
  });

  it('一行里宽度填满的平分这一行剩下的宽度；断行按现在的宽度算；下一行只有一个填满的就占满整行', () => {
    const list = [
      item('a', 60, 20),
      item('b', 40, 20, { h: 'fill' }),
      item('c', 80, 20),
      item('d', 50, 20, { h: 'fill' }),
    ];
    // 内宽 220：a + b + c = 200 放得下，再加 d 就超了
    const result = computeLayout([220, 0], wrapLayout, list);
    expect(result.boxes.get('a')).toEqual({ x: 0, y: 0, w: 60, h: 20 });
    expect(result.boxes.get('b')).toEqual({ x: 70, y: 0, w: 60, h: 20 });
    expect(result.boxes.get('c')).toEqual({ x: 140, y: 0, w: 80, h: 20 });
    expect(result.boxes.get('d')).toEqual({ x: 0, y: 30, w: 220, h: 20 });
  });

  it('两个填满的按最小最大宽分；宽度变了的文字重新量高度', () => {
    const list = [
      { ...item('a', 50, 20, { h: 'fill' }), limits: { maxW: 60 } },
      item('b', 50, 20, { h: 'fill' }),
      item('c', 30, 20),
    ];
    const measured: string[] = [];
    const result = computeLayout([200, 0], wrapLayout, list, (it, width) => {
      measured.push(it.id);
      return width > 100 ? 10 : 40;
    });
    // 剩下 200 − 30 − 20 = 150：a 夹在 60，b 拿 90
    expect(result.boxes.get('a')!.w).toBe(60);
    expect(result.boxes.get('b')!.w).toBe(90);
    expect(result.boxes.get('c')!.x).toBe(170);
    expect(measured).toEqual(['a', 'b']);
    expect(result.boxes.get('b')!.h).toBe(40);
  });

  it('高度填满的撑到这一行里其余东西的最高高度；一行全是高度填满的保持各自的高度', () => {
    const list = [item('a', 50, 30), item('b', 50, 10, { v: 'fill' }), item('c', 150, 12, { v: 'fill' })];
    const result = computeLayout([200, 0], wrapLayout, list);
    expect(result.boxes.get('b')).toEqual({ x: 60, y: 0, w: 50, h: 30 });
    // c 换到第二行，一个人一行，保持 12
    expect(result.boxes.get('c')).toEqual({ x: 0, y: 40, w: 150, h: 12 });
  });
});
