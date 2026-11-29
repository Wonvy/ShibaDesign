import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { DocStore, createNode, rgba, solid, translation } from '@shiba/core';
import { createEditor } from '@shiba/editor';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { backdropOf } from '../src/present/compile';

const require = createRequire(import.meta.url);
let ck: CanvasKit;
beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

describe('播放器里的背景模糊', () => {
  it('轮廓换到图层盒子的坐标里，模糊程度换成标准差；没开、半径是 0 时没有', () => {
    const store = DocStore.create();
    let id = '';
    store.transact('setup', (tx) => {
      id = tx.create(
        createNode('ellipse', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          transform: translation(100, 50),
          size: [200, 100],
          fill: solid(rgba(1, 1, 1, 0.3)),
          stroke: null,
          effects: [{ type: 'backgroundBlur', radius: 20 }],
        }),
      ).id;
    });
    const editor = createEditor({
      ck,
      store,
      theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
      defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
    });
    const node = store.get(id)!;
    // 图层盒子比对象大一圈（比如带着投影）：轮廓要往右下挪
    const { backdrop } = backdropOf(editor, node, { x: -10, y: -10, w: 220, h: 120 });
    expect(backdrop).toBeDefined();
    expect(backdrop!.blur).toBe(10);
    expect(backdrop!.evenOdd).toBeUndefined();
    // 椭圆最左边的点在 (0, 50)，挪到盒子坐标里是 (10, 60)
    const numbers = backdrop!.path.match(/-?\d+(\.\d+)?/g)!.map(Number);
    const xs = numbers.filter((_, i) => i % 2 === 0);
    expect(Math.min(...xs)).toBeCloseTo(10, 3);
    expect(Math.max(...xs)).toBeCloseTo(210, 3);

    store.transact('off', (tx) => tx.update(id, { effects: [{ type: 'backgroundBlur', radius: 0 }] }));
    expect(backdropOf(editor, store.get(id)!, { x: 0, y: 0, w: 200, h: 100 })).toEqual({});
    store.transact('hidden', (tx) =>
      tx.update(id, { effects: [{ type: 'backgroundBlur', radius: 20, hidden: true }] }),
    );
    expect(backdropOf(editor, store.get(id)!, { x: 0, y: 0, w: 200, h: 100 })).toEqual({});
  });
});
