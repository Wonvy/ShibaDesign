import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  AssetStore,
  DocStore,
  NO_ADJUSTMENTS,
  GLYPH_LIBRARY_MIME,
  createNode,
  decodeGlyphLibrary,
  encodeGlyphLibrary,
  gradientColorAt,
  matteToRgba,
  rgba,
  setCharacterStyle,
  solid,
  textAppearanceBasis,
  type ArtboardNode,
  type DocumentData,
  type GradientFill,
  type GradientStop,
  type ImageFill,
  type SceneNode,
  type Stroke,
  type TextNode,
} from '@shiba/core';
import {
  encodeJpeg,
  encodePng,
  importPdf,
  parseSfnt,
  readCmap,
  srgbProfile,
  toSfnt,
  type PdfEnvironment,
} from '@shiba/io';
import {
  FontManager,
  GeometryCache,
  ImageCache,
  NodeTypeRegistry,
  TextAppearances,
  TextLayouts,
  createTextNodeType,
  ensureTextFonts,
  Renderer,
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

/** fontsource 的字体包：排版用 woff2，嵌进 PDF 用同一个分片的 woff */
function fontsourceFaces(pkg: string, prefix: string): FontFaceSource[] {
  const unicode = require(`${pkg}/unicode.json`) as Record<string, string>;
  const faces: FontFaceSource[] = [];
  for (const [key, range] of Object.entries(unicode)) {
    const chunk = key.replace(/[[\]]/g, '');
    for (const weight of [400, 700]) {
      for (const italic of [false, true]) {
        const name = `${pkg}/files/${prefix}-${chunk}-${weight}-${italic ? 'italic' : 'normal'}`;
        if (
          !existsSync(
            path.join(path.dirname(require.resolve(`${pkg}/package.json`)), name.slice(pkg.length + 1) + '.woff2'),
          )
        )
          continue;
        faces.push({
          chunk,
          weight,
          italic,
          ranges: parseUnicodeRange(range),
          load: async () => file(`${name}.woff2`),
        });
      }
    }
  }
  return faces;
}

const FAMILIES = ['Inter', 'Noto Sans SC'];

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
  const board = store.transact('board', (tx) =>
    tx.create(
      createNode('artboard', {
        parent: store.root.id,
        index: store.indexOnTop(store.root.id),
        seq: 1,
        size: [400, 300],
        fill: solid(rgba(1, 1, 1)),
        deck: null,
      }),
    ),
  ) as ArtboardNode;
  const context: PdfExportContext = { ck, store, registry, geometry, layouts, fonts, appearances, images, assets };
  const add = <T extends SceneNode>(node: T): T => store.transact('add', (tx) => tx.create(node)) as T;
  const on = (parent = board.id) => ({ parent, index: store.indexOnTop(parent), seq: 1 });
  return { store, assets, fonts, layouts, context, board, add, on, registry, geometry, images };
}

type Env = ReturnType<typeof setup>;

function text(env: Env, value: string, patch: Partial<TextNode> = {}): TextNode {
  return env.add(
    createNode('text', {
      ...env.on(),
      transform: [1, 0, 0, 1, 20, 120],
      text: value,
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 20,
        fontWeight: 400,
        lineHeight: 1.4,
        letterSpacing: 0,
      },
      align: 'left',
      sizing: 'auto',
      fill: solid(rgba(0, 0, 0)),
      ...patch,
    }),
  );
}

async function exportAndOpen(env: Env) {
  for (const node of env.store.children(env.board.id)) {
    if (node.type === 'text') await ensureTextFonts(env.fonts, node);
  }
  await Promise.resolve();
  const bytes = await exportPdf(env.context, [env.board.id], { title: '导出测试' });
  const { standardFontDataUrl, cMapUrl } = environment;
  const task = pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl, cMapUrl });
  const doc = await task.promise;
  const page = await doc.getPage(1);
  const content = await page.getTextContent();
  const textContent = content.items.map((item) => ('str' in item ? item.str : '')).join('');
  const ops = await page.getOperatorList();
  await task.destroy();
  return { bytes, page, textContent, ops };
}

/** 用我们自己的导入器把导出的 PDF 读回来 */
async function reimport(bytes: Uint8Array) {
  const result = await importPdf(environment, bytes);
  const nodes = Object.values(result.document.nodes);
  const childrenOf = (id: string): SceneNode[] =>
    nodes.filter((n) => n.parent === id).sort((a, b) => (a.index < b.index ? -1 : 1));
  const [board] = childrenOf(result.document.rootId);
  return { result, board: board!, items: childrenOf(board!.id), childrenOf, document: result.document as DocumentData };
}

/** 2 × 2 的 PNG：红、绿、蓝、白 */
function checkerPng(): Uint8Array {
  return encodePng(2, 2, new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]), 3);
}

function pixelsOf(bytes: Uint8Array): Uint8Array {
  const image = ck.MakeImageFromEncoded(bytes)!;
  const pixels = image.readPixels(0, 0, {
    width: image.width(),
    height: image.height(),
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  }) as Uint8Array;
  image.delete();
  return pixels;
}

