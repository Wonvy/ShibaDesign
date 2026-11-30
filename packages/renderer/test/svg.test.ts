import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  AssetStore,
  DocStore,
  GLYPH_LIBRARY_MIME,
  createNode,
  encodeGlyphLibrary,
  matteToRgba,
  rgba,
  setCharacterStyle,
  solid,
  textAppearanceBasis,
  type ArtboardNode,
  type ImageFill,
  type SceneNode,
  type TextNode,
} from '@shiba/core';
import { GlyphOutlines, encodePng, parseSfnt, toSfnt, toWoff } from '@shiba/io';
import {
  FontManager,
  GeometryCache,
  ImageCache,
  NodeTypeRegistry,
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
import {
  SVG_ID_PLACEHOLDER,
  SvgLayers,
  exportSvg,
  exportSvgNodes,
  type SvgExportContext,
  type SvgTextMode,
} from '../src/svg';

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

function file(specifier: string): ArrayBuffer {
  const buffer = readFileSync(require.resolve(specifier));
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

/** fontsource 的字体包：排版用 woff2，嵌入用同一个分片的 woff */
function fontsourceFaces(pkg: string, prefix: string): FontFaceSource[] {
  const unicode = require(`${pkg}/unicode.json`) as Record<string, string>;
  const root = path.dirname(require.resolve(`${pkg}/package.json`));
  const faces: FontFaceSource[] = [];
  for (const [key, range] of Object.entries(unicode)) {
    const chunk = key.replace(/[[\]]/g, '');
    for (const weight of [400, 700]) {
      for (const italic of [false, true]) {
        const name = `${prefix}-${chunk}-${weight}-${italic ? 'italic' : 'normal'}`;
        if (!existsSync(path.join(root, 'files', `${name}.woff2`))) continue;
        faces.push({
          chunk,
          weight,
          italic,
          ranges: parseUnicodeRange(range),
          load: async () => file(`${pkg}/files/${name}.woff2`),
          loadEmbeddable: async () => file(`${pkg}/files/${name}.woff`),
        });
      }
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
  const context: SvgExportContext = { ck, store, registry, geometry, layouts, fonts, appearances, images, assets };
  const add = <T extends SceneNode>(node: T): T => store.transact('add', (tx) => tx.create(node)) as T;
  const on = (parent = board.id) => ({ parent, index: store.indexOnTop(parent), seq: 1 });
  return { store, assets, fonts, context, board, add, on };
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

async function exportBoard(env: Env, mode: SvgTextMode = 'text'): Promise<string> {
  for (const node of env.store.children(env.board.id)) {
    if (node.type === 'text') await ensureTextFonts(env.fonts, node);
  }
  await Promise.resolve();
  return exportSvg(env.context, env.board.id, { text: mode, title: '导出 <测试>' });
}

/** 2 × 2 的 PNG：红、绿、蓝、白 */
function checkerPng(): Uint8Array {
  return encodePng(2, 2, new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255]), 3);
}

/** 所有某种元素的属性表 */
function elements(svg: string, tag: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  for (const match of svg.matchAll(new RegExp(`<${tag}(\\s[^>]*?)?/?>`, 'g'))) {
    const attrs: Record<string, string> = {};
    for (const [, key, value] of (match[1] ?? '').matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[key!] = value!;
    out.push(attrs);
  }
  return out;
}

/** 第 i 个 <tspan> 里的文字 */
function svgSpanText(svg: string, index: number): string {
  const match = [...svg.matchAll(/<tspan[^>]*>(.*?)<\/tspan>/g)][index];
  return match ? match[1]!.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : '';
}

/** <text> 里的文字（去掉标签、还原转义） */
function texts(svg: string): string[] {
  return [...svg.matchAll(/<text[^>]*>(.*?)<\/text>/g)].map((m) =>
    m[1]!
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&'),
  );
}

describe('导出 SVG', () => {
  it('画板是一个 SVG：尺寸、背景、矩形、椭圆、路径、描边、透明度、混合模式', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 20, 20],
        size: [100, 60],
        cornerRadius: 50,
        fill: solid(rgba(1, 0, 0)),
        stroke: { color: rgba(0, 0, 1, 0.5), width: 4 },
      }),
    );
    env.add(
      createNode('ellipse', {
        ...env.on(),
        transform: [0, 1, -1, 0, 250, 20],
        size: [80, 60],
        opacity: 0.5,
        blendMode: 'multiply',
        fill: solid(rgba(0, 0.5, 0)),
        stroke: null,
      }),
    );
    env.add(
      createNode('path', {
        ...env.on(),
        subpaths: [
          {
            closed: true,
            anchors: [
              { x: 0, y: 0, inX: 0, inY: 0, outX: 0, outY: 0 },
              { x: 40, y: 0, inX: 40, inY: 0, outX: 40, outY: 0 },
              { x: 20, y: 30, inX: 20, inY: 30, outX: 20, outY: 30 },
            ],
          },
        ],
        fillRule: 'evenodd',
        size: [40, 30],
        fill: null,
        stroke: { color: rgba(0, 0, 0), width: 2 },
      }),
    );
    const svg = await exportBoard(env);
    expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"')).toBe(
      true,
    );
    expect(elements(svg, 'svg')[0]).toMatchObject({ width: '400', height: '300', viewBox: '0 0 400 300' });
    expect(svg).toContain('<title>导出 &lt;测试&gt;</title>');
    const [background, rect] = elements(svg, 'rect');
    expect(background).toEqual({ width: '400', height: '300', fill: '#ffffff' });
    // 圆角超过短边的一半时按一半算，和画布一样
    expect(rect).toEqual({
      width: '100',
      height: '60',
      rx: '30',
      ry: '30',
      fill: '#ff0000',
      stroke: '#0000ff',
      'stroke-opacity': '0.5',
      'stroke-width': '4',
      transform: 'translate(20 20)',
    });
    expect(elements(svg, 'ellipse')[0]).toEqual({
      cx: '40',
      cy: '30',
      rx: '40',
      ry: '30',
      fill: '#008000',
      transform: 'matrix(0 1 -1 0 250 20)',
      opacity: '0.5',
      style: 'mix-blend-mode:multiply',
    });
    const [triangle] = elements(svg, 'path');
    expect(triangle).toMatchObject({
      d: 'M0 0L40 0L20 30L0 0Z',
      'fill-rule': 'evenodd',
      fill: 'none',
      'stroke-width': '2',
    });
  });

  it('虚线描边写成 stroke-dasharray，矩形改写成路径（虚线从路径起点排，和画布一致）', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        size: [100, 60],
        cornerRadius: 0,
        fill: null,
        stroke: { color: rgba(0, 0, 0), width: 2, dash: [6], dashOffset: 1, cap: 'square', join: 'round' },
      }),
    );
    const svg = await exportBoard(env);
    expect(elements(svg, 'rect')).toHaveLength(1);
    expect(elements(svg, 'path')[0]).toMatchObject({
      d: 'M0 0L100 0L100 60L0 60Z',
      'stroke-dasharray': '6 6',
      'stroke-dashoffset': '1',
      'stroke-linecap': 'square',
      'stroke-linejoin': 'round',
    });
  });

  it('外侧描边：描两倍宽、用蒙版挖掉形状里面；内侧描边：描两倍宽、按形状裁剪；填充照常', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        size: [100, 60],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0)),
        stroke: { color: rgba(0, 0, 1, 0.5), width: 4, align: 'outside' },
      }),
    );
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 200, 0],
        size: [100, 60],
        cornerRadius: 0,
        fill: null,
        stroke: { color: rgba(0, 1, 0), width: 6, align: 'inside' },
      }),
    );
    const svg = await exportBoard(env);
    const rects = elements(svg, 'rect');
    expect(rects.some((e) => e.fill === '#ff0000' && !('stroke' in e))).toBe(true);
    // 外侧：两倍宽的描边，放在用蒙版遮的 <g> 里；蒙版是一大块白色挖掉一个黑色的形状
    const outer = rects.find((e) => e.stroke === '#0000ff')!;
    expect(outer).toMatchObject({ fill: 'none', 'stroke-width': '8', 'stroke-opacity': '0.5' });
    const [mask] = elements(svg, 'mask');
    expect(mask).toMatchObject({ maskUnits: 'userSpaceOnUse' });
    expect(rects.filter((e) => e.fill === '#000000')).toHaveLength(1);
    expect(elements(svg, 'g').some((g) => g.mask === `url(#${mask!.id})`)).toBe(true);
    // 内侧：两倍宽的描边，按形状裁剪
    const inner = rects.find((e) => e.stroke === '#00ff00')!;
    expect(inner).toMatchObject({ fill: 'none', 'stroke-width': '12' });
    const clip = elements(svg, 'clipPath')[0]!;
    expect(elements(svg, 'g').some((g) => g['clip-path'] === `url(#${clip.id})`)).toBe(true);
  });

  it('编组的不透明度写在 <g> 上（先合成再整体变淡），只有一个对象时不多包一层', async () => {
    const env = setup();
    const group = env.add(createNode('group', { ...env.on(), opacity: 0.5, transform: [1, 0, 0, 1, 10, 10] }));
    for (const x of [20, 60]) {
      env.add(
        createNode('rect', {
          ...env.on(group.id),
          transform: [1, 0, 0, 1, x, 20],
          size: [80, 80],
          cornerRadius: 0,
          fill: solid(rgba(0, 0, 1)),
          stroke: null,
        }),
      );
    }
    const svg = await exportBoard(env);
    expect(elements(svg, 'g')).toEqual([{ transform: 'translate(10 10)', opacity: '0.5' }]);
    expect(elements(svg, 'rect')).toHaveLength(3);
  });

  it('渐变：线性、椭圆的径向、带透明度的色标、画板背景，几何写在本地坐标里', async () => {
    const env = setup();
    env.store.transact('bg', (tx) =>
      tx.update(env.board.id, {
        fill: {
          type: 'gradient',
          kind: 'linear',
          start: { x: 0, y: 0 },
          end: { x: 1, y: 0 },
          stops: [
            { offset: 0, color: rgba(1, 1, 1) },
            { offset: 1, color: rgba(0, 0, 0) },
          ],
        },
      }),
    );
    env.add(
      createNode('ellipse', {
        ...env.on(),
        transform: [1, 0, 0, 1, 100, 50],
        size: [200, 100],
        fill: {
          type: 'gradient',
          kind: 'radial',
          start: { x: 0.5, y: 0.5 },
          end: { x: 1, y: 0.5 },
          aspect: 0.5,
          stops: [
            { offset: 0, color: rgba(1, 0, 0) },
            { offset: 0.5, color: rgba(1, 0, 0, 0.25) },
            { offset: 0.5, color: rgba(0, 0, 1) },
          ],
        },
        stroke: null,
      }),
    );
    const svg = await exportBoard(env);
    expect(elements(svg, 'linearGradient')[0]).toMatchObject({
      gradientUnits: 'userSpaceOnUse',
      x1: '0',
      y1: '0',
      x2: '400',
      y2: '0',
    });
    const radial = elements(svg, 'radialGradient')[0]!;
    expect(radial).toMatchObject({ gradientUnits: 'userSpaceOnUse', cx: '100', cy: '50', r: '100' });
    // 沿垂直于半径的方向压扁一半
    expect(radial.gradientTransform).toBe('matrix(1 0 0 0.5 0 25)');
    // 硬过渡：两个色标在同一位置
    expect(elements(svg, 'stop').slice(2)).toEqual([
      { offset: '0', 'stop-color': '#ff0000' },
      { offset: '0.5', 'stop-color': '#ff0000', 'stop-opacity': '0.25' },
      { offset: '0.5', 'stop-color': '#0000ff' },
    ]);
    expect(elements(svg, 'ellipse')[0]!.fill).toBe(`url(#${radial.id})`);
  });

  it('蒙版组：形状写成 clipPath，透明度和亮度写成 mask', async () => {
    const env = setup();
    const maskGroup = (mode: 'shape' | 'alpha' | 'luminance', x: number) => {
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
      env.add(
        createNode('ellipse', {
          ...env.on(group.id),
          transform: [1, 0, 0, 1, x + 20, 40],
          size: [60, 60],
          fill: solid(rgba(1, 1, 1, 0.5)),
          stroke: null,
        }),
      );
    };
    maskGroup('shape', 20);
    maskGroup('alpha', 140);
    maskGroup('luminance', 260);
    const svg = await exportBoard(env);
    const [clip] = elements(svg, 'clipPath');
    expect(clip).toMatchObject({ clipPathUnits: 'userSpaceOnUse' });
    expect(svg).toMatch(/<clipPath[^>]*>\s*<ellipse cx="30" cy="30" rx="30" ry="30" transform="translate\(40 40\)"\/>/);
    const masks = elements(svg, 'mask');
    expect(masks).toHaveLength(2);
    expect(masks[0]).toMatchObject({ maskUnits: 'userSpaceOnUse', 'mask-type': 'alpha' });
    expect(masks[1]!['mask-type']).toBeUndefined();
    // 蒙版的范围包住整个圆
    const region = masks[0]!;
    expect(Number(region.x)).toBeLessThanOrEqual(160);
    expect(Number(region.x) + Number(region.width)).toBeGreaterThanOrEqual(220);
    const groups = elements(svg, 'g').map((g) => g['clip-path'] ?? g.mask);
    expect(groups).toEqual([`url(#${clip!.id})`, `url(#${masks[0]!.id})`, `url(#${masks[1]!.id})`]);
  });

  it('只去了背景的图片原样放、用 <mask> 遮（蒙版也原样放），隐藏蒙版时不遮；调过色的照旧把蒙版烤进 PNG', async () => {
    const env = setup();
    const raw = checkerPng();
    const meta = await env.assets.add(raw, { mime: 'image/png', width: 2, height: 2 });
    const maskPng = encodePng(2, 2, matteToRgba(new Uint8Array([255, 0, 0, 255])), 4);
    const mask = await env.assets.add(maskPng, { mime: 'image/png', width: 2, height: 2 });
    const gray = { brightness: 0, contrast: 0, saturation: -100, temperature: 0, tint: 0, hue: 0, blur: 0 };
    for (const [x, hidden, adjust] of [
      [20, false, undefined],
      [140, true, undefined],
      [260, false, gray],
    ] as const) {
      env.add(
        createNode('rect', {
          ...env.on(),
          transform: [1, 0, 0, 1, x, 20],
          size: [100, 100],
          fill: { type: 'image', assetId: meta.id, fit: 'cover', matte: { assetId: mask.id, hidden }, adjust },
          stroke: null,
          cornerRadius: 0,
        }),
      );
    }
    const svg = await exportBoard(env);
    const rawHref = `data:image/png;base64,${Buffer.from(raw).toString('base64')}`;
    const maskHref = `data:image/png;base64,${Buffer.from(maskPng).toString('base64')}`;
    const images = elements(svg, 'image');
    // 原图两份（遮的、不遮的），蒙版一份，调过色烤好的一份
    expect(images.filter((i) => i['xlink:href'] === rawHref)).toHaveLength(2);
    const masked = images.find((i) => i['xlink:href'] === rawHref && i.mask)!;
    const maskId = /url\(#(.+)\)/.exec(masked.mask!)![1]!;
    const maskEl = elements(svg, 'mask').find((m) => m.id === maskId)!;
    expect(maskEl).toMatchObject({ maskUnits: 'userSpaceOnUse', width: '2', height: '2' });
    expect(images.filter((i) => i['xlink:href'] === maskHref)).toHaveLength(1);
    expect(images.find((i) => i['xlink:href'] === rawHref && !i.mask)).toBeDefined();
    // 调过色的：蒙版烤进像素
    const baked = images.find((i) => i['xlink:href'] !== rawHref && i['xlink:href'] !== maskHref)!['xlink:href']!;
    const decoded = ck.MakeImageFromEncoded(Buffer.from(baked.split(',')[1]!, 'base64'))!;
    const pixels = decoded.readPixels(0, 0, {
      width: 2,
      height: 2,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array;
    decoded.delete();
    // 左上、右下留下，右上、左下去掉
    expect([pixels[3], pixels[7], pixels[11], pixels[15]]).toEqual([255, 0, 0, 255]);
  });

  it('图片放在 defs 里，用 use 摆进形状，按形状裁剪；同一张图只放一份，调过色的另放一份', async () => {
    const env = setup();
    const meta = await env.assets.add(checkerPng(), { mime: 'image/png', width: 2, height: 2 });
    const fill = (adjust?: ImageFill['adjust']): ImageFill => ({
      type: 'image',
      assetId: meta.id,
      fit: 'cover',
      adjust,
    });
    for (const [x, adjust] of [
      [20, undefined],
      [140, undefined],
      [260, { brightness: 0, contrast: 0, saturation: -100, temperature: 0, tint: 0, hue: 0, blur: 0 }],
    ] as const) {
      env.add(
        createNode('ellipse', {
          ...env.on(),
          transform: [1, 0, 0, 1, x, 20],
          size: [100, 50],
          fill: fill(adjust),
          stroke: { color: rgba(0, 0, 0), width: 2 },
        }),
      );
    }
    const svg = await exportBoard(env);
    const images = elements(svg, 'image');
    expect(images).toHaveLength(2);
    expect(images[0]).toMatchObject({ width: '2', height: '2', preserveAspectRatio: 'none' });
    expect(images[0]!['xlink:href']!.startsWith('data:image/png;base64,')).toBe(true);
    expect(images[0]!['xlink:href']).not.toBe(images[1]!['xlink:href']);
    const uses = elements(svg, 'use');
    expect(uses.map((u) => u['xlink:href'])).toEqual([`#${images[0]!.id}`, `#${images[0]!.id}`, `#${images[1]!.id}`]);
    // 铺满：2 像素的图放大 50 倍盖住 100 × 50 的外框，上下各裁掉 25
    expect(uses[0]!.transform).toBe('matrix(50 0 0 50 0 -25)');
    // 描边另画一次，没有填充
    expect(elements(svg, 'ellipse').filter((e) => e.stroke === '#000000' && e.fill === 'none')).toHaveLength(3);
  });

  it('文字写成真正的文字：每个字按排版的位置摆，字体子集内嵌成 WOFF，unicode-range 只含用到的字', async () => {
    const env = setup();
    const node = text(env, 'Hello 世界 & <b>');
    const styled = setCharacterStyle(node, 0, 5, { fontWeight: 700, color: rgba(1, 0, 0) });
    env.store.transact('style', (tx) => tx.update(node.id, { spans: styled.spans }));
    const svg = await exportBoard(env);
    // 一个文本节点是一个 <text>，选中、复制时是连着的一整段；每段字是一个 <tspan>
    expect(texts(svg)).toEqual(['Hello 世界 & <b>']);
    expect(elements(svg, 'text')[0]).toEqual({
      'xml:space': 'preserve',
      style: 'white-space:pre',
      transform: 'translate(20 120)',
    });
    const runs = elements(svg, 'tspan');
    expect(runs[0]).toMatchObject({ 'font-family': "'Inter'", 'font-weight': '700', fill: '#ff0000' });
    expect(runs.some((r) => r['font-family'] === "'Noto Sans SC'")).toBe(true);
    // 每个字一个位置
    expect(runs[0]!.x!.split(' ')).toHaveLength(5);

    const faces = [...svg.matchAll(/@font-face\{([^}]*)\}/g)].map((m) => m[1]!);
    expect(faces.length).toBeGreaterThanOrEqual(3);
    const cjk = faces.find((f) => f.includes('Noto Sans SC'))!;
    expect(cjk).toContain('unicode-range:U+4E16,U+754C');
    // 内嵌的字体能读回来，而且只留下了用到的字形
    const base64 = /base64,([^)]*)\)/.exec(cjk)![1]!;
    const woff = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const font = parseSfnt(woff);
    expect(font.numGlyphs).toBeGreaterThan(2);
    const outlines = new GlyphOutlines(font);
    let nonEmpty = 0;
    for (let g = 1; g < font.numGlyphs; g++) if (outlines.get(g).length > 0) nonEmpty++;
    expect(nonEmpty).toBe(2);
  });

  it('自动折行的段落：折行处没画出来的空格也写进去，复制出来词不会粘在一起；模拟的斜体写成 font-style', async () => {
    const env = setup();
    const style = { ...text(setup(), '').style, italic: true };
    text(env, 'Hello wonderful world 中文斜体', { sizing: 'fixed', size: [90, 0], style });
    const svg = await exportBoard(env);
    expect(texts(svg)).toEqual(['Hello wonderful world 中文斜体']);
    const spans = elements(svg, 'tspan');
    // 西文用真正的斜体文件，中文字体没有斜体文件，由浏览器斜切（和排版引擎一样斜切四分之一）
    expect(spans.every((span) => span['font-style'] === 'italic')).toBe(true);
    expect(svg).toMatch(/font-family:"Inter";[^}]*font-style:italic/);
    expect(svg).toMatch(/font-family:"Noto Sans SC";[^}]*font-style:normal/);
    expect(elements(svg, 'text')).toHaveLength(1);
  });

  it('同一个家族既有真正的斜体又有模拟的斜体：模拟的那段用单独的家族名，还在同一个 <text> 里，复制不断开', async () => {
    const env = setup();
    // 一个拼出来的家族：拉丁字母只有正体（要模拟斜体），西里尔字母有真正的斜体文件
    const faces = fontsourceFaces('@fontsource/inter', 'inter').filter(
      (face) => face.weight === 400 && (face.chunk === 'cyrillic' || (face.chunk === 'latin' && !face.italic)),
    );
    env.fonts.addFamily({ name: 'Mix', faces });
    const style = {
      ...text(setup(), '').style,
      fontFamily: { latin: 'Mix', cjk: 'Noto Sans SC' },
      italic: true,
    };
    text(env, 'AЖ', { style });
    const svg = await exportBoard(env);
    expect(elements(svg, 'text')).toHaveLength(1);
    expect(texts(svg)).toEqual(['AЖ']);
    const spans = elements(svg, 'tspan');
    expect(spans.every((span) => span['font-style'] === 'italic')).toBe(true);
    expect(spans.map((span) => span['font-family'])).toEqual(["'Mix Synthetic Italic'", "'Mix'"]);
    // 模拟斜体的家族只有正体（浏览器自己斜切），真正的斜体文件还在原来的家族里
    expect(svg).toMatch(/font-family:"Mix Synthetic Italic";[^}]*font-style:normal/);
    expect(svg).toMatch(/font-family:"Mix";[^}]*font-style:italic/);
    expect(svg).not.toMatch(/<text[^>]*transform="matrix\(1 0 -/);
  });

  it('从 PDF 导入的、方向不同的几段字：看不见的那层文字在同一个 <text> 里，转过的那段用 rotate', async () => {
    const env = setup();
    const square = [0, 0, 0, 1, 0.7, 0, 1, 0.7, 0.7, 1, 0, 0.7, 4];
    const meta = await env.assets.add(encodeGlyphLibrary([square, square], { text: ['横', '竖'], advances: [1, 1] }), {
      mime: GLYPH_LIBRARY_MIME,
      width: 0,
      height: 0,
    });
    const node = text(env, '横竖', { size: [60, 60] });
    const appearance = {
      runs: [
        { library: meta.id, matrix: [20, 0, 0, -20] as const, glyphs: [0, 0, 20] },
        // 转了 90° 的一段（竖着写的字）
        { library: meta.id, matrix: [0, 20, 20, 0] as const, glyphs: [1, 40, 0] },
      ],
      basis: textAppearanceBasis(node),
      baseline: 20,
    };
    env.store.transact('freeze', (tx) => tx.update(node.id, { appearance }));
    const svg = await exportBoard(env);
    const hidden = elements(svg, 'text');
    expect(hidden).toHaveLength(1);
    expect(hidden[0]).toMatchObject({ 'fill-opacity': '0' });
    expect(hidden[0]!.transform).toBeUndefined();
    expect(texts(svg)).toEqual(['横竖']);
    const spans = elements(svg, 'tspan');
    expect(spans[0]!.rotate).toBeUndefined();
    expect(spans[1]).toMatchObject({ rotate: '90', x: '40', y: '0' });
  });

  it('文字里的超链接：链着的字包在 <a> 里，还在同一个 <text> 里，复制出来是连着的', async () => {
    const env = setup();
    text(env, 'Visit example now', {
      spans: [{ start: 6, end: 13, style: { link: 'https://example.com/docs' } }],
    });
    const svg = await exportBoard(env);
    expect(elements(svg, 'text')).toHaveLength(1);
    expect(texts(svg)).toEqual(['Visit example now']);
    const anchors = elements(svg, 'a');
    expect(anchors).toHaveLength(1);
    expect(anchors[0]).toMatchObject({ 'xlink:href': 'https://example.com/docs', href: 'https://example.com/docs' });
    expect(svg).toMatch(/<a [^>]*><tspan[^>]*>example<\/tspan><\/a>/);
  });

  it('段落样式：列表的符号和编号写成文字放在缩进里，每段按自己的对齐和缩进摆', async () => {
    const env = setup();
    text(env, '第一项\n第二项\n居中', {
      sizing: 'fixed',
      size: [300, 0],
      paragraphs: [{ list: 'number' }, { list: 'number', spaceBefore: 10 }, { align: 'center' }],
    });
    const svg = await exportBoard(env);
    expect(texts(svg)).toEqual(['1.第一项2.第二项居中']);
    const spans = elements(svg, 'tspan');
    /** 某个字的横坐标：找到它所在的 <tspan>，取 x 列表里对应的那一个 */
    const xOf = (char: string): number => {
      const index = spans.findIndex((_, i) => svgSpanText(svg, i).includes(char));
      return Number(spans[index]!.x!.split(' ')[[...svgSpanText(svg, index)].indexOf(char)]);
    };
    // 字号 20：编号右边缘在 26，文字从 36 开始
    expect(xOf('第')).toBeCloseTo(36, 0);
    expect(xOf('1')).toBeLessThan(26);
    // 居中的那一段在 300 宽的框里居中
    expect(xOf('居')).toBeCloseTo(150 - 20, 0);
  });

  it('段落样式的补充：起始编号、自定义项目符号、右缩进都写进导出的文字和位置', async () => {
    const env = setup();
    text(env, '一\n二\n三', {
      sizing: 'fixed',
      size: [300, 0],
      paragraphs: [
        { list: 'number', listStart: 3 },
        { align: 'right', indentRight: 40 },
        { list: 'bullet', bullet: '★' },
      ],
    });
    const svg = await exportBoard(env);
    expect(texts(svg)).toEqual(['3.一二★三']);
    const spans = elements(svg, 'tspan');
    const index = spans.findIndex((_, i) => svgSpanText(svg, i).includes('二'));
    // 字号 20：右对齐、右缩进 40，这个字在 300 - 40 - 20 = 240
    expect(Number(spans[index]!.x!.split(' ')[0])).toBeCloseTo(240, 0);
  });

  it('中英文自动间距写进每个字的位置，文字本身不加空格', async () => {
    const env = setup();
    text(env, '中A', { autoSpace: true });
    const svg = await exportBoard(env);
    expect(texts(svg)).toEqual(['中A']);
    const spans = elements(svg, 'tspan');
    const index = spans.findIndex((_, i) => svgSpanText(svg, i).includes('A'));
    // 字号 20："中"在 0、宽 20，空隙 5
    expect(spans.map((e) => e.x)).toEqual(['0', '25']);
    expect(index).toBe(1);
  });

  it('文字转轮廓：没有 <text>，每段字是一条路径，形状和字体里的字形一致', async () => {
    const env = setup();
    text(env, 'Io 中', { style: { ...text(setup(), '').style, italic: true } });
    const svg = await exportBoard(env, 'outline');
    expect(svg).not.toContain('<text');
    expect(svg).not.toContain('@font-face');
    const paths = elements(svg, 'path');
    expect(paths.length).toBeGreaterThanOrEqual(2);
    for (const p of paths) expect(p.d!.length).toBeGreaterThan(50);
  });

  it('排版用的 WOFF2 和嵌入用的 WOFF 字形编号不一致时，按字符换成嵌入文件里的字形（全角冒号）', async () => {
    const env = setup();
    text(env, '：', { style: { ...text(setup(), '').style, fontSize: 100 } });
    // 转轮廓：画出来是上下两个点，不是别的字
    const outline = await exportBoard(env, 'outline');
    const [path] = elements(outline, 'path');
    expect(path!.d!.match(/M/g)).toHaveLength(2);
    // 两个点都很窄（换错的那个字形是数字 4，宽得多）
    const numbers = path!.d!.match(/-?[\d.]+/g)!.map(Number);
    const xs = numbers.filter((_, i) => i % 2 === 0);
    expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(25);
    // 真正的文字：内嵌的子集里，浏览器按字符映射表找到的那个字形是有轮廓的
    const svg = await exportBoard(env);
    const face = [...svg.matchAll(/@font-face\{([^}]*)\}/g)].map((m) => m[1]!).find((f) => f.includes('U+FF1A'))!;
    const sfnt = toSfnt(Uint8Array.from(atob(/base64,([^)]*)\)/.exec(face)![1]!), (c) => c.charCodeAt(0)));
    const typeface = ck.Typeface.MakeTypefaceFromData(sfnt.slice().buffer)!;
    const [glyph] = typeface.getGlyphIDs('：');
    typeface.delete();
    expect(glyph).toBeGreaterThan(0);
    expect(new GlyphOutlines(parseSfnt(sfnt)).get(glyph!).length).toBeGreaterThan(0);
  });

  it('从 PDF 导入、没改过的文字按原字形画成路径，上面叠一层看不见、可以搜索的文字', async () => {
    const env = setup();
    const square = [0, 0, 0, 1, 0.7, 0, 1, 0.7, 0.7, 1, 0, 0.7, 4];
    const meta = await env.assets.add(encodeGlyphLibrary([square], { text: ['口'], advances: [0.8] }), {
      mime: GLYPH_LIBRARY_MIME,
      width: 0,
      height: 0,
    });
    const node = text(env, '口 口 口', { size: [40, 28] });
    const appearance = {
      runs: [
        { library: meta.id, matrix: [20, 0, 0, -20] as const, glyphs: [0, 0, 20, 0, 24, 20] },
        // 第二段字（比如换了颜色）和前一段之间的空格也要找回来
        { library: meta.id, matrix: [20, 0, 0, -20] as const, glyphs: [0, 48, 20], color: rgba(1, 0, 0) },
      ],
      basis: textAppearanceBasis(node),
      baseline: 20,
    };
    env.store.transact('freeze', (tx) => tx.update(node.id, { appearance }));
    const svg = await exportBoard(env);
    expect(elements(svg, 'path')[0]!.d).toBe('M0 20L14 20L14 6L0 6ZM24 20L38 20L38 6L24 6Z');
    expect(elements(svg, 'path')[1]).toMatchObject({ fill: '#ff0000' });
    // 空格是 PDF 里没画出来的字，从节点的文字里找回来，放在前一个字的末尾；方向相同的几段字是同一个 <text>
    expect(texts(svg)).toEqual(['口 口 口']);
    expect(elements(svg, 'text')[0]).toMatchObject({ 'fill-opacity': '0' });
    expect(elements(svg, 'tspan')[0]).toMatchObject({ x: '0 16 24', y: '20', 'font-size': '20' });
    expect(elements(svg, 'tspan')[1]).toMatchObject({ x: '40 48' });

    const outlines = await exportBoard(env, 'outline');
    expect(outlines).not.toContain('<text');
  });

  it('网页播放器的图层：同样的内容得到一模一样的 SVG，id 留着前缀占位符给播放器换', async () => {
    const env = setup();
    const shape = (x: number, color = rgba(1, 0, 0)) =>
      env.add(
        createNode('ellipse', {
          ...env.on(),
          transform: [1, 0, 0, 1, x, 20],
          size: [50, 50],
          fill: {
            type: 'gradient',
            kind: 'linear',
            start: { x: 0, y: 0 },
            end: { x: 1, y: 1 },
            stops: [
              { offset: 0, color },
              { offset: 1, color: rgba(0, 0, 0) },
            ],
          },
          stroke: null,
          blendMode: 'screen',
          opacity: 0.8,
        }),
      );
    const a = shape(20);
    const b = shape(100);
    const c = shape(180, rgba(0, 1, 0));
    const label = text(env, '图层');
    await ensureTextFonts(env.fonts, label);
    const layers = await SvgLayers.create(env.context, [a.id, b.id, c.id, label.id]);
    const layer = (n: SceneNode) => layers.layer(n.id)!;
    const [la, lb, lc, lt] = [layer(a), layer(b), layer(c), layer(label)];
    expect(la.svg).toBe(lb.svg);
    expect(lc.svg).not.toBe(la.svg);
    const id = /id="([^"]+)"/.exec(la.svg)![1]!;
    expect(id.startsWith(SVG_ID_PLACEHOLDER)).toBe(true);
    expect(la.svg).toContain(`url(#${id})`);
    // 自己的变换和混合模式由播放器负责，不透明度写在里面
    expect(la.svg).not.toContain('mix-blend-mode');
    expect(la.svg).not.toContain('translate');
    expect(la.svg).toContain('opacity="0.8"');
    expect(la.box).toEqual({ x: -1, y: -1, w: 52, h: 52 });
    // 两个字在中文字体的不同分片里，是两段字
    expect(texts(lt.svg).join('')).toBe('图层');
    expect(lt.svg).not.toContain('@font-face');
    const css = layers.fontCss();
    expect(css).toContain('unicode-range:U+56FE}');
    expect(css).toContain('unicode-range:U+5C42}');
    layers.dispose();
  });

  it('拆开的一块：只写选中的节点，外面一层不写自己；children 按画框裁，open 不裁；文字还是文字', async () => {
    const env = setup();
    const frame = env.add(
      createNode('frame', {
        ...env.on(),
        transform: [1, 0, 0, 1, 50, 50],
        size: [100, 60],
        cornerRadius: 0,
        clip: true,
        fill: solid(rgba(0, 0, 1)),
        stroke: null,
      }),
    );
    const red = env.add(
      createNode('rect', {
        ...env.on(frame.id),
        transform: [1, 0, 0, 1, 0, 0],
        size: [40, 40],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0)),
        stroke: null,
      }),
    );
    // 文字伸出画框的右边
    const label = text(env, '飞出去', { ...env.on(frame.id), transform: [1, 0, 0, 1, 70, 10] });
    await ensureTextFonts(env.fonts, label);
    const layers = await SvgLayers.create(env.context, [frame.id]);
    const box = { x: -1, y: -1, w: 200, h: 62 };
    const filter =
      (wrap: 'children' | 'open') =>
      (node: SceneNode): 'all' | 'children' | 'open' | 'skip' =>
        node.id === label.id ? 'all' : node.id === frame.id ? wrap : 'skip';
    const clipped = layers.piece(frame.id, box, filter('children'))!;
    const open = layers.piece(frame.id, box, filter('open'))!;
    expect(clipped).toContain('viewBox="-1 -1 200 62"');
    // 只有文字：画框的蓝底、红块都不在
    expect(clipped).not.toContain('#0000ff');
    expect(clipped).not.toContain('#ff0000');
    expect(texts(clipped).join('')).toBe('飞出去');
    expect(texts(open).join('')).toBe('飞出去');
    expect(clipped).toContain('clip-path');
    expect(open).not.toContain('clip-path');
    // 另一块：画框和红块，没有文字
    const rest = layers.piece(frame.id, box, (node) => (node.id === label.id ? 'skip' : 'all'))!;
    expect(rest).toContain('#0000ff');
    expect(rest).toContain('#ff0000');
    expect(texts(rest)).toEqual([]);
    expect(red.id).toBeTruthy();
    layers.dispose();
  });

  it('文本动画的一部分：只写这一段里的字，下划线截到这几个字；写成轮廓时是路径', async () => {
    const env = setup();
    const plain = text(env, 'Hello world');
    env.store.transact('u', (tx) => tx.update(plain.id, setCharacterStyle(plain, 0, 11, { underline: true })));
    const node = env.store.get(plain.id) as TextNode;
    await ensureTextFonts(env.fonts, node);
    const layers = await SvgLayers.create(env.context, [node.id]);
    const box = { x: -5, y: -5, w: 200, h: 40 };
    const whole = layers.layer(node.id)!.svg;
    const world = layers.textPart(node.id, 6, 11, box)!;
    const hello = layers.textPart(node.id, 0, 5, box)!;
    expect(texts(whole).join('')).toBe('Hello world');
    expect(texts(world).join('')).toBe('world');
    // 后面紧跟的空格写在这部分的末尾，跨部分复制时词不会粘在一起
    expect(texts(hello).join('')).toBe('Hello ');
    expect(world).toContain('viewBox="-5 -5 200 40"');
    // 两部分的字位置不变（和整段里的一样），下划线各截一段、合起来不超过整段的
    const xs = (svg: string) => elements(svg, 'tspan')[0]!.x!.split(' ').map(Number);
    expect(xs(world)[0]).toBeCloseTo(xs(whole)[6]!, 3);
    const lineWidth = (svg: string) => Number(elements(svg, 'rect')[0]!.width);
    expect(lineWidth(world)).toBeLessThan(lineWidth(whole));
    expect(lineWidth(world) + lineWidth(hello)).toBeLessThanOrEqual(lineWidth(whole) + 0.01);
    layers.dispose();

    const outline = await SvgLayers.create(env.context, [node.id], 'outline');
    const part = outline.textPart(node.id, 6, 11, box)!;
    expect(part).not.toContain('<text');
    expect(elements(part, 'path').length).toBeGreaterThan(0);
    outline.dispose();
  });

  it('导出选中的对象：画面正好框住它们（描边留出余量），各自按在画布上的位置摆；父节点的不透明度不算', async () => {
    const env = setup();
    env.store.transact('move board', (tx) => tx.update(env.board.id, { transform: [1, 0, 0, 1, 500, 300] }));
    const group = env.add(createNode('group', { ...env.on(), opacity: 0.5, transform: [1, 0, 0, 1, 10, 10] }));
    const rect = env.add(
      createNode('rect', {
        ...env.on(group.id),
        transform: [1, 0, 0, 1, 20, 20],
        size: [80, 40],
        cornerRadius: 0,
        fill: solid(rgba(0, 0, 1)),
        stroke: { color: rgba(0, 0, 0), width: 4 },
      }),
    );
    const ellipse = env.add(
      createNode('ellipse', {
        ...env.on(),
        transform: [1, 0, 0, 1, 150, 100],
        size: [40, 40],
        fill: solid(rgba(1, 0, 0)),
        stroke: null,
      }),
    );
    const svg = await exportSvgNodes(env.context, [rect.id, ellipse.id], { text: 'text', title: '选中' });
    // 矩形的世界坐标是 (530, 330)，描边宽 4，四周留 3；椭圆在 (650, 400)，没有描边，四周留 1
    expect(elements(svg, 'svg')[0]).toMatchObject({ width: '164', height: '114', viewBox: '0 0 164 114' });
    expect(elements(svg, 'rect')).toEqual([
      expect.objectContaining({ width: '80', height: '40', transform: 'translate(3 3)' }),
    ]);
    expect(elements(svg, 'ellipse')[0]).toMatchObject({ transform: 'translate(123 73)' });
    expect(svg).not.toContain('opacity');
    expect(svg).toContain('<title>选中</title>');
    await expect(exportSvgNodes(env.context, [], { text: 'text' })).rejects.toThrow();
  });

  it('背景模糊：连同下面的东西烤成图片盖在原处（SVG 的滤镜取不到下面的画面），和导出 PDF 一样', async () => {
    const env = setup();
    const glass = env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 50, 60],
        size: [100, 80],
        cornerRadius: 0,
        fill: solid(rgba(1, 1, 1, 0.3)),
        stroke: null,
        effects: [{ type: 'backgroundBlur', radius: 12 }],
      }),
    );
    const asked: string[] = [];
    env.context.rasterizeComposite = (node) => {
      asked.push(node.id);
      return { png: checkerPng(), box: { x: 40, y: 50, w: 120, h: 100 } };
    };
    const svg = await exportBoard(env);
    expect(asked).toEqual([glass.id]);
    // 图片的范围是世界坐标，矩形自己的平移扣掉：放在画板里 (40, 50) 那里
    const image = elements(svg, 'image')[0]!;
    expect(image).toMatchObject({ x: '40', y: '50', width: '120', height: '100' });
    // 关掉背景模糊时照常写成矢量
    env.store.transact('off', (tx) => tx.update(glass.id, { effects: [{ type: 'backgroundBlur', radius: 0 }] }));
    asked.length = 0;
    await exportBoard(env);
    expect(asked).toEqual([]);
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
    env.context.rasterize = () => ({ png: checkerPng(), box: { x: 10, y: 10, w: 40, h: 40 } });
    const svg = await exportBoard(env);
    expect(elements(svg, 'image')[0]).toMatchObject({ x: '10', y: '10', width: '40', height: '40' });
  });
});

