import { describe, expect, it } from 'vitest';
import {
  DocStore,
  assetIdsOf,
  createNode,
  soundLength,
  tidySlideSound,
  tidySoundRef,
  validateDocument,
  type ArtboardNode,
} from '../src';

describe('声音的剪辑、淡入淡出、延迟和跨页（#196）', () => {
  it('整理：音量夹到 0–1，终点要在起点后面，0 和默认值去掉，跨几页是整数', () => {
    expect(tidySoundRef({ assetId: 'a', volume: 1, start: 0, fadeIn: 0 })).toEqual({ assetId: 'a' });
    expect(tidySoundRef({ assetId: 'a', volume: 2, start: 1500.4, end: 4000, fadeIn: 300, fadeOut: -5 })).toEqual({
      assetId: 'a',
      start: 1500,
      end: 4000,
      fadeIn: 300,
    });
    // 终点不在起点后面：去掉终点
    expect(tidySoundRef({ assetId: 'a', start: 3000, end: 2000 })).toEqual({ assetId: 'a', start: 3000 });
    expect(tidySlideSound({ assetId: 'a', delay: 1200, across: 3.6 })).toEqual({
      assetId: 'a',
      delay: 1200,
      across: 4,
    });
    expect(tidySlideSound({ assetId: 'a', delay: 0, across: 1 })).toEqual({ assetId: 'a' });
    expect(tidySlideSound({ assetId: 'a', across: 5000 }).across).toBe(999);
  });

  it('剪辑后放多久：按文件的时长夹住，不知道时长时不知道', () => {
    expect(soundLength({ assetId: 'a', start: 1000, end: 3000 }, 10000)).toBe(2000);
    expect(soundLength({ assetId: 'a', start: 1000 }, 2500)).toBe(1500);
    expect(soundLength({ assetId: 'a', end: 9000 }, 4000)).toBe(4000);
    expect(soundLength({ assetId: 'a' }, null)).toBeNull();
  });

  it('文件校验：剪辑的起点终点、淡入淡出、延迟不能是负的，终点在起点后面，跨几页是 1–999 的整数；动画的声音也查，也算引用的资源', () => {
    const store = DocStore.create();
    const board = store.transact('board', (tx) =>
      tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [100, 100],
          fill: null,
          deck: {
            order: 'a0',
            notes: '',
            sound: { assetId: 's1', start: 500, end: 2000, fadeOut: 300, delay: 1000, across: 3 },
            animations: [
              {
                id: 'x',
                target: 'r',
                effect: 'entrance.fade',
                start: 'onClick',
                duration: 500,
                delay: 0,
                sound: { assetId: 's2', volume: 0.5, fadeIn: 100 },
              },
            ],
          },
        }),
      ),
    );
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    expect(assetIdsOf(store.get(board.id) as ArtboardNode).sort()).toEqual(['s1', 's2']);
    const bad: [string, (deck: Record<string, any>) => void][] = [
      ['start', (d) => (d.sound.start = -1)],
      ['order', (d) => (d.sound.end = 400)],
      ['across', (d) => (d.sound.across = 1.5)],
      ['across0', (d) => (d.sound.across = 0)],
      ['delay', (d) => (d.sound.delay = -100)],
      ['animation', (d) => (d.animations[0].sound.fadeIn = 'slow')],
    ];
    for (const [, change] of bad) {
      const data = JSON.parse(JSON.stringify(store.toJSON()));
      change(data.nodes[board.id].deck);
      expect(() => validateDocument(data)).toThrow();
    }
  });
});

describe('声音的再补充（#206）', () => {
  it('一页的声音循环到停：只留 true；动画的声音翻页时接着放完；文件校验要是真假', () => {
    expect(tidySlideSound({ assetId: 'a', loop: true })).toEqual({ assetId: 'a', loop: true });
    expect(tidySlideSound({ assetId: 'a', loop: false })).toEqual({ assetId: 'a' });
    const store = DocStore.create();
    const board = store.transact('board', (tx) =>
      tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [100, 100],
          fill: null,
          deck: {
            order: 'a0',
            notes: '',
            sound: { assetId: 's1', loop: true },
            animations: [
              {
                id: 'x',
                target: 'r',
                effect: 'entrance.fade',
                start: 'onClick',
                duration: 500,
                delay: 0,
                sound: { assetId: 's2' },
                soundKeep: true,
              },
            ],
          },
        }),
      ),
    );
    expect(() => validateDocument(store.toJSON())).not.toThrow();
    for (const patch of [
      (deck: Record<string, unknown>) => ((deck.sound as Record<string, unknown>).loop = 'yes'),
      (deck: Record<string, unknown>) => ((deck.animations as Record<string, unknown>[])[0]!.soundKeep = 1),
    ]) {
      const data = JSON.parse(JSON.stringify(store.toJSON()));
      patch(data.nodes[board.id].deck);
      expect(() => validateDocument(data)).toThrow();
    }
  });
});