describe('导出 PDF', () => {
  it('画板是一页，形状、颜色、描边、透明度、混合模式写成矢量，读回来还是同样的对象', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 20, 20],
        size: [100, 60],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0)),
        stroke: { color: rgba(0, 0, 1), width: 4 },
      }),
    );
    env.add(
      createNode('ellipse', {
        ...env.on(),
        transform: [1, 0, 0, 1, 150, 20],
        size: [80, 60],
        opacity: 0.5,
        blendMode: 'multiply',
        fill: solid(rgba(0, 0.5, 0)),
        stroke: null,
      }),
    );
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 260, 20],
        size: [80, 60],
        cornerRadius: 12,
        fill: solid(rgba(0.2, 0.4, 0.6, 0.5)),
        stroke: null,
      }),
    );

    const { page, bytes } = await exportAndOpen(env);
    expect(page.view).toEqual([0, 0, 400, 300]);

    const back = await reimport(bytes);
    expect(back.board.size).toEqual([400, 300]);
    const [rect, ellipse, rounded] = back.items;
    expect(rect).toMatchObject({
      type: 'rect',
      transform: [1, 0, 0, 1, 20, 20],
      size: [100, 60],
      fill: solid(rgba(1, 0, 0)),
      stroke: { color: rgba(0, 0, 1), width: 4 },
    });
    expect(ellipse).toMatchObject({ type: 'ellipse', size: [80, 60], blendMode: 'multiply' });
    // 只有一种颜色的形状，不透明度直接乘在颜色上写出去，读回来落在填充色的透明度里，看起来一样
    const { opacity, fill } = ellipse as SceneNode & { fill: { color: { a: number } } };
    expect(opacity * fill.color.a).toBeCloseTo(0.5, 2);
    expect(rounded).toMatchObject({ type: 'rect', cornerRadius: 12 });
    expect((rounded as { fill: { color: { a: number } } }).fill.color.a).toBeCloseTo(0.5, 2);
  });

  it('虚线、端点、拐角写成 PDF 的线型，读回来还是一样的描边', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 20, 20],
        size: [100, 60],
        cornerRadius: 0,
        fill: null,
        stroke: { color: rgba(0, 0, 1), width: 3, dash: [9, 3, 1, 3], dashOffset: 2, cap: 'round', join: 'bevel' },
      }),
    );
    const { ops, bytes } = await exportAndOpen(env);
    const dash = ops.argsArray[ops.fnArray.indexOf(pdfjs.OPS.setDash)] as [number[], number];
    expect(dash).toEqual([[9, 3, 1, 3], 2]);
    expect(ops.argsArray[ops.fnArray.indexOf(pdfjs.OPS.setLineCap)]).toEqual([1]);
    expect(ops.argsArray[ops.fnArray.indexOf(pdfjs.OPS.setLineJoin)]).toEqual([2]);
    const back = await reimport(bytes);
    expect(back.result.report.issues).not.toHaveProperty('dashes');
    expect(back.items[0]).toMatchObject({
      stroke: { width: 3, dash: [9, 3, 1, 3], dashOffset: 2, cap: 'round', join: 'bevel' },
    });
  });

  it('编组的不透明度写成透明组：先合成再整体变淡，重叠处不会更深', async () => {
    const env = setup();
    const group = env.add(createNode('group', { ...env.on(), opacity: 0.5 }));
    for (const x of [20, 60]) {
      env.add(
        createNode('rect', {
          ...env.on(group.id),
          transform: [1, 0, 0, 1, x, 20],
          size: [80, 80],
          cornerRadius: 0,
          fill: solid(rgba(1, 0.8, 0)),
          stroke: null,
        }),
      );
    }
    const { ops } = await exportAndOpen(env);
    expect(ops.fnArray).toContain(pdfjs.OPS.beginGroup);
    const back = await reimport((await exportAndOpen(env)).bytes);
    const [restored] = back.items;
    expect(restored).toMatchObject({ type: 'group', opacity: 0.5 });
    expect(back.childrenOf(restored!.id)).toHaveLength(2);
  });

  it('布尔组写成运算结果的路径', async () => {
    const env = setup();
    const union = env.add(
      createNode('boolean', { ...env.on(), op: 'union', fill: solid(rgba(0, 0, 0)), stroke: null }),
    );
    for (const x of [20, 60]) {
      env.add(
        createNode('rect', {
          ...env.on(union.id),
          transform: [1, 0, 0, 1, x, 20],
          size: [60, 60],
          cornerRadius: 0,
          fill: solid(rgba(1, 0, 0)),
          stroke: null,
        }),
      );
    }
    const back = await reimport((await exportAndOpen(env)).bytes);
    // 两个方块的并集：一个形状，范围正好是 100 × 60（运算结果的边上留着多余的点，读回来是钢笔路径）
    expect(back.items).toHaveLength(1);
    expect(back.items[0]).toMatchObject({ transform: [1, 0, 0, 1, 20, 20], size: [100, 60] });
  });

  it('文字是真正的文字：嵌入子集化的字体，能复制出原文，读回来还是可以编辑的文本', async () => {
    const env = setup();
    text(env, 'Hello 你好 world');
    const { textContent, bytes } = await exportAndOpen(env);
    expect(textContent).toBe('Hello 你好 world');
    // 只嵌入用到的字形：两个字体的子集加起来也就几十 KB
    expect(bytes.length).toBeLessThan(60_000);

    const back = await reimport(bytes);
    const [restored] = back.items;
    expect(restored).toMatchObject({ type: 'text', text: 'Hello 你好 world' });
  });

  it('字符级样式：粗体、斜体用各自的字体文件，颜色按段写，下划线画成横线；读回来还是同样的样式', async () => {
    const env = setup();
    const node = text(env, 'Plain bold italic red');
    let styled = { ...node, ...setCharacterStyle(node, 6, 10, { fontWeight: 700 }) } as TextNode;
    styled = { ...styled, ...setCharacterStyle(styled, 11, 17, { italic: true }) } as TextNode;
    styled = { ...styled, ...setCharacterStyle(styled, 18, 21, { color: rgba(1, 0, 0), underline: true }) } as TextNode;
    env.store.transact('style', (tx) => tx.update(node.id, { spans: styled.spans }));

    const { textContent, bytes, ops } = await exportAndOpen(env);
    expect(textContent).toBe('Plain bold italic red');
    const fonts = new Set(new TextDecoder('latin1').decode(bytes).match(/\/BaseFont \/[A-Z]{6}\+[\w-]+/g));
    expect([...fonts].map((f) => f.replace(/.*\+/, '')).sort()).toEqual([
      'Inter-Bold',
      'Inter-Italic',
      'Inter-Regular',
    ]);
    // 红色写了一次，下划线是一个填充的矩形
    const colors = ops.fnArray.flatMap((fn, i) => (fn === pdfjs.OPS.setFillRGBColor ? [ops.argsArray[i]] : []));
    expect(colors.length).toBeGreaterThanOrEqual(2);

    const back = await reimport(bytes);
    const restored = back.items.find((n): n is TextNode => n.type === 'text')!;
    expect(restored.text).toBe('Plain bold italic red');
    // 粗体、斜体是各自嵌进去的字体文件：读回来西文字体就是那个内嵌字体（文档里自带的字体），中文字体是替代的
    const embedded = (span: { style: { fontFamily?: { latin: string; cjk: string } } }) => span.style.fontFamily;
    expect(restored.style.fontFamily.latin).toMatch(/^asset:/);
    expect(
      restored.spans!.map(({ start, end, style: { fontFamily: _f, ...rest } }) => ({ start, end, style: rest })),
    ).toEqual([
      { start: 6, end: 10, style: { fontWeight: 700 } },
      { start: 11, end: 17, style: { italic: true } },
      { start: 18, end: 21, style: { color: rgba(1, 0, 0) } },
    ]);
    expect(embedded(restored.spans![0]!)?.latin).toMatch(/^asset:/);
    expect(embedded(restored.spans![0]!)?.latin).not.toBe(restored.style.fontFamily.latin);
    expect(embedded(restored.spans![0]!)?.cjk).toBe('Noto Sans SC');
    // 字体文件在资源库里，文档引用着它
    expect(back.result.assets.some((a) => `asset:${a.meta.id}` === restored.style.fontFamily.latin)).toBe(true);
    // 下划线读回来是文字下面的一条细长矩形
    expect(back.items.some((n) => n.type === 'rect' && n.size[1] < 3 && n.size[0] > 10)).toBe(true);
  });

  it('每个字的位置和排版结果一致：字距、两端对齐拉开的空格都写进去了', async () => {
    const env = setup();
    const node = text(env, 'Ab cd ef gh ij kl mn op qr st uv', {
      sizing: 'fixed',
      size: [200, 0],
      align: 'justify',
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 20,
        fontWeight: 400,
        lineHeight: 1.4,
        letterSpacing: 3,
      },
    });
    const { bytes } = await exportAndOpen(env);
    const expected: number[] = [];
    for (const line of env.layouts.get(env.store.require(node.id) as TextNode).blocks[0]!.paragraph.getShapedLines()) {
      for (const run of line.runs) {
        for (let i = 0; i < run.glyphs.length; i++) {
          // 空格没有轮廓，导入时不会留下字形（这段字全是 ASCII，字节偏移就是字符下标）
          if (node.text[run.offsets[i]!] !== ' ') expected.push(run.positions[i * 2]! + 20);
        }
      }
    }
    const back = await reimport(bytes);
    const actual: number[] = [];
    for (const item of back.items) {
      if (item.type !== 'text') continue;
      for (const run of item.appearance!.runs) {
        for (let i = 0; i < run.glyphs.length; i += 3) actual.push(run.glyphs[i + 1]! + item.transform[4]);
      }
    }
    expect(actual.length).toBe(expected.length);
    actual.forEach((x, i) => expect(x).toBeCloseTo(expected[i]!, 1));
  });

  it('中文两端对齐、拉开的字距：复制出来字和字之间没有多出来的空格（拉开的距离写进加宽的字体里）', async () => {
    const env = setup();
    const line = '导出文字导出文字导出文字导出文字导出文字';
    // 一行放 10 个字（200）还多 19，又放不下第 11 个：两端对齐时每个字之间拉开 2.1，超过 0.1 个字
    text(env, `${line}${line}`, {
      sizing: 'fixed',
      size: [219, 0],
      align: 'justify',
      transform: [1, 0, 0, 1, 20, 20],
    });
    text(env, 'Tracked', {
      transform: [1, 0, 0, 1, 20, 200],
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 20,
        fontWeight: 400,
        lineHeight: 1.4,
        letterSpacing: 6,
      },
    });
    const { bytes, textContent } = await exportAndOpen(env);
    // pdf.js 会把超过约 0.1 个字的间隔当成空格；现在拉开的距离在字体的宽度里，看起来没有间隔
    expect(textContent.replace(/\s+/g, '')).toBe(`${line}${line}Tracked`);
    expect(textContent).not.toMatch(/导 出/);
    expect(textContent).not.toMatch(/T r/);
    // 字的位置还是排版的位置：读回来第一行每个字的横坐标和排版结果一样（拉开的距离在字体宽度里，位置不变）
    const node = env.store.children(env.board.id)[0] as TextNode;
    const expected: number[] = [];
    for (const shaped of env.layouts.get(node).blocks[0]!.paragraph.getShapedLines().slice(0, 1)) {
      for (const run of shaped.runs)
        for (let i = 0; i < run.glyphs.length; i++) expected.push(run.positions[i * 2]! + 20);
    }
    const back = await reimport(bytes);
    const read = back.items.find(
      (item) => item.type === 'text' && (item as TextNode).text.startsWith('导'),
    ) as TextNode;
    // 读回来是一整段（两行），只看第一行（y 最小的）的字
    const glyphs = read.appearance!.runs.flatMap((run) => {
      const out: { x: number; y: number }[] = [];
      for (let i = 0; i < run.glyphs.length; i += 3) {
        out.push({ x: run.glyphs[i + 1]! + read.transform[4], y: run.glyphs[i + 2]! });
      }
      return out;
    });
    const top = Math.min(...glyphs.map((g) => g.y));
    const xs = glyphs.filter((g) => Math.abs(g.y - top) < 1).map((g) => g.x);
    expect(xs).toHaveLength(expected.length);
    expected.sort((a, b) => a - b);
    xs.sort((a, b) => a - b);
    expected.forEach((x, i) => expect(xs[i]).toBeCloseTo(x, 1));
  });

  it('列表的编号写成真正的文字，可以复制出来', async () => {
    const env = setup();
    text(env, 'One\nTwo', { paragraphs: [{ list: 'number' }, { list: 'number' }] });
    const { textContent } = await exportAndOpen(env);
    expect(textContent.replace(/\s+/g, '')).toBe('1.One2.Two');
  });

  it('起始编号和自定义项目符号也写成文字', async () => {
    const env = setup();
    text(env, 'One\nTwo\nThree', {
      paragraphs: [{ list: 'number', listStart: 4 }, { list: 'number' }, { list: 'bullet', bullet: '–' }],
    });
    const { textContent } = await exportAndOpen(env);
    expect(textContent.replace(/\s+/g, '')).toBe('4.One5.Two–Three');
  });

  it('竖排的文字：每个字自己转好角度，还是真正的文字，能按顺序复制出来', async () => {
    const env = setup();
    text(env, 'AB竖排文字', { vertical: true, transform: [1, 0, 0, 1, 300, 20] });
    const { textContent, ops } = await exportAndOpen(env);
    expect(textContent.replace(/\s+/g, '')).toBe('AB竖排文字');
    // 横过来的西文用转了 90 度的文字矩阵（Tm 的前两个数是 0 1）
    // 解析库给的参数里矩阵包在一层数组里
    const matrices = ops.fnArray.flatMap((fn, i) =>
      fn === pdfjs.OPS.setTextMatrix ? [Array.from((ops.argsArray[i] as ArrayLike<number>[])[0]!)] : [],
    );
    expect(matrices.some((m) => Math.abs(m[0]!) < 1e-6 && Math.abs(m[1]! - 1) < 1e-6)).toBe(true);
  });

  it('导出的列表读回来还是列表：层级、编号、起始编号、自定义符号都在，改字之后每一行的位置和原来一样', async () => {
    const env = setup();
    const paragraphs = [
      { list: 'number' as const, listStart: 3 },
      { list: 'bullet' as const, level: 1 },
      { list: 'bullet' as const, level: 1, bullet: '–' },
      { list: 'number' as const },
    ];
    const original = text(env, 'Alpha item that is long enough to wrap\nNested one\nNested two\nBeta', {
      sizing: 'fixed',
      size: [300, 0],
      paragraphs,
    });
    const { bytes } = await exportAndOpen(env);
    const back = await reimport(bytes);
    const texts = back.items.filter((n): n is TextNode => n.type === 'text');
    expect(texts).toHaveLength(1);
    const node = texts[0]!;
    expect(node.text).toBe(original.text);
    expect(node.paragraphs).toEqual(paragraphs);
    expect(node.appearance).toBeDefined();

    // 改字之后按我们的排版画：每一段的开头、折行处的位置都和原来的一样
    const edited: TextNode = { ...node, appearance: undefined };
    await ensureTextFonts(env.fonts, edited);
    const wrapAt = env.layouts.lineRange(original, 0).end + 1;
    for (const offset of [0, wrapAt, 39, 50, 61]) {
      const a = env.layouts.caretRect(original, offset);
      const b = env.layouts.caretRect(edited, offset);
      expect(b.x + edited.transform[4]).toBeCloseTo(a.x + original.transform[4], 0);
      expect(b.y + edited.transform[5]).toBeCloseTo(a.y + original.transform[5], 0);
    }
  });

  it('排版用的 WOFF2 和嵌入用的 WOFF 字形编号不一致时，按字符换成嵌入文件里的字形（全角冒号）', async () => {
    const env = setup();
    text(env, '：', { style: { ...text(setup(), '').style, fontSize: 100 } });
    const { textContent, bytes } = await exportAndOpen(env);
    expect(textContent).toBe('：');
    // 读回来的字形是上下两个窄窄的点；换错时是数字 4
    const back = await reimport(bytes);
    const library = back.result.assets.find((a) => a.meta.mime === GLYPH_LIBRARY_MIME)!;
    const [outline] = decodeGlyphLibrary(library.bytes)!.glyphs;
    const xs: number[] = [];
    const ARITY = [2, 2, 6, 4, 0];
    let moves = 0;
    for (let i = 0; i < outline!.length;) {
      const verb = outline![i++]!;
      if (verb === 0) moves++;
      for (let k = 0; k < ARITY[verb]!; k += 2) xs.push(outline![i + k]!);
      i += ARITY[verb]!;
    }
    expect(moves).toBe(2);
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(0.25);
  });

  it('从 PDF 导入、没改过的文字按原字形写成 Type3 字体，仍然能复制出文字', async () => {
    const env = setup();
    const square = [0, 0, 0, 1, 0.7, 0, 1, 0.7, 0.7, 1, 0, 0.7, 4];
    const meta = await env.assets.add(encodeGlyphLibrary([square], { text: ['口'], advances: [0.8] }), {
      mime: GLYPH_LIBRARY_MIME,
      width: 0,
      height: 0,
    });
    const node = text(env, '口口', { size: [40, 28] });
    const appearance = {
      runs: [{ library: meta.id, matrix: [20, 0, 0, -20] as const, glyphs: [0, 0, 20, 0, 16, 20] }],
      basis: textAppearanceBasis(node),
      baseline: 20,
    };
    env.store.transact('freeze', (tx) => tx.update(node.id, { appearance }));

    const { textContent, ops, bytes } = await exportAndOpen(env);
    expect(textContent).toBe('口口');
    expect(ops.fnArray).toContain(pdfjs.OPS.showText);
    const back = await reimport(bytes);
    expect(back.items[0]).toMatchObject({ type: 'text', text: '口口' });
  });

  it('图片裁成形状放进去，调色先在像素上做好', async () => {
    const env = setup();
    const meta = await env.assets.add(checkerPng(), { mime: 'image/png', width: 2, height: 2 });
    const fill = (adjust?: ImageFill['adjust']): ImageFill => ({
      type: 'image',
      assetId: meta.id,
      fit: 'cover',
      adjust,
    });
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 20, 20],
        size: [100, 100],
        cornerRadius: 0,
        fill: fill(),
        stroke: null,
      }),
    );
    env.add(
      createNode('ellipse', {
        ...env.on(),
        transform: [1, 0, 0, 1, 200, 20],
        size: [100, 100],
        fill: fill({ brightness: 0, contrast: 0, saturation: -100, temperature: 0, tint: 0, hue: 0, blur: 0 }),
        stroke: null,
      }),
    );
    const { ops, bytes } = await exportAndOpen(env);
    expect(ops.fnArray.filter((fn) => fn === pdfjs.OPS.paintImageXObject)).toHaveLength(2);

    const back = await reimport(bytes);
    const [plain, gray] = back.items as (SceneNode & { fill: ImageFill })[];
    expect(plain).toMatchObject({ type: 'rect', size: [100, 100], fill: { type: 'image' } });
    // 圆形裁剪的图片读回来还是一个填了图片的椭圆
    expect(gray).toMatchObject({ type: 'ellipse', fill: { type: 'image' } });
    const original = pixelsOf(back.result.assets.find((a) => a.meta.id === plain!.fill.assetId)!.bytes);
    expect([...original.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
    const desaturated = pixelsOf(back.result.assets.find((a) => a.meta.id === gray!.fill.assetId)!.bytes);
    // 去色之后红色变成灰色
    expect(desaturated[0]).toBe(desaturated[1]);
    expect(desaturated[1]).toBe(desaturated[2]);
  });

  it('渐变写成 PDF 原生的渐变：线性、径向、画板背景，带透明度的色标读回来还是同样的渐变', async () => {
    const env = setup();
    const linear = (stops: GradientStop[]) => ({
      type: 'gradient' as const,
      kind: 'linear' as const,
      start: { x: 0, y: 0.5 },
      end: { x: 1, y: 0.5 },
      stops,
    });
    env.store.transact('bg', (tx) =>
      tx.update(env.board.id, {
        fill: linear([
          { offset: 0, color: rgba(1, 1, 1) },
          { offset: 1, color: rgba(0.8, 0.8, 1) },
        ]),
      }),
    );
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 20, 20],
        size: [200, 100],
        cornerRadius: 0,
        fill: linear([
          { offset: 0, color: rgba(1, 0, 0) },
          { offset: 0.5, color: rgba(0, 1, 0) },
          { offset: 1, color: rgba(0, 0, 1) },
        ]),
        stroke: null,
      }),
    );
    env.add(
      createNode('ellipse', {
        ...env.on(),
        transform: [1, 0, 0, 1, 250, 50],
        size: [100, 100],
        fill: {
          type: 'gradient',
          kind: 'radial',
          start: { x: 0.5, y: 0.5 },
          end: { x: 1, y: 0.5 },
          stops: [
            { offset: 0, color: rgba(1, 1, 0, 0) },
            { offset: 1, color: rgba(1, 0.5, 0, 1) },
          ],
        },
        stroke: null,
      }),
    );

    const { ops, bytes } = await exportAndOpen(env);
    expect(ops.fnArray.filter((fn) => fn === pdfjs.OPS.shadingFill).length).toBeGreaterThanOrEqual(3);

    const back = await reimport(bytes);
    expect(back.result.report.issues).toMatchObject({ gradients: 0, softMasks: 0 });
    expect(back.board).toMatchObject({ fill: { type: 'gradient', kind: 'linear' } });
    const [rect, ellipse] = back.items as (SceneNode & { fill: GradientFill })[];
    expect(rect).toMatchObject({
      type: 'rect',
      fill: { kind: 'linear', start: { x: 0, y: 0.5 }, end: { x: 1, y: 0.5 } },
    });
    const quarter = gradientColorAt(rect!.fill.stops, 0.25);
    expect([quarter.r, quarter.g, quarter.b]).toEqual([
      expect.closeTo(0.5, 1),
      expect.closeTo(0.5, 1),
      expect.closeTo(0, 1),
    ]);
    // 透明度写成软蒙版，读回来又乘回色标里
    expect(ellipse).toMatchObject({
      type: 'ellipse',
      fill: { kind: 'radial', start: { x: 0.5, y: 0.5 }, end: { x: 1, y: 0.5 } },
    });
    expect(gradientColorAt(ellipse!.fill.stops, 0).a).toBeCloseTo(0, 1);
    expect(gradientColorAt(ellipse!.fill.stops, 0.5).a).toBeCloseTo(0.5, 1);
    expect(gradientColorAt(ellipse!.fill.stops, 1).a).toBeCloseTo(1, 1);
  });

  it('蒙版组：形状写成裁剪路径，透明度和亮度写成软蒙版，读回来还是同样的蒙版组', async () => {
    const env = setup();
    const maskGroup = (mode: 'shape' | 'alpha' | 'luminance', x: number, mask: SceneNode) => {
      const group = env.add(createNode('group', { ...env.on(), mask: mode }));
      env.add(
        createNode('rect', {
          ...env.on(group.id),
          transform: [1, 0, 0, 1, x, 20],
          size: [100, 100],
          cornerRadius: 0,
          fill: solid(rgba(1, 0, 0)),
          stroke: null,
        }),
      );
      env.add({ ...mask, ...env.on(group.id) } as SceneNode);
    };
    const circle = (x: number, color: ReturnType<typeof rgba>) =>
      createNode('ellipse', {
        parent: null,
        index: '',
        seq: 1,
        transform: [1, 0, 0, 1, x + 20, 40],
        size: [60, 60],
        fill: solid(color),
        stroke: null,
      });
    maskGroup('shape', 20, circle(20, rgba(0, 0, 1)));
    maskGroup('alpha', 140, circle(140, rgba(0, 0, 0, 0.5)));
    maskGroup('luminance', 260, circle(260, rgba(1, 1, 1)));

    const { bytes } = await exportAndOpen(env);
    const back = await reimport(bytes);
    expect(back.result.report.issues).toMatchObject({ clips: 0, softMasks: 0 });
    // 纯色方块被圆形裁剪：导入时直接变成一个红色的圆，看起来一样、编辑起来更简单
    expect(back.items.map((n) => [n.type, (n as { mask?: string }).mask])).toEqual([
      ['ellipse', undefined],
      ['group', 'alpha'],
      ['group', 'luminance'],
    ]);
    expect(back.items[0]).toMatchObject({ size: [60, 60], fill: solid(rgba(1, 0, 0)) });
    for (const group of back.items.slice(1)) {
      const children = back.childrenOf(group.id);
      // 被遮的方块在下面，蒙版（圆）在最上面
      expect(children[0]).toMatchObject({ type: 'rect', size: [100, 100] });
      expect(children.at(-1)).toMatchObject({ type: 'ellipse', size: [60, 60] });
    }
    // 透明度蒙版的半透明读回来还在
    const alphaMask = back.childrenOf(back.items[1]!.id).at(-1) as SceneNode & { fill: { color: { a: number } } };
    expect(alphaMask.fill.color.a * alphaMask.opacity).toBeCloseTo(0.5, 2);
  });

  it('不知道怎么写成矢量的节点画成图片放进去', async () => {
    const env = setup();
    env.context.registry.register({
      type: 'sparkle' as never,
      children: 'none',
      outline: (_node, { ck }) => new ck.Path(),
      draw: () => {},
    });
    env.add({ ...createNode('group', env.on()), type: 'sparkle' } as unknown as SceneNode);
    let asked = 0;
    env.context.rasterize = () => {
      asked++;
      return { png: checkerPng(), box: { x: 10, y: 10, w: 40, h: 40 } };
    };
    const { ops } = await exportAndOpen(env);
    expect(asked).toBe(1);
    expect(ops.fnArray).toContain(pdfjs.OPS.paintImageXObject);
  });
});

