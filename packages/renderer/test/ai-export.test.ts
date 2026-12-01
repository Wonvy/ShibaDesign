import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  AssetStore,
  DocStore,
  createNode,
  rgba,
  solid,
  type ArtboardNode,
  type DocumentData,
  type GroupNode,
  type SceneNode,
  type TextNode,
} from '@shiba/core';
import { encodePng, importPdf, isAiPlaceholder, sniffAiFile, type PdfEnvironment } from '@shiba/io';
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
import { exportPdf, type PdfExportContext } from '../src/pdf';

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

const pdfjsRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));
const environment: PdfEnvironment = {
  pdfjs,
  standardFontDataUrl: `${pdfjsRoot}/standard_fonts/`,
  cMapUrl: `${pdfjsRoot}/cmaps/`,
  wasmUrl: `${pdfjsRoot}/wasm/`,
  iccUrl: `${pdfjsRoot}/iccs/`,
};

function file(specifier: string): ArrayBuffer {
  const buffer = readFileSync(require.resolve(specifier));
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

function fontsourceFaces(pkg: string, prefix: string): FontFaceSource[] {
  const unicode = require(`${pkg}/unicode.json`) as Record<string, string>;
  const faces: FontFaceSource[] = [];
  for (const [key, range] of Object.entries(unicode)) {
    const chunk = key.replace(/[[\]]/g, '');
    for (const weight of [400, 700]) {
      const name = `${pkg}/files/${prefix}-${chunk}-${weight}-normal`;
      if (
        !existsSync(
          path.join(path.dirname(require.resolve(`${pkg}/package.json`)), name.slice(pkg.length + 1) + '.woff2'),
        )
      )
        continue;
      faces.push({
        chunk,
        weight,
        italic: false,
        ranges: parseUnicodeRange(range),
        load: async () => file(`${name}.woff2`),
      });
    }
  }
  return faces;
}

function setup() {
  const store = DocStore.create();
  const assets = new AssetStore();
  const fonts = new FontManager(ck);
  fonts.addFamily({ name: 'Inter', faces: fontsourceFaces('@fontsource/inter', 'inter') });
  fonts.addFamily({ name: 'Noto Sans SC', faces: fontsourceFaces('@fontsource/noto-sans-sc', 'noto-sans-sc') });
  const layouts = new TextLayouts(ck, store, fonts);
  const appearances = new TextAppearances(ck, store, assets);
  const registry = registerBuiltinNodeTypes(new NodeTypeRegistry()).register(createTextNodeType(layouts, appearances));
  const geometry = new GeometryCache(ck, store, registry);
  const images = new ImageCache(ck, assets);
  fonts.onChange(() => {
    layouts.clear();
    geometry.invalidate((n) => n.type === 'text');
  });
  const context: PdfExportContext = { ck, store, registry, geometry, layouts, fonts, appearances, images, assets };
  const add = <T extends SceneNode>(node: T): T => store.transact('add', (tx) => tx.create(node)) as T;
  const on = (parent: string) => ({ parent, index: store.indexOnTop(parent), seq: 1 });
  return { store, assets, fonts, layouts, appearances, registry, geometry, images, context, add, on };
}

async function renderDocumentPng(document: DocumentData, assetsList: AssetStore, boardId: string): Promise<Uint8Array> {
  const store = DocStore.create();
  store.load(document);
  const fonts = new FontManager(ck);
  fonts.addFamily({ name: 'Inter', faces: fontsourceFaces('@fontsource/inter', 'inter') });
  fonts.addFamily({ name: 'Noto Sans SC', faces: fontsourceFaces('@fontsource/noto-sans-sc', 'noto-sans-sc') });
  const layouts = new TextLayouts(ck, store, fonts);
  const appearances = new TextAppearances(ck, store, assetsList);
  const registry = registerBuiltinNodeTypes(new NodeTypeRegistry()).register(createTextNodeType(layouts, appearances));
  const geometry = new GeometryCache(ck, store, registry);
  const images = new ImageCache(ck, assetsList);
  for (const node of store.all()) {
    if (node.type === 'text') await ensureTextFonts(fonts, node);
  }
  const renderer = new Renderer(ck, {} as HTMLCanvasElement, store, registry, geometry, images);
  const bytes = renderer.renderToPng(boardId, 1, 0)!;
  renderer.dispose();
  geometry.dispose();
  layouts.dispose();
  images.dispose();
  return bytes;
}

function pixelsOf(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const image = ck.MakeImageFromEncoded(bytes)!;
  const width = image.width();
  const height = image.height();
  const rgbaBytes = image.readPixels(0, 0, {
    width,
    height,
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  }) as Uint8Array;
  image.delete();
  return { width, height, rgba: rgbaBytes };
}

function diffRatio(a: Uint8Array, b: Uint8Array): { ratio: number; maxDiff: number } {
  let diff = 0;
  let maxDiff = 0;
  const pixels = a.length / 4;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(
      Math.abs(a[i]! - b[i]!),
      Math.abs(a[i + 1]! - b[i + 1]!),
      Math.abs(a[i + 2]! - b[i + 2]!),
      Math.abs(a[i + 3]! - b[i + 3]!),
    );
    if (d > maxDiff) maxDiff = d;
    if (d > 8) diff++;
  }
  return { ratio: diff / pixels, maxDiff };
}

