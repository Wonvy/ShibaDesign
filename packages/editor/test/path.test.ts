import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DocStore,
  GLYPH_LIBRARY_MIME,
  createNode,
  encodeGlyphLibrary,
  rgba,
  setCharacterStyle,
  solid,
  textAppearanceBasis,
  translation,
  type ArtboardNode,
  type NodeId,
  type PathNode,
  type SceneNode,
  type Stroke,
  type TextNode,
} from '@shiba/core';
import { Renderer, loadCanvasKit, parseUnicodeRange, type CanvasKit, type FontFaceSource } from '@shiba/renderer';
import { createEditor, textPathHandle, type Editor } from '../src';
import { pointer } from './helpers';

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

function file(specifier: string): ArrayBuffer {
  const buffer = readFileSync(require.resolve(specifier));
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

/** fontsource 的字体包：排版用 woff2，读字形用同一个分片的 woff */
function fontsourceFaces(pkg: string, prefix: string, weights = [400, 700]): FontFaceSource[] {
  const unicode = require(`${pkg}/unicode.json`) as Record<string, string>;
  const root = path.dirname(require.resolve(`${pkg}/package.json`));
  const faces: FontFaceSource[] = [];
  for (const [key, range] of Object.entries(unicode)) {
    const chunk = key.replace(/[[\]]/g, '');
    for (const weight of weights) {
      const name = `${prefix}-${chunk}-${weight}-normal`;
      if (!existsSync(path.join(root, 'files', `${name}.woff2`))) continue;
      faces.push({
        chunk,
        weight,
        italic: false,
        ranges: parseUnicodeRange(range),
        load: async () => file(`${pkg}/files/${name}.woff2`),
        loadEmbeddable: async () => file(`${pkg}/files/${name}.woff`),
      });
    }
  }
  return faces;
}

const WIDTH = 320;
const HEIGHT = 200;

function setup(): { editor: Editor; store: DocStore; board: ArtboardNode; add: <T extends SceneNode>(node: T) => T } {
  const store = DocStore.create();
  const board = store.transact('board', (tx) =>
    tx.create(
      createNode('artboard', {
        parent: store.root.id,
        index: 'a0',
        seq: 1,
        size: [WIDTH, HEIGHT],
        fill: solid(rgba(1, 1, 1)),
        deck: { order: 'a0', notes: '' },
      }),
    ),
  ) as ArtboardNode;
  const editor = createEditor({
    ck,
    store,
    theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
    defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
  });
  editor.fonts.addFamily({ name: 'Inter', faces: fontsourceFaces('@fontsource/inter', 'inter') });
  // 中文只装常规体，粗体由排版引擎描粗模拟，用来测转轮廓时的模拟粗体
  editor.fonts.addFamily({
    name: 'Noto Sans SC',
    faces: fontsourceFaces('@fontsource/noto-sans-sc', 'noto-sans-sc', [400]),
  });
  const add = <T extends SceneNode>(node: T): T => store.transact('add', (tx) => tx.create(node)) as T;
  return { editor, store, board, add };
}

const on = (store: DocStore, parent: NodeId) => ({ parent, index: store.indexOnTop(parent), seq: 1 });

/** 把画板按 scale 倍画出来 */
function render(editor: Editor, board: ArtboardNode, scale = 2): Uint8ClampedArray {
  const renderer = new Renderer(
    ck,
    {} as HTMLCanvasElement,
    editor.store,
    editor.nodeTypes,
    editor.geometry,
    editor.images,
  );
  const bitmap = renderer.renderToBitmap(board.id, WIDTH * scale, HEIGHT * scale)!;
  renderer.dispose();
  return bitmap.data;
}

/** 两张图有多少像素明显不同（任一通道差超过 threshold），占全部像素的比例 */
function difference(a: Uint8ClampedArray, b: Uint8ClampedArray, threshold = 64): { ratio: number; max: number } {
  let count = 0;
  let max = 0;
  for (let i = 0; i < a.length; i += 4) {
    let d = 0;
    for (let k = 0; k < 4; k++) d = Math.max(d, Math.abs(a[i + k]! - b[i + k]!));
    max = Math.max(max, d);
    if (d > threshold) count++;
  }
  return { ratio: count / (a.length / 4), max };
}

/** 一样东西有没有画出来：和空白画板比有多少像素不同 */
function inked(editor: Editor, board: ArtboardNode, pixels: Uint8ClampedArray): number {
  const hidden = editor.store.children(board.id).map((n) => n.id);
  editor.store.transact('hide', (tx) => hidden.forEach((id) => tx.update(id, { visible: false })));
  const blank = render(editor, board);
  editor.store.undo();
  return difference(blank, pixels).ratio;
}

describe('轮廓化描边', () => {
  const strokes: [string, Stroke][] = [
    ['实线、尖角', { color: rgba(0.1, 0.2, 0.8), width: 12 }],
    ['圆头圆角', { color: rgba(0.1, 0.2, 0.8), width: 12, cap: 'round', join: 'round' }],
    ['虚线', { color: rgba(0.8, 0.1, 0.1), width: 6, dash: [24, 10] }],
    ['多段虚线、负的起始偏移', { color: rgba(0.8, 0.1, 0.1), width: 5, dash: [30, 8, 4, 8], dashOffset: -13 }],
    ['点线', { color: rgba(0, 0.5, 0), width: 8, dash: [0, 16], cap: 'round' }],
  ];

  for (const [label, stroke] of strokes) {
    it(`${label}：转出来的路径和画布上画的描边逐像素一致`, () => {
      const { editor, store, board, add } = setup();
      const rect = add(
        createNode('rect', {
          ...on(store, board.id),
          transform: [0.94, 0.34, -0.34, 0.94, 60, 30],
          size: [150, 90],
          cornerRadius: 18,
          fill: null,
          stroke,
        }),
      );
      const ellipse = add(
        createNode('ellipse', {
          ...on(store, board.id),
          transform: translation(200, 60),
          size: [90, 110],
          fill: null,
          stroke,
        }),
      );
      const open = add(
        createNode('path', {
          ...on(store, board.id),
          transform: translation(30, 150),
          size: [260, 30],
          fillRule: 'nonzero',
          subpaths: [
            {
              closed: false,
              anchors: [
                { x: 0, y: 30, inX: 0, inY: 30, outX: 60, outY: -20 },
                { x: 130, y: 15, inX: 100, inY: 15, outX: 130, outY: 15 },
                { x: 260, y: 0, inX: 260, inY: 0, outX: 260, outY: 0 },
              ],
            },
          ],
          fill: null,
          stroke,
        }),
      );
      const before = render(editor, board);
      editor.select([rect.id, ellipse.id, open.id]);
      expect(editor.commands.run('path.outlineStroke')).toBe(true);

      // 没有填充的形状直接换成路径，id 不变，按描边颜色填充
      for (const id of [rect.id, ellipse.id, open.id]) {
        const node = store.get(id)!;
        expect(node.type).toBe('path');
        if (node.type !== 'path') continue;
        expect(node.stroke).toBeNull();
        expect(node.fill).toEqual(solid(stroke.color));
      }
      const after = render(editor, board);
      const diff = difference(before, after);
      // 只在边缘的抗锯齿上差一点。虚线在曲线上的位置要量弧长，画布按当前缩放倍数量（这里是 2 倍），
      // 转出来的按 4 倍的精度量，沿着圆角走一段以后会差零点几个像素
      expect(diff.ratio).toBeLessThan(0.002);
      expect(diff.max).toBeLessThan(224);
      expect(inked(editor, board, after)).toBeGreaterThan(0.02);

      // 一步撤销回到原来的形状
      editor.commands.run('edit.undo');
      expect(store.get(rect.id)?.type).toBe('rect');
      expect(difference(before, render(editor, board)).max).toBe(0);
    });
  }

  it('有填充的形状换成编组：下面是去掉描边的原形状，上面是描边转成的路径；动画还在', () => {
    const { editor, store, board, add } = setup();
    const rect = add(
      createNode('rect', {
        ...on(store, board.id),
        name: '卡片',
        transform: translation(40, 40),
        size: [160, 100],
        cornerRadius: 12,
        opacity: 0.8,
        fill: solid(rgba(1, 0.8, 0.2)),
        stroke: { color: rgba(0.2, 0.2, 0.2, 0.6), width: 10, dash: [20, 6] },
      }),
    );
    store.transact('animate', (tx) =>
      tx.update(board.id, {
        deck: {
          ...board.deck!,
          animations: [{ id: 'a1', target: rect.id, effect: 'fade', start: 'onClick', duration: 500, delay: 0 }],
        },
      }),
    );
    const before = render(editor, board);
    editor.select([rect.id]);
    editor.commands.run('path.outlineStroke');

    const group = store.get(rect.id)!;
    expect(group.type).toBe('group');
    expect(group.name).toBe('卡片');
    expect(group.opacity).toBe(0.8);
    const [fill, stroke] = store.children(rect.id);
    expect(fill?.type).toBe('rect');
    expect(fill && 'stroke' in fill ? fill.stroke : 'x').toBeNull();
    expect(stroke?.type).toBe('path');
    expect((store.get(board.id) as ArtboardNode).deck!.animations![0]!.target).toBe(rect.id);
    expect(editor.selection).toEqual([rect.id]);
    // 半透明的描边叠在填充上：组的不透明度是整体应用的，和原来一样
    expect(difference(before, render(editor, board)).ratio).toBeLessThan(0.001);
  });

  it('布尔组：运算对象跟着填充部分走', () => {
    const { editor, store, board, add } = setup();
    const a = add(
      createNode('rect', { ...on(store, board.id), size: [100, 100], cornerRadius: 0, fill: null, stroke: null }),
    );
    const b = add(
      createNode('ellipse', {
        ...on(store, board.id),
        transform: translation(50, 50),
        size: [100, 100],
        fill: null,
        stroke: null,
      }),
    );
    editor.select([a.id, b.id]);
    editor.commands.run('boolean.create', 'union');
    const booleanId = editor.selection[0]!;
    store.transact('style', (tx) =>
      tx.update(booleanId, { fill: solid(rgba(0.3, 0.6, 0.9)), stroke: { color: rgba(0, 0, 0), width: 6 } }),
    );
    const before = render(editor, board);
    editor.commands.run('path.outlineStroke');
    const [fill] = store.children(booleanId);
    expect(fill?.type).toBe('boolean');
    expect(store.children(fill!.id).map((n) => n.id)).toEqual([a.id, b.id]);
    expect(difference(before, render(editor, board)).ratio).toBeLessThan(0.001);
  });

  it('没有描边的形状不能用', () => {
    const { editor, store, board, add } = setup();
    const rect = add(
      createNode('rect', {
        ...on(store, board.id),
        size: [100, 100],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0)),
        stroke: null,
      }),
    );
    editor.select([rect.id]);
    expect(editor.commands.canRun('path.outlineStroke')).toBe(false);
  });
});

