import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { DocStore, createNode, rgba, solid, translation, type ArtboardNode, type NodeId } from '@shiba/core';
import { createEditor } from '@shiba/editor';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { fixedClip, nestedParts, nestedTargets, spreadPieces } from '../src/present/compile';

const require = createRequire(import.meta.url);
let ck: CanvasKit;
beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

describe('编组、画框里单独加了动画的对象', () => {
  it('按最外层分好；加了动画的对象里面的再加动画跟着外面那个；看不见的不算', () => {
    const store = DocStore.create();
    const ids: Record<string, NodeId> = {};
    store.transact('build', (tx) => {
      const board = tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [1000, 600],
          fill: solid(rgba(1, 1, 1)),
          deck: { order: 'a0', notes: '' },
        }),
      );
      ids.board = board.id;
      const rect = (parent: string, index: string, seq: number, visible = true) =>
        tx.create(
          createNode('rect', {
            parent,
            index,
            seq,
            visible,
            transform: translation(seq * 10, 0),
            size: [10, 10],
            cornerRadius: 0,
            fill: null,
            stroke: null,
          }),
        ).id;
      ids.group = tx.create(createNode('group', { parent: board.id, index: 'a0', seq: 2 })).id;
      ids.inner = tx.create(createNode('group', { parent: ids.group, index: 'a0', seq: 3 })).id;
      ids.deep = rect(ids.inner, 'a0', 4);
      ids.other = rect(ids.group, 'a1', 5);
      ids.hidden = rect(ids.group, 'a2', 6, false);
      ids.top = rect(board.id, 'a1', 7);
    });
    const editor = createEditor({
      ck,
      store,
      theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
      defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
    });
    const animation = (id: string, target: NodeId) => ({
      id,
      target,
      effect: 'entrance.fade',
      start: 'onClick' as const,
      duration: 500,
      delay: 0,
    });
    const slide = store.get(ids.board!) as ArtboardNode;
    const found = nestedTargets(editor, slide, [
      animation('1', ids.inner!),
      animation('2', ids.deep!),
      animation('3', ids.other!),
      animation('4', ids.hidden!),
      animation('5', ids.top!),
    ]);
    // inner 和 other 在 group 里；deep 在 inner 里，跟着 inner；看不见的、最外层自己的不算
    expect([...found.entries()]).toEqual([[ids.group, [ids.inner, ids.other]]]);
  });

  it('作用在最外层的动画，拆成的每一块都要一份；拆开的文字的部分不动', () => {
    const step = [
      { target: 'g', start: 0 },
      { target: 'x', start: 1 },
      { target: 'g', part: 'g~0', start: 2 },
    ];
    expect(spreadPieces(step, new Map([['g', ['g', 'g~1', 'child']]]))).toEqual([
      { target: 'g', start: 0 },
      { target: 'g~1', start: 0 },
      { target: 'child', start: 0 },
      { target: 'x', start: 1 },
      { target: 'g', part: 'g~0', start: 2 },
    ]);
  });

  it('单独加了动画的对象的动画作用在放它的图层里的那一部分上；拆开的文字的部分、别的对象不动', () => {
    const step = [
      { target: 'inner', start: 0 },
      { target: 'g', start: 1 },
      { target: 't', part: 't~0', start: 2 },
    ];
    expect(nestedParts(step, new Map([['inner', 'inner~piece']]))).toEqual([
      { target: 'inner~piece', part: 'inner', start: 0 },
      { target: 'g', start: 1 },
      { target: 't', part: 't~0', start: 2 },
    ]);
  });

  it('外面裁着它的画框（到最外层为止）的轮廓取交集，换到图层盒子的坐标里；没有裁它的时没有', () => {
    const store = DocStore.create();
    const ids: Record<string, NodeId> = {};
    store.transact('build', (tx) => {
      const board = tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [1000, 600],
          fill: null,
          deck: { order: 'a0', notes: '' },
        }),
      );
      const frame = (parent: string, seq: number, x: number, y: number, w: number, h: number, clip = true) =>
        tx.create(
          createNode('frame', {
            parent,
            index: 'a0',
            seq,
            transform: translation(x, y),
            size: [w, h],
            cornerRadius: 0,
            clip,
            fill: null,
            stroke: null,
          }),
        ).id;
      ids.group = tx.create(createNode('group', { parent: board.id, index: 'a0', seq: 2 })).id;
      ids.outer = frame(ids.group, 3, 100, 50, 200, 100);
      ids.inner = frame(ids.outer, 4, 50, -20, 300, 60);
      ids.open = frame(ids.group, 5, 0, 0, 50, 50, false);
      for (const [key, parent] of [
        ['deep', ids.inner],
        ['loose', ids.open],
      ] as const) {
        ids[key] = tx.create(
          createNode('rect', {
            parent: parent!,
            index: 'a0',
            seq: 6,
            transform: translation(0, 0),
            size: [10, 10],
            cornerRadius: 0,
            fill: null,
            stroke: null,
          }),
        ).id;
      }
    });
    const editor = createEditor({
      ck,
      store,
      theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
      defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
    });
    const root = store.get(ids.group!)!;
    const box = { x: 10, y: 5, w: 400, h: 200 };
    // 两层画框：外面的在 (100, 50) 200 × 100，里面的在外面的里面 (50, -20) 300 × 60，交集是 (150, 50)–(300, 90)
    const clip = fixedClip(editor, root, store.get(ids.deep!)!, box)!;
    const numbers = clip.path.match(/-?\d+(\.\d+)?/g)!.map(Number);
    const xs = numbers.filter((_, i) => i % 2 === 0);
    const ys = numbers.filter((_, i) => i % 2 === 1);
    expect([Math.min(...xs), Math.max(...xs)]).toEqual([140, 290]);
    expect([Math.min(...ys), Math.max(...ys)]).toEqual([45, 85]);
    // 关了裁剪的画框不裁
    expect(fixedClip(editor, root, store.get(ids.loose!)!, box)).toBeNull();
    // 最外层自己是画框时按它自己的轮廓（它本地的坐标）
    const own = fixedClip(editor, store.get(ids.outer!)!, store.get(ids.inner!)!, { x: 0, y: 0, w: 200, h: 100 })!;
    const ownNumbers = own.path.match(/-?\d+(\.\d+)?/g)!.map(Number);
    expect(Math.max(...ownNumbers.filter((_, i) => i % 2 === 0))).toBe(200);
    expect(Math.max(...ownNumbers.filter((_, i) => i % 2 === 1))).toBe(100);
  });
});
