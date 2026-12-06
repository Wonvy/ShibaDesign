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
  type FrameNode,
  type SceneNode,
  type TextNode,
} from '@shiba/core';
import {
  embedShibaInSvg,
  extractShibaFromPdf,
  extractShibaFromPptx,
  extractShibaFromPsd,
  extractShibaFromSvg,
  importPdf,
  importPptx,
  importPsd,
  importSvg,
  packShiba,
  sniffAiFile,
  unpackShiba,
  type PdfEnvironment,
} from '@shiba/io';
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
import { exportPptx } from '../src/pptx';
import { exportPsd, type PsdExportContext } from '../src/psd';
import { exportSvg } from '../src/svg';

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

async function buildRichScene() {
  const store = DocStore.create();
  const assets = new AssetStore();
  const fonts = new FontManager(ck);
  fonts.addFamily({ name: 'Inter', faces: fontsourceFaces('@fontsource/inter', 'inter') });
  fonts.addFamily({ name: 'Noto Sans SC', faces: fontsourceFaces('@fontsource/noto-sans-sc', 'noto-sans-sc') });
  const layouts = new TextLayouts(ck, store, fonts);
  const appearances = new TextAppearances(ck, store, assets);
  const images = new ImageCache(ck, assets);
  const registry = registerBuiltinNodeTypes(new NodeTypeRegistry()).register(createTextNodeType(layouts, appearances));
  const geometry = new GeometryCache(ck, store, registry);
  const renderer = new Renderer(ck, {} as HTMLCanvasElement, store, registry, geometry, images);

  const add = <T extends SceneNode>(node: T): T => store.transact('add', (tx) => tx.create(node)) as T;
  const on = (parent: string) => ({ parent, index: store.indexOnTop(parent), seq: 1 });

  const board1 = add(
    createNode('artboard', {
      ...on(store.root.id),
      name: '封面画板',
      size: [480, 320],
      fill: solid(rgba(0.97, 0.98, 1)),
      deck: { order: 'a0', notes: '演讲者备注内容', animations: [] },
    }),
  ) as ArtboardNode;

  // 自动布局画框 + 形状 + 文本：用来验证无损还原能保住外部格式本身不支持的 ShibaDesign 特性
  const card = add(
    createNode('frame', {
      ...on(board1.id),
      name: '自动布局卡片',
      transform: [1, 0, 0, 1, 32, 32],
      size: [320, 140],
      clip: true,
      fill: solid(rgba(1, 1, 1)),
      stroke: null,
      cornerRadius: 16,
      layout: {
        direction: 'vertical',
        gap: 10,
        padding: [20, 20, 20, 20],
        align: 'start',
        justify: 'start',
        sizing: { h: 'fixed', v: 'fixed' },
      },
    }),
  ) as FrameNode;

  const titleText = add(
    createNode('text', {
      ...on(card.id),
      name: '主标题',
      text: 'ShibaDesign 多格式保存',
      size: [280, 40],
      align: 'left',
      sizing: 'fixed',
      fill: solid(rgba(0.1, 0.12, 0.18)),
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 22,
        fontWeight: 700,
        lineHeight: 1.3,
        letterSpacing: 0,
      },
    }),
  ) as TextNode;

  add(
    createNode('rect', {
      ...on(card.id),
      name: '强调条',
      size: [140, 24],
      cornerRadius: 8,
      fill: solid(rgba(0.2, 0.45, 0.96)),
      stroke: null,
    }),
  );

  const board2 = add(
    createNode('artboard', {
      ...on(store.root.id),
      name: '第二页画板',
      transform: [1, 0, 0, 1, 560, 0],
      size: [480, 320],
      fill: solid(rgba(1, 0.98, 0.95)),
      deck: { order: 'a1', skip: true, notes: '', animations: [] },
    }),
  ) as ArtboardNode;

  await ensureTextFonts(fonts, titleText);

  const context: PdfExportContext = {
    ck,
    store,
    registry,
    geometry,
    layouts,
    fonts,
    appearances,
    images,
    assets,
  };

  const psdContext: PsdExportContext = {
    ...context,
    renderArtboardRgba: (id, scale) => renderer.renderArtboardToRgba(id, scale),
    renderLayerRgba: (nodeId, artboardId, scale, options) =>
      renderer.renderLayerToRgba(nodeId, artboardId, scale, options),
  };

  const shibaSource = packShiba({ document: store.toJSON(), assets: assets.all() });
  const dispose = (): void => {
    renderer.dispose();
    geometry.dispose();
    layouts.dispose();
    images.dispose();
  };
  return { store, context, psdContext, board1, board2, shibaSource, dispose };
}

