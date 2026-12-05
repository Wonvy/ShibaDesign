import { beforeAll, describe, expect, it } from 'vitest';
import { createNode, rgba, solid, translation, type NodeId, type TextNode } from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import { matchReference } from '../src';
import { canvasKit, scene, type Scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

const boxes = [
  [100, 100, 100, 100],
  [300, 150, 50, 40],
  [500, 250, 80, 80],
] as const;

const size = (s: Scene, id: NodeId) => s.store.get(id)!.size;
const at = (s: Scene, id: NodeId) => [s.store.get(id)!.transform[4], s.store.get(id)!.transform[5]];

describe('统一宽度、高度、大小', () => {
  it('以第一个选中的为准，别的改成一样宽，左上角不动，高度不变', () => {
    const s = scene(ck, boxes);
    const [a, b, c] = s.rects as [NodeId, NodeId, NodeId];
    s.editor.select([b, a, c]);
    expect(matchReference(s.editor)).toBe(b);
    s.editor.commands.run('arrange.matchSize', 'width');
    expect(size(s, a)).toEqual([50, 100]);
    expect(size(s, b)).toEqual([50, 40]);
    expect(size(s, c)).toEqual([50, 80]);
    expect(at(s, a)).toEqual([100, 100]);
    expect(at(s, c)).toEqual([500, 250]);
  });

  it('统一高度、统一大小；一步撤销', () => {
    const s = scene(ck, boxes);
    const [a, b, c] = s.rects as [NodeId, NodeId, NodeId];
    s.editor.select([b, a, c]);
    s.editor.commands.run('arrange.matchSize', 'height');
    expect([size(s, a), size(s, c)]).toEqual([
      [100, 40],
      [80, 40],
    ]);
    s.store.undo();
    expect(size(s, a)).toEqual([100, 100]);
    s.editor.commands.run('arrange.matchSize', 'both');
    expect([size(s, a), size(s, b), size(s, c)]).toEqual([
      [50, 40],
      [50, 40],
      [50, 40],
    ]);
  });

  it('设了对齐基准时以它为准', () => {
    const s = scene(ck, boxes);
    const [a, b, c] = s.rects as [NodeId, NodeId, NodeId];
    s.editor.select([a, b, c]);
    s.editor.setKeyObject(c);
    s.editor.commands.run('arrange.matchSize', 'both');
    expect([size(s, a), size(s, b), size(s, c)]).toEqual([
      [80, 80],
      [80, 80],
      [80, 80],
    ]);
  });

  it('锁住的不改；不到两个能改的时候用不了', () => {
    const s = scene(ck, boxes);
    const [a, b, c] = s.rects as [NodeId, NodeId, NodeId];
    s.store.transact('lock', (tx) => tx.update(c, { locked: true }));
    s.editor.select([a]);
    expect(s.editor.commands.canRun('arrange.matchSize', 'width')).toBe(false);
    s.editor.select([b, c]);
    expect(s.editor.commands.canRun('arrange.matchSize', 'width')).toBe(false);
    s.editor.select([b, a, c]);
    s.editor.commands.run('arrange.matchSize', 'width');
    expect(size(s, a)).toEqual([50, 100]);
    expect(size(s, c)).toEqual([80, 80]);
  });
});

describe('交换位置', () => {
  it('两个对象的中心对调，大小不变；一步撤销', () => {
    const s = scene(ck, boxes);
    const [a, b] = s.rects as [NodeId, NodeId];
    s.editor.select([a, b]);
    s.editor.commands.run('arrange.swapPosition');
    // a 的中心原来在 (150, 150)，b 的在 (325, 170)
    expect(at(s, a)).toEqual([275, 120]);
    expect(at(s, b)).toEqual([125, 130]);
    expect(size(s, a)).toEqual([100, 100]);
    s.store.undo();
    expect(at(s, a)).toEqual([100, 100]);
    expect(at(s, b)).toEqual([300, 150]);
  });

  it('只能是两个', () => {
    const s = scene(ck, boxes);
    s.editor.select([...s.rects]);
    expect(s.editor.commands.canRun('arrange.swapPosition')).toBe(false);
    s.editor.select([s.rects[0]!]);
    expect(s.editor.commands.canRun('arrange.swapPosition')).toBe(false);
  });
});

describe('交换文本', () => {
  function addText(s: Scene, text: string, x: number, extra: Partial<TextNode> = {}): NodeId {
    return s.store.transact('text', (tx) =>
      tx.create(
        createNode('text', {
          parent: s.board,
          index: s.store.indexOnTop(s.board),
          seq: 1,
          transform: translation(x, 300),
          size: [0, 0],
          text,
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
            fontSize: 20,
            fontWeight: 400,
            lineHeight: 1.2,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'auto',
          fill: solid(rgba(0, 0, 0)),
          ...extra,
        }),
      ),
    ).id;
  }

  it('字和字的样式对调，文本框自己的位置、颜色、默认样式不动；保真外观去掉', () => {
    const s = scene(ck, []);
    const a = addText(s, '标题', 100, {
      fill: solid(rgba(1, 0, 0)),
      spans: [{ start: 0, end: 1, style: { fontWeight: 700 } }],
    } as Partial<TextNode>);
    const b = addText(s, 'Body text', 400, {
      appearance: { basis: 'x' } as unknown as TextNode['appearance'],
    });
    s.editor.select([a, b]);
    expect(s.editor.commands.canRun('arrange.swapText')).toBe(true);
    s.editor.commands.run('arrange.swapText');
    const na = s.store.get(a) as TextNode;
    const nb = s.store.get(b) as TextNode;
    expect(na.text).toBe('Body text');
    expect(nb.text).toBe('标题');
    expect(na.spans).toBeUndefined();
    expect(nb.spans).toEqual([{ start: 0, end: 1, style: { fontWeight: 700 } }]);
    expect('appearance' in nb).toBe(false);
    expect('appearance' in na).toBe(false);
    // 文本框自己的东西不动
    expect(na.fill).toEqual(solid(rgba(1, 0, 0)));
    expect(na.transform[4]).toBe(100);
    expect(nb.transform[4]).toBe(400);
    s.store.undo();
    expect((s.store.get(a) as TextNode).text).toBe('标题');
  });

  it('不是两个文本时用不了', () => {
    const s = scene(ck, boxes);
    const t = addText(s, 'x', 0);
    s.editor.select([s.rects[0]!, t]);
    expect(s.editor.commands.canRun('arrange.swapText')).toBe(false);
  });
});
