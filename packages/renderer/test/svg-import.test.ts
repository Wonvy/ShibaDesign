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

describe('打开 SVG 的补充画出来对不对（#200）', () => {
  it('图案的格子、重复的渐变、变灰的滤镜、中间的标记：在该在的地方画出该有的颜色', async () => {
    const result = await importSvg(
      `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100">
        <defs>
          <pattern id="check" width="20" height="20" patternUnits="userSpaceOnUse">
            <rect width="10" height="10" fill="#f00"/><rect x="10" y="10" width="10" height="10" fill="#f00"/>
          </pattern>
          <linearGradient id="rep" x2="0.5" spreadMethod="repeat"><stop offset="0" stop-color="#000"/><stop offset="0.5" stop-color="#000"/><stop offset="0.5" stop-color="#fff"/><stop offset="1" stop-color="#fff"/></linearGradient>
          <filter id="gray" color-interpolation-filters="sRGB"><feColorMatrix type="saturate" values="0"/></filter>
          <marker id="dot" markerWidth="6" markerHeight="6" refX="3" refY="3" markerUnits="userSpaceOnUse"><circle cx="3" cy="3" r="3" fill="#00f"/></marker>
        </defs>
        <rect width="200" height="100" fill="#fff"/>
        <circle cx="40" cy="40" r="35" fill="url(#check)"/>
        <rect x="100" y="0" width="80" height="20" fill="url(#rep)"/>
        <rect x="100" y="30" width="20" height="20" fill="#f00" filter="url(#gray)"/>
        <polyline points="130,80 160,80 190,80" fill="none" stroke="#000" marker-mid="url(#dot)"/>
      </svg>`,
    );
    const store = DocStore.fromJSON(result.document);
    const assets = new AssetStore();
    const env = setup(store, assets);
    const png = env.renderer.renderToPng(result.board, 1)!;
    const { data, width } = pixels(png);
    const at = (x: number, y: number): number[] => Array.from(data.slice((y * width + x) * 4, (y * width + x) * 4 + 3));
    // 棋盘格：(25, 25) 在红格里，(35, 25) 在空格里（露出白底），圆外面 (2, 2) 是白的
    expect(at(25, 25)).toEqual([255, 0, 0]);
    expect(at(35, 25)).toEqual([255, 255, 255]);
    expect(at(2, 2)).toEqual([255, 255, 255]);
    // 重复的渐变：每 40 像素一遍，前一半黑、后一半白
    expect(at(110, 10)).toEqual([0, 0, 0]);
    expect(at(130, 10)).toEqual([255, 255, 255]);
    expect(at(150, 10)).toEqual([0, 0, 0]);
    expect(at(170, 10)).toEqual([255, 255, 255]);
    // 变灰：红的按 0.213 变成灰
    expect(at(110, 40)).toEqual([54, 54, 54]);
    // 中间的标记：(160, 80) 是蓝色的点，两头没有
    expect(at(160, 80)).toEqual([0, 0, 255]);
    expect(at(131, 77)).toEqual([255, 255, 255]);
  });
});
