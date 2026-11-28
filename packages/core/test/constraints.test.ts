import { describe, expect, it } from 'vitest';
import { DocStore, constrainAxis, constraintGuides, createNode, isConstraints, validateDocument } from '../src';

describe('约束', () => {
  // 容器从 100 变成 160，对象在 20 的位置、长 30（右边距 50，中心比容器中心偏左 15）
  it('靠起点不动，靠终点保持右边距，两头都靠保持两边的距离，居中保持离中心的距离，按比例一起乘', () => {
    expect(constrainAxis('left', 20, 30, 100, 160)).toEqual({ start: 20, length: 30 });
    expect(constrainAxis('right', 20, 30, 100, 160)).toEqual({ start: 80, length: 30 });
    expect(constrainAxis('leftRight', 20, 30, 100, 160)).toEqual({ start: 20, length: 90 });
    expect(constrainAxis('center', 20, 30, 100, 160)).toEqual({ start: 50, length: 30 });
    expect(constrainAxis('scale', 20, 30, 100, 160)).toEqual({ start: 32, length: 48 });
    expect(constrainAxis('bottom', 20, 30, 100, 160)).toEqual({ start: 80, length: 30 });
    expect(constrainAxis('topBottom', 20, 30, 100, 160)).toEqual({ start: 20, length: 90 });
  });

  it('两头都靠时容器缩得比两边的距离还小，长度至少 1', () => {
    expect(constrainAxis('leftRight', 20, 30, 100, 40).length).toBe(1);
  });

  it('文件校验：两个方向都要是认识的值', () => {
    expect(isConstraints({ h: 'right', v: 'center' })).toBe(true);
    expect(isConstraints({ h: 'top', v: 'center' })).toBe(false);
    expect(isConstraints({ h: 'left' })).toBe(false);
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
          constraints: { h: 'scale', v: 'bottom' },
        }),
      ),
    );
    const good = store.toJSON();
    expect(() => validateDocument(good)).not.toThrow();
    const bad = { ...good, nodes: { ...good.nodes, [rect.id]: { ...rect, constraints: { h: 'up', v: 'top' } } } };
    expect(() => validateDocument(bad)).toThrow();
  });
});

describe('画布上的约束线', () => {
  // 容器 200 × 100，对象在 (40, 20)，60 × 30：中心 (70, 35)
  const box = { x: 40, y: 20, w: 60, h: 30 };
  const size = [200, 100] as const;
  const lines = (h: Parameters<typeof constraintGuides>[2]['h'], v: Parameters<typeof constraintGuides>[2]['v']) =>
    constraintGuides(box, size, { h, v }).map((g) => [g.style, g.from.x, g.from.y, g.to.x, g.to.y]);

  it('靠左靠上：从容器的左边、上边连到对象，画在对象的中线上', () => {
    expect(lines('left', 'top')).toEqual([
      ['dashed', 0, 35, 40, 35],
      ['dashed', 70, 0, 70, 20],
    ]);
  });

  it('靠右、两头都靠、按比例', () => {
    expect(lines('right', 'bottom')).toEqual([
      ['dashed', 100, 35, 200, 35],
      ['dashed', 70, 50, 70, 100],
    ]);
    expect(lines('leftRight', 'topBottom')).toHaveLength(4);
    expect(lines('scale', 'top').filter(([style]) => style === 'dotted')).toEqual([
      ['dotted', 0, 35, 40, 35],
      ['dotted', 100, 35, 200, 35],
    ]);
  });

  it('居中：容器中线上一小段，中线和对象中心不重合时再连一段', () => {
    expect(lines('center', 'center')).toEqual([
      ['tick', 100, 27, 100, 43],
      ['dashed', 100, 35, 70, 35],
      ['tick', 62, 50, 78, 50],
      ['dashed', 70, 50, 70, 35],
    ]);
  });

  it('贴着容器的边时那一段长度是 0，不画', () => {
    expect(constraintGuides({ x: 0, y: 0, w: 10, h: 10 }, size, { h: 'left', v: 'top' })).toEqual([]);
  });
});
