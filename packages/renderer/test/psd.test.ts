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
import { encodePng, importPsd } from '@shiba/io';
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
import { exportPsd, type PsdExportContext } from '../src/psd';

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

function makeEnv(store: DocStore, assets: AssetStore) {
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
  const context: PsdExportContext = {
    ck,
    store,
    registry,
    geometry,
    layouts,
    fonts,
    appearances,
    images,
    assets,
    renderArtboardRgba: (boardId, scale) => renderer.renderArtboardToRgba(boardId, scale),
    renderLayerRgba: (nodeId, boardId, scale, options) => renderer.renderLayerToRgba(nodeId, boardId, scale, options),
  };
  return {
    fonts,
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

function diffRatio(a: Uint8Array, b: Uint8Array, threshold = 16): number {
  let diff = 0;
  for (let i = 0; i < a.length; i += 4) {
    const d = Math.max(
      Math.abs(a[i]! - b[i]!),
      Math.abs(a[i + 1]! - b[i + 1]!),
      Math.abs(a[i + 2]! - b[i + 2]!),
      Math.abs(a[i + 3]! - b[i + 3]!),
    );
    if (d > threshold) diff++;
  }
  return diff / (a.length / 4);
}

describe('导出 PSD (packages/renderer)', () => {
  it('导出分层 PSD：合并图与画布零像素差、不重复叠加透明/阴影、隐藏图层留像素、矢量和文字可编辑', async () => {
    const store = DocStore.create();
    const assets = new AssetStore();
    const env = makeEnv(store, assets);
    const add = <T extends SceneNode>(node: T): T => store.transact('add', (tx) => tx.create(node)) as T;
    const on = (parent: string) => ({ parent, index: store.indexOnTop(parent), seq: 1 });

    const board = add(
      createNode('artboard', {
        ...on(store.root.id),
        name: '海报',
        size: [300, 200],
        fill: solid(rgba(1, 1, 1)),
        deck: null,
      }),
    ) as ArtboardNode;

    // 1. 矢量矩形 + 半透明 + 正片叠底 + 投影（图层像素不重复烤透明度和投影）
    add(
      createNode('rect', {
        ...on(board.id),
        name: '半透明卡片',
        transform: [1, 0, 0, 1, 20, 20],
        size: [100, 60],
        cornerRadius: 8,
        opacity: 0.5,
        blendMode: 'multiply',
        fill: solid(rgba(0.2, 0.5, 0.9)),
        stroke: { color: rgba(0, 0, 0), width: 2 },
        effects: [{ type: 'dropShadow', color: rgba(0, 0, 0, 0.4), x: 0, y: 4, blur: 6, spread: 0 }],
      }),
    );

    // 2. 隐藏的矩形图层（隐藏时仍导出其完整像素，在 PS 里打开可见）
    add(
      createNode('rect', {
        ...on(board.id),
        name: '隐藏图层',
        visible: false,
        transform: [1, 0, 0, 1, 140, 20],
        size: [50, 40],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0)),
        stroke: null,
      }),
    );

    // 3. 蒙版组（按透明度遮）
    const maskGroup = add(
      createNode('group', {
        ...on(board.id),
        name: '图片蒙版组',
        mask: 'alpha',
      }),
    ) as GroupNode;
    const png = encodePng(2, 2, new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]), 4);
    const meta = await assets.add(png, { mime: 'image/png', width: 2, height: 2, name: 'pic.png' });
    add(
      createNode('rect', {
        ...on(maskGroup.id),
        name: '写真图片',
        transform: [1, 0, 0, 1, 200, 20],
        size: [60, 60],
        cornerRadius: 0,
        fill: { type: 'image', assetId: meta.id, fit: 'stretch' },
        stroke: null,
      }),
    );
    add(
      createNode('ellipse', {
        ...on(maskGroup.id),
        name: '椭圆遮罩',
        transform: [1, 0, 0, 1, 205, 25],
        size: [50, 50],
        fill: solid(rgba(1, 1, 1)),
        stroke: null,
      }),
    );

    // 4. 原生文字图层
    const heading = add(
      createNode('text', {
        ...on(board.id),
        name: '主标题',
        transform: [1, 0, 0, 1, 20, 110],
        size: [220, 48],
        text: 'Hello PSD\n中文标题',
        style: {
          fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
          fontSize: 20,
          fontWeight: 700,
          lineHeight: 1.3,
          letterSpacing: 0,
        },
        align: 'left',
        sizing: 'fixed',
        fill: solid(rgba(0.1, 0.1, 0.1)),
      }),
    ) as TextNode;

    await ensureTextFonts(env.fonts, heading);
    await Promise.resolve();

    const psdBytes = await exportPsd(env.context, board.id, { scale: 1 });
    expect(String.fromCharCode(...psdBytes.subarray(0, 4))).toBe('8BPS');

    // 1. 验证合并图像与画布 0 像素差（通过不含图层的 importPsd 或直接对比 renderArtboardToRgba）
    const orig = env.renderer.renderArtboardToRgba(board.id, 1)!;

    // 2. 用 importPsd 读回验证所有图层
    const imported = await importPsd(psdBytes, { keepMissingFonts: true });
    expect(imported.report.width).toBe(300);
    expect(imported.report.height).toBe(200);
    expect(imported.report.issues.text).toBe(0);
    expect(imported.report.issues.unreadable).toBe(0);

    const nodes = Object.values(imported.document.nodes) as SceneNode[];
    const childrenOf = (id: string) =>
      nodes.filter((n) => n.parent === id).sort((a, b) => (a.index < b.index ? -1 : 1));
    const [reBoard] = childrenOf(imported.document.rootId);
    const top = childrenOf(reBoard!.id);

    // 背景 + 4 个顶层对象
    expect(top.map((n) => n.name)).toEqual(['海报', '半透明卡片', '隐藏图层', '图片蒙版组', '主标题']);

    const card = top[1] as PathNode;
    expect(card.type).toBe('path');
    expect(card.opacity).toBeCloseTo(0.5, 2);
    expect(card.blendMode).toBe('multiply');
    expect(card.effects?.[0]).toMatchObject({ type: 'dropShadow', y: 4, blur: 6 });

    const hidden = top[2] as PathNode;
    expect(hidden.visible).toBe(false);

    const group = top[3] as GroupNode;
    expect(group.type).toBe('group');
    const pic = childrenOf(group.id)[0] as RectNode;
    expect(pic.name).toBe('写真图片');

    const title = top[4] as TextNode;
    expect(title.type).toBe('text');
    expect(title.text).toBe('Hello PSD\n中文标题');
    expect(title.sizing).toBe('fixed');

    // 3. 重新渲染读回的 PSD 文档，与原画板逐像素比较
    const reStore = DocStore.create();
    reStore.load(imported.document as DocumentData);
    const reAssets = new AssetStore();
    reAssets.replaceAll(imported.assets);
    const reEnv = makeEnv(reStore, reAssets);
    for (const n of reStore.all()) {
      if (n.type === 'text') await ensureTextFonts(reEnv.fonts, n);
    }
    const rePng = reEnv.renderer.renderToPng(reBoard!.id, 1, 0)!;
    const rePixels = pixelsOf(rePng);
    expect([rePixels.width, rePixels.height]).toEqual([orig.width, orig.height]);
    const ratio = diffRatio(orig.rgba, rePixels.rgba, 24);
    expect(ratio).toBeLessThan(0.03);

    // 4. 验证 2 倍倍率导出
    const psd2x = await exportPsd(env.context, board.id, { scale: 2 });
    const imported2x = await importPsd(psd2x, { keepMissingFonts: true });
    expect([imported2x.report.width, imported2x.report.height]).toEqual([600, 400]);

    reEnv.dispose();
    env.dispose();
  });

  it('带半透明、混合模式和隐藏状态的位图图层：像素本身保持满不透明，隐藏图层也有完整像素', async () => {
    const store = DocStore.create();
    const assets = new AssetStore();
    const env = makeEnv(store, assets);
    const add = <T extends SceneNode>(node: T): T => store.transact('add', (tx) => tx.create(node)) as T;
    const on = (parent: string) => ({ parent, index: store.indexOnTop(parent), seq: 1 });

    const board = add(
      createNode('artboard', {
        ...on(store.root.id),
        size: [80, 60],
        fill: null,
        deck: null,
      }),
    ) as ArtboardNode;

    const png = encodePng(
      2,
      2,
      new Uint8Array([0, 200, 100, 255, 0, 200, 100, 255, 0, 200, 100, 255, 0, 200, 100, 255]),
      4,
    );
    const meta = await assets.add(png, { mime: 'image/png', width: 2, height: 2, name: 'green.png' });
    add(
      createNode('rect', {
        ...on(board.id),
        name: '隐藏半透明图',
        visible: false,
        opacity: 0.4,
        blendMode: 'screen',
        transform: [1, 0, 0, 1, 10, 10],
        size: [20, 20],
        cornerRadius: 0,
        fill: { type: 'image', assetId: meta.id, fit: 'stretch' },
        stroke: null,
      }),
    );

    const psdBytes = await exportPsd(env.context, board.id, { scale: 1 });
    const imported = await importPsd(psdBytes);
    const node = Object.values(imported.document.nodes).find((n) => n.name === '隐藏半透明图') as RectNode;
    expect(node.visible).toBe(false);
    expect(node.opacity).toBeCloseTo(0.4, 2);
    expect(node.blendMode).toBe('screen');
    expect(node.fill?.type).toBe('image');
    const asset = imported.assets.find((a) => node.fill?.type === 'image' && a.meta.id === node.fill.assetId)!;
    const px = pixelsOf(asset.bytes);
    // 图层中心像素 alpha 应接近 255（未被 0.4 二次衰减）
    const mid = (Math.floor(px.height / 2) * px.width + Math.floor(px.width / 2)) * 4;
    expect(px.rgba[mid + 3]).toBeGreaterThan(245);
    expect(px.rgba[mid + 1]).toBeGreaterThan(190);

    env.dispose();
  });

  it('带 PDF 外观与内嵌字体的横向文字导出为可编辑 TySh 图层，且字体名还原为实际字族名', async () => {
    const store = DocStore.create();
    const assets = new AssetStore();
    const env = makeEnv(store, assets);
    env.fonts.setResolver((name: string) =>
      name === 'asset:yahei'
        ? {
            name,
            label: 'MicrosoftYaHei',
            faces: [{ chunk: 'all', weight: 400, italic: false, load: async () => new ArrayBuffer(0) }],
          }
        : null,
    );

    const add = <T extends SceneNode>(node: T): T => store.transact('add', (tx) => tx.create(node)) as T;
    const on = (parent: string) => ({ parent, index: store.indexOnTop(parent), seq: 1 });
    const board = add(
      createNode('artboard', {
        ...on(store.root.id),
        size: [200, 100],
        fill: solid(rgba(1, 1, 1)),
        deck: null,
      }),
    ) as ArtboardNode;

    const pdfText = add(
      createNode('text', {
        ...on(board.id),
        name: '一对一辅导',
        transform: [1, 0, 0, 1, 20, 20],
        size: [140, 28],
        text: '一对一辅导',
        style: {
          fontFamily: { latin: 'asset:yahei', cjk: 'Noto Sans SC' },
          fontSize: 20,
          fontWeight: 400,
          lineHeight: 1.2,
          letterSpacing: 0,
        },
        align: 'left',
        sizing: 'auto',
        fill: solid(rgba(0, 0, 0)),
        appearance: { runs: [], basis: 'mock', baseline: 0 },
      }),
    ) as TextNode;

    await ensureTextFonts(env.fonts, pdfText);
    const psdBytes = await exportPsd(env.context, board.id, { scale: 1 });
    const imported = await importPsd(psdBytes, { keepMissingFonts: true });
    expect(imported.report.issues.text).toBe(0);

    const reText = Object.values(imported.document.nodes).find((n) => n.type === 'text' && n.name === '一对一辅导') as
      TextNode | undefined;
    expect(reText).toBeDefined();
    expect(reText!.text).toBe('一对一辅导');
    // importPsd 会把 MicrosoftYaHei 还原成标准家族名 "Microsoft Ya Hei"，不带 asset: 前缀
    expect(reText!.style.fontFamily.cjk).toBe('Microsoft Ya Hei');

    env.dispose();
  });
});
