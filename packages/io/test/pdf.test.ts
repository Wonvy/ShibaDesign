import { readFileSync } from 'node:fs';
import { unzlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  GLYPH_LIBRARY_MIME,
  decodeGlyphLibrary,
  hasLiveAppearance,
  rotationOf,
  validateDocument,
  type Asset,
  type GradientFill,
  type SceneNode,
  type TextNode,
} from '@shiba/core';
import {
  PdfImportError,
  encodePng,
  fontCategory,
  fontItalic,
  fontWeight,
  importPdf,
  type PdfImportOptions,
  type PdfImportResult,
} from '../src';
import { asEllipse, asRectangle, asRoundedRect, tightBounds, toSubpaths } from '../src/pdf/geometry';
import { CLOSE, CUBIC, LINE, MOVE, QUAD, type PdfTextItem } from '../src/pdf/ir';
import { groupLines, listParagraphs } from '../src/pdf/paragraphs';
import { environment, makePdf, stream, type PageSpec } from './pdf-fixtures';

// ───────────── 工具 ─────────────

interface Converted extends PdfImportResult {
  boards: SceneNode[];
  /** 第 i 个画板里的对象，从下到上 */
  on(board?: number): SceneNode[];
  childrenOf(id: string): SceneNode[];
}

async function convert(
  pages: PageSpec[] | string,
  objects: Record<string, string | Uint8Array> = {},
  options: PdfImportOptions = {},
  catalog = '',
): Promise<Converted> {
  const specs = typeof pages === 'string' ? [{ content: pages, resources: RESOURCES }] : pages;
  const result = await importPdf(environment, makePdf(specs, { ...OBJECTS, ...objects }, catalog), options);
  // 转换结果必须是一份合格的文档，否则编辑器会拒绝加载
  validateDocument(result.document);
  const nodes = Object.values(result.document.nodes);
  const childrenOf = (id: string): SceneNode[] =>
    nodes.filter((n) => n.parent === id).sort((a, b) => (a.index < b.index ? -1 : 1));
  const boards = childrenOf(result.document.rootId);
  return { ...result, boards, childrenOf, on: (board = 0) => childrenOf(boards[board]!.id) };
}