describe('偏移路径', () => {
  function rectSetup() {
    const env = setup();
    const rect = env.add(
      createNode('rect', {
        ...on(env.store, env.board.id),
        transform: translation(100, 50),
        size: [100, 60],
        cornerRadius: 0,
        fill: solid(rgba(0.2, 0.4, 0.8)),
        stroke: { color: rgba(0, 0, 0), width: 2 },
      }),
    );
    env.editor.select([rect.id]);
    return { ...env, rect };
  }

  it('往外扩：新路径在原形状下面，尖角时还是矩形，每边多出偏移的距离', () => {
    const { editor, store, rect } = rectSetup();
    editor.commands.run('path.offset', { distance: 10, join: 'miter' });
    const [created] = editor.selection;
    const node = store.get(created!)!;
    expect(node.type).toBe('path');
    const bounds = editor.geometry.worldBounds(node);
    expect(bounds.x).toBeCloseTo(90, 3);
    expect(bounds.y).toBeCloseTo(40, 3);
    expect(bounds.w).toBeCloseTo(120, 3);
    expect(bounds.h).toBeCloseTo(80, 3);
    // 样式照搬，原形状还在，新路径在它下面
    expect(node.type === 'path' && node.fill).toEqual(solid(rgba(0.2, 0.4, 0.8)));
    expect(node.type === 'path' && node.stroke?.width).toBe(2);
    expect(store.get(rect.id)).toBe(rect);
    const order = store.children(rect.parent!).map((n) => n.id);
    expect(order.indexOf(created!)).toBe(order.indexOf(rect.id) - 1);
  });

  it('往里缩：在原形状上面，每边少偏移的距离；圆角外扩时四个角是圆的', () => {
    const { editor, store, rect } = rectSetup();
    editor.commands.run('path.offset', { distance: -10, join: 'miter' });
    const inner = store.get(editor.selection[0]!)!;
    const bounds = editor.geometry.worldBounds(inner);
    expect(bounds.w).toBeCloseTo(80, 3);
    expect(bounds.h).toBeCloseTo(40, 3);
    const order = store.children(rect.parent!).map((n) => n.id);
    expect(order.indexOf(inner.id)).toBe(order.indexOf(rect.id) + 1);

    editor.select([rect.id]);
    editor.commands.run('path.offset', { distance: 10, join: 'round' });
    const round = store.get(editor.selection[0]!)!;
    const outline = editor.geometry.outlineOf(round);
    const box = editor.geometry.localBounds(round);
    expect(box.w).toBeCloseTo(120, 1);
    // 角上离原来的角 10 的地方在里面，再往外一点就不在了
    const corner = 10 - 10 / Math.SQRT2;
    expect(outline.contains(corner + 0.5, corner + 0.5)).toBe(true);
    expect(outline.contains(corner - 1, corner - 1)).toBe(false);
  });

  it('没闭合的路径外扩时按选的端点：方头两头各伸出偏移的距离，不选时平头', () => {
    const env = setup();
    const corner = (x: number, y: number) => ({ x, y, inX: x, inY: y, outX: x, outY: y });
    const line = env.add(
      createNode('path', {
        ...on(env.store, env.board.id),
        transform: translation(100, 100),
        size: [200, 0],
        subpaths: [{ closed: false, anchors: [corner(0, 0), corner(200, 0)] }],
        fillRule: 'nonzero',
        fill: null,
        stroke: { color: rgba(0, 0, 0), width: 2 },
      }),
    );
    const width = (cap?: 'square') => {
      env.editor.select([line.id]);
      expect(env.editor.commands.canRun('path.offset', { distance: 10, join: 'miter', cap })).toBe(true);
      env.editor.commands.run('path.offset', { distance: 10, join: 'miter', cap });
      return Math.round(env.editor.geometry.worldBounds(env.store.get(env.editor.selection[0]!)!).w);
    };
    expect(width()).toBe(200);
    expect(width('square')).toBe(220);
    expect(env.editor.commands.canRun('path.offset', { distance: 10, join: 'miter', cap: 'pointy' as never })).toBe(
      false,
    );
  });

  it('缩没了的形状什么都不生成', () => {
    const { editor, store, rect } = rectSetup();
    const count = store.size;
    editor.commands.run('path.offset', { distance: -40, join: 'miter' });
    expect(store.size).toBe(count);
    expect(editor.selection).toEqual([rect.id]);
  });
});

