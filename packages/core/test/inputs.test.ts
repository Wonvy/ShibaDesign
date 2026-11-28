import { describe, expect, it } from 'vitest';
import {
  DocStore,
  createNode,
  evaluateNumberInput,
  fromHsv,
  hasExplicitAlpha,
  looksSameColor,
  parseColorText,
  toHsv,
} from '../src';

describe('数字输入框的算式', () => {
  it('普通的数和四则运算、括号', () => {
    expect(evaluateNumberInput('42', 0)).toBe(42);
    expect(evaluateNumberInput('100+20', 0)).toBe(120);
    expect(evaluateNumberInput('(10 + 5) * 2', 0)).toBe(30);
    expect(evaluateNumberInput('10-2*3', 0)).toBe(4);
    expect(evaluateNumberInput('-5', 10)).toBe(-5);
    expect(evaluateNumberInput('.5', 0)).toBe(0.5);
    expect(evaluateNumberInput('3×4', 0)).toBe(12);
  });

  it('开头是运算符时相对现在的值；百分号是现在的值的百分之几', () => {
    expect(evaluateNumberInput('*2', 30)).toBe(60);
    expect(evaluateNumberInput('/3', 30)).toBe(10);
    expect(evaluateNumberInput('+10', 30)).toBe(40);
    expect(evaluateNumberInput('50%', 200)).toBe(100);
    expect(evaluateNumberInput('+10%', 200)).toBe(220);
  });

  it('算不出来时返回 null', () => {
    expect(evaluateNumberInput('', 1)).toBeNull();
    expect(evaluateNumberInput('abc', 1)).toBeNull();
    expect(evaluateNumberInput('1/0', 1)).toBeNull();
    expect(evaluateNumberInput('(1+2', 1)).toBeNull();
    expect(evaluateNumberInput('2+', 1)).toBeNull();
    expect(evaluateNumberInput('alert(1)', 1)).toBeNull();
  });
});

describe('颜色输入', () => {
  it('十六进制、rgb()、rgba()、hsl()', () => {
    expect(parseColorText('#ff0000')).toEqual({ r: 1, g: 0, b: 0, a: 1 });
    expect(parseColorText('0f0')).toEqual({ r: 0, g: 1, b: 0, a: 1 });
    expect(parseColorText('rgb(0, 0, 255)')).toEqual({ r: 0, g: 0, b: 1, a: 1 });
    expect(parseColorText('rgba(255 255 255 / 50%)')).toEqual({ r: 1, g: 1, b: 1, a: 0.5 });
    const green = parseColorText('hsl(120, 100%, 50%)')!;
    expect(green.r).toBeCloseTo(0, 9);
    expect(green.g).toBeCloseTo(1, 9);
    expect(green.b).toBeCloseTo(0, 9);
    const gray = parseColorText('hsla(0deg 0% 50% / 0.25)')!;
    expect(gray).toMatchObject({ a: 0.25 });
    expect(gray.r).toBeCloseTo(0.5, 9);
    expect(parseColorText('rgb(1, 2)')).toBeNull();
    expect(parseColorText('blue')).toBeNull();
  });

  it('文字自己带不带透明度：不带时界面保持原来的透明度', () => {
    expect(hasExplicitAlpha('ff000080')).toBe(true);
    expect(hasExplicitAlpha('#FF000080')).toBe(true);
    expect(hasExplicitAlpha('rgba(255, 0, 0, 0.5)')).toBe(true);
    expect(hasExplicitAlpha('rgb(255 0 0 / 50%)')).toBe(true);
    expect(hasExplicitAlpha('hsla(0, 100%, 50%, 1)')).toBe(true);
    expect(hasExplicitAlpha('ff0000')).toBe(false);
    expect(hasExplicitAlpha('#f00')).toBe(false);
    expect(hasExplicitAlpha('rgba(255, 0, 0)')).toBe(false);
    expect(hasExplicitAlpha('hsl(0, 100%, 50%)')).toBe(false);
  });
});