describe('导出 PDF：大图', () => {
  it('编辑时用代理图，导出时（打开 useOriginals）放进去的是原图的分辨率', async () => {
    const surface = ck.MakeSurface(5000, 10)!;
    surface.getCanvas().clear(ck.Color4f(0.2, 0.4, 0.8, 1));
    const snapshot = surface.makeImageSnapshot();
    const png = snapshot.encodeToBytes()!.slice();
    snapshot.delete();
    surface.delete();
    const exportWith = async (originals: boolean) => {
      const env = setup();
      const meta = await env.assets.add(png, { mime: 'image/png', width: 5000, height: 10 });
      env.add(
        createNode('rect', {
          ...env.on(),
          transform: [1, 0, 0, 1, 10, 10],
          size: [380, 1],
          cornerRadius: 0,
          fill: { type: 'image', assetId: meta.id, fit: 'stretch', adjust: { ...NO_ADJUSTMENTS, brightness: 10 } },
          stroke: null,
        }),
      );
      env.images.useOriginals = originals;
      const bytes = await exportPdf(env.context, [env.board.id], {});
      env.images.useOriginals = false;
      env.images.releaseOriginals();
      // 读回来时导入器会把大图缩小，所以直接看文件里图片对象写的宽度
      const text = new TextDecoder('latin1').decode(bytes);
      const widths = [
        ...text.matchAll(/\/Subtype\s*\/Image[^>]*?\/Width\s+(\d+)|\/Width\s+(\d+)[^>]*?\/Subtype\s*\/Image/g),
      ].map((m) => Number(m[1] ?? m[2]));
      return Math.max(0, ...widths);
    };
    expect(await exportWith(false)).toBe(4096);
    expect(await exportWith(true)).toBe(5000);
  });
});

describe('导出 PDF：Photoshop 独有的混合模式', () => {
  it('PDF 里没有写法：连同下面的东西烤成图片盖在原处，读回来是一张图片', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 40],
        size: [100, 60],
        cornerRadius: 0,
        fill: solid(rgba(0.8, 0.6, 0.4)),
        stroke: null,
      }),
    );
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 80, 60],
        size: [100, 60],
        cornerRadius: 0,
        fill: solid(rgba(0.25, 0.5, 0.75)),
        stroke: null,
        blendMode: 'linear-burn',
      }),
    );
    const renderer = new Renderer(ck, {} as HTMLCanvasElement, env.store, env.registry, env.geometry, env.images);
    const bytes = await exportPdf(
      { ...env.context, rasterizeComposite: (node) => renderer.renderComposite(node.id, 2) },
      [env.board.id],
      {},
    );
    const back = await reimport(bytes);
    // 下面那块还是矢量的矩形，上面那块变成了一张图片（盖在原来的范围上）
    const [below, patch] = back.items;
    expect(below).toMatchObject({ type: 'rect' });
    expect(patch!.type === 'rect' && patch!.fill?.type === 'image').toBe(true);
    const box = back.items.length === 2 ? patch! : null;
    expect(box?.transform[4]).toBeCloseTo(79, 0);
    expect(box?.transform[5]).toBeCloseTo(59, 0);
    renderer.dispose();
  });
});

