import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  AssetStore,
  DocStore,
  createNode,
  rgba,
  solid,
  translation,
  type ArtboardNode,
  type SceneNode,
  type TextNode,
} from '@shiba/core';
import { importSvg } from '@shiba/io';
import {
  FontManager,
  GeometryCache,
  ImageCache,
  NodeTypeRegistry,
  Renderer,
  TextAppearances,
  TextLayouts,
  createTextNodeType,
  ensureTextFonts,
  loadCanvasKit,
  parseUnicodeRange,
  registerBuiltinNodeTypes,
  type CanvasKit,
  type FontFaceSource,
} from '../src';
import { exportSvg } from '../src/svg';

/**
 * 导出 SVG 再打开：读回来的对象和原来是同一种（画框、带箭头的线、平滑的圆角、蒙版组、效果），
 * 画出来和原来逐像素比较
 */

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

function file(specifier: string): ArrayBuffer {
  const buffer = readFileSync(require.resolve(specifier));
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

function fontsourceFaces(pkg: string, prefix: string): FontFaceSource[] {
  const unicode = require(`${pkg}/unicode.json`) as Record<string, string>;
  const root = path.dirname(require.resolve(`${pkg}/package.json`));
  const faces: FontFaceSource[] = [];
  for (const [key, range] of Object.entries(unicode)) {
    const chunk = key.replace(/[[\]]/g, '');
    for (const weight of [400, 700]) {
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

function setup(store = DocStore.create(), assets = new AssetStore()) {
  const fonts = new FontManager(ck);
  fonts.addFamily({ name: 'Inter', faces: fontsourceFaces('@fontsource/inter', 'inter') });
  fonts.addFamily({ name: 'Noto Sans SC', faces: fontsourceFaces('@fontsource/noto-sans-sc', 'noto-sans-sc') });
  const layouts = new TextLayouts(ck, store, fonts);
  const appearances = new TextAppearances(ck, store, assets);
  const registry = registerBuiltinNodeTypes(new NodeTypeRegistry()).register(createTextNodeType(layouts, appearances));
  const geometry = new GeometryCache(ck, store, registry);
  const images = new ImageCache(ck, assets);
  const renderer = new Renderer(ck, {} as HTMLCanvasElement, store, registry, geometry, images);
  fonts.onChange(() => {
    layouts.clear();
    geometry.invalidate((n) => n.type === 'text');
  });
  const context = { ck, store, registry, geometry, layouts, fonts, appearances, images, assets };
  return { store, assets, fonts, context, renderer };
}

function pixels(png: Uint8Array): { data: Uint8Array; width: number; height: number } {
  const image = ck.MakeImageFromEncoded(png)!;
  const width = image.width();
  const height = image.height();
  const data = image.readPixels(0, 0, {
    width,
    height,
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  }) as Uint8Array;
  image.delete();
  return { data, width, height };
}

describe('导出 SVG 再打开', () => {
  it('画框、带箭头的线、平滑和分别设的圆角、渐变、蒙版组、阴影都认回原来的样子，画出来和原来几乎一样', async () => {
    const env = setup();
    const { store } = env;
    const board = store.transact('scene', (tx) => {
      const b = tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [400, 300],
          fill: solid(rgba(1, 1, 1)),
          deck: null,
        }),
      ) as ArtboardNode;
      const on = (i: string, parent = b.id) => ({ parent, index: i, seq: 1 });
      tx.create(
        createNode('rect', {
          ...on('a1'),
          transform: translation(20, 20),
          size: [80, 60],
          cornerRadius: 16,
          cornerSmoothing: 0.6,
          fill: solid(rgba(0.2, 0.5, 0.9)),
          stroke: null,
        }),
      );
      tx.create(
        createNode('rect', {
          ...on('a2'),
          transform: translation(120, 20),
          size: [80, 60],
          cornerRadius: 0,
          cornerRadii: [20, 4, 20, 0],
          fill: {
            type: 'gradient',
            kind: 'linear',
            start: { x: 0, y: 0 },
            end: { x: 1, y: 1 },
            stops: [
              { offset: 0, color: rgba(1, 0.3, 0.2) },
              { offset: 1, color: rgba(0.9, 0.8, 0.1) },
            ],
          },
          stroke: null,
        }),
      );
      tx.create(
        createNode('ellipse', {
          ...on('a3'),
          transform: translation(220, 20),
          size: [70, 50],
          fill: {
            type: 'gradient',
            kind: 'radial',
            start: { x: 0.5, y: 0.5 },
            end: { x: 1, y: 0.5 },
            stops: [
              { offset: 0, color: rgba(1, 1, 1) },
              { offset: 1, color: rgba(0.1, 0.6, 0.3) },
            ],
          },
          stroke: { color: rgba(0, 0, 0), width: 2 },
        }),
      );
      tx.create(
        createNode('path', {
          ...on('a4'),
          transform: translation(20, 120),
          size: [150, 0],
          subpaths: [
            {
              closed: false,
              anchors: [
                { x: 0, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
                { x: 150, y: 0, inX: 150, inY: 0, outX: 150, outY: 0 },
              ],
            },
          ],
          fillRule: 'nonzero',
          fill: null,
          stroke: { color: rgba(0.1, 0.1, 0.1), width: 3, arrowStart: 'circle', arrowEnd: 'triangle' },
        }),
      );
      const frame = tx.create(
        createNode('frame', {
          ...on('a5'),
          name: 'Card',
          transform: translation(200, 110),
          size: [160, 100],
          cornerRadius: 12,
          fill: solid(rgba(0.95, 0.95, 0.97)),
          stroke: { color: rgba(0.3, 0.3, 0.3), width: 2 },
          clip: true,
          effects: [{ type: 'dropShadow', color: rgba(0, 0, 0, 0.3), x: 0, y: 4, blur: 8, spread: 0 }],
        }),
      );
      tx.create(
        createNode('rect', {
          ...on('a0', frame.id),
          transform: translation(100, 30),
          size: [120, 30],
          cornerRadius: 0,
          fill: solid(rgba(0.9, 0.2, 0.4)),
          stroke: null,
        }),
      );
      const group = tx.create(createNode('group', { ...on('a6'), mask: 'alpha' }));
      tx.create(
        createNode('rect', {
          ...on('a0', group.id),
          transform: translation(20, 170),
          size: [140, 100],
          cornerRadius: 0,
          fill: solid(rgba(0.5, 0.2, 0.8)),
          stroke: null,
        }),
      );
      tx.create(
        createNode('ellipse', {
          ...on('a1', group.id),
          transform: translation(40, 180),
          size: [100, 80],
          fill: solid(rgba(0, 0, 0, 0.6)),
          stroke: null,
        }),
      );
      return b;
    });

    const svg = await exportSvg(env.context, board.id, { text: 'text' });
    const result = await importSvg(svg, { families: ['Inter', 'Noto Sans SC'] });
    const back = setup();
    back.store.load(result.document);
    for (const asset of result.assets) await back.assets.add(asset.bytes, asset.meta);
    const backBoard = result.board;

    const all = Object.values(result.document.nodes) as SceneNode[];
    const boardNode = all.find((n) => n.id === backBoard)!;
    expect(boardNode.type === 'artboard' && boardNode.fill).toMatchObject({
      type: 'solid',
      color: { r: 1, g: 1, b: 1 },
    });
    const smooth = all.find((n) => n.type === 'rect' && n.cornerSmoothing);
    expect(smooth?.type === 'rect' && smooth.cornerSmoothing).toBeCloseTo(0.6, 2);
    expect(smooth?.type === 'rect' && smooth.cornerRadius).toBeCloseTo(16, 1);
    const varied = all.find((n) => n.type === 'rect' && n.cornerRadii);
    expect(varied?.type === 'rect' && varied.cornerRadii?.map(Math.round)).toEqual([20, 4, 20, 0]);
    expect(varied?.type === 'rect' && varied.fill?.type).toBe('gradient');
    const line = all.find((n) => n.type === 'path');
    expect(line?.type === 'path' && [line.stroke?.arrowStart, line.stroke?.arrowEnd]).toEqual(['circle', 'triangle']);
    const frame = all.find((n) => n.type === 'frame');
    expect(frame?.type === 'frame' && frame).toMatchObject({
      clip: true,
      size: [160, 100],
      cornerRadius: 12,
      transform: [1, 0, 0, 1, 200, 110],
    });
    expect(frame?.effects?.[0]).toMatchObject({ type: 'dropShadow', y: 4, blur: 8 });
    expect(all.filter((n) => n.parent === frame?.id).map((n) => n.transform)).toEqual([[1, 0, 0, 1, 100, 30]]);
    expect(all.some((n) => n.type === 'group' && n.mask === 'alpha')).toBe(true);

    const before = pixels(env.renderer.renderToPng(board.id, 1)!);
    const after = pixels(back.renderer.renderToPng(backBoard, 1)!);
    expect([after.width, after.height]).toEqual([before.width, before.height]);
    let differ = 0;
    for (let i = 0; i < before.data.length; i += 4) {
      const d = Math.max(
        Math.abs(before.data[i]! - after.data[i]!),
        Math.abs(before.data[i + 1]! - after.data[i + 1]!),
        Math.abs(before.data[i + 2]! - after.data[i + 2]!),
      );
      if (d > 32) differ++;
    }
    const ratio = differ / (before.width * before.height);
    console.info(`[svg 来回] 差异明显的像素 ${(ratio * 100).toFixed(3)}%`);
    expect(ratio).toBeLessThan(0.005);
  });

  it('文字：内容、字体、字号原样回来，基线的位置差不到两个像素', async () => {
    const env = setup();
    const { store } = env;
    let textId = '';
    const board = store.transact('scene', (tx) => {
      const b = tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [300, 120],
          fill: null,
          deck: null,
        }),
      ) as ArtboardNode;
      textId = tx.create(
        createNode('text', {
          parent: b.id,
          index: 'a0',
          seq: 1,
          transform: translation(20, 30),
          text: 'Hello 世界\nSecond',
          style: {
            fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
            fontSize: 24,
            fontWeight: 700,
            lineHeight: 1.4,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'auto',
          fill: solid(rgba(0.2, 0.2, 0.2)),
        }),
      ).id;
      return b;
    });
    await ensureTextFonts(env.fonts, store.get(textId) as TextNode);
    await Promise.resolve();
    const svg = await exportSvg(env.context, board.id, { text: 'text' });
    const result = await importSvg(svg, { families: ['Inter', 'Noto Sans SC'] });
    const texts = Object.values(result.document.nodes).filter((n) => n.type === 'text');
    expect(texts).toHaveLength(1);
    const text = texts[0]!;
    if (text.type !== 'text') return;
    expect(text.text).toBe('Hello 世界\nSecond');
    expect(text.style).toMatchObject({
      fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
      fontSize: 24,
      fontWeight: 700,
      lineHeight: 1.4,
    });
    expect(text.spans).toBeUndefined();
    // 原来的第一行基线：顶边 + (行高 - 字的高度) / 2 + 上沿，按真实的字体度量；读回来的按估计的上沿
    const original = env.context.layouts.get(store.get(textId) as TextNode);
    const first = original.lines[0]!.baseline;
    expect(first).toBeGreaterThan(10);
    const baseline = 30 + first;
    const restored = text.transform[5] + 24 * ((1.4 - 1.16) / 2 + 0.93);
    console.info(`[svg 来回] 文字基线 原来 ${baseline.toFixed(2)}，读回来 ${restored.toFixed(2)}`);
    expect(Math.abs(restored - baseline)).toBeLessThan(2);
    expect(text.transform[4]).toBeCloseTo(20, 0);
  });
});