describe('字体工具', () => {
  const inter = (): Uint8Array => new Uint8Array(file('@fontsource/inter/files/inter-latin-400-normal.woff'));

  it('WOFF 封装：解开以后每张表和原来一模一样', () => {
    const sfnt = toSfnt(inter());
    const back = toSfnt(toWoff(sfnt));
    const a = parseSfnt(sfnt);
    const b = parseSfnt(back);
    expect([...b.tables.keys()].sort()).toEqual([...a.tables.keys()].sort());
    for (const [tag, table] of a.tables) {
      const other = b.tables.get(tag)!;
      expect(back.subarray(other.offset, other.offset + other.length)).toEqual(
        sfnt.subarray(table.offset, table.offset + table.length),
      );
    }
    expect(toWoff(sfnt).length).toBeLessThan(sfnt.length * 0.8);
  });

  it('读字形轮廓：字母 o 是两圈，外框和字体里记的一致', () => {
    const font = parseSfnt(inter());
    const typeface = ck.Typeface.MakeTypefaceFromData(toSfnt(inter()).slice().buffer)!;
    const [glyph] = typeface.getGlyphIDs('o');
    typeface.delete();
    const outline = new GlyphOutlines(font).get(glyph!);
    expect(outline.filter((v, i, all) => v === 0 && (i === 0 || all[i - 1] !== undefined)).length).toBeGreaterThan(0);
    const moves = countVerbs(outline, 0);
    expect(moves).toBe(2);
    const ys = points(outline).map((p) => p[1]);
    // 小写字母的高度大约是字号的一半，基线附近有一点下探
    expect(Math.max(...ys)).toBeGreaterThan(0.45);
    expect(Math.max(...ys)).toBeLessThan(0.6);
    expect(Math.min(...ys)).toBeLessThan(0.01);
  });
});