describe('导出 PDF：背景模糊', () => {
  it('连同下面的东西烤成图片：图片里是模糊过的下面的画面，下面的对象照旧是矢量', async () => {
    const env = setup();
    // 下面左黑右白两块，上面一块透明的玻璃横跨交界
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 0, 0],
        size: [100, 200],
        cornerRadius: 0,
        fill: solid(rgba(0, 0, 0)),
        stroke: null,
      }),
    );
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 50, 50],
        size: [100, 60],
        cornerRadius: 0,
        fill: solid(rgba(1, 1, 1, 0.1)),
        stroke: null,
        effects: [{ type: 'backgroundBlur', radius: 20 }],
      }),
    );
    const renderer = new Renderer(ck, {} as HTMLCanvasElement, env.store, env.registry, env.geometry, env.images);
    const bytes = await exportPdf(
      { ...env.context, rasterizeComposite: (node) => renderer.renderComposite(node.id, 2) },
      [env.board.id],
      {},
    );
    const back = await reimport(bytes);
    const [below, patch] = back.items;
    expect(below).toMatchObject({ type: 'rect' });
    expect(patch!.type === 'rect' && patch!.fill?.type === 'image').toBe(true);
    expect(patch!.transform[4]).toBeCloseTo(49, 0);
    expect(patch!.transform[5]).toBeCloseTo(49, 0);
    // 图片里交界处被模糊成灰的（只烤对象本身时这里是透明的白，看不出下面的黑白交界）
    const fill = patch!.type === 'rect' && patch!.fill?.type === 'image' ? patch!.fill : null;
    const image = fill ? back.result.assets.find((a) => a.meta.id === fill.assetId)?.bytes : undefined;
    expect(image).toBeDefined();
    const decoded = ck.MakeImageFromEncoded(image!)!;
    const pixels = decoded.readPixels(0, 0, {
      width: decoded.width(),
      height: decoded.height(),
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array;
    const at = (x: number, y: number) => pixels[(y * decoded.width() + x) * 4]!;
    // 图片两倍大，原点在 (49, 49)：交界 x = 100 在图片的 (100 - 49) * 2 = 102，中间一行 y = 80 → 62
    const mid = at(102, 62);
    expect(mid).toBeGreaterThan(60);
    expect(mid).toBeLessThan(200);
    // 离交界远的地方：左边接近黑（加上 10% 的白），右边接近白
    expect(at(10, 62)).toBeLessThan(60);
    expect(at(190, 62)).toBeGreaterThan(220);
    decoded.delete();
    renderer.dispose();
  });
});

describe('导出 PDF：箭头和多边形', () => {
  const corner = (x: number, y: number) => ({ x, y, inX: x, inY: y, outX: x, outY: y });

  it('箭头写成两样：缩短的线描边，箭头按描边的颜色填充；读回来认回成带箭头的线；多边形和星形是闭合的路径', async () => {
    const env = setup();
    env.add(
      createNode('path', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 60],
        size: [200, 0],
        subpaths: [{ closed: false, anchors: [corner(0, 0), corner(200, 0)] }],
        fillRule: 'nonzero',
        fill: null,
        stroke: { color: rgba(0, 0, 1), width: 4, arrowEnd: 'triangle' },
      }),
    );
    env.add(
      createNode('polygon', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 120],
        size: [100, 100],
        sides: 5,
        innerRatio: 0.4,
        cornerRadius: 0,
        fill: solid(rgba(1, 0.5, 0)),
        stroke: null,
      }),
    );
    const { bytes } = await exportAndOpen(env);
    const back = await reimport(bytes);
    const paths = back.items.filter((n) => n.type === 'path') as Extract<SceneNode, { type: 'path' }>[];
    const line = paths.find((p) => p.stroke && !p.fill)!;
    expect(line.stroke).toMatchObject({ color: rgba(0, 0, 1), width: 4, arrowEnd: 'triangle' });
    expect(line.stroke!.arrowScale).toBeUndefined();
    // 线伸回到了箭头的尖 (240, 60)；箭头对象没了
    expect(line.transform[4]).toBeCloseTo(40, 1);
    expect(line.transform[4] + line.size[0]).toBeCloseTo(240, 1);
    expect(paths.filter((p) => p.fill && 'color' in p.fill && p.fill.color.b === 1)).toHaveLength(0);
    const star = paths.find((p) => p.fill && 'color' in p.fill && p.fill.color.r === 1)!;
    expect(star.subpaths[0]!.closed).toBe(true);
    expect(star.subpaths[0]!.anchors).toHaveLength(10);
  });

  it('起点圆点、终点方块、斜着的菱形和放大的三角都认得回来；开口的箭头照旧是两个对象', async () => {
    const env = setup();
    const line = (y: number, x1: number, y1: number, stroke: Partial<Stroke>) =>
      env.add(
        createNode('path', {
          ...env.on(),
          transform: [1, 0, 0, 1, 40, y],
          size: [x1, Math.abs(y1)],
          subpaths: [{ closed: false, anchors: [corner(0, 0), corner(x1, y1)] }],
          fillRule: 'nonzero',
          fill: null,
          stroke: { color: rgba(0.2, 0.4, 0.6), width: 3, ...stroke },
        }),
      );
    line(40, 200, 0, { arrowStart: 'circle', arrowEnd: 'square' });
    line(120, 160, 60, { arrowEnd: 'diamond' });
    line(210, 200, 0, { arrowEnd: 'triangle', arrowScale: 2 });
    line(265, 200, 0, { arrowEnd: 'arrow' });
    const { bytes } = await exportAndOpen(env);
    const back = await reimport(bytes);
    const lines = (back.items.filter((n) => n.type === 'path') as Extract<SceneNode, { type: 'path' }>[])
      .filter((p) => p.stroke && !p.fill)
      .sort((a, b) => a.transform[5] - b.transform[5]);
    expect(lines.map((p) => [p.stroke!.arrowStart, p.stroke!.arrowEnd, p.stroke!.arrowScale])).toEqual([
      ['circle', 'square', undefined],
      [undefined, 'diamond', undefined],
      [undefined, 'triangle', 2],
      [undefined, undefined, undefined],
    ]);
    // 斜线的终点伸回到 (200, 160)
    const diagonal = lines[1]!;
    const last = diagonal.subpaths[0]!.anchors.at(-1)!;
    expect(last.x + diagonal.transform[4]).toBeCloseTo(200, 0);
    expect(last.y + diagonal.transform[5]).toBeCloseTo(180, 0);
  });
});

describe('导出 PDF：圆角矩形', () => {
  it('四个角不一样的圆角矩形写成路径，读回来还是分别设了四个角的矩形；四个角一样的还是统一的半径', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 40],
        size: [160, 100],
        cornerRadius: 0,
        cornerRadii: [0, 12, 30, 6],
        fill: solid(rgba(0.2, 0.6, 0.3)),
        stroke: null,
      }),
    );
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 220, 40],
        size: [120, 80],
        cornerRadius: 16,
        fill: solid(rgba(0.8, 0.2, 0.3)),
        stroke: null,
      }),
    );
    const { bytes } = await exportAndOpen(env);
    const back = await reimport(bytes);
    const rects = (back.items.filter((n) => n.type === 'rect') as Extract<SceneNode, { type: 'rect' }>[]).sort(
      (a, b) => a.transform[4] - b.transform[4],
    );
    expect(rects).toHaveLength(2);
    expect(rects[0]!.cornerRadii?.map((r) => Math.round(r))).toEqual([0, 12, 30, 6]);
    expect(rects[0]!.size.map(Math.round)).toEqual([160, 100]);
    expect(Math.round(rects[1]!.cornerRadius)).toBe(16);
    expect(rects[1]!.cornerRadii).toBeUndefined();
  });

  it('有平滑度的圆角矩形写成路径，读回来认回半径和平滑度', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 60, 50],
        size: [140, 90],
        cornerRadius: 24,
        cornerSmoothing: 0.6,
        fill: solid(rgba(0.2, 0.4, 0.9)),
        stroke: null,
      }),
    );
    const { bytes } = await exportAndOpen(env);
    const back = await reimport(bytes);
    const rect = back.items.find((n) => n.type === 'rect') as Extract<SceneNode, { type: 'rect' }> | undefined;
    expect(rect?.cornerSmoothing).toBeCloseTo(0.6, 2);
    expect(rect?.cornerRadius).toBeCloseTo(24, 0);
    expect(rect?.size.map(Math.round)).toEqual([140, 90]);
  });
});

describe('导出 PDF：画框', () => {
  it('填充、裁剪过的内容、描边按顺序写出去；读回来认回成画框，里面的东西换到画框的坐标里', async () => {
    const env = setup();
    const frame = env.add(
      createNode('frame', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 40],
        size: [200, 120],
        fill: solid(rgba(1, 1, 1)),
        stroke: { color: rgba(0, 0, 0), width: 2 },
        cornerRadius: 0,
        clip: true,
      }),
    );
    env.add(
      createNode('rect', {
        ...env.on(frame.id),
        transform: [1, 0, 0, 1, 150, 20],
        size: [120, 40],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0)),
        stroke: null,
      }),
    );
    env.add(
      createNode('ellipse', {
        ...env.on(frame.id),
        transform: [1, 0, 0, 1, 10, 10],
        size: [30, 30],
        fill: solid(rgba(0, 0, 1)),
        stroke: null,
      }),
    );
    const { bytes } = await exportAndOpen(env);
    const back = await reimport(bytes);
    expect(back.items).toHaveLength(1);
    const read = back.items[0]!;
    expect(read).toMatchObject({
      type: 'frame',
      transform: [1, 0, 0, 1, 40, 40],
      size: [200, 120],
      fill: solid(rgba(1, 1, 1)),
      stroke: { color: rgba(0, 0, 0), width: 2 },
      clip: true,
    });
    // 伸出去的红色矩形读回来是裁好的（PDF 里只剩里面那一截），换到画框的坐标里；整个在里面的圆照原样
    const [red, blue] = back.childrenOf(read.id);
    expect(red).toMatchObject({ transform: [1, 0, 0, 1, 150, 20], size: [50, 40], fill: solid(rgba(1, 0, 0)) });
    expect(blue).toMatchObject({ type: 'ellipse', transform: [1, 0, 0, 1, 10, 10], size: [30, 30] });
  });

  it('圆角、没有描边的画框也认得；只有一个背景矩形（后面没有按它裁的东西）时还是矩形', async () => {
    const env = setup();
    const frame = env.add(
      createNode('frame', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 40],
        size: [200, 120],
        fill: solid(rgba(0.9, 0.9, 1)),
        stroke: null,
        cornerRadius: 16,
        clip: true,
      }),
    );
    env.add(
      createNode('rect', {
        ...env.on(frame.id),
        transform: [1, 0, 0, 1, -20, 60],
        size: [100, 100],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0)),
        stroke: null,
      }),
    );
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 300, 200],
        size: [50, 50],
        cornerRadius: 0,
        fill: solid(rgba(0, 1, 0)),
        stroke: null,
      }),
    );
    const { bytes } = await exportAndOpen(env);
    const back = await reimport(bytes);
    const [read, plain] = back.items;
    expect(read).toMatchObject({ type: 'frame', size: [200, 120], stroke: null, clip: true });
    expect(Math.round((read as { cornerRadius: number }).cornerRadius)).toBe(16);
    // 圆角裁剪下的红色方块原样在里面（画框裁它），不再套蒙版组
    const inside = back.childrenOf(read!.id);
    expect(inside).toHaveLength(1);
    expect(inside[0]).toMatchObject({ type: 'rect', size: [100, 100] });
    expect(plain).toMatchObject({ type: 'rect', size: [50, 50] });
  });
});