describe('文字转轮廓', () => {
  function textNode(store: DocStore, board: ArtboardNode, patch: Partial<TextNode> = {}): TextNode {
    return createNode('text', {
      ...on(store, board.id),
      transform: [1, 0, 0, 1, 16, 30],
      text: 'Outline 文字转轮廓\nfine 第二行',
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 28,
        fontWeight: 400,
        lineHeight: 1.4,
        letterSpacing: 0,
      },
      align: 'left',
      sizing: 'auto',
      fill: solid(rgba(0.1, 0.1, 0.1)),
      ...patch,
    });
  }

  it('换成路径，样子和画布上排的字一致；id 和名字保留，一步撤销', async () => {
    const { editor, store, board, add } = setup();
    const text = add(textNode(store, board));
    await editor.fontsReady(board.id);
    const before = render(editor, board);
    editor.select([text.id]);

    const replaced = await editor.outlineText([text.id]);
    expect(replaced).toEqual([text.id]);
    const node = store.get(text.id)!;
    expect(node.type).toBe('path');
    expect(node.name).toBe('Outline 文字转轮廓');
    expect(editor.selection).toEqual([text.id]);
    const after = render(editor, board);
    const diff = difference(before, after);
    // 字形轮廓来自同一个字体，只在字的边缘有抗锯齿上的差别。行高 28 × 1.4 = 39.2 不是整数，字按精确的行位置摆在
    // 不是整像素的基线上（见 TextBlock.rows），字形和路径的抗锯齿差别比摆在整像素上时多一点
    expect(diff.ratio).toBeLessThan(0.008);
    expect(diff.max).toBeLessThan(224);
    expect(inked(editor, board, after)).toBeGreaterThan(0.01);

    store.undo();
    expect(store.get(text.id)).toBe(text);
  });

  it('彩色表情不在字形轮廓里：转出来是一个填了表情图片的方块，和字的路径放在一个编组里', async () => {
    const { editor, store, board, add } = setup();
    editor.fonts.addFamily({
      name: 'Noto Emoji',
      faces: fontsourceFaces('@fontsource/noto-emoji', 'noto-emoji', [400]),
    });
    editor.fonts.setFallbacks(['Noto Emoji']);
    // 2 × 2 的 PNG 当表情的图
    const png = Uint8Array.from(
      Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==',
        'base64',
      ),
    );
    editor.fonts.setColorEmoji({ png: () => png });
    const text = add(textNode(store, board, { text: 'Hi😀' }));
    await editor.fontsReady(board.id);
    await editor.outlineText([text.id]);
    const group = store.get(text.id)!;
    expect(group.type).toBe('group');
    const kids = store.children(text.id);
    const picture = kids.find((n) => n.type === 'rect')!;
    expect(picture).toMatchObject({ name: '😀', fill: { type: 'image' } });
    expect(editor.assets.has((picture as { fill: { assetId: string } }).fill.assetId)).toBe(true);
    // 方块边长和字号差不多，在"Hi"的右边
    expect(picture.size[0]).toBeGreaterThan(20);
    const path = kids.find((n) => n.type === 'path')!;
    expect(picture.transform[4]).toBeGreaterThan(editor.geometry.localBounds(path).x);
  });

  it('竖排的文字：转出来的路径和画布上竖排画的一样（汉字立着、西文横过来、下划线竖着）', async () => {
    const { editor, store, board, add } = setup();
    let text = textNode(store, board, {
      text: '竖排文字，「转轮廓」\nOutline 2024年',
      vertical: true,
      transform: [1, 0, 0, 1, 300, 20],
    });
    text = { ...text, ...setCharacterStyle(text, 0, 2, { underline: true }) } as TextNode;
    add(text);
    await editor.fontsReady(board.id);
    const before = render(editor, board);
    await editor.outlineText([text.id]);
    const after = render(editor, board);
    const diff = difference(before, after);
    expect(diff.ratio).toBeLessThan(0.005);
    expect(inked(editor, board, after)).toBeGreaterThan(0.005);
  });

  it('沿路径排列：选中文字和圆，文字沿着圆排、圆删掉，一步撤销；转出来的路径和画布上画的一样；取消时把路径放回来', async () => {
    const { editor, store, board, add } = setup();
    const text = add(textNode(store, board, { text: 'Around the circle 沿着圆排', transform: [1, 0, 0, 1, 16, 30] }));
    const circle = add(
      createNode('ellipse', {
        ...on(store, board.id),
        transform: [1, 0, 0, 1, 120, 60],
        size: [160, 160],
        fill: solid(rgba(0.9, 0.9, 0.9)),
        stroke: null,
      }),
    );
    await editor.fontsReady(board.id);
    editor.select([text.id, circle.id]);
    expect(editor.commands.canRun('text.onPath')).toBe(true);
    editor.commands.run('text.onPath');
    const placed = store.get(text.id) as TextNode;
    expect(store.get(circle.id)).toBeUndefined();
    expect(placed.onPath!.subpaths[0]!.closed).toBe(true);
    // 圆在画板上 (120, 60) 起、160 见方，换算到文字的本地坐标（文字在 (16, 30)）
    const xs = placed.onPath!.subpaths[0]!.anchors.map((a) => a.x);
    expect(Math.min(...xs)).toBeCloseTo(120 - 16, 3);
    expect(Math.max(...xs)).toBeCloseTo(280 - 16, 3);
    expect(editor.selection).toEqual([text.id]);

    // 画布上沿路径画的字和转出来的路径逐像素比
    await editor.fontsReady(board.id);
    const before = render(editor, board);
    expect(inked(editor, board, before)).toBeGreaterThan(0.005);

    editor.commands.run('text.releasePath');
    const released = store.get(text.id) as TextNode;
    expect(released.onPath).toBeUndefined();
    const restored = store.children(board.id).find((n) => n.type === 'path')!;
    expect(restored).toMatchObject({ fill: null });
    // 放回来的路径在文字下面
    const order = store.children(board.id).map((n) => n.id);
    expect(order.indexOf(restored.id)).toBeLessThan(order.indexOf(text.id));
    store.undo();
    expect(store.get(text.id)).toBe(placed);

    await editor.outlineText([text.id]);
    const after = render(editor, board);
    const diff = difference(before, after);
    expect(diff.ratio).toBeLessThan(0.005);
    store.undo();
    store.undo();
    expect(store.get(circle.id)).toBeDefined();
  });

  it('几种颜色、下划线、模拟粗体：每种颜色一条路径，放在编组里', async () => {
    const { editor, store, board, add } = setup();
    let text = textNode(store, board, { text: 'Red 红色 blue 蓝色\nUnder 下划线' });
    text = { ...text, ...setCharacterStyle(text, 0, 6, { color: rgba(0.9, 0.1, 0.1) }) } as TextNode;
    text = { ...text, ...setCharacterStyle(text, 7, 14, { color: rgba(0.1, 0.2, 0.9), fontWeight: 700 }) } as TextNode;
    text = { ...text, ...setCharacterStyle(text, 15, 24, { underline: true, strikethrough: true }) } as TextNode;
    add(text);
    await editor.fontsReady(board.id);
    const before = render(editor, board);

    await editor.outlineText([text.id]);
    const group = store.get(text.id)!;
    expect(group.type).toBe('group');
    const parts = store.children(text.id);
    expect(parts.map((p) => p.type)).toEqual(['path', 'path', 'path']);
    const afterPx = render(editor, board);
    // 模拟粗体、下划线、删除线都和画布上一致：差别只在边缘的抗锯齿上（行高不是整数，字摆在不是整像素的基线上，见上一个测试）
    const diff = difference(before, afterPx);
    expect(diff.ratio).toBeLessThan(0.01);
    // 模拟粗体：画布上是字体引擎加粗，转出来的轮廓按估算的宽度描边，个别边缘的像素差得多一点
    expect(diff.max).toBeLessThan(240);
  });

  it('从 PDF 导入、没改过的文字用原文件的字形转：每种颜色一条路径', async () => {
    const { editor, store, board, add } = setup();
    const square = [0, 0, 0, 1, 0.7, 0, 1, 0.7, 0.7, 1, 0, 0.7, 4];
    const meta = await editor.assets.add(encodeGlyphLibrary([square], { text: ['口'], advances: [0.8] }), {
      mime: GLYPH_LIBRARY_MIME,
      width: 0,
      height: 0,
    });
    const text = add(textNode(store, board, { text: '口口口', size: [80, 40] }));
    const appearance = {
      runs: [
        { library: meta.id, matrix: [40, 0, 0, -40] as const, glyphs: [0, 0, 40, 0, 40, 40] },
        { library: meta.id, matrix: [40, 0, 0, -40] as const, glyphs: [0, 80, 40], color: rgba(1, 0, 0) },
      ],
      basis: textAppearanceBasis(text),
      baseline: 40,
    };
    store.transact('freeze', (tx) => tx.update(text.id, { appearance }));
    const before = render(editor, board);

    await editor.outlineText([text.id]);
    const parts = store.children(text.id);
    expect(parts.map((p) => (p.type === 'path' ? p.fill : null))).toEqual([
      solid(rgba(0.1, 0.1, 0.1)),
      solid(rgba(1, 0, 0)),
    ]);
    // 两个黑色的方块在一条路径里：外框是 (16, 42) 起、宽 68、高 28
    expect(editor.geometry.worldBounds(parts[0]!)).toEqual({ x: 16, y: 42, w: 68, h: 28 });
    expect(difference(before, render(editor, board)).max).toBe(0);
  });

  it('没有填充的文字不转', async () => {
    const { editor, store, board, add } = setup();
    const text = add(textNode(store, board, { fill: null }));
    expect(await editor.outlineText([text.id])).toEqual([]);
    expect(store.get(text.id)).toBe(text);
  });
});

