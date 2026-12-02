import { describe, expect, it } from 'vitest';
import { computeArtboardArrangement, sortArtboardsByPosition, type ArtboardBox } from '../src';

describe('画板排列算法', () => {
  it('空列表返回空映射', () => {
    const pos = computeArtboardArrangement([], { layout: 'gridRow', spacingX: 80, spacingY: 80 });
    expect(pos.size).toBe(0);
  });

  it('单行与单列排列', () => {
    const boxes: ArtboardBox[] = [
      { id: 'a', x: 500, y: 300, w: 100, h: 60 },
      { id: 'b', x: 100, y: 100, w: 200, h: 100 },
      { id: 'c', x: 300, y: 200, w: 120, h: 80 },
    ];
    // 默认起点取所有画板中最左 (100) 最上 (100)
    const row = computeArtboardArrangement(boxes, { layout: 'row', spacingX: 40, spacingY: 99, align: 'center' });
    expect(row.get('a')).toEqual({ x: 100, y: 120 });
    expect(row.get('b')).toEqual({ x: 240, y: 100 });
    expect(row.get('c')).toEqual({ x: 480, y: 110 });

    const col = computeArtboardArrangement(boxes, { layout: 'column', spacingX: 99, spacingY: 30, align: 'end' });
    expect(col.get('a')).toEqual({ x: 200, y: 100 });
    expect(col.get('b')).toEqual({ x: 100, y: 190 });
    expect(col.get('c')).toEqual({ x: 180, y: 320 });
  });

  it('按行网格与按列网格排列，且每列每行取最大宽高', () => {
    const boxes: ArtboardBox[] = [
      { id: '1', x: 0, y: 0, w: 100, h: 100 },
      { id: '2', x: 0, y: 0, w: 200, h: 50 },
      { id: '3', x: 0, y: 0, w: 150, h: 80 },
      { id: '4', x: 0, y: 0, w: 120, h: 120 },
    ];
    // gridRow perLine=2: 第 0 列宽 max(100,150)=150, 第 1 列宽 max(200,120)=200; 第 0 行高 100, 第 1 行高 120
    const gridRow = computeArtboardArrangement(boxes, {
      layout: 'gridRow',
      perLine: 2,
      spacingX: 50,
      spacingY: 40,
      align: 'start',
      origin: { x: 0, y: 0 },
    });
    expect(gridRow.get('1')).toEqual({ x: 0, y: 0 });
    expect(gridRow.get('2')).toEqual({ x: 200, y: 0 });
    expect(gridRow.get('3')).toEqual({ x: 0, y: 140 });
    expect(gridRow.get('4')).toEqual({ x: 200, y: 140 });

    // gridCol perLine=2: 列优先填入 (0,0)=1, (1,0)=2, (0,1)=3, (1,1)=4
    // 第 0 列宽 max(100,200)=200, 第 1 列宽 max(150,120)=150; 第 0 行高 max(100,80)=100, 第 1 行高 max(50,120)=120
    const gridCol = computeArtboardArrangement(boxes, {
      layout: 'gridCol',
      perLine: 2,
      spacingX: 50,
      spacingY: 40,
      align: 'center',
      origin: { x: 10, y: 20 },
    });
    expect(gridCol.get('1')).toEqual({ x: 10 + (200 - 100) / 2, y: 20 + (100 - 100) / 2 });
    expect(gridCol.get('2')).toEqual({ x: 10 + (200 - 200) / 2, y: 160 + (120 - 50) / 2 });
    expect(gridCol.get('3')).toEqual({ x: 260 + (150 - 150) / 2, y: 20 + (100 - 80) / 2 });
    expect(gridCol.get('4')).toEqual({ x: 260 + (150 - 120) / 2, y: 160 + (120 - 120) / 2 });
  });

  it('间距负数或非整数每行个数都会被规整，零间距也可正常工作', () => {
    const boxes: ArtboardBox[] = [
      { id: 'a', x: 0, y: 0, w: 100, h: 100 },
      { id: 'b', x: 0, y: 0, w: 100, h: 100 },
    ];
    const zero = computeArtboardArrangement(boxes, {
      layout: 'gridRow',
      perLine: 0.4,
      spacingX: -20,
      spacingY: 0,
      origin: { x: 0, y: 0 },
    });
    // perLine 下限为 1，因此退化为一列；spacingX/Y 不低于 0
    expect(zero.get('a')).toEqual({ x: 0, y: 0 });
    expect(zero.get('b')).toEqual({ x: 0, y: 100 });
  });

  it('按视觉位置排序：容忍轻微高低错落', () => {
    const items: ArtboardBox[] = [
      { id: 'r2-right', x: 400, y: 310, w: 200, h: 100 },
      { id: 'r1-right', x: 420, y: 25, w: 200, h: 100 },
      { id: 'r1-left', x: 50, y: 10, w: 200, h: 120 },
      { id: 'r2-left', x: 60, y: 300, w: 200, h: 100 },
    ];
    expect(sortArtboardsByPosition(items).map((b) => b.id)).toEqual(['r1-left', 'r1-right', 'r2-left', 'r2-right']);
  });
});