describe('导出 PDF：效果', () => {
  it('投影烤成图片垫在矢量形状下面，形状还是矢量；有图层模糊时整个对象画成图片', async () => {
    const env = setup();
    const renderer = new Renderer(ck, {} as HTMLCanvasElement, env.store, env.registry, env.geometry, env.images);
    env.context.rasterizeEffects = (node, part) => {
      const drawn = env.geometry.drawnBounds(node);
      const box = { x: drawn.x - 1, y: drawn.y - 1, w: drawn.w + 2, h: drawn.h + 2 };
      const png = renderer.renderEffectsToPng(node.id, part, 2, box);
      return png ? { png, box } : null;
    };
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 40],
        size: [100, 60],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0)),
        stroke: null,
        effects: [{ type: 'dropShadow', color: rgba(0, 0, 0, 0.5), x: 0, y: 8, blur: 12, spread: 0 }],
      }),
    );
    env.add(
      createNode('ellipse', {
        ...env.on(),
        transform: [1, 0, 0, 1, 200, 40],
        size: [100, 100],
        fill: solid(rgba(0, 0, 1)),
        stroke: null,
        effects: [{ type: 'layerBlur', radius: 10 }],
      }),
    );
    const { bytes, ops } = await exportAndOpen(env);
    // 两张图：矩形的投影、模糊的椭圆
    expect(ops.fnArray.filter((f) => f === pdfjs.OPS.paintImageXObject)).toHaveLength(2);
    const back = await reimport(bytes);
    const [shadow, rect, blurred] = back.items;
    expect(shadow!.type).toBe('rect');
    expect((shadow as { fill: { type: string } }).fill.type).toBe('image');
    // 投影的图片比矩形大（往四周扩了模糊的范围，往下多偏移了 8）
    expect(shadow!.size[1]).toBeGreaterThan(60 + 8);
    expect(rect).toMatchObject({ type: 'rect', size: [100, 60], fill: solid(rgba(1, 0, 0)) });
    expect((blurred as { fill: { type: string } }).fill.type).toBe('image');
  });
});

describe('导出 PDF：画板以外的对象', () => {
  /** 导出几个对象（每个一页），读回第一页 */
  async function exportNodes(env: Env, ids: string[]) {
    for (const id of ids) {
      const node = env.store.get(id);
      if (node?.type === 'text') await ensureTextFonts(env.fonts, node);
    }
    await Promise.resolve();
    const bytes = await exportPdf(env.context, ids, { title: '对象' });
    const task = pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl: environment.standardFontDataUrl });
    const doc = await task.promise;
    const views: number[][] = [];
    for (let i = 1; i <= doc.numPages; i++) views.push((await doc.getPage(i)).view);
    const content = await (await doc.getPage(1)).getTextContent();
    const textContent = content.items.map((item) => ('str' in item ? item.str : '')).join('');
    await task.destroy();
    return { bytes, views, textContent };
  }

  it('画布上的形状按画出来的范围（含描边）开一页，形状挪到页面左上角', async () => {
    const env = setup();
    const rect = env.add(
      createNode('rect', {
        ...env.on(env.store.root.id),
        transform: [1, 0, 0, 1, 500, 700],
        size: [100, 60],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0)),
        stroke: { color: rgba(0, 0, 1), width: 4 },
      }),
    );
    const { bytes, views } = await exportNodes(env, [rect.id]);
    // 居中的 4 宽描边往外伸 2
    expect(views).toEqual([[0, 0, 104, 64]]);
    const back = await reimport(bytes);
    expect(back.board.size).toEqual([104, 64]);
    expect(back.items[0]).toMatchObject({
      type: 'rect',
      transform: [1, 0, 0, 1, 2, 2],
      size: [100, 60],
      fill: solid(rgba(1, 0, 0)),
    });
  });

  it('编组里转了角度的对象带着上层的变换：页面是转过以后的外接框', async () => {
    const env = setup();
    const group = env.add(createNode('group', { ...env.on(), transform: [2, 0, 0, 2, 30, 40] }));
    const c = Math.SQRT1_2;
    const rect = env.add(
      createNode('rect', {
        ...env.on(group.id),
        transform: [c, c, -c, c, 10, 10],
        size: [50, 50],
        cornerRadius: 0,
        fill: solid(rgba(0, 0.5, 0)),
        stroke: null,
      }),
    );
    const { bytes, views } = await exportNodes(env, [rect.id]);
    // 50 的方块转 45° 后外接框边长 50√2，编组放大两倍
    const side = 100 * Math.SQRT2;
    expect(views[0]![2]).toBeCloseTo(side, 3);
    expect(views[0]![3]).toBeCloseTo(side, 3);
    const back = await reimport(bytes);
    const [shape] = back.items;
    // 读回来的方块四个角都落在页面的边上（PDF 里的数字只写到小数点后几位，差 0.001 左右）
    const corners = [
      [0, 0],
      [shape!.size[0], 0],
      [0, shape!.size[1]],
      [shape!.size[0], shape!.size[1]],
    ].map(([x, y]) => {
      const t = shape!.transform;
      return [t[0] * x! + t[2] * y! + t[4], t[1] * x! + t[3] * y! + t[5]];
    });
    expect(Math.min(...corners.map((p) => p[0]!))).toBeCloseTo(0, 2);
    expect(Math.max(...corners.map((p) => p[0]!))).toBeCloseTo(side, 2);
    expect(Math.min(...corners.map((p) => p[1]!))).toBeCloseTo(0, 2);
    expect(Math.max(...corners.map((p) => p[1]!))).toBeCloseTo(side, 2);
  });

  it('文字单独导出还是真正的文字；画板和别的对象一起导出时一个一页', async () => {
    const env = setup();
    const label = text(env, '单独导出 Hello', {
      parent: env.store.root.id,
      index: env.store.indexOnTop(env.store.root.id),
    });
    const { textContent, views } = await exportNodes(env, [label.id, env.board.id]);
    expect(textContent).toBe('单独导出 Hello');
    expect(views).toHaveLength(2);
    expect(views[1]).toEqual([0, 0, 400, 300]);
    // 文字的页面是排版出来的大小
    const bounds = env.geometry.drawnBounds(label);
    expect(views[0]![2]).toBeCloseTo(bounds.w, 3);
    expect(views[0]![3]).toBeCloseTo(bounds.h, 3);
  });

  it('什么都没画出来的对象（空编组）不出页', async () => {
    const env = setup();
    const group = env.add(createNode('group', { ...env.on() }));
    const { views } = await exportNodes(env, [group.id, env.board.id]);
    expect(views).toEqual([[0, 0, 400, 300]]);
  });
});

describe('导出 PDF：斜接限制', () => {
  it('写进 PDF，读回来还是它；默认的 4 读回来不写（省略就是 4）', async () => {
    const env = setup();
    const add = (x: number, miterLimit?: number) =>
      env.add(
        createNode('rect', {
          ...env.on(),
          transform: [1, 0, 0, 1, x, 40],
          size: [60, 60],
          cornerRadius: 0,
          fill: null,
          stroke: { color: rgba(0, 0, 0), width: 4, ...(miterLimit ? { miterLimit } : {}) },
        }),
      );
    add(40, 10);
    add(200);
    const { bytes, ops } = await exportAndOpen(env);
    const limits = ops.fnArray.flatMap((fn, i) => (fn === pdfjs.OPS.setMiterLimit ? [ops.argsArray[i]![0]] : []));
    expect(limits).toContain(10);
    expect(limits).toContain(4);
    const back = await reimport(bytes);
    // 只有描边的矩形读回来是矩形或者路径，按位置排
    const strokes = back.items
      .filter((n) => 'stroke' in n && n.stroke)
      .sort((a, b) => a.transform[4] - b.transform[4])
      .map((n) => ('stroke' in n ? n.stroke : null));
    expect(strokes.map((s) => s?.miterLimit)).toEqual([10, undefined]);
  });
});

describe('导出 PDF：角度渐变', () => {
  it('裁成形状以后画一圈楔形：每块一种颜色，红色在右边、蓝色在右边上方', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 40],
        size: [100, 100],
        cornerRadius: 0,
        fill: {
          type: 'gradient',
          kind: 'angular',
          start: { x: 0.5, y: 0.5 },
          end: { x: 1, y: 0.5 },
          stops: [
            { offset: 0, color: rgba(1, 0, 0) },
            { offset: 1, color: rgba(0, 0, 1) },
          ],
        },
        stroke: null,
      }),
    );
    const { bytes } = await exportAndOpen(env);
    // 用我们自己的导入器读回来：一块块楔形是一条条填色的路径
    const back = await reimport(bytes);
    const paths = Object.values(back.document.nodes).filter(
      (n): n is Extract<SceneNode, { type: 'path' }> => n.type === 'path' && !!n.fill && n.fill.type === 'solid',
    );
    expect(paths.length).toBeGreaterThanOrEqual(180);
    const colors = paths.map((p) => (p.fill?.type === 'solid' ? p.fill.color : null)!);
    expect(colors.some((c) => c.r > 0.98 && c.b < 0.02)).toBe(true);
    expect(colors.some((c) => c.b > 0.98 && c.r < 0.02)).toBe(true);
  });
});

describe('导出 PDF：渐变文字和渐变描边', () => {
  const redToBlue = {
    type: 'gradient' as const,
    kind: 'linear' as const,
    start: { x: 0, y: 0.5 },
    end: { x: 1, y: 0.5 },
    stops: [
      { offset: 0, color: rgba(1, 0, 0) },
      { offset: 1, color: rgba(0, 0, 1) },
    ],
  };

  it('渐变文字：字只当裁剪、再用渐变铺满，字还能复制；读回来还是一段渐变文字，没有多出一块渐变的矩形', async () => {
    const env = setup();
    text(env, 'Gradient 渐变', { fillGradient: redToBlue });
    const { bytes, textContent } = await exportAndOpen(env);
    expect(textContent).toBe('Gradient 渐变');
    const back = await reimport(bytes);
    expect(back.items.map((n) => n.type)).toEqual(['text']);
    const node = back.items[0] as TextNode;
    expect(node.text).toBe('Gradient 渐变');
    expect(node.fillGradient?.kind).toBe('linear');
    expect(node.fillGradient?.stops.map((s) => s.color)).toEqual([rgba(1, 0, 0), rgba(0, 0, 1)]);
    // 按文本框记：起点在左边、终点在右边（读回来的文本框和导出时的差一点）
    expect(node.fillGradient!.start.x).toBeCloseTo(0, 1);
    expect(node.fillGradient!.end.x).toBeCloseTo(1, 1);
  });

  it('渐变描边：描边算成形状用渐变填，读回来是一块渐变填充的形状', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 40],
        size: [200, 100],
        cornerRadius: 0,
        fill: null,
        stroke: { color: rgba(0.5, 0, 0.5), width: 10, gradient: redToBlue },
      }),
    );
    const { bytes } = await exportAndOpen(env);
    const back = await reimport(bytes);
    const shapes = back.items.filter((n) => 'fill' in n && n.fill?.type === 'gradient');
    expect(shapes).toHaveLength(1);
    const fill = (shapes[0] as Extract<SceneNode, { type: 'path' }>).fill as typeof redToBlue;
    expect(fill.stops.map((s) => s.color)).toEqual([rgba(1, 0, 0), rgba(0, 0, 1)]);
    // 描边那一圈比矩形宽出半个线宽：渐变还是从矩形的左边到右边
    const node = shapes[0]!;
    expect(node.transform[4] + fill.start.x * node.size[0]).toBeCloseTo(40, 0);
    expect(node.transform[4] + fill.end.x * node.size[0]).toBeCloseTo(240, 0);
  });
});

