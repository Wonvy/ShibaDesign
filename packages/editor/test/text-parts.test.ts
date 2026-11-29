import { beforeAll, describe, expect, it } from 'vitest';
import {
  createNode,
  rgba,
  solid,
  translation,
  type ArtboardNode,
  type SlideAnimation,
  type TextNode,
} from '@shiba/core';
import { ensureTextFonts, type CanvasKit } from '@shiba/renderer';
import { MAX_TEXT_PARTS, textAnimationParts, textAnimationSplittable } from '../src';
import { addInterFont, canvasKit, scene } from './helpers';

let ck: CanvasKit;

beforeAll(async () => {
  ck = await canvasKit();
});

async function textScene(text: string) {
  const s = scene(ck, []);
  addInterFont(s.editor);
  const node = s.store.transact('t', (tx) =>
    tx.create(
      createNode('text', {
        parent: s.board,
        index: s.store.indexOnTop(s.board),
        seq: 1,
        transform: translation(100, 100),
        text,
        style: {
          fontFamily: { latin: 'Inter', cjk: 'Inter' },
          fontSize: 20,
          fontWeight: 400,
          lineHeight: 1.5,
          letterSpacing: 0,
        },
        align: 'left',
        sizing: 'auto',
        fill: solid(rgba(0, 0, 0)),
      }),
    ),
  ) as TextNode;
  await ensureTextFonts(s.editor.fonts, node);
  return { s, node: s.store.get(node.id) as TextNode };
}

describe('文本动画的拆分', () => {
  it('逐字：每个字一部分（空白不算），外框是它的选区四周留一点，记着属于第几段、第几个词', async () => {
    const { s, node } = await textScene('Hi you\nOK');
    const parts = textAnimationParts(s.editor, node, 'char')!;
    expect(parts.map((p) => node.text.slice(p.start, p.end))).toEqual(['H', 'i', 'y', 'o', 'u', 'O', 'K']);
    expect(parts.map((p) => p.word)).toEqual([0, 0, 1, 1, 1, 2, 2]);
    expect(parts.map((p) => p.paragraph)).toEqual([0, 0, 0, 0, 0, 1, 1]);
    // 外框包住这个字的选区，从左到右排；第二段在第一段下面
    const [h, i] = parts;
    const rect = s.editor.textLayouts.selectionRects(node, 0, 1)[0]!;
    expect(h!.box.x).toBeLessThan(rect.x);
    expect(h!.box.x + h!.box.w).toBeGreaterThan(rect.x + rect.w);
    expect(i!.box.x).toBeGreaterThan(h!.box.x);
    expect(parts[5]!.box.y).toBeGreaterThan(h!.box.y + 20);
  });

  it('按段落、按词；没有字或者太多时拆不了', async () => {
    const { s, node } = await textScene('Hello world\nsecond line');
    expect(textAnimationParts(s.editor, node, 'paragraph')!.map((p) => [p.start, p.end, p.paragraph])).toEqual([
      [0, 11, 0],
      [12, 23, 1],
    ]);
    expect(textAnimationParts(s.editor, node, 'word')!.map((p) => [node.text.slice(p.start, p.end), p.word])).toEqual([
      ['Hello', 0],
      ['world', 1],
      ['second', 2],
      ['line', 3],
    ]);
    const blank = await textScene('   ');
    expect(textAnimationParts(blank.s.editor, blank.node, 'char')).toBeNull();
    const long = await textScene('x'.repeat(MAX_TEXT_PARTS + 1));
    expect(textAnimationParts(long.s.editor, long.node, 'char')).toBeNull();
    expect(textAnimationParts(long.s.editor, long.node, 'paragraph')).toHaveLength(1);
  });

  it('拆不拆得开按这一页的动画里最细的单位算，和编译演示稿时一样', async () => {
    const anim = (target: string, patch: Partial<SlideAnimation>): SlideAnimation => ({
      id: Math.random().toString(36),
      target,
      effect: 'entrance.fade',
      start: 'onClick',
      duration: 500,
      delay: 0,
      ...patch,
    });
    const { s, node } = await textScene('Hello world\nsecond line');
    expect(textAnimationSplittable(s.editor, node, [])).toBe(false);
    expect(textAnimationSplittable(s.editor, node, [anim(node.id, { textUnit: 'paragraph' })])).toBe(true);
    // 动作路径不拆
    expect(
      textAnimationSplittable(s.editor, node, [anim(node.id, { effect: 'motion.line', textUnit: 'paragraph' })]),
    ).toBe(false);
    // 很长的一段字：按段落拆得开，但同一页上还有逐字的动画时要按字拆，太多了就整体播放
    const long = await textScene('x'.repeat(MAX_TEXT_PARTS + 1));
    const byParagraph = anim(long.node.id, { textUnit: 'paragraph', paragraphClick: true });
    expect(textAnimationSplittable(long.s.editor, long.node, [byParagraph])).toBe(true);
    expect(
      textAnimationSplittable(long.s.editor, long.node, [byParagraph, anim(long.node.id, { textUnit: 'char' })]),
    ).toBe(false);
  });
});

describe('自动翻页', () => {
  it('设置、改、去掉都是一步撤销；时间夹在范围里', () => {
    const s = scene(ck, []);
    const deck = () => (s.store.get(s.board) as ArtboardNode).deck!;
    s.editor.commands.run('slide.setAdvance', { slideId: s.board, advance: 3000 });
    expect(deck().advance).toBe(3000);
    s.editor.commands.run('slide.setAdvance', { slideId: s.board, advance: -10 });
    expect(deck().advance).toBe(0);
    s.editor.commands.run('slide.setAdvance', { slideId: s.board, advance: null });
    expect('advance' in deck()).toBe(false);
    s.store.undo();
    expect(deck().advance).toBe(0);
    s.store.undo();
    expect(deck().advance).toBe(3000);
    // 值没变时不多一步
    const label = s.store.undoLabel;
    s.editor.commands.run('slide.setAdvance', { slideId: s.board, advance: 3000 });
    expect(s.store.undoLabel).toBe(label);
  });
});

describe('循环播放', () => {
  it('切换、指定开关都是一步撤销，没变时不多一步', () => {
    const s = scene(ck, []);
    const loop = () => (s.store.root as { loop?: boolean }).loop;
    s.editor.commands.run('present.loop');
    expect(loop()).toBe(true);
    s.editor.commands.run('present.loop', { loop: true });
    expect(s.store.undoLabel).toBe('presentation loop');
    s.editor.commands.run('present.loop', { loop: false });
    expect('loop' in s.store.root).toBe(false);
    s.store.undo();
    expect(loop()).toBe(true);
    s.store.undo();
    expect(loop()).toBeUndefined();
  });
});
