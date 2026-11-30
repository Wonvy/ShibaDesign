import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DocStore,
  KEYFRAMES_EFFECT,
  createNode,
  rgba,
  solid,
  translation,
  type ArtboardNode,
  type SlideAnimation,
} from '@shiba/core';
import { createEditor } from '@shiba/editor';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { compilePresentation } from '../src/present/compile';

const require = createRequire(import.meta.url);
let ck: CanvasKit;
beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

/**
 * 关键帧改了宽高、颜色时，编译演示稿把每一刻的样子画成胶片（#203）：图层多了 strip，那条动画多了换格的关键帧
 */
describe('胶片', () => {
  it('每一刻一格（连着一样的只画一张），窗口装得下最大的那一格，换格是一步一步的 translate', async () => {
    const store = DocStore.create();
    let board = '';
    let rect = '';
    store.transact('build', (tx) => {
      board = tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [1000, 600],
          fill: solid(rgba(1, 1, 1)),
          deck: { order: 'a0', notes: '' },
        }),
      ).id;
      rect = tx.create(
        createNode('rect', {
          parent: board,
          index: 'a0',
          seq: 1,
          transform: translation(100, 100),
          size: [100, 50],
          cornerRadius: 0,
          fill: solid(rgba(1, 0, 0)),
          stroke: null,
        }),
      ).id;
    });
    const animation: SlideAnimation = {
      id: 'kf',
      target: rect,
      effect: KEYFRAMES_EFFECT,
      start: 'withPrevious',
      duration: 1000,
      delay: 0,
      tracks: {
        width: [
          { at: 0, value: 0, easing: 'hold' },
          { at: 0.5, value: 100 },
        ],
      },
      colorTracks: {
        fill: [
          { at: 0, value: rgba(1, 0, 0), easing: 'hold' },
          { at: 0.5, value: rgba(0, 0, 1) },
        ],
      },
    };
    store.transact('animate', (tx) => {
      const slide = store.get(board) as ArtboardNode;
      tx.update(board, { deck: { ...slide.deck!, animations: [animation] } });
    });
    const editor = createEditor({
      ck,
      store,
      theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
      defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
    });
    const { data } = await compilePresentation(editor, 'export', 'test', { slides: [board] });
    const layer = data.slides[0]!.layers.find((l) => l.id === rect)!;
    // 前一半是原来的样子（第 0 格），后一半宽了 100、变成蓝色：只多画一格
    expect(layer.strip!.cells.length).toBe(1);
    const cell = layer.strip!.cells[0]!;
    expect(cell.svg).toContain('#0000ff');
    expect(cell.width).toBeGreaterThan(layer.width + 90);
    // 宽了 100、以中心为准：格子比图层盒子往左多出 50
    expect(cell.x).toBeCloseTo(-50, 0);
    expect(layer.strip!.width).toBeCloseTo(cell.width, 5);
    const played = data.slides[0]!.steps[0]![0]!;
    expect(played.cells!.every((f) => f.easing === 'steps(1, end)')).toBe(true);
    const window = layer.strip!.height;
    expect(played.cells!.find((f) => f.offset === 0.4)!.translate).toBe('0px 0px');
    expect(played.cells!.find((f) => f.offset === 0.5)!.translate).toBe(`0px ${-window}px`);
    // 编给播放器的动画里不带 paint
    expect('paint' in played).toBe(false);
  });
});
