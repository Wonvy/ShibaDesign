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

/**
 * #205：编组里单独加了动画的对象也有胶片（放在它那一部分上，每一格从编组开始画、换上改过的节点），描边的颜色也画进格子
 */
describe('胶片的补充', () => {
  it('编组里的矩形改了宽高、颜色：它那一部分有胶片，动画换格；描边的颜色写进格子', async () => {
    const store = DocStore.create();
    let board = '';
    let group = '';
    let inner = '';
    let outlined = '';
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
      group = tx.create(createNode('group', { parent: board, index: 'a0', seq: 1, transform: translation(50, 50) })).id;
      inner = tx.create(
        createNode('rect', {
          parent: group,
          index: 'a1',
          seq: 2,
          transform: translation(100, 100),
          size: [100, 50],
          cornerRadius: 0,
          fill: solid(rgba(1, 0, 0)),
          stroke: null,
        }),
      ).id;
      tx.create(
        createNode('rect', {
          parent: group,
          index: 'a0',
          seq: 3,
          transform: translation(300, 100),
          size: [60, 60],
          cornerRadius: 0,
          fill: solid(rgba(0, 0, 0)),
          stroke: null,
        }),
      );
      outlined = tx.create(
        createNode('rect', {
          parent: board,
          index: 'a1',
          seq: 4,
          transform: translation(600, 100),
          size: [100, 100],
          cornerRadius: 0,
          fill: solid(rgba(1, 1, 1)),
          stroke: { color: rgba(0, 0, 0), width: 4 },
        }),
      ).id;
    });
    const animations: SlideAnimation[] = [
      {
        id: 'grow',
        target: inner,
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
      },
      {
        id: 'outline',
        target: outlined,
        effect: KEYFRAMES_EFFECT,
        start: 'withPrevious',
        duration: 1000,
        delay: 0,
        tracks: { strokeWidth: [{ at: 0, value: 4 }] },
        colorTracks: { stroke: [{ at: 0, value: rgba(0, 0.8, 0) }] },
      },
    ];
    store.transact('animate', (tx) => {
      const slide = store.get(board) as ArtboardNode;
      tx.update(board, { deck: { ...slide.deck!, animations } });
    });
    const editor = createEditor({
      ck,
      store,
      theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
      defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
    });
    const { data } = await compilePresentation(editor, 'export', 'test', { slides: [board] });
    const slide = data.slides[0]!;
    const piece = slide.layers.find((l) => l.id === `${inner}~piece`)!;
    const part = piece.parts![0]!;
    // 后一半宽了 100、变成蓝色：只多画一格；格子比这一部分往左多出 50（宽高以中心为准）
    expect(part.strip!.cells.length).toBe(1);
    const cell = part.strip!.cells[0]!;
    expect(cell.svg).toContain('#0000ff');
    // 只画这一个矩形（编组里另一个黑的不在格子里）
    expect(cell.svg).not.toContain('#000000');
    expect(cell.x).toBeCloseTo(-50, 0);
    expect(cell.width).toBeGreaterThan(part.width + 90);
    const played = slide.steps[0]!.find((s) => s.part === inner)!;
    expect(played.cells!.find((f) => f.offset === 0.5)!.translate).toBe(`0px ${-part.strip!.height}px`);
    // 描边：颜色换成绿的、粗了 4
    const layer = slide.layers.find((l) => l.id === outlined)!;
    expect(layer.strip!.cells.length).toBe(1);
    expect(layer.strip!.cells[0]!.svg).toContain('#00cc00');
    expect(layer.strip!.cells[0]!.svg).toMatch(/stroke-width="8"/);
  });
});
