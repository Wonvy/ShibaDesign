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
  type ArtboardNode,
  type DocumentData,
  type GroupNode,
  type PathNode,
  type RectNode,
  type SceneNode,
  type TextNode,
} from '@shiba/core';
import { encodePng, importPptx } from '@shiba/io';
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
import { exportPptx, type PptxExportContext } from '../src/pptx';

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

function makeRendererContext(store: DocStore, assets: AssetStore) {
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
  const renderer = new Renderer(ck, {} as HTMLCanvasElement, store, registry, geometry, images);
  const context: PptxExportContext = {
    ck,
    store,
    registry,
    geometry,
    layouts,
    fonts,
    appearances,
    images,
    assets,
    rasterize: (node) => {
      const drawn = geometry.drawnBounds(node);
      const box = { x: drawn.x - 1, y: drawn.y - 1, w: drawn.w + 2, h: drawn.h + 2 };
      const png = renderer.renderToPng(node.id, 2, box);
      return png ? { png, box } : null;
    },
    rasterizeComposite: (node) => renderer.renderComposite(node.id, 2),
  };
  return {
    fonts,
    layouts,
    geometry,
    images,
    renderer,
    context,
    dispose() {
      renderer.dispose();
      geometry.dispose();
      layouts.dispose();
      images.dispose();
    },
  };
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

function diffRatio(a: Uint8Array, b: Uint8Array): number {
  let diff = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(Math.abs(a[i]! - b[i]!), Math.abs(a[i + 1]! - b[i + 1]!), Math.abs(a[i + 2]! - b[i + 2]!));
    if (d > 24) diff++;
  }
  return diff / (a.length / 4);
}

