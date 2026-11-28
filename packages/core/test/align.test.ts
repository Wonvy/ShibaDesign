import { describe, expect, it } from 'vitest';
import { distributeWithGap, evenRow, type Box } from '../src';

const box = (id: string, x: number, y: number, w: number, h: number): Box => ({ id, x, y, w, h });

/** 位移以后每个盒子的左边（或上边），按 id */
function positions(boxes: readonly Box[], axis: 'x' | 'y', deltas: { id: string; dx: number; dy: number }[]) {
  return Object.fromEntries(
    boxes.map((b) => {
      const d = deltas.find((x) => x.id === b.id)!;
      return [b.id, axis === 'x' ? b.x + d.dx : b.y + d.dy];
    }),
  );
}

describe('按固定间距分布', () => {
  // 传入的顺序故意打乱：按位置排
  const boxes = [box('c', 400, 0, 30, 10), box('a', 0, 0, 50, 10), box('b', 100, 50, 20, 10)];

  it('没有基准时最左边的不动，后面的依次排开，空隙都等于给的间距', () => {
    const deltas = distributeWithGap(boxes, 'x', 10);
    expect(positions(boxes, 'x', deltas)).toEqual({ a: 0, b: 60, c: 90 });
    // 只在这个方向上挪
    expect(deltas.every((d) => d.dy === 0)).toBe(true);
  });

  it('基准不动，前面的往前排、后面的往后排；间距可以是负的', () => {
    expect(positions(boxes, 'x', distributeWithGap(boxes, 'x', 10, 'b'))).toEqual({ a: 40, b: 100, c: 130 });
    expect(positions(boxes, 'x', distributeWithGap(boxes, 'x', -5, 'c'))).toEqual({ a: 340, b: 385, c: 400 });
    // 基准不在里面时当作没有
    expect(positions(boxes, 'x', distributeWithGap(boxes, 'x', 10, 'zz'))).toEqual({ a: 0, b: 60, c: 90 });
  });

  it('两个也能分布；纵向按上边排', () => {
    const two = [box('a', 0, 0, 10, 40), box('b', 0, 300, 10, 20)];
    expect(positions(two, 'y', distributeWithGap(two, 'y', 8))).toEqual({ a: 0, b: 48 });
    expect(distributeWithGap(two, 'y', 8).every((d) => d.dx === 0)).toBe(true);
  });
});

describe('等间距排成一排', () => {
  it('横排：空隙相等就认，返回排好的顺序和间距', () => {
    const row = evenRow([box('b', 150, 0, 50, 50), box('a', 0, 10, 100, 30), box('c', 250, 0, 20, 20)]);
    expect(row?.axis).toBe('x');
    expect(row?.order.map((b) => b.id)).toEqual(['a', 'b', 'c']);
    expect(row?.gap).toBe(50);
  });

  it('空隙差在半个单位以内算相等，差得多、或者有重叠的不认', () => {
    expect(evenRow([box('a', 0, 0, 10, 10), box('b', 30, 0, 10, 10), box('c', 60.4, 0, 10, 10)])?.gap).toBe(20);
    expect(evenRow([box('a', 0, 0, 10, 10), box('b', 30, 0, 10, 10), box('c', 70, 0, 10, 10)])).toBeNull();
    // 横向重叠、纵向也重叠：两个方向都不是一排
    expect(evenRow([box('a', 0, 0, 50, 50), box('b', 20, 20, 50, 50)])).toBeNull();
  });

  it('横向重叠时看纵向；两个方向都分开时按横排；少于两个没有', () => {
    const column = evenRow([box('a', 0, 0, 100, 20), box('b', 10, 40, 50, 20), box('c', 0, 80, 80, 20)]);
    expect(column?.axis).toBe('y');
    expect(column?.gap).toBe(20);
    expect(evenRow([box('a', 0, 0, 10, 10), box('b', 20, 20, 10, 10)])?.axis).toBe('x');
    expect(evenRow([box('a', 0, 0, 10, 10)])).toBeNull();
  });
});
