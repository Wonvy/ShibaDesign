import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { DocStore, createNode, rgba, solid, translation, type ArtboardNode } from '@shiba/core';
import { createEditor } from '@shiba/editor';
import type { PlayerSlide } from '@shiba/player';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { compilePresentation } from '../src/present/compile';
import { slideSoundStop } from '../src/present/video';
import { waveBars } from '../src/sound';

const require = createRequire(import.meta.url);
let ck: CanvasKit;
beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

describe('声音跨页、动画的声音（#196）', () => {
  it('导出视频时一页的声音放到什么时候停：连着放的几页里接着放，出了范围、后面有自己的声音的页出现时停', () => {
    const slide = (sound?: { across?: number }): PlayerSlide =>
      ({ sound: sound ? { src: 'x', volume: 1, ...sound } : undefined }) as unknown as PlayerSlide;
    const data = { slides: [slide({ across: 3 }), slide(), slide(), slide(), slide({}), slide()] };
    const shown = [0, 1, 2, 3, 4, 5].map((s) => ({ slide: s, time: s * 1000 }));
    // 第 0 页连着放 3 页：第 3 页出现时停
    expect(slideSoundStop(data, shown, 0, 99)).toBe(3);
    // 第 4 页只放这一页
    expect(slideSoundStop(data, shown, 4, 99)).toBe(5);
    // 连着放 3 页，但第 2 页有自己的声音：在第 2 页停
    const busy = { slides: [slide({ across: 3 }), slide(), slide({}), slide()] };
    expect(slideSoundStop(busy, shown.slice(0, 4), 0, 99)).toBe(2);
    // 最后一页：放到最后
    expect(slideSoundStop(data, shown, 5 - 0, 42)).toBe(42);
  });

  it('编译时带上剪辑、淡入淡出、延迟、跨页；动画的声音放在编出来的第一项上，同一个文件只嵌一份', async () => {
    const store = DocStore.create();
    const editor = createEditor({
      ck,
      store,
      theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
      defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
    });
    const wav = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69]);
    const meta = await editor.assets.add(wav, { mime: 'audio/wav', name: 'beep.wav', width: 0, height: 0 });
    let board = '';
    const rects: string[] = [];
    store.transact('build', (tx) => {
      board = tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [1000, 600],
          fill: solid(rgba(1, 1, 1)),
          deck: {
            order: 'a0',
            notes: '',
            sound: { assetId: meta.id, start: 500, end: 1500, fadeIn: 200, delay: 1000, across: 2 },
          },
        }),
      ).id;
      for (let i = 0; i < 2; i++) {
        rects.push(
          tx.create(
            createNode('rect', {
              parent: board,
              index: `a${i}`,
              seq: i + 1,
              transform: translation(100 + i * 200, 100),
              size: [100, 100],
              cornerRadius: 0,
              fill: solid(rgba(1, 0, 0)),
              stroke: null,
            }),
          ).id,
        );
      }
    });
    store.transact('animate', (tx) => {
      const slide = store.get(board) as ArtboardNode;
      tx.update(board, {
        deck: {
          ...slide.deck!,
          animations: rects.map((target, i) => ({
            id: `a${i}`,
            target,
            effect: 'entrance.fly',
            start: i === 0 ? ('onClick' as const) : ('withPrevious' as const),
            duration: 500,
            delay: 0,
            direction: 'left' as const,
            sound: { assetId: meta.id, volume: 0.5, fadeOut: 100 },
          })),
        },
      });
    });
    const { data } = await compilePresentation(editor, 'export', 'test', { slides: [board] });
    const compiled = data.slides[0]!;
    expect(compiled.sound).toMatchObject({ volume: 1, start: 500, end: 1500, fadeIn: 200, delay: 1000, across: 2 });
    const step = compiled.steps[1]!;
    expect(step.map((a) => a.sound?.volume)).toEqual([0.5, 0.5]);
    expect(step[0]!.sound!.fadeOut).toBe(100);
    // 同一个文件：几处用的是同一份地址
    expect(step[0]!.sound!.src).toBe(compiled.sound!.src);
    expect(compiled.sound!.src.startsWith('data:audio/wav;base64,')).toBe(true);
  });
});

describe('声音的再补充（#206）', () => {
  it('编译时带上循环到停、动画的声音翻页时接着放完；算出内嵌的音频有多大', async () => {
    const store = DocStore.create();
    const editor = createEditor({
      ck,
      store,
      theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
      defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
    });
    const wav = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0, 87, 65, 86, 69]);
    const meta = await editor.assets.add(wav, { mime: 'audio/wav', name: 'beep.wav', width: 0, height: 0 });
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
          deck: { order: 'a0', notes: '', sound: { assetId: meta.id, loop: true } },
        }),
      ).id;
      rect = tx.create(
        createNode('rect', {
          parent: board,
          index: 'a0',
          seq: 1,
          transform: translation(100, 100),
          size: [100, 100],
          cornerRadius: 0,
          fill: solid(rgba(1, 0, 0)),
          stroke: null,
        }),
      ).id;
    });
    store.transact('animate', (tx) => {
      const slide = store.get(board) as ArtboardNode;
      tx.update(board, {
        deck: {
          ...slide.deck!,
          animations: [
            {
              id: 'a',
              target: rect,
              effect: 'entrance.fade',
              start: 'onClick',
              duration: 500,
              delay: 0,
              sound: { assetId: meta.id },
              soundKeep: true,
            },
          ],
        },
      });
    });
    const compiled = await compilePresentation(editor, 'export', 'test', { slides: [board] });
    const slide = compiled.data.slides[0]!;
    expect(slide.sound).toMatchObject({ loop: true });
    expect(slide.steps[1]![0]!.sound).toMatchObject({ keep: true });
    // 同一个文件只算一次
    expect(compiled.audioBytes).toBe(wav.length);
  });

  it('波形放大：看着的那一段合并成几根柱子，每根取最响的', () => {
    const wave = { duration: 1000, peaks: [0.1, 0.9, 0.2, 0.3, 0.5, 0.4, 0.8, 0.0] };
    expect(waveBars(wave, 0, 1000, 4)).toEqual([0.9, 0.3, 0.5, 0.8]);
    // 放大看后一半：一根柱子对一段
    expect(waveBars(wave, 500, 1000, 4)).toEqual([0.5, 0.4, 0.8, 0]);
    expect(waveBars(wave, 500, 500, 4)).toEqual([]);
  });
});