/** 路径数据里某种指令有几个 */
function countVerbs(data: number[], verb: number): number {
  const ARITY = [2, 2, 6, 4, 0];
  let count = 0;
  for (let i = 0; i < data.length;) {
    const v = data[i++]!;
    if (v === verb) count++;
    i += ARITY[v]!;
  }
  return count;
}

function points(data: number[]): [number, number][] {
  const ARITY = [2, 2, 6, 4, 0];
  const out: [number, number][] = [];
  for (let i = 0; i < data.length;) {
    const v = data[i++]!;
    for (let k = 0; k < ARITY[v]!; k += 2) out.push([data[i + k]!, data[i + k + 1]!]);
    i += ARITY[v]!;
  }
  return out;
}

describe('导出 SVG：箭头和多边形', () => {
  const corner = (x: number, y: number) => ({ x, y, inX: x, inY: y, outX: x, outY: y });

  it('箭头是一条描边的线加一个填充的箭头路径，颜色和描边一样；多边形写成路径', async () => {
    const env = setup();
    env.add(
      createNode('path', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 60],
        size: [200, 0],
        subpaths: [{ closed: false, anchors: [corner(0, 0), corner(200, 0)] }],
        fillRule: 'nonzero',
        fill: null,
        stroke: { color: rgba(0, 0, 1), width: 4, arrowStart: 'circle', arrowEnd: 'arrow' },
      }),
    );
    env.add(
      createNode('polygon', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 120],
        size: [100, 100],
        sides: 6,
        cornerRadius: 8,
        fill: solid(rgba(1, 0.5, 0)),
        stroke: null,
      }),
    );
    const svg = await exportBoard(env);
    const paths = elements(svg, 'path');
    const line = paths.find((p) => p['stroke'] === '#0000ff')!;
    expect(line['stroke-width']).toBe('4');
    expect(line['fill']).toBe('none');
    const heads = paths.filter((p) => p['fill'] === '#0000ff' && !p['stroke']);
    expect(heads).toHaveLength(1);
    // 起点的圆和终点的箭头在同一条路径里：至少两段子路径
    expect(heads[0]!['d']!.match(/M/g)!.length).toBeGreaterThanOrEqual(2);
    const hexagon = paths.find((p) => p['fill'] === '#ff8000')!;
    expect(hexagon['d']).toMatch(/Z/);
  });
});