/** 解开我们自己的编码器写出的 PNG，返回每像素的通道值 */
function decodePng(bytes: Uint8Array): { width: number; height: number; channels: number; pixels: Uint8Array } {
  expect([...bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let channels = 0;
  let data = new Uint8Array(0);
  for (let at = 8; at < bytes.length;) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (type === 'IHDR') {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      channels = { 0: 1, 2: 3, 6: 4 }[bytes[at + 17]!] ?? 0;
    } else if (type === 'IDAT') {
      data = unzlibSync(bytes.subarray(at + 8, at + 8 + length));
    }
    at += 12 + length;
  }
  const stride = width * channels;
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = data[y * (stride + 1)]!;
    for (let i = 0; i < stride; i++) {
      const value = data[y * (stride + 1) + 1 + i]!;
      const above = filter === 2 && y > 0 ? pixels[(y - 1) * stride + i]! : 0;
      pixels[y * stride + i] = (value + above) & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

function assetOf(result: Converted, node: SceneNode): Asset {
  if (!('fill' in node) || node.fill?.type !== 'image') throw new Error('not an image fill');
  const id = node.fill.assetId;
  return result.assets.find((a) => a.meta.id === id)!;
}

const position = (node: SceneNode): [number, number] => [node.transform[4], node.transform[5]];
const radiusOf = (node: SceneNode | undefined): number => (node?.type === 'rect' ? node.cornerRadius : NaN);
const subpathsOf = (node: SceneNode | undefined): unknown => (node?.type === 'path' ? node.subpaths : null);

// ───────────── 测试用的资源 ─────────────

/** 圆心 (cx, cy)、半径 r 的圆，四段曲线 */
function circle(cx: number, cy: number, r: number): string {
  const k = r * 0.5523;
  return (
    `${cx} ${cy - r} m ${cx + k} ${cy - r} ${cx + r} ${cy - k} ${cx + r} ${cy} c ` +
    `${cx + r} ${cy + k} ${cx + k} ${cy + r} ${cx} ${cy + r} c ` +
    `${cx - k} ${cy + r} ${cx - r} ${cy + k} ${cx - r} ${cy} c ` +
    `${cx - r} ${cy - k} ${cx - k} ${cy - r} ${cx} ${cy - r} c h`
  );
}

/** 左下角 (x, y)、宽 w 高 h、圆角 r 的圆角矩形 */
function roundedRect(x: number, y: number, w: number, h: number, r: number): string {
  const k = r * (1 - 0.5523);
  const [x1, y1] = [x + w, y + h];
  return (
    `${x + r} ${y} m ${x1 - r} ${y} l ${x1 - k} ${y} ${x1} ${y + k} ${x1} ${y + r} c ` +
    `${x1} ${y1 - r} l ${x1} ${y1 - k} ${x1 - k} ${y1} ${x1 - r} ${y1} c ` +
    `${x + r} ${y1} l ${x + k} ${y1} ${x} ${y1 - k} ${x} ${y1 - r} c ` +
    `${x} ${y + r} l ${x} ${y + k} ${x + k} ${y} ${x + r} ${y} c h`
  );
}

const OBJECTS: Record<string, string | Uint8Array> = {
  helvetica: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  helveticaBold: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
  times: '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>',
  // 2 × 2 的图片：红 绿 / 蓝 黄
  image: stream(
    '/Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8',
    new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]),
  ),
  // 4 × 3 的灰色图片，用来测试裁切时的比例换算
  wide: stream(
    '/Type /XObject /Subtype /Image /Width 4 /Height 3 /ColorSpace /DeviceGray /BitsPerComponent 8',
    new Uint8Array(12).fill(128),
  ),
  // 4 × 4 的蒙版：上面两行不上色，下面两行上色
  mask: stream(
    '/Type /XObject /Subtype /Image /Width 4 /Height 4 /ImageMask true /BitsPerComponent 1',
    new Uint8Array([0xf0, 0xf0, 0x0f, 0x0f]),
  ),
  half: '<< /Type /ExtGState /ca 0.5 /CA 0.5 >>',
  multiply: '<< /Type /ExtGState /ca 0.5 /BM /Multiply >>',
  // 从红到蓝的线性渐变
  shading:
    '<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 200 0] ' +
    '/Function << /FunctionType 2 /Domain [0 1] /C0 [1 0 0] /C1 [0 0 1] /N 1 >> /Extend [true true] >>',
  // 从黄到绿的径向渐变，圆心在原点、半径 30；通过图案的矩阵挪到 (60, 50)
  radial:
    '<< /ShadingType 3 /ColorSpace /DeviceRGB /Coords [0 0 0 0 0 30] ' +
    '/Function << /FunctionType 2 /Domain [0 1] /C0 [1 1 0] /C1 [0 0.5 0] /N 1 >> /Extend [true true] >>',
  glow: '<< /PatternType 2 /Shading {radial} /Matrix [1 0 0 1 60 50] >>',
  // 亮度蒙版：一个白色的圆，圆里面显示、外面隐藏
  soft: '<< /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G {circleMask} >> >>',
  circleMask: stream(
    '/Type /XObject /Subtype /Form /BBox [0 0 200 100] /Group << /S /Transparency /CS /DeviceRGB >>',
    '1 g 100 50 m 100 77.6 77.6 100 50 100 c 22.4 100 0 77.6 0 50 c 0 22.4 22.4 0 50 0 c 77.6 0 100 22.4 100 50 c h f',
  ),
  // 同一个圆，背景色是白的、转换函数把亮度反过来（1 - x）：圆外面背景白、反过来是 0（隐藏），圆里面白、反过来也是 0
  invertSoft:
    '<< /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G {circleMask} /BC [1 1 1] ' +
    '/TR << /FunctionType 2 /Domain [0 1] /C0 [1] /C1 [0] /N 1 >> >> >>',
  // 只有白色背景（不转换）：没画东西的地方也是白的，全部显示
  whiteSoft: '<< /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G {blackDot} /BC [1 1 1] >> >>',
  blackDot: stream(
    '/Type /XObject /Subtype /Form /BBox [0 0 200 100] /Group << /S /Transparency /CS /DeviceRGB >>',
    '0 g 20 20 10 10 re f',
  ),
  // 透明度蒙版：左半边不透明
  alphaSoft: '<< /Type /ExtGState /SMask << /Type /Mask /S /Alpha /G {halfMask} >> >>',
  halfMask: stream(
    '/Type /XObject /Subtype /Form /BBox [0 0 200 100] /Group << /S /Transparency >>',
    '0 0 100 100 re f',
  ),
  // 从白到黑、半径 20 的径向渐变
  whiteBlack:
    '<< /ShadingType 3 /ColorSpace /DeviceRGB /Coords [0 0 0 0 0 20] ' +
    '/Function << /FunctionType 2 /Domain [0 1] /C0 [1 1 1] /C1 [0 0 0] /N 1 >> /Extend [true true] >>',
  // 透明组：两个互相重叠的方块
  pair: stream(
    '/Type /XObject /Subtype /Form /BBox [0 0 40 40] /Matrix [1 0 0 1 100 10] /Group << /S /Transparency >>',
    '0 0 1 rg 0 0 30 30 re f 1 1 0 rg 10 10 30 30 re f',
  ),
  single: stream(
    '/Type /XObject /Subtype /Form /BBox [0 0 40 40] /Group << /S /Transparency >>',
    '0 0 1 rg 0 0 30 30 re f',
  ),
  // Type3 字体：a 是实心方块，b 是小一圈的方块
  type3:
    '<< /Type /Font /Subtype /Type3 /FontBBox [0 0 1000 1000] /FontMatrix [0.001 0 0 0.001 0 0] ' +
    '/CharProcs << /a {glyphA} /b {glyphB} >> /Encoding << /Type /Encoding /Differences [97 /a /b] >> ' +
    '/FirstChar 97 /LastChar 98 /Widths [1000 1000] /Resources << >> >>',
  glyphA: stream('', '1000 0 0 0 800 800 d1 0 0 800 800 re f'),
  glyphB: stream('', '1000 0 0 0 800 800 d1 100 100 600 600 re f'),
  // 没有内嵌字体文件的中文字体：老式中文 PDF 的常见做法
  song: '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [{songCid}] >>',
  songCid:
    '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /DW 1000 ' +
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /FontDescriptor {songDescriptor} >>',
  // 同一个字体的竖排编码
  songV:
    '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-V /DescendantFonts [{songCid}] >>',
  songDescriptor:
    '<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [0 -200 1000 900] ' +
    '/ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 80 >>',
  layer: '<< /Type /OCG /Name (Hidden) >>',
};

const RESOURCES =
  '/Font << /F1 {helvetica} /HB {helveticaBold} /TR {times} /T3 {type3} /Song {song} /SongV {songV} >> ' +
  '/XObject << /Im {image} /Wide {wide} /Mask {mask} /Pair {pair} /Single {single} >> ' +
  '/ExtGState << /Half {half} /Multiply {multiply} /Soft {soft} /Alpha {alphaSoft} /Invert {invertSoft} /White {whiteSoft} >> /Shading << /Sh {shading} /Radial {whiteBlack} >> /Pattern << /Glow {glow} >> ' +
  '/Properties << /Layer {layer} >>';

// ───────────── 页面和画板 ─────────────

describe('PDF 导入：页面', () => {
  it('每页变成一个画板，从左到右排开，也是幻灯片的一页', async () => {
    const result = await convert([
      { content: '0 0 10 10 re f', size: [200, 100] },
      { content: '0 0 10 10 re f', size: [300, 150] },
    ]);
    expect(result.boards.map((b) => [b.type, b.size])).toEqual([
      ['artboard', [200, 100]],
      ['artboard', [300, 150]],
    ]);
    expect(result.boards.map(position)).toEqual([
      [0, 0],
      [280, 0],
    ]);
    const orders = result.boards.map((b) => (b.type === 'artboard' ? b.deck?.order : undefined));
    expect(orders[0]! < orders[1]!).toBe(true);
    expect(result.report).toMatchObject({ pages: 2, totalPages: 2, objects: 2 });
  });

  it('铺满整页的不透明底色矩形变成画板的背景色，不再是一个对象', async () => {
    const result = await convert('0.2 0.4 0.6 rg -1 -1 202 102 re f 1 0 0 rg 10 10 50 30 re f');
    expect(result.boards[0]).toMatchObject({ fill: { type: 'solid', color: { r: 0.2, g: 0.4, b: 0.6, a: 1 } } });
    expect(result.on()).toHaveLength(1);
    // 只盖住一部分、半透明、或者不是第一个画的，都还是普通的矩形
    for (const content of [
      '0 0 1 rg 0 0 200 90 re f',
      '/Half gs 0 0 1 rg 0 0 200 100 re f',
      '1 0 0 rg 10 10 50 30 re f 0 0 1 rg 0 0 200 100 re f',
    ]) {
      const other = await convert(content);
      expect(other.boards[0]).toMatchObject({ fill: { color: { r: 1, g: 1, b: 1 } } });
      expect(other.on().length).toBeGreaterThan(0);
    }
  });

  it('坐标换成以左上角为原点', async () => {
    const result = await convert('1 0 0 rg 10 10 50 30 re f');
    const [rect] = result.on();
    expect(rect).toMatchObject({ type: 'rect', size: [50, 30], stroke: null, cornerRadius: 0 });
    expect(position(rect!)).toEqual([10, 60]);
    expect(rect).toMatchObject({ fill: { type: 'solid', color: { r: 1, g: 0, b: 0, a: 1 } } });
  });

  it('页面旋转 90 度时画板的宽高对调', async () => {
    const result = await convert([{ content: '10 10 50 30 re f', extra: '/Rotate 90' }]);
    expect(result.boards[0]!.size).toEqual([100, 200]);
    const [rect] = result.on();
    expect(rect!.type).toBe('rect');
    expect(rect!.size).toEqual([30, 50]);
    expect(position(rect!)).toEqual([10, 10]);
  });

  it('超过页数上限时只转换前几页，并如实报告', async () => {
    const page = { content: '0 0 10 10 re f' };
    const result = await convert([page, page, page], {}, { maxPages: 2 });
    expect(result.boards).toHaveLength(2);
    expect(result.report).toMatchObject({ pages: 2, totalPages: 3 });
  });

  it('内容太重时提前停下（按轮廓画的点数；用内嵌字体画的字不算）', async () => {
    const text = await convert('BT /F1 18 Tf 20 60 Td (Hello) Tj ET', {}, { maxAnchors: 1 });
    expect(text.report.pages).toBe(1);
    const page = { content: '10 10 m 50 10 l 30 40 l h f', resources: RESOURCES };
    const result = await convert([page, page, page], {}, { maxAnchors: 1 });
    expect(result.report).toMatchObject({ pages: 1, totalPages: 3 });
  });

  it('关着的图层也导进来，变成一个隐藏的编组', async () => {
    const result = await convert(
      '/OC /Layer BDC 10 10 20 20 re f EMC 50 10 20 20 re f',
      {},
      {},
      '/OCProperties << /OCGs [{layer}] /D << /OFF [{layer}] >> >>',
    );
    const [hidden, rect] = result.on();
    expect(hidden).toMatchObject({ type: 'group', name: 'Hidden', visible: false });
    expect(result.childrenOf(hidden!.id).map(position)).toEqual([[10, 70]]);
    expect(rect).toMatchObject({ type: 'rect', visible: true });
    expect(position(rect!)).toEqual([50, 70]);
  });

  it('几个图层的组合条件（OCMD）关着时照旧不导入', async () => {
    const result = await convert(
      [{ content: '/OC /Both BDC 10 10 20 20 re f EMC 50 10 20 20 re f', resources: '/Properties << /Both {both} >>' }],
      { both: '<< /Type /OCMD /OCGs [{layer}] /P /AllOn >>' },
      {},
      '/OCProperties << /OCGs [{layer}] /D << /OFF [{layer}] >> >>',
    );
    expect(result.on().map(position)).toEqual([[50, 70]]);
  });

  it('不是 PDF 的文件会被拒绝', async () => {
    const attempt = importPdf(environment, new TextEncoder().encode('这不是 PDF'));
    await expect(attempt).rejects.toBeInstanceOf(PdfImportError);
    await expect(attempt).rejects.toMatchObject({ reason: 'invalid' });
  });
});

describe('PDF 导入：图层', () => {
  /** 几个图层（Illustrator 的图层在 PDF 里就是这样存的），名字可以是 UTF-16 写的中文 */
  const LAYERS: Record<string, string> = {
    bg: '<< /Type /OCG /Name (Background) >>',
    art: '<< /Type /OCG /Name <FEFF63D2753B> >>',
    sub: '<< /Type /OCG /Name (Details) >>',
    off: '<< /Type /OCG /Name (Draft) >>',
  };
  const LAYER_RESOURCES = '/Properties << /Bg {bg} /Art {art} /Sub {sub} /Off {off} >> /Font << /F1 {helvetica} >>';
  const LAYER_CATALOG = '/OCProperties << /OCGs [{bg} {art} {sub} {off}] /D << /OFF [{off}] >> >>';

  async function layered(content: string) {
    return convert([{ content, resources: LAYER_RESOURCES }], LAYERS, {}, LAYER_CATALOG);
  }

  it('每个图层变成一个编组，名字是图层名，前后顺序不变', async () => {
    const result = await layered(
      '/OC /Bg BDC 1 0 0 rg 10 10 20 20 re f EMC ' +
        '/OC /Art BDC 0 0 1 rg 50 10 20 20 re f 0 1 0 rg 80 10 20 20 re f EMC ' +
        '/OC /Off BDC 120 10 20 20 re f EMC',
    );
    const groups = result.on();
    expect(groups.map((g) => [g.type, g.name, g.visible])).toEqual([
      ['group', 'Background', true],
      ['group', '插画', true],
      ['group', 'Draft', false],
    ]);
    expect(result.childrenOf(groups[0]!.id).map(position)).toEqual([[10, 70]]);
    expect(result.childrenOf(groups[1]!.id).map(position)).toEqual([
      [50, 70],
      [80, 70],
    ]);
    expect(result.childrenOf(groups[2]!.id).map(position)).toEqual([[120, 70]]);
  });

  it('子图层变成编组里的编组', async () => {
    const result = await layered(
      '/OC /Art BDC 10 10 20 20 re f /OC /Sub BDC 50 10 20 20 re f EMC EMC /OC /Bg BDC 90 10 5 5 re f EMC',
    );
    const [art, bg] = result.on();
    expect(art).toMatchObject({ type: 'group', name: '插画' });
    expect(bg).toMatchObject({ type: 'group', name: 'Background' });
    const [rect, sub] = result.childrenOf(art!.id);
    expect(rect!.type).toBe('rect');
    expect(sub).toMatchObject({ type: 'group', name: 'Details' });
    expect(result.childrenOf(sub!.id)).toHaveLength(1);
  });

  it('整页只有一个显示的图层时不套编组', async () => {
    const result = await layered('/OC /Art BDC 10 10 20 20 re f 50 10 20 20 re f EMC');
    expect(result.on().map((n) => n.type)).toEqual(['rect', 'rect']);
    // 套着一层子图层也一样
    const nested = await layered('/OC /Art BDC /OC /Sub BDC 10 10 20 20 re f EMC EMC');
    expect(nested.on().map((n) => n.type)).toEqual(['rect']);
    // 有一个关着的图层时两个都留着
    const two = await layered('/OC /Art BDC 10 10 20 20 re f EMC /OC /Off BDC 50 10 20 20 re f EMC');
    expect(two.on().map((n) => n.name)).toEqual(['插画', 'Draft']);
  });

  it('第一个图层里最先画的铺满整页的矩形还是变成画板的背景色', async () => {
    const result = await layered(
      '/OC /Bg BDC 0.2 0.4 0.6 rg 0 0 200 100 re f 1 0 0 rg 10 10 20 20 re f EMC /OC /Art BDC 50 10 20 20 re f EMC',
    );
    expect(result.boards[0]).toMatchObject({ fill: { type: 'solid', color: { r: 0.2, g: 0.4, b: 0.6, a: 1 } } });
    const [bg, art] = result.on();
    expect(result.childrenOf(bg!.id).map(position)).toEqual([[10, 70]]);
    expect(result.childrenOf(art!.id)).toHaveLength(1);
  });

  it('图层里的几行字照样拼成段落', async () => {
    const result = await layered(
      '/OC /Art BDC BT /F1 12 Tf 20 70 Td (First line) Tj 0 -14 Td (Second line) Tj ET EMC ' +
        '/OC /Bg BDC 10 10 5 5 re f EMC',
    );
    const [art] = result.on();
    const texts = result.childrenOf(art!.id);
    expect(texts).toHaveLength(1);
    expect(texts[0]).toMatchObject({ type: 'text', text: 'First line Second line' });
  });

  it('图层和透明组交叉、没写 EMC（文件写得不规矩）时东西都在', async () => {
    // 图层在半透明的透明组（表单）里开始，没等它结束就到了组外面
    const form = stream(
      '/Type /XObject /Subtype /Form /BBox [0 0 200 100] /Group << /S /Transparency >> ' +
        '/Resources << /Properties << /Art {art} >> >>',
      '/OC /Art BDC 10 10 20 20 re f',
    );
    const crossed = await convert(
      [
        {
          content: '/Half gs /Fx Do 1 gs 50 10 20 20 re f EMC 90 10 20 20 re f',
          resources: `${LAYER_RESOURCES} /XObject << /Fx {form} >> /ExtGState << /Half {half} >>`,
        },
      ],
      { ...LAYERS, form },
      {},
      LAYER_CATALOG,
    );
    const rects = (result: Converted) => Object.values(result.document.nodes).filter((n) => n.type === 'rect');
    expect(rects(crossed)).toHaveLength(3);
    // 没写 EMC 的图层：内容留着，还是包成编组
    const open = await layered('/OC /Art BDC 10 10 20 20 re f /OC /Bg BDC 50 10 20 20 re f');
    expect(rects(open)).toHaveLength(2);
    expect(open.on().map((n) => n.type)).toEqual(['rect', 'group']);
  });
});

// ───────────── 形状 ─────────────

describe('PDF 导入：形状', () => {
  it('旋转过的矩形仍然是矩形，只是带了旋转', async () => {
    // 逆时针转 30 度；页面坐标 y 向下，所以角度是负的
    const result = await convert('q 0.866025 0.5 -0.5 0.866025 100 20 cm 0 0 40 20 re f Q');
    const [rect] = result.on();
    expect(rect!.type).toBe('rect');
    expect(rect!.size[0]).toBeCloseTo(40, 2);
    expect(rect!.size[1]).toBeCloseTo(20, 2);
    expect(rotationOf(rect!.transform)).toBeCloseTo(-Math.PI / 6, 3);
  });

  it('圆认成椭圆，圆角矩形认成带圆角的矩形', async () => {
    const result = await convert(`${circle(50, 50, 20)} f ${roundedRect(100, 20, 60, 40, 5)} f`);
    const [ellipse, rounded] = result.on();
    expect(ellipse).toMatchObject({ type: 'ellipse', size: [40, 40] });
    expect(position(ellipse!)).toEqual([30, 30]);
    expect(rounded).toMatchObject({ type: 'rect', size: [60, 40] });
    expect(position(rounded!)).toEqual([100, 40]);
    expect(radiusOf(rounded)).toBeCloseTo(5, 1);
  });

  it('描边的曲线变成钢笔路径', async () => {
    const result = await convert('0 0 1 RG 3 w 70 20 m 90 60 110 60 130 20 c S');
    const [path] = result.on();
    expect(path).toMatchObject({ type: 'path', fill: null, stroke: { width: 3, color: { r: 0, g: 0, b: 1, a: 1 } } });
    // 曲线最高点在 y = 50，所以盒子是 60 × 30，左上角在页面的 (70, 50)
    expect(path!.size).toEqual([60, 30]);
    expect(position(path!)).toEqual([70, 50]);
    expect(subpathsOf(path)).toMatchObject([
      {
        closed: false,
        anchors: [
          { x: 0, y: 30 },
          { x: 60, y: 30 },
        ],
      },
    ]);
  });

  it('保留透明度、混合模式和奇偶填充规则', async () => {
    const result = await convert('/Multiply gs 0 1 0 rg 20 50 40 40 re 30 60 20 20 re f*');
    const [path] = result.on();
    expect(path).toMatchObject({ type: 'path', fillRule: 'evenodd', blendMode: 'multiply' });
    expect(path).toMatchObject({ fill: { color: { r: 0, g: 1, b: 0, a: 0.5 } } });
    expect(subpathsOf(path)).toHaveLength(2);
  });

  it('线性渐变还原成渐变填充，几何换算到形状自己的坐标里', async () => {
    const result = await convert(`q ${roundedRect(20, 20, 100, 60, 8)} W n /Sh sh Q`);
    const [card] = result.on();
    // 用圆角矩形裁剪后铺渐变：还原成一个填了渐变的圆角矩形，而不是一个被裁剪的大色块
    expect(card).toMatchObject({ type: 'rect', size: [100, 60] });
    expect(radiusOf(card)).toBeCloseTo(8, 1);
    // 渐变从页面上 x = 0 到 200：相对这个 100 宽、从 x = 20 开始的形状，就是 -0.2 到 1.8
    expect(card).toMatchObject({
      fill: {
        type: 'gradient',
        kind: 'linear',
        start: { x: -0.2, y: 1.333333 },
        end: { x: 1.8, y: 1.333333 },
        stops: [
          { offset: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
          { offset: 1, color: { r: 0, g: 0, b: 1, a: 1 } },
        ],
      },
    });
    expect(result.report.issues).toMatchObject({ gradients: 0, clips: 0 });
  });

  it('图案里的径向渐变：矩阵相对页面，圆心和半径换算到形状上', async () => {
    const result = await convert('/Pattern cs /Glow scn 30 20 60 60 re f');
    const [shape] = result.on();
    expect(shape).toMatchObject({
      type: 'rect',
      size: [60, 60],
      fill: { type: 'gradient', kind: 'radial', start: { x: 0.5, y: 0.5 }, end: { x: 1, y: 0.5 } },
    });
    const { stops } = (shape as unknown as { fill: { stops: { color: unknown }[] } }).fill;
    expect(stops[0]!.color).toEqual({ r: 1, g: 1, b: 0, a: 1 });
    expect(result.report.issues.gradients).toBe(0);
  });

  it('压扁的径向渐变还原成椭圆；半透明编组里的渐变，透明度乘进色标', async () => {
    // 径向渐变在宽 2 高 1 的坐标里画：圆变成横着的椭圆
    const result = await convert(
      'q 10 10 80 40 re W n 2 0 0 1 50 30 cm /Radial sh Q /Half gs 120 10 60 40 re W n /Sh sh',
    );
    const [oval, faded] = result.on() as (SceneNode & { fill: GradientFill })[];
    expect(oval!.fill).toMatchObject({ kind: 'radial', start: { x: 0.5, y: 0.5 }, end: { x: 1, y: 0.5 }, aspect: 0.5 });
    expect(faded!.fill.stops.every((stop) => Math.abs(stop.color.a - 0.5) < 1e-6)).toBe(true);
  });

  it('软蒙版还原成按亮度遮的蒙版组，蒙版里画的东西在最上面', async () => {
    // 亮度蒙版里画一个白色的圆：圆里面显示，外面隐藏
    const result = await convert('q /Soft gs 1 0 0 rg 0 0 200 100 re f 0 0 1 rg 20 20 40 40 re f Q');
    const [group] = result.on();
    expect(group).toMatchObject({ type: 'group', mask: 'luminance' });
    const children = result.childrenOf(group!.id);
    expect(children.map((n) => n.type)).toEqual(['rect', 'rect', 'ellipse']);
    expect(children[2]).toMatchObject({ fill: { color: { r: 1, g: 1, b: 1 } } });
    expect(result.report.issues.softMasks).toBe(0);
  });

  it('软蒙版的背景色、转换函数烤进蒙版：反过来的亮度把白圆变黑、白底变黑；只有白底时垫一块白的', async () => {
    const inverted = await convert('q /Invert gs 1 0 0 rg 0 0 200 100 re f Q');
    const [group] = inverted.on();
    expect(group).toMatchObject({ type: 'group', mask: 'luminance' });
    const kids = inverted.childrenOf(group!.id);
    // 蒙版组：内容、蒙版（一个组：垫底的矩形 + 圆），蒙版里背景白反过来是黑（不垫），圆白反过来是黑
    const mask = kids[kids.length - 1]!;
    const maskShapes = mask.type === 'group' ? inverted.childrenOf(mask.id) : [mask];
    const colors = maskShapes.map((n) => (n as { fill?: { color?: { r: number } } }).fill?.color?.r);
    expect(colors.every((r) => r !== undefined && r < 0.01)).toBe(true);
    expect(inverted.report.issues.softMasks).toBe(0);

    const white = await convert('q /White gs 1 0 0 rg 0 0 200 100 re f Q');
    const [whiteGroup] = white.on();
    const whiteKids = white.childrenOf(whiteGroup!.id);
    // 蒙版：垫底的白色铺满蒙版组的范围（200 × 100），上面是黑点。垫底的矩形后面紧跟着按同样范围裁的黑点，
    // 正好认成一个白底的画框（看起来一样）
    const holder = whiteKids[whiteKids.length - 1]!;
    expect(holder).toMatchObject({ size: [200, 100], fill: { color: { r: 1, g: 1, b: 1 } } });
    const [dot] = white.childrenOf(holder.id);
    expect(dot).toMatchObject({ fill: { color: { r: 0, g: 0, b: 0 } } });
  });

  it('透明度蒙版还原成按透明度遮的蒙版组', async () => {
    const result = await convert('q /Alpha gs 0 0 200 100 re f Q');
    expect(result.on()[0]).toMatchObject({ type: 'group', mask: 'alpha' });
  });

  it('铺满整页的渐变变成画板的渐变背景', async () => {
    const result = await convert('/Sh sh 0 0 1 rg 10 10 20 20 re f');
    expect(result.boards[0]).toMatchObject({ fill: { type: 'gradient', kind: 'linear' } });
    expect(result.on()).toHaveLength(1);
  });
});

// ───────────── 裁剪 ─────────────

describe('PDF 导入：裁剪', () => {
  it('被矩形裁剪的矩形直接算出剩下的部分', async () => {
    const result = await convert('q 100 5 40 20 re W n 0.5 g 90 0 80 40 re f Q');
    const [rect] = result.on();
    expect(rect).toMatchObject({ type: 'rect', size: [40, 20] });
    expect(position(rect!)).toEqual([100, 75]);
    expect(result.report.issues.clips).toBe(0);
  });

  it('完全在裁剪范围之外的对象不导入', async () => {
    const result = await convert('q 0 0 10 10 re W n 50 50 20 20 re f Q 150 50 20 20 re f');
    expect(result.on().map(position)).toEqual([[150, 30]]);
  });

  it('别的裁剪还原成蒙版组：裁剪的形状在最上面当蒙版，被裁的对象在下面', async () => {
    const result = await convert('q 10 10 m 60 10 l 35 50 l h W n 0 0 30 100 re f 0 0 1 rg 40 0 30 100 re f Q');
    const [group] = result.on();
    // 同一个裁剪下的两个矩形在同一个组里
    expect(group).toMatchObject({ type: 'group', mask: 'shape' });
    const children = result.childrenOf(group!.id);
    expect(children.map((n) => n.type)).toEqual(['rect', 'rect', 'path']);
    expect(children[0]).toMatchObject({ size: [30, 100] });
    expect(result.report.issues.clips).toBe(0);
  });

  it('几个形状叠出来的裁剪：一个形状套一层蒙版组，套起来就是它们的交集', async () => {
    const result = await convert('q 0 0 m 100 0 l 50 80 l h W n 0 0 m 100 80 l 0 80 l h W n 0 0 100 100 re f Q');
    const [outer] = result.on();
    expect(outer).toMatchObject({ type: 'group', mask: 'shape' });
    const [inner, second] = result.childrenOf(outer!.id);
    expect(inner).toMatchObject({ type: 'group', mask: 'shape' });
    expect(second).toMatchObject({ type: 'path' });
    expect(result.childrenOf(inner!.id).map((n) => n.type)).toEqual(['rect', 'path']);
    expect(result.report.issues.clips).toBe(0);
  });

  it('被矩形裁掉一部分的图片：框是裁剪范围，图片在框里放大并移到原位', async () => {
    // 图片占 80 × 60，从 (90, 10) 开始；裁剪框是 (100, 20) 起的 40 × 40
    const result = await convert('q 100 20 40 40 re W n 80 0 0 60 90 10 cm /Wide Do Q');
    const [frame] = result.on();
    expect(frame).toMatchObject({ type: 'rect', size: [40, 40] });
    expect(position(frame!)).toEqual([100, 40]);
    expect(frame).toMatchObject({ fill: { type: 'image', fit: 'cover', zoom: 1.5, panX: 0.5, panY: 0 } });
    expect(result.report.issues.clips).toBe(0);
  });

  it('被圆裁剪的图片：变成填了图片的椭圆', async () => {
    const result = await convert(`q ${circle(50, 50, 20)} W n 60 0 0 60 20 20 cm /Im Do Q`);
    const [avatar] = result.on();
    expect(avatar).toMatchObject({ type: 'ellipse', size: [40, 40] });
    expect(position(avatar!)).toEqual([30, 30]);
    expect(avatar).toMatchObject({ fill: { type: 'image', fit: 'cover', zoom: 1.5, panX: 0, panY: 0 } });
    expect(result.report.issues.clips).toBe(0);
  });
});

// ───────────── 图片 ─────────────

describe('PDF 导入：图片', () => {
  it('图片变成带图片填充的矩形，像素原样保留', async () => {
    const result = await convert('q 40 0 0 20 150 70 cm /Im Do Q');
    const [rect] = result.on();
    expect(rect).toMatchObject({ type: 'rect', size: [40, 20], fill: { type: 'image', fit: 'stretch' } });
    expect(position(rect!)).toEqual([150, 10]);

    const asset = assetOf(result, rect!);
    expect(asset.meta).toMatchObject({ mime: 'image/png', width: 2, height: 2 });
    const png = decodePng(asset.bytes);
    expect([png.width, png.height, png.channels]).toEqual([2, 2, 3]);
    expect([...png.pixels]).toEqual([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]);
  });

  it('同一张图片用了两次，只存一份', async () => {
    const result = await convert('q 40 0 0 20 10 10 cm /Im Do Q q 40 0 0 20 100 10 cm /Im Do Q');
    expect(result.on()).toHaveLength(2);
    expect(result.assets).toHaveLength(1);
  });

  it('蒙版图片用当前的填充色上色', async () => {
    const result = await convert('1 0 0 rg q 20 0 0 20 150 60 cm /Mask Do Q');
    const [rect] = result.on();
    const png = decodePng(assetOf(result, rect!).bytes);
    expect([png.width, png.height, png.channels]).toEqual([4, 4, 4]);
    // 第一行不上色（全透明），第三行涂成红色
    expect([...png.pixels.subarray(0, 4)]).toEqual([0, 0, 0, 0]);
    expect([...png.pixels.subarray(32, 36)]).toEqual([255, 0, 0, 255]);
  });

  it('太大的图片在导入时缩小', async () => {
    const result = await convert('q 40 0 0 20 150 70 cm /Im Do Q', {}, { maxImageSide: 1 });
    expect(assetOf(result, result.on()[0]!).meta).toMatchObject({ width: 1, height: 1 });
  });
});

// ───────────── 文字 ─────────────

/** 文本节点的保真外观里一共有多少个字形 */
function glyphCount(node: SceneNode | undefined): number {
  if (node?.type !== 'text' || !node.appearance) return 0;
  return node.appearance.runs.reduce((sum, run) => sum + run.glyphs.length / 3, 0);
}

function asText(node: SceneNode | undefined): TextNode {
  if (node?.type !== 'text') throw new Error(`expected a text node, got ${node?.type}`);
  return node;
}

const FONTS = {
  sans: { latin: 'Sans', cjk: 'SansCJK' },
  serif: { latin: 'Serif', cjk: 'SerifCJK' },
  mono: { latin: 'Mono', cjk: 'SansCJK' },
};

describe('PDF 导入：文字', () => {
  it('没有内嵌的字体，宿主说本机有（Mac 上的 Helvetica）：改字时用它；没有的照旧换成替代字体', async () => {
    const asked: string[] = [];
    const findFont = (name: string): string | null => {
      asked.push(name);
      return name === 'Helvetica' ? 'Helvetica' : null;
    };
    const found = await convert('BT /F1 18 Tf 20 60 Td (Hello) Tj ET', {}, { fonts: FONTS, findFont });
    expect(asked).toContain('Helvetica');
    expect(asText(found.on()[0]).style.fontFamily).toEqual({ latin: 'Helvetica', cjk: FONTS.sans.cjk });
    const missing = await convert('BT /F1 18 Tf 20 60 Td (Hello) Tj ET', {}, { fonts: FONTS, findFont: () => null });
    expect(asText(missing.on()[0]).style.fontFamily).toEqual(FONTS.sans);
  });

  it('一行字变成可以编辑的文本，带着原文件的字形', async () => {
    const result = await convert('BT /F1 18 Tf 20 60 Td (Hello) Tj ( PDF) Tj ET', {}, { fonts: FONTS });
    expect(result.on()).toHaveLength(1);
    const text = asText(result.on()[0]);
    expect(text).toMatchObject({ text: 'Hello PDF', sizing: 'auto', align: 'left' });
    expect(text.style).toMatchObject({ fontSize: 18, fontWeight: 400, fontFamily: FONTS.sans });
    // 按原字形显示，没改过
    expect(hasLiveAppearance(text)).toBe(true);
    // 基线在页面的 y = 40：文本框的上边加上"顶边到基线"的距离正好落在基线上
    expect(position(text)[0]).toBe(20);
    expect(text.transform[5] + text.appearance!.baseline).toBeCloseTo(40, 3);

    // 字形库：H e l o P D F 七个字形，l 出现两次只存一份
    const [run] = text.appearance!.runs;
    expect(glyphCount(text)).toBe(8);
    expect(run!.matrix).toEqual([18, 0, 0, -18]);
    // 第一个字形的原点在文本框的左边、第一行的基线上
    expect(run!.glyphs[1]).toBeCloseTo(0, 3);
    expect(run!.glyphs[2]).toBeCloseTo(text.appearance!.baseline, 3);
    const library = result.assets.find((a) => a.meta.id === run!.library)!;
    expect(library.meta.mime).toBe(GLYPH_LIBRARY_MIME);
    // 同一个字形只存一份；每个字形还记着它代表的字和步进宽度，导出 PDF 时靠它们让文字能被搜索
    const decoded = decodeGlyphLibrary(library.bytes)!;
    expect(decoded.glyphs).toHaveLength(7);
    expect(decoded.text).toEqual(['H', 'e', 'l', 'o', 'P', 'D', 'F']);
    expect(decoded.advances![0]).toBeCloseTo(0.722, 3);
  });

  it('几行字拼成一段：行距、对齐方式和宽度都从原文件里来', async () => {
    const result = await convert(
      'BT /F1 10 Tf 14 TL 20 80 Td (First line of a) Tj T* (paragraph that goes) Tj T* (on.) Tj ET',
    );
    expect(result.on()).toHaveLength(1);
    const text = asText(result.on()[0]);
    expect(text).toMatchObject({ text: 'First line of a paragraph that goes on.', sizing: 'fixed', align: 'left' });
    expect(text.style.lineHeight).toBeCloseTo(1.4, 3);
    // 宽度是最长那一行的长度
    expect(text.size[0]).toBeGreaterThan(85);
    expect(text.size[0]).toBeLessThan(100);
    expect(glyphCount(text)).toBe(32);
  });

  it('两端对齐的段落：没顶到右边的行是一段的结尾', async () => {
    // Type3 字体里每个字正好 10 宽，行长可以精确控制
    const result = await convert(
      'BT /T3 10 Tf 14 TL 20 90 Td (aaaa) Tj T* (aaaa) Tj T* (aa) Tj T* (aaaa) Tj T* (aaaa) Tj ET',
    );
    const text = asText(result.on()[0]);
    expect(result.on()).toHaveLength(1);
    expect(text).toMatchObject({ text: 'aaaa aaaa aa\naaaa aaaa', align: 'justify', sizing: 'fixed', size: [40, 70] });
  });

  it('居中的几行保留原来的断行', async () => {
    const result = await convert('BT /T3 10 Tf 14 TL 40 80 Td (aa) Tj -10 -14 Td (aaaa) Tj ET');
    expect(asText(result.on()[0])).toMatchObject({ text: 'aa\naaaa', align: 'center', sizing: 'fixed' });
  });

  it('中文段落：行与行之间不加空格，段首缩进变成全角空格', async () => {
    const result = await convert(
      'BT /Song 10 Tf 14 TL 40 80 Td <4F60597D4F60597D> Tj -20 -14 Td <4F60597D4F60597D4F60> Tj T* <597D> Tj ET',
    );
    expect(result.on()).toHaveLength(1);
    expect(asText(result.on()[0]).text).toBe('\u3000\u3000你好你好你好你好你好');
    expect(result.report.issues.fallbackText).toBe(1);
  });

  it('竖排的一列变成竖排的文本节点：列的中线在起点处，第一个字从起点往下排', async () => {
    const result = await convert('BT /SongV 20 Tf 100 90 Td <66257720> Tj ET');
    const nodes = result.on();
    expect(nodes).toHaveLength(1);
    const text = asText(nodes[0]);
    expect(text).toMatchObject({ text: '春眠', vertical: true, sizing: 'auto' });
    expect(text.style.fontSize).toBe(20);
    // 起点在页面上 (100, 10)（y 向下）：竖排文本节点的原点是文本框的右上角，列宽 1.2 × 20 = 24，中线在原点左边 12
    expect(text.transform).toEqual([1, 0, 0, 1, 112, 10]);
    expect(text.size).toEqual([24, 40]);
  });

  it('字号或颜色不同的行不拼在一起', async () => {
    const result = await convert('BT /F1 18 Tf 20 80 Td (Title) Tj /F1 10 Tf 0 -24 Td (Body) Tj ET');
    expect(result.on().map((n) => asText(n).text)).toEqual(['Title', 'Body']);
  });

  it('用字距调出来的词间距补成空格；隔得很远的两段分开', async () => {
    const result = await convert(
      'BT /F1 10 Tf 20 80 Td [(Hello) -300 (World) -40 (!)] TJ 0 -40 Td [(Name) -3000 (Value)] TJ ET',
    );
    expect(result.on().map((n) => asText(n).text)).toEqual(['Hello World!', 'Name', 'Value']);
  });

  it('上标和正文接成一行', async () => {
    const result = await convert('BT /F1 10 Tf 20 80 Td (E = mc) Tj /F1 6 Tf 4 Ts (2) Tj ET');
    expect(result.on().map((n) => asText(n).text)).toEqual(['E = mc2']);
    expect(asText(result.on()[0]).style.fontSize).toBe(10);
    // 比正文小、抬高了一截：认成上标（字号记正文的，画的时候按上标缩小、抬高）
    expect(asText(result.on()[0]).spans).toEqual([{ start: 6, end: 7, style: { script: 'super' } }]);
  });

  it('降低了一截的小字认成下标；只是小一点、没有抬高降低的照旧记字号', async () => {
    const sub = await convert('BT /F1 10 Tf 20 80 Td (H) Tj /F1 6 Tf -2 Ts (2) Tj /F1 10 Tf 0 Ts (O) Tj ET');
    expect(sub.on().map((n) => asText(n).text)).toEqual(['H2O']);
    expect(asText(sub.on()[0]).spans).toEqual([{ start: 1, end: 2, style: { script: 'sub' } }]);
    const small = await convert('BT /F1 10 Tf 20 80 Td (big) Tj /F1 6 Tf (small) Tj ET');
    expect(asText(small.on()[0]).spans).toEqual([{ start: 3, end: 8, style: { fontSize: 6 } }]);
  });

  // 列表：Helvetica 内置编码里 \267 是项目符号（•），宽 0.35 个字
  it('单独画的项目符号和右边的正文拼成一个列表，符号的字形留在保真外观里', async () => {
    const line = (x: number, y: number, text: string): string => `1 0 0 1 ${x} ${y} Tm (${text}) Tj `;
    const result = await convert(
      'BT /F1 10 Tf ' +
        line(25, 80, '\\267') +
        line(45, 80, 'First item') +
        line(25, 66, '\\267') +
        line(45, 66, 'Second item that') +
        line(45, 52, 'wraps around') +
        line(25, 38, '\\267') +
        line(45, 38, 'Third') +
        'ET',
    );
    expect(result.on()).toHaveLength(1);
    const text = asText(result.on()[0]);
    expect(text.text).toBe('First item\nSecond item that wraps around\nThird');
    // 正文从 45 开始：文本框的左边退到 25（符号的起点），第一级缩进一档 18，再加 2 的左缩进正好落在 45
    expect(position(text)[0]).toBe(25);
    expect(text.paragraphs).toEqual([
      { list: 'bullet', indent: 2 },
      { list: 'bullet', indent: 2 },
      { list: 'bullet', indent: 2 },
    ]);
    expect(text).toMatchObject({ sizing: 'fixed', align: 'left' });
    expect(text.style.lineHeight).toBeCloseTo(1.4, 3);
    expect(text.size[1]).toBeCloseTo(14 * 3 + 14, 3);
    // 三个符号 + 正文的字（空格不算）都在外观里
    expect(glyphCount(text)).toBe(3 + 'FirstitemSeconditemthatwrapsaroundThird'.length);
    expect(hasLiveAppearance(text)).toBe(true);
  });

  it('一行开头的符号和编号也拆出来：多级编号、层级按正文的起点分', async () => {
    // "1." 和正文只隔小半个字，解释时已经接成了一行"1. Alpha"
    const line = (x: number, y: number, text: string): string => `1 0 0 1 ${x} ${y} Tm (${text}) Tj `;
    const result = await convert(
      'BT /F1 10 Tf ' +
        line(20, 80, '1.') +
        line(32, 80, 'Alpha') +
        line(40, 66, 'a.') +
        line(52, 66, 'Sub item') +
        line(20, 52, '2.') +
        line(32, 52, 'Beta') +
        'ET',
    );
    expect(result.on()).toHaveLength(1);
    const text = asText(result.on()[0]);
    expect(text.text).toBe('Alpha\nSub item\nBeta');
    // 第一级正文在 32、第二级在 52：文本框左边在 14，第二级多 2 的左缩进
    expect(position(text)[0]).toBe(14);
    expect(text.paragraphs).toEqual([{ list: 'number' }, { list: 'number', level: 1, indent: 2 }, { list: 'number' }]);
    expect(glyphCount(text)).toBe('1.Alphaa.Subitem2.Beta'.length);
  });

  it('编号的样式和我们生成的不一样时写死成符号；接不上的编号记下起始编号', async () => {
    const line = (x: number, y: number, text: string): string => `1 0 0 1 ${x} ${y} Tm (${text}) Tj `;
    const parens = await convert(
      'BT /F1 10 Tf ' + line(20, 80, '1\\)') + line(45, 80, 'One') + line(20, 66, '2\\)') + line(45, 66, 'Two') + 'ET',
    );
    expect(asText(parens.on()[0]).paragraphs).toEqual([
      { list: 'bullet', bullet: '1)', indent: 7 },
      { list: 'bullet', bullet: '2)', indent: 7 },
    ]);
    const later = await convert(
      'BT /F1 10 Tf ' + line(20, 80, '3.') + line(45, 80, 'Three') + line(20, 66, '4.') + line(45, 66, 'Four') + 'ET',
    );
    expect(asText(later.on()[0]).paragraphs).toEqual([
      { list: 'number', listStart: 3, indent: 7 },
      { list: 'number', indent: 7 },
    ]);
  });

  it('"A. 正文"折行后从符号底下接着排的条款：还原成续行退回到符号位置的列表项', async () => {
    const line = (x: number, y: number, text: string): string => `1 0 0 1 ${x} ${y} Tm (${text}) Tj `;
    const result = await convert(
      'BT /F1 10 Tf ' +
        line(20, 90, 'A.') +
        line(35, 90, 'The supplier shall deliver') +
        line(20, 78, 'the goods on time.') +
        line(20, 60, 'B.') +
        line(35, 60, 'Payment is due') +
        line(20, 48, 'within thirty days.') +
        'ET',
    );
    expect(result.on()).toHaveLength(1);
    const text = asText(result.on()[0]);
    expect(text.text).toBe('The supplier shall deliver the goods on time.\nPayment is due within thirty days.');
    expect(text.paragraphs?.every((p) => p?.list === 'bullet' && p.listWrap === 'marker')).toBe(true);
    expect(text.paragraphs?.map((p) => p?.bullet)).toEqual(['A.', 'B.']);
  });

  it('破折号这类符号要两项对得齐才算列表；项与项之间多出来的距离成为段前距', async () => {
    const line = (x: number, y: number, text: string): string => `1 0 0 1 ${x} ${y} Tm (${text}) Tj `;
    const single = await convert('BT /F1 10 Tf ' + line(20, 80, '-') + line(45, 80, 'Note') + 'ET');
    expect(single.on().map((n) => asText(n).text)).toEqual(['-', 'Note']);
    expect(asText(single.on()[1]).paragraphs).toBeUndefined();

    // 一项之内行距 12，项与项之间 18：段前距 6
    const spaced = await convert(
      'BT /F1 10 Tf ' +
        line(20, 90, '-') +
        line(45, 90, 'First item') +
        line(45, 78, 'continues') +
        line(20, 60, '-') +
        line(45, 60, 'Second') +
        line(20, 42, '-') +
        line(45, 42, 'Third') +
        'ET',
    );
    expect(spaced.on()).toHaveLength(1);
    const text = asText(spaced.on()[0]);
    expect(text.text).toBe('First item continues\nSecond\nThird');
    expect(text.paragraphs).toEqual([
      { list: 'bullet', bullet: '-', indent: 7, spaceBefore: 6 },
      { list: 'bullet', bullet: '-', indent: 7, spaceBefore: 6 },
      { list: 'bullet', bullet: '-', indent: 7, spaceBefore: 6 },
    ]);
    expect(text.style.lineHeight).toBeCloseTo(1.2, 3);
    // 四行、两处段前距
    expect(text.size[1]).toBeCloseTo(12 * 3 + 12 + 6 * 2, 3);
  });

  it('Word 的符号：私有区码位的圆点、第二级的 o 换成普通的项目符号', () => {
    const black = { r: 0, g: 0, b: 0, a: 1 };
    const font = { name: 'Calibri', bold: false, italic: false, serif: false, monospace: false };
    const item = (text: string, x: number, y: number, length: number): PdfTextItem => ({
      kind: 'text',
      text,
      glyphs: [],
      fill: black,
      stroke: null,
      font,
      styles: [{ length: text.length, font, size: 11, fill: black }],
      size: 11,
      x,
      y,
      dirX: 1,
      dirY: 0,
      length,
      vertical: false,
      blendMode: 'normal',
      clip: null,
    });
    const blocks = groupLines(
      [
        item('\uf0b7', 36, 100, 4),
        item('First', 54, 100, 25),
        item('o', 54, 113.4, 6),
        item('Nested', 72, 113.4, 33),
        item('\uf0b7', 36, 126.8, 4),
        item('Second', 54, 126.8, 35),
      ],
      () => 'sans',
    );
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.text).toBe('First\nNested\nSecond');
    expect(blocks[0]!.list!.map((entry) => [entry.marker, entry.level])).toEqual([
      ['•', 0],
      ['◦', 1],
      ['•', 0],
    ]);
    // 都是这一级默认的符号，不用写死
    expect(listParagraphs(blocks[0]!.list!, 0).map((p) => p.bullet)).toEqual([undefined, undefined, undefined]);
  });

  it('网页打印的 PDF 里画出来的项目符号（实心圆、空心圆、实心方块）也认，图形留在保真外观里', async () => {
    // Chrome 的写法：每项先画一个小图形，再画字；PDF 的 y 向上，基线 80、65、50、35，图形的中心在基线上方 3.5
    const text = (x: number, y: number, value: string): string => `BT /F1 10 Tf 1 0 0 1 ${x} ${y} Tm (${value}) Tj ET `;
    const content =
      `0 g ${circle(28, 83.5, 1.6)} f ` +
      text(36, 80, 'First') +
      `0 g ${circle(28, 68.5, 1.6)} f ` +
      text(36, 65, 'Second') +
      `0 G 0.6 w ${circle(46, 53.5, 1.6)} S ` +
      text(54, 50, 'Nested') +
      `0 g 62.4 36.9 3.2 3.2 re f ` +
      text(72, 35, 'Deep');
    const result = await convert(content);
    expect(result.on().map((n) => n.type)).toEqual(['text']);
    const node = asText(result.on()[0]);
    expect(node.text).toBe('First\nSecond\nNested\nDeep');
    // 都是各级默认的符号（• ◦ ▪），不用写死
    expect(node.paragraphs!.map((p) => [p!.list, p!.level ?? 0, p!.bullet])).toEqual([
      ['bullet', 0, undefined],
      ['bullet', 0, undefined],
      ['bullet', 1, undefined],
      ['bullet', 2, undefined],
    ]);
    // 四个图形各是一个字形，同样的实心圆共用一个轮廓
    expect(glyphCount(node)).toBe(4 + 'FirstSecondNestedDeep'.length);
    const run = node.appearance!.runs.find((r) => {
      const library = decodeGlyphLibrary(result.assets.find((a) => a.meta.id === r.library)!.bytes)!;
      return library.text?.includes('•');
    })!;
    const library = decodeGlyphLibrary(result.assets.find((a) => a.meta.id === run.library)!.bytes)!;
    expect(library.text).toEqual(['•', '◦', '▪']);
    // 只有一项、后面没有别的字时不确定是不是列表：照旧是一个圆和一段字
    const lone = await convert(`0 g ${circle(28, 83.5, 1.6)} f ` + text(36, 80, 'Online'));
    expect(lone.on().map((n) => n.type)).toEqual(['ellipse', 'text']);
    expect(asText(lone.on()[1]).text).toBe('Online');
  });

  it('列表后面接着的普通段落另起一个文本', async () => {
    const line = (x: number, y: number, text: string): string => `1 0 0 1 ${x} ${y} Tm (${text}) Tj `;
    const result = await convert(
      'BT /F1 10 Tf ' + line(25, 80, '\\267') + line(45, 80, 'Item') + line(20, 66, 'After the list') + 'ET',
    );
    expect(result.on().map((n) => asText(n).text)).toEqual(['Item', 'After the list']);
    expect(asText(result.on()[0]).paragraphs).toEqual([{ list: 'bullet', indent: 2 }]);
  });

  it('一行里加粗、换色的词变成字符级样式；原样显示时换色的字单独成组，带着自己的颜色', async () => {
    const result = await convert(
      'BT /F1 10 Tf 20 80 Td (Make it ) Tj /HB 10 Tf (bold) Tj /F1 10 Tf ( and ) Tj 1 0 0 rg (red) Tj 0 g ( text) Tj ET',
      {},
      { fonts: FONTS },
    );
    expect(result.on()).toHaveLength(1);
    const text = asText(result.on()[0]);
    expect(text.text).toBe('Make it bold and red text');
    expect(text.style.fontWeight).toBe(400);
    expect(text.fill).toEqual({ type: 'solid', color: { r: 0, g: 0, b: 0, a: 1 } });
    expect(text.spans).toEqual([
      { start: 8, end: 12, style: { fontWeight: 700 } },
      { start: 17, end: 20, style: { color: { r: 1, g: 0, b: 0, a: 1 } } },
    ]);
    const colored = text.appearance!.runs.filter((run) => run.color);
    expect(colored.map((run) => [run.color, run.glyphs.length / 3])).toEqual([[{ r: 1, g: 0, b: 0, a: 1 }, 3]]);
  });

  it('按字体名匹配字体类别和粗细', async () => {
    const result = await convert(
      'BT /TR 12 Tf 20 80 Td (Serif) Tj /HB 12 Tf 0 -30 Td (Bold) Tj ET',
      {},
      { fonts: FONTS },
    );
    const [serif, bold] = result.on().map(asText);
    expect(serif!.style).toMatchObject({ fontFamily: FONTS.serif, fontWeight: 400 });
    expect(bold!.style).toMatchObject({ fontFamily: FONTS.sans, fontWeight: 700 });
  });

  it('Type3 字体的字也变成可以编辑的文本', async () => {
    const result = await convert('BT /T3 10 Tf 20 60 Td (ab) Tj ET');
    const text = asText(result.on()[0]);
    expect(text).toMatchObject({ text: 'ab' });
    expect(hasLiveAppearance(text)).toBe(true);
    const [run] = text.appearance!.runs;
    expect(run!.matrix).toEqual([10, 0, 0, -10]);
    // a 是 0.8 见方的方块，b 是里面 0.6 见方的方块
    const decoded = decodeGlyphLibrary(result.assets.find((a) => a.meta.id === run!.library)!.bytes)!;
    const glyphs = decoded.glyphs;
    expect(glyphs).toHaveLength(2);
    expect(decoded.text).toEqual(['a', 'b']);
    expect(Math.max(...glyphs[0]!.filter((_, i) => i % 3 !== 0))).toBeCloseTo(0.8, 3);
  });

  it('看不见的文字（比如扫描件的识别层）不导入', async () => {
    const result = await convert('BT /F1 18 Tf 3 Tr 20 60 Td (hidden) Tj ET');
    expect(result.on()).toHaveLength(0);
  });

  it('描边的文字还不能编辑，按原样变成轮廓', async () => {
    const result = await convert('BT /F1 18 Tf 2 Tr 0.5 w 1 0 0 RG 0 0 1 rg 20 60 Td (AB) Tj ET');
    expect(result.on()[0]).toMatchObject({
      type: 'path',
      name: 'AB',
      fill: { color: { r: 0, g: 0, b: 1 } },
      stroke: { width: 0.5, color: { r: 1, g: 0, b: 0 } },
    });
  });

  it('没有内嵌字体的文字改用匹配的字体重排，并记进报告', async () => {
    const result = await convert('BT /Song 20 Tf 30 50 Td <4F60597D> Tj ET', {}, { fonts: FONTS });
    const text = asText(result.on()[0]);
    expect(text).toMatchObject({ text: '你好', sizing: 'auto' });
    // 宋体是衬线一类
    expect(text.style).toMatchObject({ fontSize: 20, fontFamily: FONTS.serif });
    expect(text.appearance).toBeUndefined();
    // 基线在页面的 y = 50，文本框的上边在它上方大约一个字号处
    expect(position(text)[0]).toBe(30);
    expect(position(text)[1]).toBeCloseTo(31, 0);
    expect(result.report.issues.fallbackText).toBe(1);
  });
});

describe('字体匹配', () => {
  const font = (name: string, flags: { serif?: boolean; monospace?: boolean; bold?: boolean } = {}) => ({
    name,
    bold: flags.bold ?? false,
    italic: false,
    serif: flags.serif ?? false,
    monospace: flags.monospace ?? false,
  });

  it('按名字认出斜体', () => {
    const italic = [
      'Times-Italic',
      'Helvetica-Oblique',
      'ABCDEF+Arial-ItalicMT',
      'MinionPro-It',
      'MinionPro-BoldIt',
      'CMTI10',
      'CMSL12',
    ];
    const upright = ['Times-Roman', 'Helvetica-Bold', 'ABCDEF+Inter-Regular', 'CMR10', 'Courier', 'Digit'];
    expect(italic.filter((name) => !fontItalic(font(name)))).toEqual([]);
    expect(upright.filter((name) => fontItalic(font(name)))).toEqual([]);
    expect(fontItalic({ ...font('Unknown'), italic: true })).toBe(true);
  });

  it('按名字认出类别', () => {
    const cases: [string, string][] = [
      ['ABCDEF+Times-Roman', 'serif'],
      ['Helvetica-Bold', 'sans'],
      ['Courier', 'mono'],
      ['SimSun', 'serif'],
      ['MicrosoftYaHei', 'sans'],
      ['ABCDEF+PingFangSC-Semibold', 'sans'],
      ['CMR10', 'serif'],
      ['CMTT10', 'mono'],
      ['NotoSerifCJKsc-Regular', 'serif'],
      ['SourceHanSansSC-Medium', 'sans'],
    ];
    for (const [name, category] of cases) expect([name, fontCategory(font(name))]).toEqual([name, category]);
  });

  it('名字看不出来时用字体描述里的标志', () => {
    expect(fontCategory(font('XYZ123', { serif: true }))).toBe('serif');
    expect(fontCategory(font('XYZ123', { monospace: true }))).toBe('mono');
    expect(fontCategory(font('XYZ123'))).toBe('sans');
  });

  it('按名字认出粗细', () => {
    const cases: [string, number][] = [
      ['Helvetica', 400],
      ['Helvetica-Bold', 700],
      ['Inter-SemiBold', 600],
      ['Roboto-Light', 300],
      ['Roboto-ExtraLight', 200],
      ['Montserrat-Black', 900],
      ['HiraginoSans-W6', 600],
      ['SourceHanSansSC-Medium', 500],
      // 家族名里的 Thin 不算，看连字符后面的样式（fontsource 的思源黑体 WOFF2 里就是这个名字）
      ['ABCDEF+NotoSansSCThin-Bold', 700],
      ['TimesNewRomanPS-BoldMT', 700],
      ['Times-Roman', 400],
      ['Arial,BoldItalic', 700],
    ];
    for (const [name, weight] of cases) expect([name, fontWeight(font(name))]).toEqual([name, weight]);
    expect(fontWeight(font('XYZ', { bold: true }))).toBe(700);
  });
});

// ───────────── 透明组 ─────────────

describe('PDF 导入：透明组', () => {
  it('半透明的一组对象变成一个带不透明度的编组', async () => {
    const result = await convert('q /Half gs /Pair Do Q');
    const [group] = result.on();
    expect(group).toMatchObject({ type: 'group', opacity: 0.5 });
    const children = result.childrenOf(group!.id);
    expect(children.map((c) => [c.type, ...position(c)])).toEqual([
      ['rect', 100, 60],
      ['rect', 110, 50],
    ]);
    // 组里的对象自己是不透明的：透明度只在组上算一次，重叠的地方才不会透出下面那个
    expect(children[0]).toMatchObject({ fill: { color: { a: 1 } } });
  });

  it('只有一个对象的组不建组，透明度直接给这个对象', async () => {
    const result = await convert('q /Half gs /Single Do Q');
    const [rect] = result.on();
    expect(result.on()).toHaveLength(1);
    expect(rect).toMatchObject({ type: 'rect', fill: { color: { r: 0, g: 0, b: 1, a: 0.5 } } });
  });
});

// ───────────── 几何 ─────────────

describe('路径几何', () => {
  it('识别矩形：没旋转的、旋转过的，以及不是矩形的', () => {
    const upright = asRectangle([MOVE, 10, 20, LINE, 50, 20, LINE, 50, 40, LINE, 10, 40, CLOSE], true);
    expect(upright).toMatchObject({ axisAligned: true, width: 40, height: 20, transform: [1, 0, 0, 1, 10, 20] });

    // 起点和绕向不同，认出来的结果应该一样
    const reversed = asRectangle([MOVE, 50, 40, LINE, 50, 20, LINE, 10, 20, LINE, 10, 40, LINE, 50, 40], true);
    expect(reversed).toMatchObject({ axisAligned: true, width: 40, height: 20, transform: [1, 0, 0, 1, 10, 20] });

    const tilted = asRectangle([MOVE, 0, 0, LINE, 30, 40, LINE, 22, 46, LINE, -8, 6, CLOSE], true);
    expect(tilted).toMatchObject({ axisAligned: false });
    expect(tilted!.width * tilted!.height).toBeCloseTo(500, 6);

    expect(asRectangle([MOVE, 0, 0, LINE, 40, 0, LINE, 50, 20, LINE, 0, 20, CLOSE], true)).toBeNull();
    // 没闭合的四边形：填充时算矩形，描边时不算（少一条边）
    const open = [MOVE, 0, 0, LINE, 40, 0, LINE, 40, 20, LINE, 0, 20];
    expect(asRectangle(open, false)).not.toBeNull();
    expect(asRectangle(open, true)).toBeNull();
  });

  it('转成锚点：二次曲线升阶，回到起点的闭合点并掉', () => {
    const [quad] = toSubpaths([MOVE, 0, 0, QUAD, 30, 60, 60, 0]);
    expect(quad!.anchors).toHaveLength(2);
    expect(quad!.anchors[0]).toMatchObject({ outX: 20, outY: 40 });
    expect(quad!.anchors[1]).toMatchObject({ inX: 40, inY: 40 });
    // 二次曲线的最高点在控制点高度的一半
    expect(tightBounds([quad!])).toMatchObject({ x0: 0, x1: 60, y0: 0, y1: 30 });

    const [closed] = toSubpaths([MOVE, 0, 0, LINE, 10, 0, CUBIC, 10, 5, 5, 10, 0, 10, LINE, 0, 0, CLOSE]);
    expect(closed).toMatchObject({ closed: true });
    expect(closed!.anchors).toHaveLength(3);
  });

  it('多边形不会被当成椭圆，直角矩形不会被当成圆角矩形', () => {
    const octagon: number[] = [];
    for (let i = 0; i < 8; i++) {
      const angle = (i / 8) * Math.PI * 2;
      octagon.push(i === 0 ? MOVE : LINE, 50 + 20 * Math.cos(angle), 50 + 20 * Math.sin(angle));
    }
    octagon.push(CLOSE);
    expect(asEllipse(toSubpaths(octagon))).toBeNull();
    expect(asRoundedRect(toSubpaths([MOVE, 0, 0, LINE, 40, 0, LINE, 40, 20, LINE, 0, 20, CLOSE]))).toBeNull();
  });
});

describe('PNG 编码', () => {
  it('灰度、RGB、RGBA 都能原样解回来', () => {
    for (const channels of [1, 3, 4] as const) {
      const pixels = new Uint8Array(5 * 3 * channels).map((_, i) => (i * 37) % 256);
      const png = decodePng(encodePng(5, 3, pixels, channels));
      expect([png.width, png.height, png.channels]).toEqual([5, 3, channels]);
      expect([...png.pixels]).toEqual([...pixels]);
    }
  });

  it('尺寸和数据对不上时报错', () => {
    expect(() => encodePng(4, 4, new Uint8Array(8), 4)).toThrow();
  });
});

describe('PDF 导入：有密码保护的', () => {
  // macOS 的 PDFKit 生成的一页 PDF（AES-128 加密，用户密码 secret，见 fixtures/locked.swift）：红色的方块
  const locked = (): Uint8Array => new Uint8Array(readFileSync(new URL('./fixtures/locked.pdf', import.meta.url)));

  it('没给密码时报"要密码"，密码不对时报"密码不对"，密码对时照常打开', async () => {
    await expect(importPdf(environment, locked())).rejects.toMatchObject({ reason: 'password' });
    await expect(importPdf(environment, locked(), { password: 'nope' })).rejects.toMatchObject({
      reason: 'wrongPassword',
    });
    const result = await importPdf(environment, locked(), { password: 'secret' });
    validateDocument(result.document);
    expect(result.report.pages).toBe(1);
    const nodes = Object.values(result.document.nodes);
    const square = nodes.find((n) => n.type === 'rect');
    expect(square).toMatchObject({ size: [60, 40] });
  });
});

describe('PDF 导入：网格渐变', () => {
  /** 自由三角形网格（4 型）：两个三角形拼成 (20, 20)–(180, 80) 的矩形，四个角红、绿、蓝、黄（PDF 坐标，y 向上） */
  function meshShading(): Uint8Array {
    const vertex = (x: number, y: number, rgb: [number, number, number]): number[] => {
      // 坐标 16 位，Decode 把 0–65535 映射到 0–200、0–100
      const qx = Math.round((x / 200) * 65535);
      const qy = Math.round((y / 100) * 65535);
      return [0, qx >> 8, qx & 255, qy >> 8, qy & 255, ...rgb];
    };
    const red: [number, number, number] = [255, 0, 0];
    const green: [number, number, number] = [0, 255, 0];
    const blue: [number, number, number] = [0, 0, 255];
    const yellow: [number, number, number] = [255, 255, 0];
    const data = new Uint8Array([
      ...vertex(20, 20, red),
      ...vertex(180, 20, green),
      ...vertex(20, 80, blue),
      ...vertex(180, 20, green),
      ...vertex(180, 80, yellow),
      ...vertex(20, 80, blue),
    ]);
    return stream(
      '/ShadingType 4 /ColorSpace /DeviceRGB /BitsPerCoordinate 16 /BitsPerComponent 8 /BitsPerFlag 8 ' +
        '/Decode [0 200 0 100 0 1 0 1 0 1]',
      data,
    );
  }

  it('画成一张图片，按裁剪范围放：四个角是四个顶点的颜色，中间是混出来的；不算没还原的渐变', async () => {
    const result = await convert(
      [{ content: 'q 20 20 160 60 re W n /Mesh sh Q', resources: '/Shading << /Mesh {mesh} >>' }],
      { mesh: meshShading() },
    );
    expect(result.report.issues.gradients).toBe(0);
    const [node] = result.on();
    // 页面 100 高，PDF 的 (20, 80) 是左上角 (20, 20)
    // 顶点坐标是 16 位的，换算回来差一点点
    expect(node).toMatchObject({ type: 'rect', fill: { type: 'image', fit: 'stretch' } });
    expect(node!.size[0]).toBeCloseTo(160, 1);
    expect(node!.size[1]).toBeCloseTo(60, 1);
    expect(position(node!)[0]).toBeCloseTo(20, 1);
    expect(position(node!)[1]).toBeCloseTo(20, 1);
    const png = decodePng(assetOf(result, node!).bytes);
    const at = (fx: number, fy: number): number[] => {
      const x = Math.min(png.width - 1, Math.floor(fx * png.width));
      const y = Math.min(png.height - 1, Math.floor(fy * png.height));
      const i = (y * png.width + x) * png.channels;
      return [...png.pixels.subarray(i, i + 3)];
    };
    const close = (a: number[], b: number[]): boolean => a.every((v, i) => Math.abs(v - b[i]!) <= 12);
    // 左上是蓝（PDF 的左上 (20, 80)），右上是黄，左下是红，右下是绿
    expect(close(at(0.01, 0.01), [0, 0, 255])).toBe(true);
    expect(close(at(0.99, 0.01), [255, 255, 0])).toBe(true);
    expect(close(at(0.01, 0.99), [255, 0, 0])).toBe(true);
    expect(close(at(0.99, 0.99), [0, 255, 0])).toBe(true);
  });

  it('用网格渐变当图案填一个圆：图片按圆裁剪', async () => {
    const result = await convert(
      [
        {
          content:
            '/Pattern cs /P scn 100 50 m 100 66.6 86.6 80 70 80 c 53.4 80 40 66.6 40 50 c 40 33.4 53.4 20 70 20 c 86.6 20 100 33.4 100 50 c f',
          resources: '/Pattern << /P {pattern} >>',
        },
      ],
      { mesh: meshShading(), pattern: '<< /Type /Pattern /PatternType 2 /Shading {mesh} >>' },
    );
    expect(result.report.issues.gradients).toBe(0);
    // 圆是用近似的曲线画的，还原成路径；路径填的是这张图片
    const [node] = result.on();
    expect(node).toMatchObject({ type: 'path', size: [60, 60], fill: { type: 'image' } });
  });
});

describe('PDF 导入：平铺图案', () => {
  /** 一格 10 × 10，左下角画一个 4 × 4 的方块 */
  const cell = (paintType: 1 | 2, body: string) =>
    stream(
      `/Type /Pattern /PatternType 1 /PaintType ${paintType} /TilingType 1 /BBox [0 0 10 10] /XStep 10 /YStep 10 /Resources << >>`,
      body,
    );

  it('有色图案：一格里的方块按步长铺满填充的形状，颜色是图案自己的；不算没还原的图案', async () => {
    const result = await convert(
      [{ content: '/Pattern cs /P scn 20 20 60 40 re f', resources: '/Pattern << /P {pattern} >>' }],
      { pattern: cell(1, '1 0 0 rg 0 0 4 4 re f') },
    );
    expect(result.report.issues.patterns).toBe(0);
    const squares = Object.values(result.document.nodes).filter((n) => n.type === 'rect');
    // 60 × 40 的范围里 6 × 4 格
    expect(squares).toHaveLength(24);
    expect(squares.every((n) => n.size[0] === 4 && n.size[1] === 4)).toBe(true);
    expect(squares[0]).toMatchObject({ fill: { type: 'solid', color: { r: 1, g: 0, b: 0 } } });
    // 第一格在 PDF 的 (20, 20)，页面 100 高：方块的左上角在 (20, 76)
    const positions = squares.map((n) => position(n).join(','));
    expect(positions).toContain('20,76');
    expect(positions).toContain('70,46');
  });

  it('无色图案：颜色是 scn 给的；只铺到形状里（形状不是矩形时按形状裁剪）', async () => {
    const result = await convert(
      [
        {
          content: '/CS0 cs 0 0 1 /P scn 20 20 m 80 20 l 50 60 l h f',
          resources: '/Pattern << /P {pattern} >> /ColorSpace << /CS0 [/Pattern /DeviceRGB] >>',
        },
      ],
      { pattern: cell(2, '0 0 4 4 re f') },
    );
    expect(result.report.issues.patterns).toBe(0);
    const squares = Object.values(result.document.nodes).filter((n) => n.type === 'rect');
    expect(squares.length).toBeGreaterThan(4);
    expect(squares[0]).toMatchObject({ fill: { type: 'solid', color: { r: 0, g: 0, b: 1 } } });
    // 三角形不是矩形：方块装在一个按三角形遮的蒙版组里
    const group = Object.values(result.document.nodes).find((n) => n.type === 'group');
    expect(group).toBeDefined();
  });

  it('格子太多时照旧去掉填充，算作没还原的图案', async () => {
    const result = await convert(
      [{ content: '/Pattern cs /P scn 0 0 200 100 re f', resources: '/Pattern << /P {pattern} >>' }],
      {
        pattern: stream(
          '/Type /Pattern /PatternType 1 /PaintType 1 /TilingType 1 /BBox [0 0 1 1] /XStep 1 /YStep 1 /Resources << >>',
          '1 0 0 rg 0 0 0.5 0.5 re f',
        ),
      },
    );
    expect(result.report.issues.patterns).toBe(1);
    expect(Object.values(result.document.nodes).filter((n) => n.type === 'rect')).toHaveLength(0);
  });
});

describe('PDF 导入：画了格子线的表格', () => {
  const grid =
    '0.5 w 20 90 m 180 90 l 20 60 m 180 60 l 20 30 m 180 30 l 20 30 m 20 90 l 100 30 m 100 90 l 180 30 m 180 90 l S ';
  const cells =
    'BT /F1 10 Tf 1 0 0 1 25 70 Tm (Name) Tj 1 0 0 1 105 70 Tm (Value) Tj ' +
    '1 0 0 1 25 40 Tm (Alpha) Tj 1 0 0 1 105 40 Tm (42) Tj ET';

  /** 节点在画板上的位置：一层层加上外面画框的位移（这里的画框都没有转角度、缩放） */
  const placeOf = (result: Converted, node: SceneNode): [number, number] => {
    let x = 0;
    let y = 0;
    for (let n: SceneNode | undefined = node; n && n.type !== 'artboard'; n = result.document.nodes[n.parent!]) {
      x += n.transform[4];
      y += n.transform[5];
    }
    return [x, y];
  };
  /** 表格 → 每一行 → 每一格 → 格子里的东西 */
  const tableOf = (result: Converted, table: SceneNode) =>
    result.childrenOf(table.id).map((row) => ({
      row,
      cells: result.childrenOf(row.id).map((cell) => ({ cell, kids: result.childrenOf(cell.id) })),
    }));

  it('换成自动布局：表格竖排、每行横排、每格一个画框；格子线是格子的描边，字填满格子、位置不变（#189）', async () => {
    const result = await convert(grid + cells);
    const [table] = result.on();
    expect(table).toMatchObject({
      type: 'frame',
      size: [160, 60],
      layout: { direction: 'vertical', gap: 0, sizing: { h: 'fixed', v: 'hug' } },
    });
    expect(position(table!)).toEqual([20, 10]);
    const rows = tableOf(result, table!);
    expect(rows).toHaveLength(2);
    for (const [i, { row, cells: rowCells }] of rows.entries()) {
      expect(row).toMatchObject({
        type: 'frame',
        size: [160, 30],
        layout: { direction: 'horizontal', sizing: { h: 'fixed', v: 'hug' } },
        layoutLimits: { minH: 30 },
      });
      expect(position(row)).toEqual([0, i * 30]);
      expect(rowCells.map(({ cell }) => [position(cell)[0], cell.size[0], cell.size[1]])).toEqual([
        [0, 80, 30],
        [80, 80, 30],
      ]);
      for (const { cell } of rowCells) {
        expect(cell).toMatchObject({
          type: 'frame',
          stroke: { color: { r: 0, g: 0, b: 0, a: 1 }, width: 0.5 },
          fill: null,
          layoutSizing: { h: 'fixed', v: 'fill' },
          layout: { direction: 'vertical', sizing: { h: 'fixed', v: 'hug' } },
        });
      }
    }
    expect(rows.map((r) => r.cells.map((c) => (c.kids[0] as TextNode).text))).toEqual([
      ['Name', 'Value'],
      ['Alpha', '42'],
    ]);
    // 第一格从 20 到 100，字从 25 开始：左右各留 5，宽 70，填满格子；在画板上还是原来的位置
    const name = rows[0]!.cells[0]!.kids[0] as TextNode;
    expect(name).toMatchObject({ sizing: 'fixed', layoutSizing: { h: 'fill', v: 'fixed' } });
    expect(name.size[0]).toBeCloseTo(70, 0);
    expect(placeOf(result, name)[0]).toBeCloseTo(25, 0);
    const cell = rows[0]!.cells[0]!.cell as Extract<SceneNode, { type: 'frame' }>;
    expect(cell.layout!.padding[1]).toBe(cell.layout!.padding[3]);
    expect(cell.layout!.padding[0] + name.size[1] + cell.layout!.padding[2]).toBeCloseTo(30, 1);
    // 保真外观还认得（指纹跟着更新了）；原来的格子线不在了
    expect(hasLiveAppearance(name)).toBe(true);
    expect(Object.values(result.document.nodes).some((n) => n.type === 'path')).toBe(false);
  });

  it('合并单元格（只跨列）：第一行一个格子宽 160，里面的标题宽度是整行；跨行的合并照旧是线和字的编组', async () => {
    const merged =
      '0.5 w 20 90 m 180 90 l 20 60 m 180 60 l 20 30 m 180 30 l 20 30 m 20 90 l 100 30 m 100 60 l 180 30 m 180 90 l S ';
    const result = await convert(
      merged +
        'BT /F1 10 Tf 1 0 0 1 25 70 Tm (Report) Tj ' +
        '1 0 0 1 25 40 Tm (Alpha) Tj 1 0 0 1 105 40 Tm (42) Tj ET',
    );
    const [table] = result.on();
    expect(table?.type).toBe('frame');
    const rows = tableOf(result, table!);
    expect(rows.map((r) => r.cells.map((c) => c.cell.size[0]))).toEqual([[160], [80, 80]]);
    const texts = rows.map((r) => r.cells.flatMap((c) => c.kids as TextNode[]));
    expect(texts.map((row) => row.map((t) => t.text))).toEqual([['Report'], ['Alpha', '42']]);
    // 合并的格子从 20 到 180：左右各留 5，宽 150
    expect(texts[0]![0]!.size[0]).toBeCloseTo(150, 0);
    expect(texts[1]![0]!.size[0]).toBeCloseTo(70, 0);
    // 左边一列上下两格合成一格（中间横线的左半段不在）：排不进一行一行的自动布局，照旧是编组
    const tall =
      '0.5 w 20 90 m 180 90 l 100 60 m 180 60 l 20 30 m 180 30 l 20 30 m 20 90 l 100 30 m 100 90 l 180 30 m 180 90 l S ';
    const spanning = await convert(
      tall + 'BT /F1 10 Tf 1 0 0 1 25 55 Tm (Group) Tj 1 0 0 1 105 70 Tm (A) Tj 1 0 0 1 105 40 Tm (B) Tj ET',
    );
    const [group] = spanning.on();
    expect(group?.type).toBe('group');
    expect(spanning.childrenOf(group!.id).map((n) => n.type)).toEqual(['path', 'group', 'group']);
  });

  it('正好铺在格子上的底色矩形收进格子：表头一行有底色，那两格的填充就是它，不再是单独的矩形', async () => {
    const header = '0.9 0.9 0.95 rg 20 60 160 30 re f 0 g ';
    const result = await convert(header + grid + cells);
    const [table] = result.on();
    expect(table?.type).toBe('frame');
    const rows = tableOf(result, table!);
    const fills = rows.map((r) => r.cells.map((c) => ('fill' in c.cell ? c.cell.fill : null)));
    // 颜色经过解析库是 0–255 的整数（0.9 → 230）
    const shade = { type: 'solid', color: { r: 230 / 255, g: 230 / 255, b: 242 / 255, a: 1 } };
    expect(fills[0]).toEqual([shade, shade]);
    expect(fills[1]).toEqual([null, null]);
    expect(Object.values(result.document.nodes).filter((n) => n.type === 'rect')).toHaveLength(0);
    // 只盖住半格的不收，照旧是一个矩形
    const partial = await convert('0.9 0.9 0.95 rg 20 60 40 30 re f 0 g ' + grid + cells);
    expect(Object.values(partial.document.nodes).filter((n) => n.type === 'rect')).toHaveLength(1);
  });

  it('合并的格子里两段字并排、字压在格子线上、合出来不是矩形时不认，照旧是线和字', async () => {
    // 去掉中间那条竖线的上半段，可是第一行还是并排的两段字：不像合并单元格
    const merged =
      '0.5 w 20 90 m 180 90 l 20 60 m 180 60 l 20 30 m 180 30 l 20 30 m 20 90 l 100 30 m 100 60 l 180 30 m 180 90 l S ';
    const first = await convert(merged + cells);
    expect(first.on().some((n) => n.type === 'group' || n.type === 'frame')).toBe(false);
    const overflow = await convert(grid + 'BT /F1 10 Tf 1 0 0 1 60 70 Tm (Across the line) Tj ET');
    expect(overflow.on().some((n) => n.type === 'group' || n.type === 'frame')).toBe(false);
  });
});

describe('PDF 导入：哪些字体是真的嵌进去的', () => {
  it('带子集前缀的、不是标准字体名的算；没有前缀的标准字体名不算（pdf.js 给的是替代文件）', async () => {
    const { reallyEmbedded } = await import('../src/pdf/fonts');
    expect(reallyEmbedded('ABCDEF+Helvetica')).toBe(true);
    expect(reallyEmbedded('SourceSerif4-Regular')).toBe(true);
    expect(reallyEmbedded('MyCompanySans,Bold')).toBe(true);
    for (const name of [
      'Helvetica',
      'Helvetica-Bold',
      'Times-Roman',
      'Arial,Bold',
      'ArialMT',
      'TimesNewRomanPS-BoldMT',
      'CourierNew',
      'Symbol',
      'ZapfDingbats',
      'Arial-BoldItalicMT',
    ]) {
      expect(reallyEmbedded(name), name).toBe(false);
    }
  });
});

describe('PDF 导入：只靠对齐的表格', () => {
  const row = (y: number, cells: string[]) =>
    cells.map((text, i) => `1 0 0 1 ${20 + i * 60} ${y} Tm (${text}) Tj`).join(' ');

  it('三行、每行三段字、左边对在同样的位置：认成表格，每行一个编组，每格宽到下一列', async () => {
    const content =
      'BT /F1 10 Tf ' +
      [row(90, ['Item', 'Qty', 'Price']), row(75, ['Apple', '3', '1.20']), row(60, ['Pear', '12', '0.80'])].join(' ') +
      ' ET';
    const result = await convert(content);
    const [table] = result.on();
    expect(table?.type).toBe('group');
    const rows = result.childrenOf(table!.id);
    expect(rows).toHaveLength(3);
    const texts = rows.map((r) => result.childrenOf(r.id) as TextNode[]);
    expect(texts.map((r) => r.map((t) => t.text))).toEqual([
      ['Item', 'Qty', 'Price'],
      ['Apple', '3', '1.20'],
      ['Pear', '12', '0.80'],
    ]);
    // 第一列从 20 到下一列开始前半个字号（80 - 5）：宽 55
    expect(Math.abs(texts[1]![0]!.size[0] - 55)).toBeLessThan(2);
  });

  it('两栏的正文（每段差不多占满一栏）、只有两行、对不齐的不认', async () => {
    const long = 'This is a long line of body text';
    const columns = await convert(
      'BT /F1 10 Tf ' +
        [90, 78, 66, 54].map((y) => `1 0 0 1 20 ${y} Tm (${long}) Tj 1 0 0 1 200 ${y} Tm (${long}) Tj`).join(' ') +
        ' ET',
    );
    expect(
      columns.on().some((n) => n.type === 'group'),
      'columns',
    ).toBe(false);
    const two = await convert('BT /F1 10 Tf ' + [row(90, ['A', 'B']), row(75, ['C', 'D'])].join(' ') + ' ET');
    expect(
      two.on().some((n) => n.type === 'group'),
      'two',
    ).toBe(false);
    const ragged = await convert(
      'BT /F1 10 Tf 1 0 0 1 20 90 Tm (A) Tj 1 0 0 1 80 90 Tm (B) Tj 1 0 0 1 20 75 Tm (C) Tj 1 0 0 1 95 75 Tm (D) Tj ' +
        '1 0 0 1 20 60 Tm (E) Tj 1 0 0 1 110 60 Tm (F) Tj ET',
    );
    expect(
      ragged.on().some((n) => n.type === 'group'),
      'ragged',
    ).toBe(false);
  });
});
