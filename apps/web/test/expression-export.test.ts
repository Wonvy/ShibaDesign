import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DocStore,
  KEYFRAMES_EFFECT,
  createNode,
  framesChannel,
  rgba,
  solid,
  translation,
  type ArtboardNode,
  type Keyframe,
  type SlideAnimation,
} from '@shiba/core';
import { createEditor } from '@shiba/editor';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { completionsAt, highlightExpression } from '../src/panels/expression-hints';
import { compilePresentation, cycleTiming } from '../src/present/compile';

const require = createRequire(import.meta.url);
let ck: CanvasKit;
beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

const rotationAt = (frames: readonly Keyframe[], offset: number): number => {
  const frame = frames.find((f) => Math.abs((f.offset as number) - offset) < 1e-6)!;
  return framesChannel([{ ...frame, offset: 0 }], 'transform', 0)![0]!;
};

describe('表达式的补充（#204）：编给播放器', () => {
  it('按图层面板里的名字引用别的对象；有表达式又重复的几遍连着播（一段的时长 × 遍数，不再重复）', async () => {
    const store = DocStore.create();
    let board = '';
    const ids: string[] = [];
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
      for (const [i, name] of ['Alpha', 'Beta'].entries()) {
        ids.push(
          tx.create(
            createNode('rect', {
              parent: board,
              index: `a${i}`,
              seq: i + 1,
              name,
              transform: translation(100 + i * 300, 100),
              size: [100, 50],
              cornerRadius: 0,
              fill: solid(rgba(1, 0, 0)),
              stroke: null,
            }),
          ).id,
        );
      }
    });
    const [alpha, beta] = ids as [string, string];
    const animations: SlideAnimation[] = [
      {
        id: 'follow',
        target: alpha,
        effect: KEYFRAMES_EFFECT,
        start: 'withPrevious',
        duration: 1000,
        delay: 0,
        tracks: {},
        expressions: { rotate: 'thisComp.layer("Beta").transform.rotation' },
      },
      {
        id: 'spin',
        target: beta,
        effect: KEYFRAMES_EFFECT,
        start: 'withPrevious',
        duration: 1000,
        delay: 0,
        tracks: {
          rotate: [
            { at: 0, value: 0, easing: 'linear' },
            { at: 1, value: 360 },
          ],
        },
      },
      {
        id: 'turn',
        target: beta,
        effect: 'emphasis.spin',
        start: 'onClick',
        duration: 500,
        delay: 0,
        expressions: { rotate: 'value + time * 100' },
        repeat: 4,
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
    const steps = data.slides[0]!.steps;
    const follow = steps[0]!.find((s) => s.layer === alpha)!;
    expect(rotationAt(follow.fx!, 0.5)).toBe(180);
    const turn = steps[1]![0]!;
    expect(turn).toMatchObject({ duration: 2000, easing: 'linear' });
    expect(turn.iterations).toBeUndefined();
    expect('cycles' in turn).toBe(false);
    // 四遍连着：最后一遍末尾是转了一整圈（360）加上 2 秒 × 100
    expect(rotationAt(turn.fx!, 1)).toBe(560);
  });

  it('cycleTiming：一直重复的照样重复，播几遍的剩下几段', () => {
    expect(cycleTiming({ duration: 1000, iterations: 3 }, 3)).toEqual({ duration: 3000, iterations: undefined });
    expect(cycleTiming({ duration: 1000, iterations: 50 }, 25)).toEqual({ duration: 25000, iterations: 2 });
    expect(cycleTiming({ duration: 1000 }, 30)).toEqual({ duration: 30000, iterations: undefined });
    expect(cycleTiming({ duration: 1000, iterations: 3 }, undefined)).toEqual({});
  });
});

describe('表达式输入框的上色和提示（#204）', () => {
  it('上色：注释、字符串、数、关键字、内置的名字、. 后面的属性、运算符；写到一半的字符串也行', () => {
    const kinds = highlightExpression('var a = wiggle(2, 20); // 抖\nthisComp.layer("B').map((t) => [t.kind, t.text]);
    expect(kinds).toContainEqual(['keyword', 'var']);
    expect(kinds).toContainEqual(['builtin', 'wiggle']);
    expect(kinds).toContainEqual(['number', '20']);
    expect(kinds).toContainEqual(['comment', '// 抖']);
    expect(kinds).toContainEqual(['member', 'layer']);
    expect(kinds).toContainEqual(['string', '"B']);
    expect(kinds.map(([, text]) => text).join('')).toBe('var a = wiggle(2, 20); // 抖\nthisComp.layer("B');
  });

  it('提示：写到一半的名字、. 后面的属性、layer(" 里的对象名字；字符串和注释里不提示', () => {
    const at = (text: string, names: string[] = []) => completionsAt(text, text.length, names);
    expect(at('wig').map((c) => c.label)).toEqual(['wiggle']);
    expect(at('wig')[0]).toMatchObject({ insert: 'wiggle()', replace: 3, back: 1 });
    expect(at('Math.s').map((c) => c.label)).toEqual(expect.arrayContaining(['sin', 'sqrt', 'sign']));
    expect(at('thisComp.').map((c) => c.label)).toContain('layer');
    expect(at('thisComp.layer("Beta").transform.ro').map((c) => c.label)).toEqual(['rotation']);
    expect(at('thisComp.layer(2).rotation.').map((c) => c.label)).toContain('valueAtTime');
    expect(at('thisComp.layer("B', ['Alpha', 'Beta'])).toEqual([{ label: 'Beta', insert: 'Beta")', replace: 1 }]);
    expect(at('"wig')).toEqual([]);
    expect(at('// wig')).toEqual([]);
    expect(at('value.')).toEqual([]);
    // 已经写全了的名字不再提示它自己，能接着写长的照样提示
    expect(at('duration')).toEqual([]);
    expect(at('time').map((c) => c.label)).toEqual(['timeToFrames', 'valueAtTime', 'framesToTime', 'sourceRectAtTime']);
  });
});