describe('导出 SVG：画框', () => {
  it('填充、按画框裁剪的内容、描边依次写出；关了裁剪时不写 clipPath', async () => {
    const env = setup();
    const frame = env.add(
      createNode('frame', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 40],
        size: [200, 120],
        fill: solid(rgba(1, 1, 1)),
        stroke: { color: rgba(0, 0, 0), width: 2 },
        cornerRadius: 16,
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
    const svg = await exportBoard(env);
    // 画框的轮廓当裁剪路径（圆角矩形写成 <rect rx>）
    const clip = svg.match(/<clipPath id="([^"]+)"[^>]*>\s*<rect ([^>]*)\/>\s*<\/clipPath>/);
    expect(clip).not.toBeNull();
    expect(clip![2]).toContain('rx="16"');
    const rects = elements(svg, 'rect');
    const fillIndex = rects.findIndex((r) => r['fill'] === '#ffffff' && r['rx'] === '16');
    const innerIndex = rects.findIndex((r) => r['fill'] === '#ff0000');
    const strokeIndex = rects.findIndex((r) => r['stroke'] === '#000000');
    expect(fillIndex).toBeGreaterThanOrEqual(0);
    expect(innerIndex).toBeGreaterThan(fillIndex);
    expect(strokeIndex).toBeGreaterThan(innerIndex);
    expect(rects[strokeIndex]!['fill']).toBe('none');
    expect(svg).toContain(`clip-path="url(#${clip![1]})"`);

    env.store.transact('clip', (tx) => tx.update(frame.id, { clip: false }));
    const open = await exportBoard(env);
    expect(open).not.toContain('<clipPath');
  });
});