describe('沿路径排列的文字：起点控件、翻到另一侧、直接改路径', () => {
  const point = (x: number, y: number) => ({ x, y, inX: x, inY: y, outX: x, outY: y });
  /** 一条从 (0, 0) 到 (300, 0) 的直线（文字的本地坐标），文字放在画板的 (10, 100) */
  async function lineText() {
    const env = setup();
    const subpaths = [{ closed: false, anchors: [point(0, 0), point(300, 0)] }];
    const text = env.add(
      createNode('text', {
        ...on(env.store, env.board.id),
        transform: [1, 0, 0, 1, 10, 100],
        text: 'Path',
        style: {
          fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
          fontSize: 20,
          fontWeight: 400,
          lineHeight: 1.2,
          letterSpacing: 0,
        },
        align: 'left',
        sizing: 'auto',
        fill: solid(rgba(0.1, 0.1, 0.1)),
        onPath: { subpaths },
      }),
    );
    await env.editor.fontsReady(env.board.id);
    env.editor.select([text.id]);
    const current = () => (env.store.get(text.id) as TextNode).onPath!;
    return { ...env, text, subpaths, current };
  }

  it('拖起点控件：沿着路径挪起点，拖到路径另一边翻过去；一次拖动是一步撤销', async () => {
    const { editor, store, text, current, subpaths } = await lineText();
    const handle = textPathHandle(editor)!;
    expect(handle.base.x).toBeCloseTo(10, 3);
    expect(handle.base.y).toBeCloseTo(100, 3);
    // 控件朝字的上方
    expect(handle.tip.y).toBeLessThan(handle.base.y - 15);
    const tool = editor.tools.get('select')!;
    tool.onPointerDown!(pointer({ x: 10, y: 90 }), editor);
    tool.onPointerMove!(pointer({ x: 60, y: 95 }), editor);
    expect(current()).toEqual({ subpaths, offset: 50 });
    // 拖到路径下面：翻过去，起点从终点往前量
    tool.onPointerMove!(pointer({ x: 80, y: 130 }), editor);
    expect(current()).toEqual({ subpaths, offset: 230, flip: true });
    tool.onPointerUp!(pointer({ x: 80, y: 130 }, { down: false }), editor);
    // 翻过去的字在路径下面：文本框往上只伸出字的下沿那一点（没翻时往上伸出一整个上沿）
    const layout = editor.textLayouts.get(store.get(text.id) as TextNode);
    expect(layout.top).toBeGreaterThan(-8);
    expect(layout.top + layout.height).toBeGreaterThan(15);
    store.undo();
    expect(current()).toEqual({ subpaths });
  });

  it('翻到另一侧的命令：第一行的正中还在原来的位置，再翻一次回来', async () => {
    const { editor, store, text, current, subpaths } = await lineText();
    store.transact('offset', (tx) => tx.update(text.id, { onPath: { subpaths, offset: 50 } }));
    const width = editor.textLayouts.get({ ...(store.get(text.id) as TextNode), onPath: undefined }).lines[0]!.width;
    editor.commands.run('text.flipPath');
    expect(current().flip).toBe(true);
    // 正中在 50 + width / 2 处，翻过来从终点量是 300 − 50 − width / 2，起点再往前半个宽度
    expect(current().offset).toBeCloseTo(250 - width, 1);
    editor.commands.run('text.flipPath');
    expect(current().flip).toBeUndefined();
    expect(current().offset).toBeCloseTo(50, 1);
  });

  it('直接选择工具改文字沿着的路径：拖锚点，文字还是文字，一步撤销', async () => {
    const { editor, store, text, current, subpaths } = await lineText();
    editor.setTool('direct');
    const direct = editor.tools.get('direct')!;
    // 终点在画板上 (310, 100)
    direct.onPointerDown!(pointer({ x: 310, y: 100 }), editor);
    direct.onPointerMove!(pointer({ x: 312, y: 96 }), editor);
    direct.onPointerMove!(pointer({ x: 310, y: 60 }), editor);
    direct.onPointerUp!(pointer({ x: 310, y: 60 }, { down: false }), editor);
    expect(store.get(text.id)!.type).toBe('text');
    expect(current().subpaths[0]!.anchors[1]).toMatchObject({ x: 300, y: -40 });
    expect(current().subpaths[0]!.anchors[0]).toEqual(subpaths[0]!.anchors[0]);
    store.undo();
    expect(current().subpaths).toEqual(subpaths);
  });

  it('下划线沿着路径弯：画布上、转轮廓都有', async () => {
    const { editor, store, text, board } = await lineText();
    const circle = {
      subpaths: [
        {
          closed: true,
          anchors: [
            { x: 150, y: -60, inX: 100, inY: -60, outX: 200, outY: -60 },
            { x: 210, y: 0, inX: 210, inY: -40, outX: 210, outY: 40 },
            { x: 150, y: 60, inX: 200, inY: 60, outX: 100, outY: 60 },
            { x: 90, y: 0, inX: 90, inY: 40, outX: 90, outY: -40 },
          ],
        },
      ],
    };
    store.transact('underline', (tx) =>
      tx.update(text.id, {
        onPath: circle,
        ...setCharacterStyle(store.get(text.id) as TextNode, 0, 4, { underline: true }),
      }),
    );
    const layout = editor.textLayouts.get(store.get(text.id) as TextNode);
    expect(layout.placedRuns.some((run) => run.outlines.length > 0)).toBe(true);
    const before = render(editor, board);
    await editor.outlineText([text.id]);
    const after = render(editor, board);
    expect(difference(before, after).ratio).toBeLessThan(0.005);
  });
});