describe('导出 PDF：内侧、外侧描边', () => {
  it('写成两倍宽的描边加裁剪，读回来还是一个对象：填充照旧、描边是原来的宽度和位置', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 40],
        size: [120, 80],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0)),
        stroke: { color: rgba(0, 0, 1), width: 6, align: 'inside' },
      }),
    );
    env.add(
      createNode('ellipse', {
        ...env.on(),
        transform: [1, 0, 0, 1, 220, 40],
        size: [120, 80],
        fill: solid(rgba(0, 1, 0)),
        stroke: { color: rgba(0, 0, 0), width: 8, align: 'outside', dash: [10, 4] },
      }),
    );
    const { bytes } = await exportAndOpen(env);
    const back = await reimport(bytes);
    expect(back.items).toHaveLength(2);
    const [rect, ellipse] = back.items as Extract<SceneNode, { type: 'rect' | 'ellipse' }>[];
    expect(rect!.type).toBe('rect');
    expect(rect!.fill).toEqual(solid(rgba(1, 0, 0)));
    expect(rect!.stroke).toMatchObject({ color: rgba(0, 0, 1), width: 6, align: 'inside' });
    expect(rect!.size).toEqual([120, 80]);
    expect(ellipse!.type).toBe('ellipse');
    expect(ellipse!.stroke).toMatchObject({ width: 8, align: 'outside' });
    // 虚线也是按两倍宽的描边写的：间隔照原样
    expect(ellipse!.stroke!.dash).toEqual([10, 4]);
  });
});

describe('导出 PDF：彩色表情', () => {
  it('表情放成图片（同一个表情只放一份图片资源），别的字照常写成文字', async () => {
    const env = setup();
    env.fonts.addFamily({ name: 'Noto Emoji', faces: fontsourceFaces('@fontsource/noto-emoji', 'noto-emoji') });
    env.fonts.setFallbacks(['Noto Emoji']);
    const png = checkerPng();
    env.fonts.setColorEmoji({ png: () => png });
    text(env, '笑😀😀好');
    const { bytes, textContent, ops } = await exportAndOpen(env);
    // 表情的位置上有看不见的字：复制出来按先后是"笑😀😀好"
    expect(textContent.replace(/\s+/g, '')).toBe('笑😀😀好');
    expect(ops.fnArray.filter((fn) => fn === pdfjs.OPS.paintImageXObject)).toHaveLength(2);
    // 图片资源只有一个
    expect(new TextDecoder('latin1').decode(bytes).match(/\/Subtype\s*\/Image/g)).toHaveLength(1);
  });
});

describe('导出 PDF：去过背景的 JPEG', () => {
  /** 32 × 32 的 JPEG：横着的红到蓝的渐变（用 macOS 的 sips 从合成的 PNG 转的，Node 里的 CanvasKit 编不了 JPEG） */
  function gradientJpeg(): Uint8Array {
    return Uint8Array.from(
      Buffer.from(
        '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQA' +
          'AAABAAAAIKADAAQAAAABAAAAIAAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmA' +
          'CZjs+EJ+/8AAEQgAIAAgAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQE' +
          'AAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldY' +
          'WVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk' +
          '5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMR' +
          'BAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdo' +
          'aWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz' +
          '9PX29/j5+v/bAEMAAgICAgICAwICAwQDAwMEBQQEBAQFBwUFBQUFBwgHBwcHBwcICAgICAgICAoKCgoKCgsLCwsLDQ0NDQ0NDQ0N' +
          'Df/bAEMBAgICAwMDBgMDBg0JBwkNDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDf/dAAQA' +
          'Av/aAAwDAQACEQMRAD8A+VZuprNl61pTdTWbL1rm4F+yf3Bx59oy5azpeprRlrOl6mv7P4E+yfxdx59o/9D5Vm6ms2XrWlN1NZsv' +
          'WubgX7J/cHHn2jLlrOl6mtGWs6Xqa/s/gT7J/F3Hn2j/2Q==',
        'base64',
      ),
    );
  }

  it('只去了背景的 JPEG 原样放，蒙版写成软蒙版；调过色的照旧整张烤成 RGBA', async () => {
    const env = setup();
    const jpeg = gradientJpeg();
    const meta = await env.assets.add(jpeg, { mime: 'image/jpeg', width: 32, height: 32 });
    // 蒙版：左半边留下
    const alpha = new Uint8Array(32 * 32).map((_, i) => (i % 32 < 16 ? 255 : 0));
    const mask = await env.assets.add(encodePng(32, 32, matteToRgba(alpha), 4), {
      mime: 'image/png',
      width: 32,
      height: 32,
    });
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 20, 20],
        size: [100, 100],
        fill: { type: 'image', assetId: meta.id, fit: 'cover', matte: { assetId: mask.id } },
        stroke: null,
        cornerRadius: 0,
      }),
    );
    const { bytes } = await exportAndOpen(env);
    const text = new TextDecoder('latin1').decode(bytes);
    // JPEG 原样在里面，带着一张软蒙版
    expect(text).toContain('/DCTDecode');
    expect(text.indexOf(new TextDecoder('latin1').decode(jpeg.subarray(0, 200)))).toBeGreaterThan(0);
    expect(text).toMatch(/\/SMask \d+ 0 R/);
    // 读回来是一张图片填充的矩形
    const { items } = await reimport(bytes);
    expect(items[0]).toMatchObject({ type: 'rect', fill: { type: 'image' } });

    // 调过色的：整张烤成 RGBA（没有 DCTDecode）
    const other = setup();
    const meta2 = await other.assets.add(jpeg, { mime: 'image/jpeg', width: 32, height: 32 });
    const mask2 = await other.assets.add(encodePng(32, 32, matteToRgba(alpha), 4), {
      mime: 'image/png',
      width: 32,
      height: 32,
    });
    other.add(
      createNode('rect', {
        ...other.on(),
        transform: [1, 0, 0, 1, 20, 20],
        size: [100, 100],
        fill: {
          type: 'image',
          assetId: meta2.id,
          fit: 'cover',
          matte: { assetId: mask2.id },
          adjust: { brightness: 10, contrast: 0, saturation: 0, temperature: 0, tint: 0, hue: 0, blur: 0 },
        },
        stroke: null,
        cornerRadius: 0,
      }),
    );
    const baked = await exportAndOpen(other);
    expect(new TextDecoder('latin1').decode(baked.bytes)).not.toContain('/DCTDecode');
    // 文件大小的差别要真的照片才看得出（32 × 32 的渐变烤成 RGBA 压缩后反而更小），在浏览器里拿照片量过
  });
});

describe('打开 PDF：用内嵌的字体画字', () => {
  it('从 PDF 打开的文字带着内嵌字体，画布上用字体画，和按轮廓画几乎一样', async () => {
    const env = setup();
    text(env, 'Hello 你好 Fidelity');
    const { bytes } = await exportAndOpen(env);
    const back = await reimport(bytes);
    // 放进一个新的环境里画
    const view = setup();
    view.assets.replaceAll(back.result.assets);
    view.store.load(back.result.document);
    const board = view.store.children(view.store.root.id).find((n) => n.type === 'artboard')!;
    const node = [...view.store.all()].find((n): n is TextNode => n.type === 'text')!;
    expect(node.appearance!.runs.every((run) => typeof run.font === 'string')).toBe(true);
    const appearances = new TextAppearances(ck, view.store, view.assets);
    expect(appearances.blobs(node)).not.toBeNull();
    appearances.dispose();

    const renderer = new Renderer(ck, {} as HTMLCanvasElement, view.store, view.registry, view.geometry, view.images);
    const draw = (): Uint8ClampedArray => renderer.renderToBitmap(board.id, 800, 600)!.data;
    const withFont = draw();
    // 去掉字体，按轮廓画
    view.store.transact('outline', (tx) =>
      tx.update(node.id, {
        appearance: { ...node.appearance!, runs: node.appearance!.runs.map(({ font: _font, ...run }) => run) },
      }),
    );
    const withPaths = draw();
    renderer.dispose();
    let differ = 0;
    let inked = 0;
    for (let i = 0; i < withFont.length; i += 4) {
      if (withPaths[i]! < 200) inked++;
      if (Math.abs(withFont[i]! - withPaths[i]!) > 64) differ++;
    }
    expect(inked).toBeGreaterThan(500);
    // 只差在边缘的抗锯齿上：Skia 画字时对字形的覆盖率做了伽马和对比度的调整，画路径时没有（实测约 5%）
    expect(differ / inked).toBeLessThan(0.08);
  });
});

describe('打开 PDF：改字之后还用原来的字体', () => {
  it('内嵌字体补上了 Unicode 映射：去掉保真外观重新排版时用的就是它，宽度和原来一样', async () => {
    const env = setup();
    // 没有空格：我们自己导出的 PDF 里空格不画字形，子集里没有空格，改字时空格落到别的字体上
    const original = text(env, 'HelloFidelity');
    await ensureTextFonts(env.fonts, original);
    const width = env.layouts.get(env.store.require(original.id) as TextNode).width;
    const { bytes } = await exportAndOpen(env);
    const back = await reimport(bytes);

    const view = setup();
    view.assets.replaceAll(back.result.assets);
    // 和网页里一样：文档里自带的字体从资源库里取
    view.fonts.setResolver((name) => {
      const asset = name.startsWith('asset:') ? view.assets.get(name.slice(6)) : undefined;
      return asset
        ? { name, faces: [{ chunk: 'all', weight: 400, load: async () => asset.slice().buffer as ArrayBuffer }] }
        : null;
    });
    view.store.load(back.result.document);
    const node = [...view.store.all()].find((n): n is TextNode => n.type === 'text')!;
    expect(node.style.fontFamily.latin).toMatch(/^asset:/);
    // 改字以后保真外观就不用了，按字体重新排
    const edited: TextNode = { ...node, appearance: undefined };
    await ensureTextFonts(view.fonts, edited);
    const layout = view.layouts.get(edited);
    expect(layout.pending).toBe(false);
    expect(view.fonts.loadedFaces([node.style.fontFamily.latin], 400).length).toBe(1);
    // 补上的映射：H 找得到原来的字形
    expect(readCmap(view.assets.get(node.style.fontFamily.latin.slice(6))!).has(72)).toBe(true);
    expect(layout.width).toBeCloseTo(width, 0);
    // 字体菜单里不列它
    expect(view.fonts.familyNames()).not.toContain(node.style.fontFamily.latin);
    // 子集里没有空格：补了一个空白字形，改字时打的空格还是这个字体的（四分之一个字宽）
    const fontBytes = view.assets.get(node.style.fontFamily.latin.slice(6))!;
    expect(readCmap(fontBytes).has(0x20)).toBe(true);
    const spaced: TextNode = { ...edited, text: 'Hello Fidelity' };
    const spacedLayout = view.layouts.get(spaced);
    // 只多了一个空格的宽度：字号 20 的四分之一个字是 5（替代字体的空格不一样宽）
    expect(spacedLayout.width - layout.width).toBeCloseTo(5, 0);
  });
});