describe('导出 SVG：效果', () => {
  it('投影、内阴影、图层模糊写成一个 <filter>：投影在下、对象本身、内阴影在上，最后整体模糊；背景模糊不写', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 40],
        size: [100, 60],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0)),
        stroke: null,
        effects: [
          { type: 'dropShadow', color: rgba(0, 0, 0, 0.5), x: 0, y: 8, blur: 12, spread: 2 },
          { type: 'innerShadow', color: rgba(1, 1, 1, 1), x: 2, y: 2, blur: 4, spread: 0 },
          { type: 'layerBlur', radius: 6 },
          { type: 'backgroundBlur', radius: 20 },
          { type: 'dropShadow', color: rgba(0, 1, 0, 1), x: 50, y: 50, blur: 0, spread: 0, hidden: true },
        ],
      }),
    );
    const svg = await exportBoard(env);
    const filter = elements(svg, 'filter')[0]!;
    expect(filter['filterUnits']).toBe('userSpaceOnUse');
    // 范围包括往下偏移的投影：下边 = 60 + 8 + 2 + 3σ(18) + 图层模糊 3σ(9) + 1
    expect(Number(filter['y']) + Number(filter['height'])).toBeCloseTo(60 + 8 + 2 + 18 + 9 + 1, 5);
    const rect = elements(svg, 'rect').find((r) => r['fill'] === '#ff0000')!;
    expect(rect['filter']).toBe(`url(#${filter['id']})`);
    expect(elements(svg, 'feMorphology')[0]).toMatchObject({ operator: 'dilate', radius: '2' });
    expect(elements(svg, 'feOffset').map((o) => [o['dx'], o['dy']])).toEqual([
      ['0', '8'],
      ['2', '2'],
    ]);
    expect(elements(svg, 'feFlood').map((f) => f['flood-color'])).toEqual(['#000000', '#ffffff']);
    expect(elements(svg, 'feMergeNode').map((n) => n['in'])).toEqual(['e0', 'SourceGraphic', 'e1']);
    // 关掉的投影不写；最后一步是图层模糊
    const blurs = elements(svg, 'feGaussianBlur');
    expect(blurs.at(-1)).toMatchObject({ in: 'merged', stdDeviation: '3' });
    expect(svg).not.toContain('#00ff00');
  });

  it('只在对象外面显示的投影：再用 SourceAlpha 挖一次，合起来用挖过的', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 40, 40],
        size: [100, 60],
        cornerRadius: 0,
        fill: solid(rgba(1, 0, 0, 0.5)),
        stroke: null,
        effects: [{ type: 'dropShadow', color: rgba(0, 0, 0, 1), x: 0, y: 4, blur: 4, spread: 0, knockout: true }],
      }),
    );
    const svg = await exportBoard(env);
    // 填充 50%：对象的透明度先放大两倍再挖
    expect(elements(svg, 'feFuncA').at(-1)).toMatchObject({ type: 'linear', slope: '2' });
    expect(elements(svg, 'feComposite').at(-1)).toMatchObject({ in: 'e0', in2: 'e0m', operator: 'out' });
    expect(elements(svg, 'feMergeNode').map((n) => n['in'])).toEqual(['e0k', 'SourceGraphic']);
  });
});

