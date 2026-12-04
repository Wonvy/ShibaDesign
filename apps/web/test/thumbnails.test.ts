import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocStore, createNode, rgba, solid, translation, type NodeId } from '@shiba/core';
import { pendingThumbnails, queueThumbnail, subtreeStamp, thumbnailPixels } from '../src/ui/thumbnails';

function board(store: DocStore, x: number): NodeId {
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
        deck: null,
      }),
    ).id;
  });
  return id;
}

function rect(store: DocStore, parent: NodeId, index: string): NodeId {
  let id = '';
  store.transact('rect', (tx) => {
    id = tx.create(
      createNode('rect', {
        parent,
        index,
        seq: 1,
        transform: translation(10, 10),
        size: [50, 50],
        fill: solid(rgba(1, 0, 0)),
        stroke: null,
        cornerRadius: 0,
      }),
    ).id;
  });
  return id;
}

describe('缩略图该不该重画：一个画板连同里面的东西的版本', () => {
  it('这个画板里的东西改了、增删了、换了顺序才变；别的画板改了不变', () => {
    const store = DocStore.create();
    const a = board(store, 0);
    const b = board(store, 1000);
    const inA = rect(store, a, 'a0');
    const other = rect(store, a, 'a1');
    const inB = rect(store, b, 'a0');
    const stampA = subtreeStamp(store, a);
    const stampB = subtreeStamp(store, b);

    // 别的画板里挪了一个东西：这个画板的版本不变
    store.transact('move b', (tx) => tx.update(inB, { transform: translation(99, 99) }));
    expect(subtreeStamp(store, a)).toBe(stampA);
    expect(subtreeStamp(store, b)).not.toBe(stampB);

    // 这个画板里改了颜色
    store.transact('color', (tx) => tx.update(inA, { fill: solid(rgba(0, 1, 0)) }));
    const afterColor = subtreeStamp(store, a);
    expect(afterColor).not.toBe(stampA);

    // 换了顺序
    store.transact('order', (tx) => tx.update(other, { index: 'Zz' }));
    const afterOrder = subtreeStamp(store, a);
    expect(afterOrder).not.toBe(afterColor);

    // 删掉一个
    store.transact('remove', (tx) => tx.remove(other));
    expect(subtreeStamp(store, a)).not.toBe(afterOrder);
  });

  it('什么也没改时一样；撤销回去以后和原来一样（节点又是原来那个对象）', () => {
    const store = DocStore.create();
    const a = board(store, 0);
    const inA = rect(store, a, 'a0');
    const before = subtreeStamp(store, a);
    expect(subtreeStamp(store, a)).toBe(before);
    store.transact('move', (tx) => tx.update(inA, { transform: translation(5, 5) }));
    expect(subtreeStamp(store, a)).not.toBe(before);
    store.undo();
    expect(subtreeStamp(store, a)).toBe(before);
  });

  it('根页面变了（颜色样式、变量记在上面）时每个画板都要重画', () => {
    const store = DocStore.create();
    const a = board(store, 0);
    const before = subtreeStamp(store, a);
    store.transact('style', (tx) => tx.update(store.root.id, { name: 'renamed page' }));
    expect(subtreeStamp(store, a)).not.toBe(before);
  });

  it('不存在的节点是空的', () => {
    expect(subtreeStamp(DocStore.create(), 'missing')).toBe('');
  });
});

describe('排队画缩略图', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('同一张只画最后一次；等 delay 过了才画', async () => {
    const drawn: string[] = [];
    queueThumbnail('slide:1', () => drawn.push('old'), { delay: 150 });
    queueThumbnail('slide:1', () => drawn.push('new'), { delay: 150 });
    expect(pendingThumbnails()).toBe(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(drawn).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(drawn).toEqual(['new']);
    expect(pendingThumbnails()).toBe(0);
  });

  it('看得见的先画', async () => {
    const drawn: string[] = [];
    queueThumbnail('a', () => drawn.push('hidden'), { visible: () => false });
    queueThumbnail('b', () => drawn.push('visible'), { visible: () => true });
    await vi.advanceTimersByTimeAsync(50);
    expect(drawn).toEqual(['visible', 'hidden']);
  });

  it('取消了的不画；取消旧的不会把同一张后来排的也取消', async () => {
    const drawn: string[] = [];
    const cancel = queueThumbnail('x', () => drawn.push('first'));
    cancel();
    const cancelOld = queueThumbnail('y', () => drawn.push('old'));
    queueThumbnail('y', () => drawn.push('latest'));
    cancelOld();
    await vi.advanceTimersByTimeAsync(50);
    expect(drawn).toEqual(['latest']);
  });

  it('一段里画久了就让出来，剩下的下一段接着画', async () => {
    const drawn: number[] = [];
    let clock = 0;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => clock);
    try {
      for (let i = 0; i < 5; i++) {
        queueThumbnail(`slow:${i}`, () => {
          clock += 8; // 每张画 8 毫秒
          drawn.push(i);
        });
      }
      await vi.advanceTimersByTimeAsync(1);
      // 一段最多 12 毫秒：画了两张（8、16）就停下
      expect(drawn).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(50);
      expect(drawn).toHaveLength(5);
    } finally {
      spy.mockRestore();
    }
  });

  it('画的时候出错不影响后面的', async () => {
    const drawn: string[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    queueThumbnail('bad', () => {
      throw new Error('boom');
    });
    queueThumbnail('good', () => drawn.push('good'));
    await vi.advanceTimersByTimeAsync(50);
    expect(drawn).toEqual(['good']);
    warn.mockRestore();
  });
});

describe('缩略图画多大', () => {
  it('按显示宽度乘屏幕像素比，往上取到 40 的倍数，不超过上限', () => {
    expect(thumbnailPixels(150, 1, 360)).toBe(160);
    expect(thumbnailPixels(150, 2, 360)).toBe(320);
    expect(thumbnailPixels(250, 2, 360)).toBe(360);
    // 还没量到宽度：按上限
    expect(thumbnailPixels(0, 2, 360)).toBe(360);
    // 像素比小于 1 时按 1
    expect(thumbnailPixels(100, 0.5, 360)).toBe(120);
  });
});