describe('偏移路径的预览', () => {
  it('带合并键做预览：不改选区、可以撤回；撤回后正式做一次是一步撤销', async () => {
    const { canvasKit, scene } = await import('./helpers');
    const s = scene(await canvasKit(), [[100, 100, 100, 100]]);
    s.editor.select([s.rects[0]!]);
    const before = [...s.store.all()].length;
    const key = s.editor.newMergeKey('offset preview');
    s.editor.commands.run('path.offset', { distance: 10, join: 'miter', ids: [s.rects[0]!], preview: key });
    expect([...s.store.all()].length).toBe(before + 1);
    expect(s.editor.selection).toEqual([s.rects[0]]);
    // 改了距离：撤回上一次的预览再做
    expect(s.store.abandon(key)).toBe(true);
    s.editor.commands.run('path.offset', { distance: 20, join: 'round', ids: [s.rects[0]!], preview: key });
    expect([...s.store.all()].length).toBe(before + 1);
    // 确定：撤回预览，正式做
    s.store.abandon(key);
    expect([...s.store.all()].length).toBe(before);
    s.editor.commands.run('path.offset', { distance: 20, join: 'round', ids: [s.rects[0]!] });
    expect([...s.store.all()].length).toBe(before + 1);
    expect(s.editor.selection).not.toEqual([s.rects[0]]);
    s.store.undo();
    expect([...s.store.all()].length).toBe(before);
  });
});