describe('导出 SVG：斜接限制', () => {
  it('尖角、不是默认的 4 时写 stroke-miterlimit；默认的、圆角的不写', async () => {
    const env = setup();
    const add = (miterLimit: number | undefined, join?: 'round') =>
      env.add(
        createNode('rect', {
          ...env.on(),
          size: [50, 50],
          cornerRadius: 0,
          fill: null,
          stroke: { color: rgba(0, 0, 0), width: 2, ...(miterLimit ? { miterLimit } : {}), ...(join ? { join } : {}) },
        }),
      );
    add(10);
    add(undefined);
    add(10, 'round');
    const rects = elements(await exportBoard(env), 'rect').slice(1);
    expect(rects.map((r) => r['stroke-miterlimit'])).toEqual(['10', undefined, undefined]);
  });
});

describe('导出 SVG：角度渐变', () => {
  it('写成一个图案，里面是 180 块楔形，形状用它填充', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 20, 20],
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
    const svg = await exportBoard(env);
    const [pattern] = elements(svg, 'pattern');
    expect(pattern).toMatchObject({ patternUnits: 'userSpaceOnUse' });
    const rect = elements(svg, 'rect')[1]!;
    expect(rect.fill).toBe(`url(#${pattern!.id})`);
    const wedges = elements(svg, 'path');
    expect(wedges).toHaveLength(180);
    // 第一块（从右边开始）几乎是红的，最后一块几乎是蓝的（每块取它中间那个角度的颜色）
    const channel = (hex: string, i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
    expect(channel(wedges[0]!.fill!, 0)).toBeGreaterThan(250);
    expect(channel(wedges[179]!.fill!, 2)).toBeGreaterThan(250);
    expect(wedges[0]!.d!.startsWith('M50 50L')).toBe(true);
  });
});