describe('导出 Illustrator (.ai)', () => {
  it('导出 PDF 兼容的 .ai，保留多画板、命名图层（OCG）与隐藏图层内的文字', async () => {
    const env = setup();
    const board1 = env.add(
      createNode('artboard', {
        ...env.on(env.store.root.id),
        name: '封面',
        size: [320, 200],
        fill: solid(rgba(1, 1, 1)),
        deck: null,
      }),
    ) as ArtboardNode;
    const board2 = env.add(
      createNode('artboard', {
        ...env.on(env.store.root.id),
        name: '内页',
        transform: [1, 0, 0, 1, 400, 0],
        size: [320, 200],
        fill: solid(rgba(0.95, 0.96, 0.98)),
        deck: null,
      }),
    ) as ArtboardNode;

    // 顶层可见编组
    const headerGroup = env.add(
      createNode('group', {
        ...env.on(board1.id),
        name: '标题栏',
      }),
    ) as GroupNode;
    env.add(
      createNode('rect', {
        ...env.on(headerGroup.id),
        transform: [1, 0, 0, 1, 20, 20],
        size: [280, 44],
        cornerRadius: 8,
        fill: {
          type: 'gradient',
          kind: 'linear',
          start: { x: 0, y: 0.5 },
          end: { x: 1, y: 0.5 },
          stops: [
            { offset: 0, color: rgba(0.2, 0.4, 0.9) },
            { offset: 1, color: rgba(0.4, 0.7, 1) },
          ],
        },
        stroke: null,
      }),
    );

    // 顶层散落形状 + 图片
    const png = encodePng(2, 2, new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]), 3);
    const meta = await env.assets.add(png, { mime: 'image/png', width: 2, height: 2, name: 'chip.png' });
    env.add(
      createNode('rect', {
        ...env.on(board1.id),
        transform: [1, 0, 0, 1, 20, 80],
        size: [60, 60],
        cornerRadius: 0,
        fill: { type: 'image', assetId: meta.id, fit: 'stretch' },
        stroke: null,
      }),
    );

    // 顶层隐藏图层（包含文字）：切回可见时文字字体和内容也完整保留
    const hiddenGroup = env.add(
      createNode('group', {
        ...env.on(board1.id),
        name: '隐藏备注层',
        visible: false,
      }),
    ) as GroupNode;
    const hiddenText = env.add(
      createNode('text', {
        ...env.on(hiddenGroup.id),
        transform: [1, 0, 0, 1, 100, 90],
        text: 'Secret Note',
        style: {
          fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
          fontSize: 18,
          fontWeight: 700,
          lineHeight: 1.3,
          letterSpacing: 0,
        },
        align: 'left',
        sizing: 'auto',
        fill: solid(rgba(0.1, 0.1, 0.1)),
      }),
    ) as TextNode;

    // 第二画板的一个画框图层
    const cardFrame = env.add(
      createNode('frame', {
        ...env.on(board2.id),
        name: '内容卡片',
        transform: [1, 0, 0, 1, 30, 30],
        size: [260, 140],
        cornerRadius: 12,
        clip: true,
        fill: solid(rgba(1, 1, 1)),
        stroke: { color: rgba(0.8, 0.85, 0.9), width: 2 },
      }),
    );
    const visibleText = env.add(
      createNode('text', {
        ...env.on(cardFrame.id),
        transform: [1, 0, 0, 1, 20, 20],
        text: 'Hello AI',
        style: {
          fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
          fontSize: 20,
          fontWeight: 400,
          lineHeight: 1.4,
          letterSpacing: 0,
        },
        align: 'left',
        sizing: 'auto',
        fill: solid(rgba(0.1, 0.15, 0.25)),
      }),
    ) as TextNode;

    await ensureTextFonts(env.fonts, hiddenText);
    await ensureTextFonts(env.fonts, visibleText);
    await Promise.resolve();

    const bytes = await exportPdf(env.context, [board1.id, board2.id], { title: '插画测试', layers: true });
    expect(sniffAiFile(bytes)).toBe('pdf');

    const imported = await importPdf(environment, bytes);
    expect(isAiPlaceholder(imported.document)).toBe(false);

    const nodes = Object.values(imported.document.nodes);
    const childrenOf = (id: string): SceneNode[] =>
      nodes.filter((n) => n.parent === id).sort((a, b) => (a.index < b.index ? -1 : 1));
    const boards = childrenOf(imported.document.rootId) as ArtboardNode[];
    expect(boards).toHaveLength(2);

    // 验证第一页的 OCG 图层：标题栏（可见）、Layer 1（可见图片）、隐藏备注层（隐藏）
    const b1Layers = childrenOf(boards[0]!.id);
    expect(b1Layers.map((l) => ({ name: l.name, visible: l.visible }))).toEqual([
      { name: '标题栏', visible: true },
      { name: 'Layer 1', visible: true },
      { name: '隐藏备注层', visible: false },
    ]);
    const hiddenImported = childrenOf(b1Layers[2]!.id)[0];
    expect(hiddenImported?.type).toBe('text');
    expect((hiddenImported as TextNode).text).toBe('Secret Note');

    // 验证第二页的画框图层
    const b2Layers = childrenOf(boards[1]!.id);
    expect(b2Layers[0]?.name).toBe('内容卡片');
    expect(b2Layers[0]?.visible).toBe(true);

    // 逐像素比较画板 1 渲染结果（原画板 vs 导出的 .ai 重导入）
    const renderer = new Renderer(ck, {} as HTMLCanvasElement, env.store, env.registry, env.geometry, env.images);
    const origPng = renderer.renderToPng(board1.id, 1, 0)!;
    renderer.dispose();
    const reAssets = new AssetStore();
    reAssets.replaceAll(imported.assets);
    const rePng = await renderDocumentPng(imported.document, reAssets, boards[0]!.id);
    const a = pixelsOf(origPng);
    const b = pixelsOf(rePng);
    expect([b.width, b.height]).toEqual([a.width, a.height]);
    const diff = diffRatio(a.rgba, b.rgba);
    expect(diff.ratio).toBeLessThan(0.01);
  });
});
