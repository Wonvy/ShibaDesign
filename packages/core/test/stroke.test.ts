import { describe, expect, it } from 'vitest';
import {
  createNode,
  dashKind,
  dashPattern,
  dashPreset,
  miterLimitOf,
  rgba,
  strokeAlignOf,
  validateDocument,
} from '../src';

describe('描边的虚线', () => {
  it('奇数个长度重复一遍；空的、全是 0 的、有负数的当作实线', () => {
    expect(dashPattern({ dash: [6] })).toEqual([6, 6]);
    expect(dashPattern({ dash: [6, 2, 1] })).toEqual([6, 2, 1, 6, 2, 1]);
    expect(dashPattern({ dash: [0, 4] })).toEqual([0, 4]);
    expect(dashPattern({})).toBeNull();
    expect(dashPattern({ dash: [] })).toBeNull();
    expect(dashPattern({ dash: [0, 0] })).toBeNull();
    expect(dashPattern({ dash: [4, -1] })).toBeNull();
  });

  it('预设按线宽算；认得出用的是哪个预设', () => {
    const color = rgba(0, 0, 0);
    expect(dashPreset('dashed', 2)).toEqual({ dash: [8, 4], cap: 'butt' });
    expect(dashPreset('dotted', 2)).toEqual({ dash: [0, 4], cap: 'round' });
    expect(dashPreset('solid', 2)).toEqual({ dash: undefined, cap: undefined });
    expect(dashKind({ color, width: 2, ...dashPreset('dashed', 2) })).toBe('dashed');
    expect(dashKind({ color, width: 2, ...dashPreset('dotted', 2) })).toBe('dotted');
    expect(dashKind({ color, width: 2 })).toBe('solid');
    expect(dashKind({ color, width: 2, dash: [5, 1] })).toBe('custom');
  });
});

describe('描边的位置', () => {
  const stroke = { color: rgba(0, 0, 0), width: 2, align: 'inside' as const };
  const base = { parent: 'p', index: 'a0', seq: 1, fill: null, cornerRadius: 0 };

  it('闭合的形状按设的位置；开放的路径一律居中；没设是居中', () => {
    expect(strokeAlignOf(createNode('rect', { ...base, stroke }))).toBe('inside');
    expect(strokeAlignOf(createNode('rect', { ...base, stroke: { ...stroke, align: undefined } }))).toBe('center');
    const anchor = { x: 0, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 };
    const path = (closed: boolean) =>
      createNode('path', {
        ...base,
        fillRule: 'nonzero',
        stroke,
        subpaths: [{ closed, anchors: [anchor, { ...anchor, x: 10 }] }],
      });
    expect(strokeAlignOf(path(true))).toBe('inside');
    expect(strokeAlignOf(path(false))).toBe('center');
  });

  it('打开文件时检查描边位置', () => {
    const doc = (align: unknown) => ({
      version: 1,
      rootId: 'r',
      nodes: {
        r: { ...createNode('page', { parent: null, index: 'a0', seq: 1 }), id: 'r' },
        s: { ...createNode('rect', { ...base, parent: 'r', stroke: { ...stroke, align: align as never } }), id: 's' },
      },
    });
    expect(() => validateDocument(doc('outside'))).not.toThrow();
    expect(() => validateDocument(doc(undefined))).not.toThrow();
    expect(() => validateDocument(doc('middle'))).toThrow();
  });
});

describe('斜接限制', () => {
  it('没设、不在 1 到 100 之间时按默认的 4', () => {
    expect(miterLimitOf({})).toBe(4);
    expect(miterLimitOf({ miterLimit: 10 })).toBe(10);
    expect(miterLimitOf({ miterLimit: 0.5 })).toBe(4);
    expect(miterLimitOf({ miterLimit: 1000 })).toBe(4);
  });

  it('文件校验：1 到 100 之间的数可以，别的不认', () => {
    const doc = (miterLimit: unknown) => {
      const page = createNode('page', { parent: null, index: 'a0', seq: 1 });
      const rect = createNode('rect', {
        parent: page.id,
        index: 'a0',
        seq: 1,
        size: [10, 10],
        cornerRadius: 0,
        fill: null,
        stroke: { color: rgba(0, 0, 0), width: 1, ...(miterLimit === undefined ? {} : { miterLimit }) } as never,
      });
      return { version: 1, rootId: page.id, nodes: { [page.id]: page, [rect.id]: rect } };
    };
    expect(() => validateDocument(doc(undefined))).not.toThrow();
    expect(() => validateDocument(doc(10))).not.toThrow();
    expect(() => validateDocument(doc(1))).not.toThrow();
    expect(() => validateDocument(doc(0.5))).toThrow();
    expect(() => validateDocument(doc(101))).toThrow();
    expect(() => validateDocument(doc('10'))).toThrow();
  });

  it('文件校验：箭头的样式要认得，箭头大小在 0.25～5 之间', () => {
    const doc = (patch: Record<string, unknown>) => {
      const page = createNode('page', { parent: null, index: 'a0', seq: 1 });
      const path = createNode('path', {
        parent: page.id,
        index: 'a0',
        seq: 1,
        size: [10, 10],
        subpaths: [],
        fillRule: 'nonzero',
        fill: null,
        stroke: { color: rgba(0, 0, 0), width: 1, ...patch } as never,
      });
      return { version: 1, rootId: page.id, nodes: { [page.id]: page, [path.id]: path } };
    };
    expect(() => validateDocument(doc({ arrowEnd: 'diamond', arrowStart: 'circleOpen', arrowScale: 2 }))).not.toThrow();
    expect(() => validateDocument(doc({ arrowEnd: 'spear' }))).toThrow();
    expect(() => validateDocument(doc({ arrowScale: 6 }))).toThrow();
    expect(() => validateDocument(doc({ arrowScale: 0.1 }))).toThrow();
  });
});