describe('导出 PPTX (packages/renderer)', () => {
  it('导出幻灯片（矢量形状、富文本、图片、编组、混合模式回退、备注与隐藏页）并可还原比较', async () => {
    const store = DocStore.create();
    const assets = new AssetStore();
    const env = makeRendererContext(store, assets);
    const add = <T extends SceneNode>(node: T): T => store.transact('add', (tx) => tx.create(node)) as T;
    const on = (parent: string) => ({ parent, index: store.indexOnTop(parent), seq: 1 });

    const slide1 = add(
      createNode('artboard', {
        ...on(store.root.id),
        name: '主视觉',
        size: [480, 270],
        fill: solid(rgba(0.98, 0.98, 1)),
        deck: { order: 'a0', notes: '演讲者备注内容' },
      }),
    ) as ArtboardNode;

    const slide2 = add(
      createNode('artboard', {
        ...on(store.root.id),
        name: '隐藏的备份页',
        transform: [1, 0, 0, 1, 560, 0],
        size: [480, 270],
        fill: solid(rgba(1, 1, 1)),
        deck: { order: 'a1', notes: '', skip: true },
      }),
    ) as ArtboardNode;

    add(
      createNode('rect', {
        ...on(slide1.id),
        name: '渐变卡片',
        transform: [1, 0, 0, 1, 24, 24],
        size: [180, 90],
        cornerRadius: 12,
        fill: {
          type: 'gradient',
          kind: 'linear',
          start: { x: 0, y: 0 },
          end: { x: 1, y: 1 },
          stops: [
            { offset: 0, color: rgba(0.2, 0.4, 0.9) },
            { offset: 1, color: rgba(0.5, 0.2, 0.8) },
          ],
        },
        stroke: { color: rgba(0.1, 0.1, 0.2), width: 2 },
      }),
    );

    const group = add(
      createNode('group', {
        ...on(slide1.id),
        name: '图标组',
        transform: [1, 0, 0, 1, 240, 24],
      }),
    ) as GroupNode;
    add(
      createNode('ellipse', {
        ...on(group.id),
        size: [64, 64],
        fill: solid(rgba(0.95, 0.5, 0.1)),
        stroke: null,
      }),
    );

    const png = encodePng(2, 2, new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]), 4);
    const meta = await assets.add(png, { mime: 'image/png', width: 2, height: 2, name: 'badge.png' });
    add(
      createNode('rect', {
        ...on(slide1.id),
        name: '贴图',
        transform: [1, 0, 0, 1, 340, 24],
        size: [80, 80],
        cornerRadius: 0,
        fill: { type: 'image', assetId: meta.id, fit: 'stretch' },
        stroke: null,
      }),
    );

    // 混合模式对象：PPTX 无混合模式，回退成合成图片
    add(
      createNode('rect', {
        ...on(slide1.id),
        name: '正片叠底色块',
        transform: [1, 0, 0, 1, 140, 60],
        size: [90, 60],
        cornerRadius: 0,
        blendMode: 'multiply',
        fill: solid(rgba(0.9, 0.8, 0.2)),
        stroke: null,
      }),
    );

    const title = add(
      createNode('text', {
        ...on(slide1.id),
        name: '标题文本',
        transform: [1, 0, 0, 1, 24, 150],
        size: [360, 80],
        text: 'ShibaDesign 演示\n第二行',
        style: {
          fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
          fontSize: 22,
          fontWeight: 700,
          lineHeight: 1.4,
          letterSpacing: 0,
        },
        align: 'left',
        sizing: 'fixed',
        fill: solid(rgba(0.1, 0.1, 0.15)),
      }),
    ) as TextNode;

    add(
      createNode('path', {
        ...on(slide2.id),
        transform: [1, 0, 0, 1, 40, 40],
        size: [100, 60],
        subpaths: [
          {
            closed: false,
            anchors: [
              { x: 0, y: 30, inX: 0, inY: 30, outX: 30, outY: 0 },
              { x: 100, y: 30, inX: 70, inY: 60, outX: 100, outY: 30 },
            ],
          },
        ],
        fillRule: 'nonzero',
        fill: null,
        stroke: { color: rgba(0, 0, 0), width: 3, arrowEnd: 'triangle' },
      }),
    );

    await ensureTextFonts(env.fonts, title);
    await Promise.resolve();

    const pptx = await exportPptx(env.context, [slide1.id, slide2.id], { title: '渲染测试' });
    expect([...pptx.slice(0, 2)]).toEqual([0x50, 0x4b]);

    const imported = await importPptx(pptx, { keepMissingFonts: true });
    expect(imported.report.slides).toBe(2);
    const nodes = Object.values(imported.document.nodes) as SceneNode[];
    const childrenOf = (id: string) =>
      nodes.filter((n) => n.parent === id).sort((a, b) => (a.index < b.index ? -1 : 1));
    const [b1, b2] = childrenOf(imported.document.rootId) as [ArtboardNode, ArtboardNode];
    expect(b1.deck?.notes).toBe('演讲者备注内容');
    expect(b2.deck?.skip).toBe(true);

    const b1Kids = childrenOf(b1.id);
    expect(b1Kids[0]?.type).toBe('rect');
    expect((b1Kids[0] as RectNode).fill?.type).toBe('gradient');
    expect(b1Kids[1]?.type).toBe('group');
    expect(b1Kids[2]?.type).toBe('rect');
    expect((b1Kids[2] as RectNode).fill?.type).toBe('image');
    expect(b1Kids[3]?.type).toBe('rect');
    expect((b1Kids[3] as RectNode).fill?.type).toBe('image'); // multiply 混合模式已烤成合成图
    expect(b1Kids[4]?.type).toBe('text');
    expect((b1Kids[4] as TextNode).text).toBe('ShibaDesign 演示\n第二行');

    const b2Kids = childrenOf(b2.id);
    expect(b2Kids[0]?.type).toBe('path');
    expect((b2Kids[0] as PathNode).stroke?.arrowEnd).toBe('triangle');

    // 逐像素比较第 1 页（忽略字体度量导致的微弱像素差）
    const origPng = env.renderer.renderToPng(slide1.id, 1, 0)!;
    const reStore = DocStore.create();
    reStore.load(imported.document as DocumentData);
    const reAssets = new AssetStore();
    reAssets.replaceAll(imported.assets);
    const reEnv = makeRendererContext(reStore, reAssets);
    for (const n of reStore.all()) {
      if (n.type === 'text') await ensureTextFonts(reEnv.fonts, n);
    }
    const rePng = reEnv.renderer.renderToPng(b1.id, 1, 0)!;
    const a = pixelsOf(origPng);
    const b = pixelsOf(rePng);
    expect([b.width, b.height]).toEqual([a.width, a.height]);
    const ratio = diffRatio(a.rgba, b.rgba);
    expect(ratio).toBeLessThan(0.03);

    reEnv.dispose();
    env.dispose();
  });

  it('超大画板导出时等比缩小到 OOXML 上限内，并解析文档内嵌字体标签', async () => {
    const store = DocStore.create();
    const assets = new AssetStore();
    const env = makeRendererContext(store, assets);
    env.fonts.setResolver((name) =>
      name === 'asset:embedded-yahei'
        ? {
            name,
            label: 'MicrosoftYaHei',
            faces: [{ chunk: 'all', weight: 400, italic: false, load: async () => new ArrayBuffer(0) }],
          }
        : null,
    );

    const add = <T extends SceneNode>(node: T): T => store.transact('add', (tx) => tx.create(node)) as T;
    const on = (parent: string) => ({ parent, index: store.indexOnTop(parent), seq: 1 });
    const hugeBoard = add(
      createNode('artboard', {
        ...on(store.root.id),
        size: [8000, 4000],
        fill: solid(rgba(1, 1, 1)),
        deck: { order: 'a0', notes: '' },
      }),
    ) as ArtboardNode;
    add(
      createNode('text', {
        ...on(hugeBoard.id),
        transform: [1, 0, 0, 1, 40, 40],
        size: [400, 80],
        text: '测试字体',
        style: {
          fontFamily: { latin: 'asset:embedded-yahei', cjk: 'Noto Sans SC' },
          fontSize: 32,
          fontWeight: 400,
          lineHeight: 1.2,
          letterSpacing: 0,
        },
        align: 'left',
        sizing: 'auto',
        fill: solid(rgba(0, 0, 0)),
      }),
    );

    const pptx = await exportPptx(env.context, [hugeBoard.id]);
    const imported = await importPptx(pptx, { keepMissingFonts: true });
    const nodes = Object.values(imported.document.nodes) as SceneNode[];
    const reBoard = nodes.find((n) => n.type === 'artboard') as ArtboardNode;
    expect(reBoard.size[0]).toBeLessThanOrEqual(5376);
    expect(reBoard.size[1]).toBeLessThanOrEqual(5376);
    const reText = nodes.find((n) => n.type === 'text') as TextNode;
    expect(reText.style.fontFamily.latin).toBe('MicrosoftYaHei');
    expect(reText.style.fontFamily.latin).not.toContain('asset:');

    env.dispose();
  });
});