describe('导出 PDF：链接、书签、无障碍标签、PDF/A 和 PDF/X', () => {
  async function open(bytes: Uint8Array) {
    const { standardFontDataUrl, cMapUrl } = environment;
    const task = pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl, cMapUrl });
    return { doc: await task.promise, task };
  }

  /** 两个画板：第一个上面一个点了打开网址的矩形、一个点了跳到第二页的矩形和一段字、一张图 */
  async function twoBoards() {
    const env = setup();
    const second = env.store.transact('board', (tx) =>
      tx.create(
        createNode('artboard', {
          parent: env.store.root.id,
          index: env.store.indexOnTop(env.store.root.id),
          seq: 2,
          transform: [1, 0, 0, 1, 500, 0],
          size: [400, 300],
          fill: solid(rgba(1, 1, 1)),
          deck: null,
        }),
      ),
    ) as ArtboardNode;
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 20, 20],
        size: [100, 40],
        fill: solid(rgba(0, 0, 1)),
        stroke: null,
        cornerRadius: 0,
        interactions: [{ trigger: 'click', action: { type: 'url', url: 'https://example.com/a' } }],
      }),
    );
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 20, 200],
        size: [60, 30],
        fill: solid(rgba(0, 1, 0)),
        stroke: null,
        cornerRadius: 0,
        interactions: [{ trigger: 'click', action: { type: 'navigate', target: second.id } }],
      }),
    );
    text(env, 'Tagged paragraph 段落');
    const meta = await env.assets.add(checkerPng(), { mime: 'image/png', width: 2, height: 2 });
    env.add(
      createNode('rect', {
        ...env.on(),
        name: 'Checker',
        transform: [1, 0, 0, 1, 300, 20],
        size: [40, 40],
        fill: { type: 'image', assetId: meta.id, fit: 'cover' },
        stroke: null,
        cornerRadius: 0,
      }),
    );
    for (const node of env.store.children(env.board.id))
      if (node.type === 'text') await ensureTextFonts(env.fonts, node);
    return { env, second };
  }

  it('点击打开网址、跳到另一页的对象变成链接，范围是对象在页面上的位置', async () => {
    const { env, second } = await twoBoards();
    const bytes = await exportPdf(env.context, [env.board.id, second.id], {});
    const { doc, task } = await open(bytes);
    const annotations = await (await doc.getPage(1)).getAnnotations();
    const url = annotations.find((a: { url?: string }) => a.url);
    expect(url).toMatchObject({ subtype: 'Link', url: 'https://example.com/a' });
    // 页面 300 高：矩形 (20, 20)–(120, 60) 在 PDF 里是 (20, 240)–(120, 280)
    expect(url.rect.map((v: number) => Math.round(v))).toEqual([20, 240, 120, 280]);
    const jump = annotations.find((a: { dest?: unknown }) => a.dest);
    expect(jump).toBeDefined();
    const target = await doc.getPageIndex((jump.dest as [{ num: number; gen: number }])[0]);
    expect(target).toBe(1);
    await task.destroy();
  });

  it('文字里的超链接：链着的几个字每行一个链接注释，范围在那几个字上；加标签时说明是那几个字', async () => {
    const env = setup();
    const node = text(env, 'Visit example now', { transform: [1, 0, 0, 1, 20, 40] });
    env.store.transact('link', (tx) =>
      tx.update(node.id, { spans: [{ start: 6, end: 13, style: { link: 'https://example.com/docs' } }] }),
    );
    await ensureTextFonts(env.fonts, env.store.get(node.id) as TextNode);
    await Promise.resolve();
    const bytes = await exportPdf(env.context, [env.board.id], { tagged: true });
    const { doc, task } = await open(bytes);
    const annotations = await (await doc.getPage(1)).getAnnotations();
    expect(annotations).toHaveLength(1);
    expect(annotations[0].url).toBe('https://example.com/docs');
    // 范围是 "example" 这几个字：在文字里面，比整行窄
    const rects = env.layouts.selectionRects(env.store.get(node.id) as TextNode, 6, 13);
    const [x0, , x1] = annotations[0].rect as number[];
    expect(x0).toBeCloseTo(20 + rects[0]!.x, 1);
    expect(x1).toBeCloseTo(20 + rects[0]!.x + rects[0]!.w, 1);
    const raw = new TextDecoder('latin1').decode(bytes);
    expect(raw).toContain(`/Contents <${Buffer.from('example', 'latin1').toString('hex')}>`);
    expect(raw).toContain('/S /Link');
    await task.destroy();
  });

  it('书签：每页一个，同一节的页挂在节下面', async () => {
    const { env, second } = await twoBoards();
    const bytes = await exportPdf(env.context, [env.board.id, second.id], {
      bookmarks: [
        { title: '封面', section: '开头' },
        { title: '第二页', section: '开头' },
      ],
    });
    const { doc, task } = await open(bytes);
    const outline = await doc.getOutline();
    expect(outline.map((item: { title: string }) => item.title)).toEqual(['开头']);
    expect(outline[0]!.items.map((item: { title: string }) => item.title)).toEqual(['封面', '第二页']);
    await task.destroy();
  });

  it('无障碍标签：文字是段落、图片是插图（替代文字是名字），别的是装饰；有语言', async () => {
    const { env } = await twoBoards();
    const bytes = await exportPdf(env.context, [env.board.id], { tagged: true, language: 'zh-CN' });
    const { doc, task } = await open(bytes);
    const mark = (await doc.getMarkInfo()) as Map<string, unknown> | { Marked?: boolean } | null;
    expect(mark instanceof Map ? mark.get('Marked') : mark?.Marked).toBe(true);
    const page = await doc.getPage(1);
    const tree = await page.getStructTree();
    const roles: string[] = [];
    const alts: string[] = [];
    const walk = (node: { role?: string; alt?: string; children?: unknown[] }): void => {
      if (node.role) roles.push(node.role);
      if (node.alt) alts.push(node.alt);
      for (const child of node.children ?? []) walk(child as typeof node);
    };
    walk(tree);
    expect(roles).toContain('Document');
    expect(roles).toContain('P');
    expect(roles).toContain('Figure');
    // 链接也在结构树里（Link，指向注释），说明是替代文字、名字或者网址（跳到第二页的那个这次没导出第二页，没有链接）
    expect(roles.filter((r) => r === 'Link')).toHaveLength(1);
    expect(alts).toContain('Checker');
    expect(alts).toContain('https://example.com/a');
    // 阅读顺序：从上往下、同一行从左往右——上面一行是打开网址的方块（x 20）、图片（x 300），然后是段落（y 120）
    const order = (tree as { children?: { role?: string; alt?: string; children?: unknown[] }[] }).children![0]!
      .children as { role?: string; alt?: string }[];
    expect(order.map((n) => n.role)).toEqual(['Link', 'Figure', 'P']);
    expect(order[0]!.alt).toBe('https://example.com/a');
    // 文字照样搜得到
    const content = await page.getTextContent();
    expect(content.items.map((item) => ('str' in item ? item.str : '')).join('')).toContain('Tagged paragraph');
    // 字符串写成十六进制
    const hex = (value: string): string => `<${Buffer.from(value, 'latin1').toString('hex')}>`;
    const text = new TextDecoder('latin1').decode(bytes);
    expect(text).toContain(`/Lang ${hex('zh-CN')}`);
    await task.destroy();
  });

  it('半透明的编组里的东西也标上（表单带 StructParents）；图片的替代文字优先用写好的那句', async () => {
    const env = setup();
    const group = env.add(createNode('group', { ...env.on(), opacity: 0.5 }));
    text(env, 'Inside a faded group', { parent: group.id, index: 'a0' } as never);
    const meta = await env.assets.add(checkerPng(), { mime: 'image/png', width: 2, height: 2 });
    env.add(
      createNode('rect', {
        ...env.on(group.id),
        name: 'Checker',
        alt: '红绿蓝白四个方块',
        transform: [1, 0, 0, 1, 300, 20],
        size: [40, 40],
        fill: { type: 'image', assetId: meta.id, fit: 'cover' },
        stroke: null,
        cornerRadius: 0,
      }),
    );
    for (const node of env.store.children(group.id)) if (node.type === 'text') await ensureTextFonts(env.fonts, node);
    const bytes = await exportPdf(env.context, [env.board.id], { tagged: true });
    // pdf.js 的 getStructTree 只收页面自己的那一份，表单里的结构元素不在里面，所以直接读文件里的对象
    const raw = new TextDecoder('latin1').decode(bytes);
    const objects = new Map<number, string>();
    for (const m of raw.matchAll(/(\d+) 0 obj\n([\s\S]*?)\nendobj/g)) objects.set(Number(m[1]), m[2]!);
    const utf16 = (hex: string): string => {
      const bytes = Buffer.from(hex, 'hex');
      if (bytes[0] !== 0xfe) return bytes.toString('latin1');
      let out = '';
      for (let k = 2; k < bytes.length; k += 2) out += String.fromCharCode((bytes[k]! << 8) | bytes[k + 1]!);
      return out;
    };
    const elems = [...objects.values()].filter((o) => o.includes('/Type /StructElem'));
    // 段落和插图都在表单里：K 是指进表单的 MCR
    const inForm = elems.filter((o) => /\/Type \/MCR\/Stm (\d+) 0 R/.test(o));
    expect(inForm.some((o) => o.includes('/S /P'))).toBe(true);
    const figure = inForm.find((o) => o.includes('/S /Figure'))!;
    expect(utf16(/\/Alt <([0-9a-f]+)>/.exec(figure)![1]!)).toBe('红绿蓝白四个方块');
    // 那个表单（半透明编组画成的透明组）上有 StructParents，ParentTree 里有这个编号
    const formId = Number(/\/Stm (\d+) 0 R/.exec(figure)![1]);
    const key = /\/StructParents (\d+)/.exec(objects.get(formId)!)![1];
    expect(objects.get(formId)).toContain('/Subtype /Form');
    const nums = raw.slice(raw.indexOf('/Nums ['), raw.indexOf('/ParentTreeNextKey'));
    expect(nums).toMatch(new RegExp(`[\\[ ]${key} \\[`));
    // 文字照样搜得到
    const { doc, task } = await open(bytes);
    const page = await doc.getPage(1);
    const content = await page.getTextContent();
    expect(content.items.map((item) => ('str' in item ? item.str : '')).join('')).toContain('Inside a faded group');
    await task.destroy();
  });

  it('PDF/A-2b：XMP 元数据、sRGB 的输出意图、设备 RGB 按 sRGB；PDF/X-4：印刷条件、成品范围、版本', async () => {
    const { env } = await twoBoards();
    const date = new Date('2026-11-28T10:00:00Z');
    const pdfa = await exportPdf(env.context, [env.board.id], { title: '存档', date, standard: 'pdfa-2b' });
    const a = new TextDecoder('latin1').decode(pdfa);
    expect(a).toContain('/GTS_PDFA1');
    expect(a).toContain('<pdfaid:part>2</pdfaid:part>');
    expect(a).toContain('<pdfaid:conformance>B</pdfaid:conformance>');
    expect(a).toContain('<xmp:CreateDate>2026-11-28T10:00:00Z</xmp:CreateDate>');
    expect(a).toMatch(/\/DefaultRGB \[\/ICCBased \d+ 0 R\]/);
    // 生成的 sRGB 配置文件：头里的标识、大小
    const profile = srgbProfile();
    expect(String.fromCharCode(...profile.subarray(36, 40))).toBe('acsp');
    expect(new DataView(profile.buffer).getUint32(0)).toBe(profile.length);
    const { doc, task } = await open(pdfa);
    const { info } = await doc.getMetadata();
    expect(info).toMatchObject({ Title: '存档' });
    await task.destroy();

    const cmyk = new Uint8Array([1, 2, 3, 4]);
    const pdfx = await exportPdf(env.context, [env.board.id], {
      date,
      standard: 'pdfx-4',
      outputIntent: { profile: cmyk, components: 4, condition: 'CGATS TR 001', info: 'SWOP' },
    });
    const x = new TextDecoder('latin1').decode(pdfx);
    const hex = (value: string): string => `<${Buffer.from(value, 'latin1').toString('hex')}>`;
    expect(x).toContain('/GTS_PDFX');
    expect(x).toContain(hex('CGATS TR 001'));
    expect(x).toMatch(/\/TrimBox \[0 0 400 300\]/);
    expect(x).toContain(`/GTS_PDFXVersion ${hex('PDF/X-4')}`);
    expect(x).toContain('<pdfxid:GTS_PDFXVersion>PDF/X-4</pdfxid:GTS_PDFXVersion>');
    expect(x).toContain('/Trapped /False');
  });
});

/** Inter 的拉丁字母分片，OS/2 的 fsType 改成"受限"（许可不让嵌进文件） */
function lockedInter(): ArrayBuffer {
  const sfnt = toSfnt(
    new Uint8Array(readFileSync(require.resolve('@fontsource/inter/files/inter-latin-400-normal.woff'))),
  ).slice();
  const os2 = parseSfnt(sfnt).tables.get('OS/2')!;
  new DataView(sfnt.buffer).setUint16(os2.offset + 8, 0x0002);
  return sfnt.buffer as ArrayBuffer;
}

