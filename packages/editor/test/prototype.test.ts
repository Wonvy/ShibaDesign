import { beforeAll, describe, expect, it } from 'vitest';
import { clickInteraction, createNode, rgba, solid } from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import { hitLinkHandle, linkHandle } from '../src';
import { canvasKit, pointer, scene, type Scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

/** 第一页（0, 0, 1000 × 600）上有一个矩形；右边再加一页（1200, 0） */
function twoSlides(): Scene & { second: string } {
  const s = scene(ck, [[100, 100, 100, 100]]);
  const second = s.store.transact('board', (tx) =>
    tx.create(
      createNode('artboard', {
        parent: s.store.root.id,
        index: 'a1',
        seq: 2,
        size: [1000, 600],
        transform: [1, 0, 0, 1, 1200, 0],
        fill: solid(rgba(1, 1, 1)),
        deck: { order: 'a1', notes: '' },
      }),
    ),
  ).id;
  return { ...s, second };
}

/** 用选择工具从 a 拖到 b */
function drag(s: Scene, a: { x: number; y: number }, b: { x: number; y: number }) {
  const tool = s.editor.tools.get('select')!;
  tool.onPointerDown!(pointer(a), s.editor);
  tool.onPointerMove!(pointer({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }), s.editor);
  tool.onPointerMove!(pointer(b), s.editor);
  tool.onPointerUp!(pointer(b, { down: false }), s.editor);
}

describe('原型的拖线连接', () => {
  it('选中一个对象时右边外面有圆点；拖到另一页松手就连上，拖到空白处松手就去掉', () => {
    const s = twoSlides();
    s.editor.setViewMode('canvas');
    s.editor.camera = { zoom: 1, x: 0, y: 0 };
    s.editor.select([s.rects[0]!]);
    const handle = linkHandle(s.editor)!;
    // 矩形右边在 200、中线在 150，圆点再往外 18
    expect(handle.at).toEqual({ x: 218, y: 150 });
    expect(hitLinkHandle(s.editor, 220, 152)?.id).toBe(s.rects[0]);

    drag(s, handle.at, { x: 1500, y: 300 });
    const rect = () => s.store.get(s.rects[0]!)!;
    expect(clickInteraction(rect())?.action).toEqual({ type: 'navigate', target: s.second });
    // 选区没变，还是这个矩形
    expect(s.editor.selection).toEqual([s.rects[0]]);

    // 拖到自己所在的这一页上不算，等于拖到空白处：去掉
    drag(s, linkHandle(s.editor)!.at, { x: 500, y: 500 });
    expect(rect().interactions).toBeUndefined();
    s.store.undo();
    expect(clickInteraction(rect())?.action).toEqual({ type: 'navigate', target: s.second });
  });

  it('只是点一下圆点不改；保留原来的过渡效果；只有一页时、多选时、幻灯片视图里没有圆点', () => {
    const s = twoSlides();
    s.editor.setViewMode('canvas');
    s.editor.camera = { zoom: 1, x: 0, y: 0 };
    s.store.transact('link', (tx) =>
      tx.update(s.rects[0]!, {
        interactions: [
          {
            trigger: 'click',
            action: { type: 'back' },
            transition: { effect: 'fade', duration: 300 },
          },
        ],
      }),
    );
    s.editor.select([s.rects[0]!]);
    const at = linkHandle(s.editor)!.at;
    drag(s, at, { x: at.x + 2, y: at.y });
    expect(clickInteraction(s.store.get(s.rects[0]!)!)?.action).toEqual({ type: 'back' });
    drag(s, at, { x: 1500, y: 300 });
    expect(clickInteraction(s.store.get(s.rects[0]!)!)).toEqual({
      trigger: 'click',
      action: { type: 'navigate', target: s.second },
      transition: { effect: 'fade', duration: 300 },
    });

    s.editor.setViewMode('slides');
    expect(linkHandle(s.editor)).toBeNull();
    const only = scene(ck, [[100, 100, 100, 100]]);
    only.editor.setViewMode('canvas');
    only.editor.select([only.rects[0]!]);
    expect(linkHandle(only.editor)).toBeNull();
  });
});