describe('取色器的 HSV 换算', () => {
  it('六种基本色和灰色、黑色', () => {
    expect(toHsv({ r: 1, g: 0, b: 0, a: 1 })).toEqual({ h: 0, s: 1, v: 1 });
    expect(toHsv({ r: 0, g: 1, b: 0, a: 1 })).toEqual({ h: 120, s: 1, v: 1 });
    expect(toHsv({ r: 0, g: 0, b: 1, a: 1 })).toEqual({ h: 240, s: 1, v: 1 });
    expect(toHsv({ r: 1, g: 0, b: 1, a: 1 }).h).toBeCloseTo(300, 9);
    expect(toHsv({ r: 0.5, g: 0.5, b: 0.5, a: 1 })).toEqual({ h: 0, s: 0, v: 0.5 });
    // 灰色、黑色没有色相：用调用方给的，免得拖到边上时色相条跳回红色
    expect(toHsv({ r: 0.5, g: 0.5, b: 0.5, a: 1 }, 200).h).toBe(200);
    expect(toHsv({ r: 0, g: 0, b: 0, a: 1 }, 77)).toEqual({ h: 77, s: 0, v: 0 });
  });

  it('来回换算不走样，透明度另给', () => {
    for (const hex of ['#3366cc', '#ff8800', '#12ab9f', '#ffffff', '#000000', '#7f7f7f', '#e11d48']) {
      const color = parseColorText(hex)!;
      const back = fromHsv(toHsv(color), 0.4);
      expect(looksSameColor(back, { ...color, a: 0.4 })).toBe(true);
    }
    // 正好落在两个 8 位值中间的通道（0.1 × 255 = 25.5）来回一趟还是原来的值
    const edge = { r: 0.1, g: 0.4, b: 0.9, a: 1 };
    expect(fromHsv(toHsv(edge))).toEqual(edge);
    expect(fromHsv({ h: 360, s: 1, v: 1 })).toEqual({ r: 1, g: 0, b: 0, a: 1 });
    expect(fromHsv({ h: 60, s: 1, v: 1 })).toEqual({ r: 1, g: 1, b: 0, a: 1 });
    expect(fromHsv({ h: 0, s: 2, v: -1 }, 3)).toEqual({ r: 0, g: 0, b: 0, a: 1 });
  });

  it('按 8 位通道和百分之一的透明度判断是不是同一个颜色', () => {
    expect(looksSameColor({ r: 0.5, g: 0, b: 0, a: 1 }, { r: 0.501, g: 0, b: 0, a: 1 })).toBe(true);
    expect(looksSameColor({ r: 0.5, g: 0, b: 0, a: 1 }, { r: 0.51, g: 0, b: 0, a: 1 })).toBe(false);
    expect(looksSameColor({ r: 0, g: 0, b: 0, a: 1 }, { r: 0, g: 0, b: 0, a: 0.5 })).toBe(false);
  });
});

describe('撤销分组', () => {
  it('beginGroup 和 endGroup 之间的修改合成一步撤销，中间的封口不起作用', () => {
    const store = DocStore.create();
    const rect = store.transact('add', (tx) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [10, 10],
          cornerRadius: 0,
          fill: null,
          stroke: null,
        }),
      ),
    );
    store.sealHistory();
    store.beginGroup();
    for (const w of [20, 30, 40]) {
      store.transact('resize', (tx) => tx.update(rect.id, { size: [w, 10] }));
      store.sealHistory();
    }
    store.endGroup();
    expect(store.get(rect.id)?.size).toEqual([40, 10]);
    store.undo();
    expect(store.get(rect.id)?.size).toEqual([10, 10]);
    store.undo();
    expect(store.get(rect.id)).toBeUndefined();
  });
});

describe('撤销历史', () => {
  it('按步列出名字，记住停在哪一步；回到某一步是撤销或重做到那里', () => {
    const store = DocStore.create();
    const rect = store.transact('create', (tx) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [10, 10],
          cornerRadius: 0,
          fill: null,
          stroke: null,
        }),
      ),
    );
    store.sealHistory();
    store.transact('move', (tx) => tx.update(rect.id, { transform: [1, 0, 0, 1, 5, 5] }));
    store.sealHistory();
    store.transact('resize', (tx) => tx.update(rect.id, { size: [20, 20] }));
    store.sealHistory();
    expect(store.history()).toEqual({ labels: ['create', 'move', 'resize'], position: 3 });
    expect(store.undoLabel).toBe('resize');
    store.goToHistory(1);
    expect(store.history().position).toBe(1);
    expect(store.get(rect.id)?.size).toEqual([10, 10]);
    expect(store.redoLabel).toBe('move');
    store.goToHistory(3);
    expect(store.get(rect.id)?.size).toEqual([20, 20]);
    store.goToHistory(0);
    expect(store.get(rect.id)).toBeUndefined();
    expect(store.undoLabel).toBeNull();
  });
});