describe('轮廓化渐变描边', () => {
  it('变成的路径用同一个渐变填，按新路径的外框记，画出来的位置不变', () => {
    const env = setup();
    const gradient = {
      type: 'gradient' as const,
      kind: 'linear' as const,
      start: { x: 0, y: 0.5 },
      end: { x: 1, y: 0.5 },
      stops: [
        { offset: 0, color: rgba(1, 0, 0) },
        { offset: 1, color: rgba(0, 0, 1) },
      ],
    };
    const rect = env.add(
      createNode('rect', {
        ...on(env.store, env.board.id),
        transform: translation(100, 50),
        size: [100, 60],
        cornerRadius: 0,
        fill: null,
        stroke: { color: rgba(0, 0, 0), width: 10, gradient },
      }),
    );
    env.editor.select([rect.id]);
    env.editor.commands.run('path.outlineStroke');
    const path = env.store.get(rect.id) as PathNode;
    expect(path.type).toBe('path');
    expect(path.fill?.type).toBe('gradient');
    const fill = path.fill as typeof gradient;
    // 新路径比矩形宽出半个线宽：从 95 到 205。渐变仍从矩形的左边（100）到右边（200）
    const left = path.transform[4] + fill.start.x * path.size[0];
    const right = path.transform[4] + fill.end.x * path.size[0];
    // 渐变的相对位置保留四位小数，换算回来差不到 0.05
    expect(left).toBeCloseTo(100, 1);
    expect(right).toBeCloseTo(200, 1);
  });
});