describe('导出 SVG：渐变描边和渐变文字', () => {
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

  it('描边写成 stroke="url(#…)"；文字的每段字都用渐变填', async () => {
    const env = setup();
    env.add(
      createNode('rect', {
        ...env.on(),
        transform: [1, 0, 0, 1, 20, 20],
        size: [100, 50],
        cornerRadius: 0,
        fill: null,
        stroke: { color: rgba(0, 1, 0), width: 4, gradient },
      }),
    );
    text(env, 'Gradient 渐变', { fillGradient: gradient });
    const svg = await exportBoard(env);
    const rect = elements(svg, 'rect')[1]!;
    expect(rect.stroke).toMatch(/^url\(#/);
    const ids = elements(svg, 'linearGradient').map((g) => g.id);
    expect(ids).toHaveLength(2);
    expect(rect.stroke).toBe(`url(#${ids[0]})`);
    const spans = elements(svg, 'tspan');
    expect(spans.length).toBeGreaterThan(0);
    expect(spans.every((s) => s.fill === `url(#${ids[1]})`)).toBe(true);
    expect(spans.some((s) => 'fill-opacity' in s)).toBe(false);
  });
});

describe('导出 SVG：上标', () => {
  it('上标的字字号缩小、y 往上挪 0.35 个原字号，其余的字在原来的基线上', async () => {
    const env = setup();
    text(env, 'mc2', { spans: [{ start: 2, end: 3, style: { script: 'super' } }] });
    const svg = await exportBoard(env);
    const spans = elements(svg, 'tspan');
    const two = spans.find((s) => svgSpanText(svg, spans.indexOf(s)) === '2')!;
    const rest = spans.find((s) => svgSpanText(svg, spans.indexOf(s)).startsWith('m'))!;
    expect(Number(two['font-size'])).toBeCloseTo(20 * 0.65, 3);
    expect(Number(rest.y) - Number(two.y)).toBeCloseTo(20 * 0.35, 1);
  });
});

describe('导出 SVG：竖排', () => {
  it('每个字逐个给位置，横过来的西文用 rotate 转 90 度，汉字不转；下划线是竖着的；转成轮廓时是路径', async () => {
    const env = setup();
    let node = text(env, 'AB竖排', { vertical: true, transform: [1, 0, 0, 1, 300, 20] });
    node = { ...node, ...setCharacterStyle(node, 2, 4, { underline: true }) } as TextNode;
    env.store.transact('u', (tx) => tx.update(node.id, { spans: node.spans }));
    const svg = await exportBoard(env);
    expect(texts(svg)).toEqual(['AB竖排']);
    const spans = elements(svg, 'tspan');
    const latin = spans.find((span) => span.rotate)!;
    expect(latin.rotate).toBe('90 90');
    // 西文在同一列里往下排：x 一样、y 往下走
    expect(new Set(latin.x!.split(' ')).size).toBe(1);
    const ys = latin.y!.split(' ').map(Number);
    expect(ys[1]!).toBeGreaterThan(ys[0]!);
    // 汉字的 tspan 没有 rotate，x 在原点左边（列往左排）
    const cjk = spans.filter((span) => !span.rotate);
    expect(cjk.length).toBeGreaterThan(0);
    expect(cjk.every((span) => Number(span.x!.split(' ')[0]) < 300)).toBe(true);
    // 下划线：竖着的细长矩形
    const line = elements(svg, 'rect').find((rect) => Number(rect.height) > Number(rect.width) * 5);
    expect(line).toBeDefined();
    const outline = await exportBoard(env, 'outline');
    expect(outline).not.toContain('<text');
    expect(elements(outline, 'path').length).toBeGreaterThan(0);
  });

  it('竖排的标点（字体换过的竖排字形）画成路径，文字里照样有，写成透明的', async () => {
    const env = setup();
    text(env, '竖排，「文字」', { vertical: true, transform: [1, 0, 0, 1, 300, 20] });
    const svg = await exportBoard(env);
    // 复制出来的字一个不少
    expect(texts(svg)).toEqual(['竖排，「文字」']);
    const hidden = elements(svg, 'tspan').filter((span) => span['fill-opacity'] === '0');
    expect(hidden.length).toBeGreaterThan(0);
    const hiddenText = [...svg.matchAll(/<tspan[^>]*fill-opacity="0"[^>]*>([^<]*)<\/tspan>/g)]
      .map((m) => m[1])
      .join('');
    expect([...hiddenText].sort()).toEqual([...'，「」'].sort());
    // 三个标点各画成路径（可能在同一条路径里，至少有一条）
    expect(elements(svg, 'path').length).toBeGreaterThan(0);
  });
});

describe('导出 SVG：彩色表情', () => {
  it('表情放成图片（同一个表情只放一份），别的字照常写成文字', async () => {
    const env = setup();
    env.fonts.addFamily({ name: 'Noto Emoji', faces: fontsourceFaces('@fontsource/noto-emoji', 'noto-emoji') });
    env.fonts.setFallbacks(['Noto Emoji']);
    const png = checkerPng();
    env.fonts.setColorEmoji({ png: () => png });
    text(env, '笑😀😀好');
    const svg = await exportBoard(env);
    const uses = elements(svg, 'use').filter((use) => use['aria-label'] === '😀');
    expect(uses).toHaveLength(2);
    expect(uses[0]!['xlink:href']).toBe(uses[1]!['xlink:href']);
    const images = elements(svg, 'image').filter((image) => `#${image.id}` === uses[0]!['xlink:href']);
    expect(images).toHaveLength(1);
    expect(images[0]!['xlink:href']).toMatch(/^data:image\/png;base64,/);
    // 文字里表情是透明的字，按先后夹在中间：复制出来是"笑😀😀好"
    expect(texts(svg)).toEqual(['笑😀😀好']);
    const transparent = elements(svg, 'tspan').filter((span) => span['fill-opacity'] === '0');
    expect(transparent).toHaveLength(2);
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
  it('不写进 @font-face，字画成轮廓；别的字照常是文字', async () => {
    const env = setup();
    env.fonts.addFamily({ name: 'Locked', faces: [{ chunk: 'all', weight: 400, load: async () => lockedInter() }] });
    text(env, 'Locked', { style: { ...text(env, 'x').style, fontFamily: { latin: 'Locked', cjk: 'Noto Sans SC' } } });
    const svg = await exportBoard(env);
    expect(svg).not.toContain('font-family:"Locked"');
    expect(svg).toContain('font-family:"Inter"');
    expect(svg).not.toMatch(/>Locked</);
    expect(elements(svg, 'path').length).toBeGreaterThan(0);
  });
});