describe('不许嵌入的字体', () => {
  it('不嵌进 PDF，字画成填色的路径（复制不出这段字）；别的字照常是文字', async () => {
    const env = setup();
    env.fonts.addFamily({ name: 'Locked', faces: [{ chunk: 'all', weight: 400, load: async () => lockedInter() }] });
    text(env, 'Plain');
    const locked = text(env, 'Locked');
    env.store.transact('font', (tx) =>
      tx.update(locked.id, { style: { ...locked.style, fontFamily: { latin: 'Locked', cjk: 'Noto Sans SC' } } }),
    );
    const { textContent, ops } = await exportAndOpen(env);
    expect(textContent).toContain('Plain');
    expect(textContent).not.toContain('Locked');
    // 新版 pdf.js 把填色并进了 constructPath（第一个参数是画法）
    const fills = [pdfjs.OPS.fill, pdfjs.OPS.eoFill];
    const filled = ops.fnArray.filter(
      (op, i) =>
        fills.includes(op) ||
        (op === pdfjs.OPS.constructPath && fills.includes((ops.argsArray[i] as unknown[])[0] as number)),
    );
    expect(filled.length).toBeGreaterThan(0);
  });
});

describe('PDF 导出选项（页面尺寸、出血裁切、压缩降采样、文字转轮廓与链接开关）', () => {
  async function openPdf(bytes: Uint8Array) {
    const { standardFontDataUrl, cMapUrl } = environment;
    const task = pdfjs.getDocument({ data: bytes.slice(), standardFontDataUrl, cMapUrl });
    return { doc: await task.promise, task };
  }

  it('目标纸张尺寸与自动方向适配：宽屏画板自动横向、竖版自动纵向，链接热区跟着缩放和偏移', async () => {
    const env = setup();
    // 第 1 页：800×400 宽屏，带点击外链的按钮
    env.store.transact('wide', (tx) => {
      tx.update(env.board.id, { size: [800, 400] });
      tx.create(
        createNode('rect', {
          parent: env.board.id,
          index: env.store.indexOnTop(env.board.id),
          seq: 2,
          transform: [1, 0, 0, 1, 100, 50],
          size: [200, 100],
          fill: solid(rgba(0.2, 0.4, 0.8)),
          stroke: null,
          cornerRadius: 0,
          interactions: [{ trigger: 'click', action: { type: 'url', url: 'https://example.com' } }],
        }),
      );
    });
    // 第 2 页：300×600 竖版
    const portrait = env.store.transact('tall', (tx) =>
      tx.create(
        createNode('artboard', {
          parent: env.store.root.id,
          index: env.store.indexOnTop(env.store.root.id),
          seq: 3,
          transform: [1, 0, 0, 1, 900, 0],
          size: [300, 600],
          fill: solid(rgba(1, 1, 1)),
          deck: null,
        }),
      ),
    );

    const a4W = (210 * 72) / 25.4;
    const a4H = (297 * 72) / 25.4;
    const bytes = await exportPdf(env.context, [env.board.id, portrait.id], {
      pageSize: { width: a4W, height: a4H, fit: 'contain', margin: 20, autoOrientation: true },
    });
    const { doc, task } = await openPdf(bytes);
    const p1 = await doc.getPage(1);
    const p2 = await doc.getPage(2);
    // 第 1 页宽屏 → 横向 A4
    expect(p1.view[2]).toBeCloseTo(a4H, 1);
    expect(p1.view[3]).toBeCloseTo(a4W, 1);
    // 第 2 页竖版 → 纵向 A4
    expect(p2.view[2]).toBeCloseTo(a4W, 1);
    expect(p2.view[3]).toBeCloseTo(a4H, 1);
    // 校验第 1 页超链接的坐标经过缩放和居中偏移
    const annots = await p1.getAnnotations();
    expect(annots.length).toBe(1);
    const scale = Math.min((a4H - 40) / 800, (a4W - 40) / 400);
    const tx = (a4H - 800 * scale) / 2;
    const ty = (a4W - 400 * scale) / 2;
    const rect = annots[0].rect as [number, number, number, number];
    expect(rect[0]).toBeCloseTo(tx + 100 * scale, 1);
    expect(rect[2]).toBeCloseTo(tx + 300 * scale, 1);
    expect(rect[3]).toBeCloseTo(a4W - (ty + 50 * scale), 1);
    expect(rect[1]).toBeCloseTo(a4W - (ty + 150 * scale), 1);
    await task.destroy();
  });

  it('出血与裁切标记：正确写出 MediaBox、BleedBox、TrimBox 并绘制裁切线', async () => {
    const env = setup();
    const bytes = await exportPdf(env.context, [env.board.id], { bleed: 9, cropMarks: true });
    const raw = new TextDecoder('latin1').decode(bytes);
    // offset = 9 + 20 = 29，画板 400×300 → MediaBox [0 0 458 358]，TrimBox [29 29 429 329]，BleedBox [20 20 438 338]
    expect(raw).toContain('/MediaBox [0 0 458 358]');
    expect(raw).toContain('/TrimBox [29 29 429 329]');
    expect(raw).toContain('/BleedBox [20 20 438 338]');

    const { doc, task } = await openPdf(bytes);
    const page = await doc.getPage(1);
    expect(page.view).toEqual([0, 0, 458, 358]);
    await task.destroy();

    // 只有出血没有裁切标记时 MediaBox 等于 BleedBox
    const bleedOnly = await exportPdf(env.context, [env.board.id], { bleed: 9 });
    const raw2 = new TextDecoder('latin1').decode(bleedOnly);
    expect(raw2).toContain('/MediaBox [0 0 418 318]');
    expect(raw2).toContain('/TrimBox [9 9 409 309]');
    expect(raw2).toContain('/BleedBox [0 0 418 318]');
  });

  it('图片压缩与最大 DPI 降采样：显著减小文件体积，且透明图片保留 SMask', async () => {
    const env = setup();
    // 造一张 800×600 的彩色纹理 PNG（不透明）和一张 400×400 半透明 PNG
    const makePng = (w: number, h: number, withAlpha: boolean): Uint8Array => {
      const pixels = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          pixels[i] = Math.round((x / w) * 255);
          pixels[i + 1] = Math.round((y / h) * 255);
          pixels[i + 2] = ((x * 7 + y * 13) ^ (x >> 2)) & 255;
          pixels[i + 3] = withAlpha && x < w / 2 ? 128 : 255;
        }
      }
      return encodePng(w, h, pixels, 4);
    };
    const opaquePng = makePng(800, 600, false);
    const alphaPng = makePng(400, 400, true);
    const opaqueAsset = await env.assets.add(opaquePng, { mime: 'image/png', width: 800, height: 600 });
    const alphaAsset = await env.assets.add(alphaPng, { mime: 'image/png', width: 400, height: 400 });

    env.store.transact('photos', (tx) => {
      tx.create(
        createNode('rect', {
          parent: env.board.id,
          index: env.store.indexOnTop(env.board.id),
          seq: 2,
          transform: [1, 0, 0, 1, 10, 10],
          size: [200, 150],
          fill: { type: 'image', assetId: opaqueAsset.id, fit: 'cover' },
          stroke: null,
          cornerRadius: 0,
        }),
      );
      tx.create(
        createNode('rect', {
          parent: env.board.id,
          index: env.store.indexOnTop(env.board.id),
          seq: 3,
          transform: [1, 0, 0, 1, 220, 10],
          size: [150, 150],
          fill: { type: 'image', assetId: alphaAsset.id, fit: 'cover' },
          stroke: null,
          cornerRadius: 0,
        }),
      );
    });

    const lossless = await exportPdf(env.context, [env.board.id], { images: { compression: 'lossless' } });
    const jpegFull = await exportPdf(env.context, [env.board.id], { images: { compression: 'jpeg', quality: 75 } });
    const jpegSmall = await exportPdf(env.context, [env.board.id], {
      images: { compression: 'jpeg', quality: 70, maxDpi: 72 },
    });

    expect(jpegFull.length).toBeLessThan(lossless.length);
    expect(jpegSmall.length).toBeLessThan(jpegFull.length);

    const rawJpeg = new TextDecoder('latin1').decode(jpegFull);
    expect(rawJpeg).toContain('/Filter /DCTDecode');
    // 含透明像素的图片被拆成了 DCTDecode 图像 + SMask
    expect(rawJpeg).toContain('/SMask ');

    // 72 DPI 下 200×150 pt 显示区域对应约 200×150 像素（从 800×600 降采样）
    const rawSmall = new TextDecoder('latin1').decode(jpegSmall);
    expect(rawSmall).not.toContain('/Width 800');
    expect(rawSmall).toContain('/Width 200');
    expect(rawSmall).toContain('/Height 150');

    // 验证内置 Baseline JPEG 编码器编出的字节能被 CanvasKit 正常解码，且颜色准确还原
    const sample = new Uint8Array(32 * 32 * 4);
    for (let i = 0; i < 32 * 32; i++) {
      sample[i * 4] = 220;
      sample[i * 4 + 1] = 80;
      sample[i * 4 + 2] = 40;
      sample[i * 4 + 3] = 255;
    }
    const decoded = ck.MakeImageFromEncoded(encodeJpeg(sample, 32, 32, 90));
    expect(decoded).not.toBeNull();
    expect(decoded!.width()).toBe(32);
    expect(decoded!.height()).toBe(32);
    const back = decoded!.readPixels(0, 0, {
      width: 32,
      height: 32,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array;
    decoded!.delete();
    // 中心像素与原色 (220, 80, 40) 误差极小
    const mid = (16 * 32 + 16) * 4;
    expect(Math.abs(back[mid]! - 220)).toBeLessThanOrEqual(4);
    expect(Math.abs(back[mid + 1]! - 80)).toBeLessThanOrEqual(4);
    expect(Math.abs(back[mid + 2]! - 40)).toBeLessThanOrEqual(4);
  });

  it('文字转轮廓：不嵌入字体、不可提取文本但保留矢量轮廓；includeLinks=false 去掉超链接', async () => {
    const env = setup();
    const t = text(env, 'Outline 文字');
    env.store.transact('link', (tx) =>
      tx.create(
        createNode('rect', {
          parent: env.board.id,
          index: env.store.indexOnTop(env.board.id),
          seq: 4,
          transform: [1, 0, 0, 1, 10, 100],
          size: [100, 40],
          fill: solid(rgba(0.1, 0.5, 0.9)),
          stroke: null,
          cornerRadius: 0,
          interactions: [{ trigger: 'click', action: { type: 'url', url: 'https://shiba.design' } }],
        }),
      ),
    );
    await ensureTextFonts(env.fonts, t);

    const normal = await exportPdf(env.context, [env.board.id]);
    const outlined = await exportPdf(env.context, [env.board.id], { outlineText: true, includeLinks: false });

    const normalRaw = new TextDecoder('latin1').decode(normal);
    const outlinedRaw = new TextDecoder('latin1').decode(outlined);
    expect(normalRaw).toContain('/Subtype /Link');
    expect(outlinedRaw).not.toContain('/Subtype /Link');
    expect(outlinedRaw).not.toContain('/Type /Font');

    const { doc, task } = await openPdf(outlined);
    const page = await doc.getPage(1);
    const content = await page.getTextContent();
    expect(content.items.length).toBe(0);
    const annots = await page.getAnnotations();
    expect(annots.length).toBe(0);
    await task.destroy();
  });
});