describe('多格式保存（.ai / .pdf / .svg / .psd / .pptx）与无损重开', () => {
  it('保存为 .ai 与 .pdf：外部解析正常且重开可完整还原自动布局与全部画板；PDF/A 不嵌私有源数据', async () => {
    const { store, context, board1, board2, shibaSource, dispose } = await buildRichScene();
    try {
      const aiBytes = await exportPdf(context, [board1.id, board2.id], {
        title: '测试海报',
        layers: true,
        shibaSource,
      });
      expect(sniffAiFile(aiBytes)).toBe('pdf');

      // 1. ShibaDesign 无损提取
      const extracted = extractShibaFromPdf(aiBytes);
      expect(extracted).not.toBeNull();
      const restored = unpackShiba(extracted!).document;
      expect(restored.nodes).toEqual(store.toJSON().nodes);

      // 2. 外部软件视角（pdf.js）：仍然是一份合法的 2 页含图层 PDF/AI
      const external = await importPdf(environment, aiBytes);
      expect(external.report.pages).toBe(2);

      // 3. PDF/A-2b 标准导出必须跳过私有源数据嵌入
      const pdfaBytes = await exportPdf(context, [board1.id], {
        title: '归档',
        standard: 'pdfa-2b',
        shibaSource,
      });
      expect(extractShibaFromPdf(pdfaBytes)).toBeNull();
    } finally {
      dispose();
    }
  });

  it('保存为 .svg：外部 SVG 解析正常，重开可无损还原多画板与自动布局', async () => {
    const { store, context, board1, shibaSource, dispose } = await buildRichScene();
    try {
      const rawSvg = await exportSvg(context, board1.id, { text: 'text', title: '测试海报' });
      const savedBytes = new TextEncoder().encode(embedShibaInSvg(rawSvg, shibaSource));

      const extracted = extractShibaFromSvg(savedBytes);
      expect(extracted).not.toBeNull();
      expect(unpackShiba(extracted!).document.nodes).toEqual(store.toJSON().nodes);

      const external = await importSvg(savedBytes);
      expect(external.report.objects).toBeGreaterThanOrEqual(1);
    } finally {
      dispose();
    }
  });

  it('保存为 .pptx：外部 PPTX 解析正常，重开可无损还原全部画板与自动布局', async () => {
    const { store, context, board1, board2, shibaSource, dispose } = await buildRichScene();
    try {
      const pptxBytes = await exportPptx(context, [board1.id, board2.id], {
        title: '演示稿',
        shibaSource,
      });

      const extracted = extractShibaFromPptx(pptxBytes);
      expect(extracted).not.toBeNull();
      expect(unpackShiba(extracted!).document.nodes).toEqual(store.toJSON().nodes);

      const external = await importPptx(pptxBytes);
      expect(external.report.slides).toBe(2);
    } finally {
      dispose();
    }
  });

  it('保存为 .psd：外部 PSD 分层解析正常，重开可无损还原多画板与自动布局', async () => {
    const { store, psdContext, board1, shibaSource, dispose } = await buildRichScene();
    try {
      const psdBytes = await exportPsd(psdContext, board1.id, { scale: 1, shibaSource });

      const extracted = extractShibaFromPsd(psdBytes);
      expect(extracted).not.toBeNull();
      expect(unpackShiba(extracted!).document.nodes).toEqual(store.toJSON().nodes);

      const external = await importPsd(psdBytes);
      expect(external.report.layers).toBeGreaterThanOrEqual(1);
    } finally {
      dispose();
    }
  });
});
