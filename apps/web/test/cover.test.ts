import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { DocStore, createNode, rgba, solid, translation, type NodeId } from '@shiba/core';
import { createEditor } from '@shiba/editor';
import { Renderer, loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { COVER_OPTIONS, coverOf } from '../src/templates/preview';

const require = createRequire(import.meta.url);
let ck: CanvasKit;
beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

function rect(store: DocStore, parent: NodeId, x: number, y: number, w: number, h: number, visible = true): NodeId {
  let id = '';
  store.transact('rect', (tx) => {
    id = tx.create(
      createNode('rect', {
        parent,
        index: `a${store.children(parent).length}`,
        seq: 1,
        transform: translation(x, y),
        size: [w, h],
        fill: solid(rgba(0.9, 0.1, 0.2)),
        stroke: null,
        cornerRadius: 0,
        visible,
      }),
    ).id;
  });
  return id;
}

function artboard(store: DocStore, x: number, order: string | null): NodeId {
  let id = '';
  store.transact('board', (tx) => {
    id = tx.create(
      createNode('artboard', {
        parent: store.root.id,
        index: `b${x}`,
        seq: 1,
        transform: translation(x, 0),
        size: [400, 200],
        fill: null,
        deck: order === null ? null : { order, notes: '' },
      }),
    ).id;
  });
  return id;
}

describe('文档的封面（存进文件的缩略图画哪一个）', () => {
  it('第一页幻灯片，没有幻灯片时第一张画板', () => {
    const store = DocStore.create();
    const board = artboard(store, 0, null);
    expect(coverOf(store)).toBe(board);
    const second = artboard(store, 1000, 'a2');
    const first = artboard(store, 2000, 'a1');
    expect(coverOf(store)).toBe(first);
    expect(coverOf(store)).not.toBe(second);
  });

  it('没有画板、东西直接画在画布上：整个页面（以前这种文件没有缩略图）', () => {
    const store = DocStore.create();
    expect(coverOf(store)).toBeNull();
    rect(store, store.root.id, 0, 0, 10, 10, false);
    // 只有隐藏的东西：看不见，不画
    expect(coverOf(store)).toBeNull();
    rect(store, store.root.id, 100, 50, 200, 100);
    expect(coverOf(store)).toBe(store.root.id);
    // 有了画板还是画画板
    const board = artboard(store, 5000, null);
    expect(coverOf(store)).toBe(board);
  });

  it('封面是整个页面时，按画出来的范围画：两个隔开的对象都在里面，空白不留', () => {
    const store = DocStore.create();
    rect(store, store.root.id, 100, 50, 200, 100);
    rect(store, store.root.id, 500, 250, 100, 100);
    const editor = createEditor({
      ck,
      store,
      theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
      defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
    });
    // 编辑器的 renderThumbnail 在没有 DOM 的地方不画，直接用它底下的渲染器（和存文件时画的是同一个函数）
    const renderer = new Renderer(ck, {} as HTMLCanvasElement, store, editor.nodeTypes, editor.geometry, editor.images);
    const bitmap = renderer.renderToBitmap(coverOf(store)!, 480, 480, COVER_OPTIONS)!;
    renderer.dispose();
    // 范围是 (100, 50) 到 (600, 350)：500 × 300，长边缩到 480
    expect(bitmap.width).toBe(480);
    expect(bitmap.height).toBe(288);
    const alpha = (x: number, y: number) => bitmap.data[(y * bitmap.width + x) * 4 + 3];
    // 左上角、右下角各是一个矩形，中间空着的地方透明
    expect(alpha(2, 2)).toBe(255);
    expect(alpha(477, 285)).toBe(255);
    expect(alpha(240, 30)).toBe(0);
    expect(bitmap.data[(2 * bitmap.width + 2) * 4]).toBeGreaterThan(200);
  });
});
