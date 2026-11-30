import { unzlibSync, zlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { ArtboardNode, GroupNode, PathNode, RectNode, SceneNode, TextNode } from '@shiba/core';
import { PsdImportError, importPsd } from '../src';

/** 写 PSD 用的大端字节流 */
class Writer {
  private parts: number[] = [];
  u8(v: number): this {
    this.parts.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    return this.u8(v >> 8).u8(v);
  }
  i16(v: number): this {
    return this.u16(v & 0xffff);
  }
  u32(v: number): this {
    return this.u16((v >>> 16) & 0xffff).u16(v & 0xffff);
  }
  f64(v: number): this {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, v);
    return this.bytes(b);
  }
  ascii(s: string): this {
    for (const c of s) this.u8(c.charCodeAt(0));
    return this;
  }
  bytes(b: ArrayLike<number>): this {
    for (let i = 0; i < b.length; i++) this.u8(b[i]!);
    return this;
  }
  get length(): number {
    return this.parts.length;
  }
  done(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

/** PackBits：每行按"照抄"一段写（够用） */
function packRow(row: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < row.length; i += 128) {
    const chunk = row.subarray(i, i + 128);
    out.push(chunk.length - 1, ...chunk);
  }
  return Uint8Array.from(out);
}

interface Channel {
  id: number;
  plane: Uint8Array;
}

interface TestLayer {
  name: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
  channels: Channel[];
  compression?: 0 | 1 | 2;
  opacity?: number;
  blend?: string;
  hidden?: boolean;
  section?: number;
  keys?: string[];
  /** 附加信息（键、原始数据） */
  blocks?: [string, Uint8Array][];
  clipping?: boolean;
  unicode?: string;
  mask?: { top: number; left: number; bottom: number; right: number; defaultColor: number; plane: Uint8Array };
}

function channelData(plane: Uint8Array, w: number, h: number, compression: number): Uint8Array {
  const out = new Writer().u16(compression);
  if (compression === 0) out.bytes(plane);
  else if (compression === 2) out.bytes(zlibSync(plane));
  else {
    const rows = Array.from({ length: h }, (_, y) => packRow(plane.subarray(y * w, (y + 1) * w)));
    rows.forEach((row) => out.u16(row.length));
    rows.forEach((row) => out.bytes(row));
  }
  return out.done();
}

function psd(width: number, height: number, layers: TestLayer[], merged: Uint8Array[], depth = 8): Uint8Array {
  const w = new Writer();
  w.ascii('8BPS').u16(1).bytes(new Uint8Array(6)).u16(merged.length).u32(height).u32(width).u16(depth).u16(3);
  w.u32(0); // 颜色模式数据
  w.u32(0); // 图像资源
  // 图层信息
  const records = new Writer();
  const data = new Writer();
  for (const layer of layers) {
    const lw = layer.right - layer.left;
    const lh = layer.bottom - layer.top;
    const channels = layer.channels.map((c) => ({
      id: c.id,
      bytes: channelData(c.plane, lw, lh, layer.compression ?? 0),
    }));
    if (layer.mask) {
      const mw = layer.mask.right - layer.mask.left;
      const mh = layer.mask.bottom - layer.mask.top;
      channels.push({ id: -2, bytes: channelData(layer.mask.plane, mw, mh, 0) });
    }
    records.u32(layer.top).u32(layer.left).u32(layer.bottom).u32(layer.right).u16(channels.length);
    for (const c of channels) records.i16(c.id).u32(c.bytes.length);
    records
      .ascii('8BIM')
      .ascii(layer.blend ?? 'norm')
      .u8(layer.opacity ?? 255)
      .u8(layer.clipping ? 1 : 0)
      .u8(layer.hidden ? 2 : 0)
      .u8(0);
    const extra = new Writer();
    if (layer.mask) {
      const m = layer.mask;
      extra.u32(20).u32(m.top).u32(m.left).u32(m.bottom).u32(m.right).u8(m.defaultColor).u8(0).u16(0);
    } else extra.u32(0);
    extra.u32(0); // 混合范围
    const name = layer.name;
    extra.u8(name.length).ascii(name);
    const padded = (4 - ((name.length + 1) % 4)) % 4;
    for (let i = 0; i < padded; i++) extra.u8(0);
    if (layer.unicode) {
      extra
        .ascii('8BIM')
        .ascii('luni')
        .u32(4 + layer.unicode.length * 2)
        .u32(layer.unicode.length);
      for (const c of layer.unicode) extra.u16(c.charCodeAt(0));
    }
    if (layer.section !== undefined) extra.ascii('8BIM').ascii('lsct').u32(4).u32(layer.section);
    for (const key of layer.keys ?? []) extra.ascii('8BIM').ascii(key).u32(4).u32(0);
    for (const [key, data] of layer.blocks ?? []) extra.ascii('8BIM').ascii(key).u32(data.length).bytes(data);
    records.u32(extra.length).bytes(extra.done());
    for (const c of channels) data.bytes(c.bytes);
  }
  const info = new Writer().i16(layers.length).bytes(records.done()).bytes(data.done());
  const layerSection = new Writer();
  if (layers.length > 0) layerSection.u32(info.length).bytes(info.done()).u32(0);
  w.u32(layerSection.length).bytes(layerSection.done());
  // 合并的图像：不压缩
  w.u16(0);
  for (const plane of merged) w.bytes(plane);
  return w.done();
}

const fill = (n: number, v: number) => new Uint8Array(n).fill(v);

/** 我们自己写的 PNG（"上"滤波）读回 RGBA */
function decodePng(png: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const chunks: Uint8Array[] = [];
  for (let at = 8; at < png.length;) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...png.subarray(at + 4, at + 8));
    if (type === 'IDAT') chunks.push(png.subarray(at + 8, at + 8 + length));
    at += 12 + length;
  }
  const joined = new Uint8Array(chunks.reduce((s, c) => s + c.length, 0));
  let o = 0;
  for (const c of chunks) {
    joined.set(c, o);
    o += c.length;
  }
  const raw = unzlibSync(joined);
  const stride = width * 4;
  const rgba = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    for (let i = 0; i < stride; i++) {
      const v = raw[y * (stride + 1) + 1 + i]!;
      rgba[y * stride + i] = y === 0 ? v : (v + rgba[(y - 1) * stride + i]!) & 0xff;
    }
  }
  return { width, height, rgba };
}

describe('打开 PSD', () => {
  it('图层变成图片（位置、不透明度、混合模式、隐藏、蒙版），图层组变成编组；调整图层跳过，文字图层记一笔', async () => {
    const W = 40;
    const H = 30;
    const bytes = psd(
      W,
      H,
      [
        // 从下往上
        {
          name: 'Background',
          top: 0,
          left: 0,
          bottom: H,
          right: W,
          channels: [0, 1, 2].map((id) => ({ id, plane: fill(W * H, id === 0 ? 255 : 0) })),
        },
        { name: '</Layer group>', top: 0, left: 0, bottom: 0, right: 0, channels: [], section: 3 },
        {
          name: 'Blue',
          unicode: '蓝色',
          top: 5,
          left: 5,
          bottom: 15,
          right: 15,
          compression: 1,
          opacity: 128,
          blend: 'mul ',
          channels: [
            { id: -1, plane: fill(100, 255) },
            { id: 0, plane: fill(100, 0) },
            { id: 1, plane: fill(100, 0) },
            { id: 2, plane: fill(100, 255) },
          ],
          // 蒙版只盖住左半边（5..10），外面是 0
          mask: { top: 5, left: 5, bottom: 15, right: 10, defaultColor: 0, plane: fill(50, 255) },
        },
        {
          name: 'Gray',
          top: 0,
          left: 20,
          bottom: 10,
          right: 30,
          compression: 2,
          hidden: true,
          channels: [0, 1, 2].map((id) => ({ id, plane: fill(100, 128) })),
        },
        { name: 'Group', top: 0, left: 0, bottom: 0, right: 0, channels: [], section: 1, blend: 'pass' },
        { name: 'Levels', top: 0, left: 0, bottom: 0, right: 0, channels: [], keys: ['levl'] },
        {
          name: 'Title',
          top: 20,
          left: 2,
          bottom: 24,
          right: 6,
          keys: ['TySh'],
          channels: [-1, 0, 1, 2].map((id) => ({ id, plane: fill(16, 255) })),
        },
      ],
      [0, 1, 2].map(() => fill(W * H, 0)),
    );
    const { document, assets, report } = await importPsd(bytes);
    const kids = (id: string) =>
      Object.values(document.nodes)
        .filter((n) => n.parent === id)
        .sort((a, b) => (a.index < b.index ? -1 : 1));
    const [board] = kids(document.rootId) as ArtboardNode[];
    expect(board!.size).toEqual([W, H]);
    expect(board!.fill).toBeNull();
    const top = kids(board!.id) as SceneNode[];
    expect(top.map((n) => n.name)).toEqual(['Background', 'Group', 'Title']);
    expect(report).toMatchObject({ layers: 4, width: W, height: H, issues: { adjustments: 1, text: 1 } });
    expect(assets).toHaveLength(4);

    const group = top[1] as GroupNode;
    const [blue, gray] = kids(group.id) as RectNode[];
    expect(blue!.name).toBe('蓝色');
    expect(blue!.transform).toEqual([1, 0, 0, 1, 5, 5]);
    expect(blue!.size).toEqual([10, 10]);
    expect(blue!.opacity).toBeCloseTo(128 / 255, 6);
    expect(blue!.blendMode).toBe('multiply');
    expect(gray!.visible).toBe(false);
    // 蓝色图层的像素：左半边是不透明的蓝，右半边被蒙版去掉了
    const image = (node: RectNode) => {
      const id = (node.fill as { assetId: string }).assetId;
      return decodePng(assets.find((a) => a.meta.id === id)!.bytes);
    };
    const pixels = image(blue!);
    expect([...pixels.rgba.subarray(0, 4)]).toEqual([0, 0, 255, 255]);
    const right = (2 * 10 + 7) * 4;
    expect(pixels.rgba[right + 3]).toBe(0);
    // ZIP 压缩的灰色、不压缩的红色背景
    expect([...image(gray!).rgba.subarray(0, 4)]).toEqual([128, 128, 128, 255]);
    expect([...image(top[0] as RectNode).rgba.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
  });

  it('拼合过的（没有图层）用合并的图像；16 位取高字节', async () => {
    const plane16 = (v: number) => {
      const out = new Uint8Array(8 * 4 * 2);
      for (let i = 0; i < 32; i++) {
        out[i * 2] = v;
        out[i * 2 + 1] = 0x7f;
      }
      return out;
    };
    const { document, assets, report } = await importPsd(psd(8, 4, [], [plane16(10), plane16(20), plane16(30)], 16));
    expect(report.layers).toBe(1);
    const rect = Object.values(document.nodes).find((n) => n.type === 'rect') as RectNode;
    expect(rect.size).toEqual([8, 4]);
    const decoded = decodePng(assets[0]!.bytes);
    expect([...decoded.rgba.subarray(0, 4)]).toEqual([10, 20, 30, 255]);
  });

  it('不是 PSD、位深不支持、太大：说清楚为什么打不开', async () => {
    const reason = async (bytes: Uint8Array) => {
      try {
        await importPsd(bytes);
        return 'ok';
      } catch (error) {
        return error instanceof PsdImportError ? error.reason : String(error);
      }
    };
    expect(await reason(new Uint8Array(40))).toBe('invalid');
    const header = (width: number, height: number, depth: number) =>
      new Writer().ascii('8BPS').u16(1).bytes(new Uint8Array(6)).u16(3).u32(height).u32(width).u16(depth).u16(3).done();
    expect(await reason(header(10, 10, 32))).toBe('unsupported');
    expect(await reason(header(29_000, 29_000, 8))).toBe('tooLarge');
  });
});

// ───────────── #198：文字图层、形状图层、剪贴蒙版、图层样式 ─────────────

/** 描述符里的值：[类型, …] */
type Dv =
  | ['doub', number]
  | ['UntF', string, number]
  | ['TEXT', string]
  | ['enum', string, string]
  | ['long', number]
  | ['bool', boolean]
  | ['Objc', string, Record<string, Dv>]
  | ['VlLs', Dv[]]
  | ['tdta', Uint8Array];

function key(w: Writer, k: string): void {
  if (k.length === 4) w.u32(0).ascii(k);
  else w.u32(k.length).ascii(k);
}

function unicodeString(w: Writer, s: string): void {
  w.u32(s.length + 1);
  for (const c of s) w.u16(c.charCodeAt(0));
  w.u16(0);
}

function writeValue(w: Writer, v: Dv): void {
  w.ascii(v[0]);
  switch (v[0]) {
    case 'doub':
      w.f64(v[1]);
      break;
    case 'UntF':
      w.ascii(v[1]).f64(v[2]);
      break;
    case 'TEXT':
      unicodeString(w, v[1]);
      break;
    case 'enum':
      key(w, v[1]);
      key(w, v[2]);
      break;
    case 'long':
      w.u32(v[1]);
      break;
    case 'bool':
      w.u8(v[1] ? 1 : 0);
      break;
    case 'Objc':
      writeDescriptor(w, v[1], v[2]);
      break;
    case 'VlLs':
      w.u32(v[1].length);
      for (const item of v[1]) writeValue(w, item);
      break;
    case 'tdta':
      w.u32(v[1].length).bytes(v[1]);
      break;
  }
}

function writeDescriptor(w: Writer, cls: string, items: Record<string, Dv>): void {
  unicodeString(w, '');
  key(w, cls);
  w.u32(Object.keys(items).length);
  for (const [k, v] of Object.entries(items)) {
    key(w, k);
    writeValue(w, v);
  }
}

const descriptorBlock = (cls: string, items: Record<string, Dv>, prefix: number[] = []): Uint8Array => {
  const w = new Writer();
  for (const n of prefix) w.u32(n);
  w.u32(16);
  writeDescriptor(w, cls, items);
  return w.done();
};

const rgb = (r: number, g: number, b: number): Dv => [
  'Objc',
  'RGBC',
  { 'Rd  ': ['doub', r], 'Grn ': ['doub', g], 'Bl  ': ['doub', b] },
];

/** EngineData 里的字：FE FF 开头的 UTF-16 大端，括号和反斜杠转义 */
function engineString(s: string): number[] {
  const out = [0x28];
  const raw = [0xfe, 0xff];
  for (const c of s) raw.push(c.charCodeAt(0) >> 8, c.charCodeAt(0) & 0xff);
  for (const b of raw) {
    if (b === 0x28 || b === 0x29 || b === 0x5c) out.push(0x5c);
    out.push(b);
  }
  out.push(0x29);
  return out;
}

function engineData(parts: (string | number[])[]): Uint8Array {
  const out: number[] = [];
  for (const p of parts) {
    if (typeof p === 'string') for (const c of p) out.push(c.charCodeAt(0));
    else out.push(...p);
  }
  return Uint8Array.from(out);
}

/** 文字图层（TySh）：变换、描述符（字、bounds、EngineData） */
function typeTool(
  transform: number[],
  text: string,
  engine: Uint8Array,
  bounds: [number, number, number, number],
): Uint8Array {
  const w = new Writer().u16(1);
  for (const n of transform) w.f64(n);
  w.u16(50).u32(16);
  writeDescriptor(w, 'TxLr', {
    'Txt ': ['TEXT', text],
    bounds: [
      'Objc',
      'bounds',
      {
        Left: ['UntF', '#Pnt', bounds[0]],
        'Top ': ['UntF', '#Pnt', bounds[1]],
        Rght: ['UntF', '#Pnt', bounds[2]],
        Btom: ['UntF', '#Pnt', bounds[3]],
      },
    ],
    EngineData: ['tdta', engine],
  });
  return w.done();
}

/** 矢量蒙版：一条闭合的子路径（文档坐标的点，按画布宽高换成比例） */
function vectorMaskBlock(points: [number, number][], width: number, height: number, flags = 0): Uint8Array {
  const w = new Writer().u32(3).u32(flags);
  const fixed = (v: number) => w.u32(Math.round(v * 16777216) >>> 0);
  w.u16(6).bytes(new Uint8Array(24));
  w.u16(0).u16(points.length).bytes(new Uint8Array(22));
  for (const [x, y] of points) {
    w.u16(1);
    for (let k = 0; k < 3; k++) {
      fixed(y / height);
      fixed(x / width);
    }
  }
  return w.done();
}

describe('打开 PSD：文字、形状、剪贴蒙版、图层样式（#198）', () => {
  const W = 40;
  const H = 30;
  const solid = (l: number, t: number, r: number, b: number, rgbValue: [number, number, number]) =>
    [0, 1, 2].map((id) => ({ id, plane: fill((r - l) * (b - t), rgbValue[id]!) }));
  const empty = { top: 0, left: 0, bottom: 0, right: 0, channels: [] };
  const engine = engineData([
    '<< /EngineDict << /Editor << /Text ',
    engineString('Hi\r'),
    ' >> /ParagraphRun << /RunArray [ << /ParagraphSheet << /Properties << /Justification 2 >> >> >> ] /RunLengthArray [ 3 ] >>',
    ' /StyleRun << /RunArray [ << /StyleSheet << /StyleSheetData << /Font 0 /FontSize 20.0 /FillColor << /Type 1 /Values [ 1.0 1.0 0.0 0.0 ] >> >> >> >>',
    ' << /StyleSheet << /StyleSheetData << /Font 1 /FontSize 20.0 /Tracking 100 >> >> >> ] /RunLengthArray [ 1 2 ] >> >>',
    ' /ResourceDict << /FontSet [ << /Name ',
    engineString('ArialMT'),
    ' >> << /Name ',
    engineString('Arial-BoldMT'),
    ' >> ] /StyleSheetSet [ << /StyleSheetData << /Font 0 /FontSize 12.0 /AutoLeading true /FillColor << /Values [ 1.0 0.0 0.0 0.0 ] >> >> >> ] >> >>',
  ]);
  const shadow = descriptorBlock(
    'null',
    {
      masterFXSwitch: ['bool', true],
      DrSh: [
        'Objc',
        'DrSh',
        {
          enab: ['bool', true],
          'Md  ': ['enum', 'BlnM', 'Mltp'],
          'Clr ': rgb(0, 0, 0),
          Opct: ['UntF', '#Prc', 50],
          uglg: ['bool', false],
          lagl: ['UntF', '#Ang', 90],
          Dstn: ['UntF', '#Pxl', 4],
          Ckmt: ['UntF', '#Pxl', 0],
          blur: ['UntF', '#Pxl', 6],
        },
      ],
      ebbl: ['Objc', 'ebbl', { enab: ['bool', true] }],
    },
    [0],
  );

  async function open() {
    const bytes = psd(
      W,
      H,
      [
        // 从下往上：剪贴组（红色的底、剪贴上去的蓝色），形状图层，文字图层
        { name: 'Base', top: 0, left: 0, bottom: 10, right: 10, channels: solid(0, 0, 10, 10, [255, 0, 0]) },
        {
          name: 'Clip',
          top: 5,
          left: 5,
          bottom: 25,
          right: 25,
          channels: solid(5, 5, 25, 25, [0, 0, 255]),
          clipping: true,
        },
        {
          name: 'Shape',
          ...empty,
          blocks: [
            ['SoCo', descriptorBlock('null', { 'Clr ': rgb(0, 128, 255) })],
            [
              'vmsk',
              vectorMaskBlock(
                [
                  [10, 10],
                  [30, 10],
                  [30, 20],
                  [10, 20],
                ],
                W,
                H,
              ),
            ],
            [
              'vstk',
              descriptorBlock('strokeStyle', {
                strokeEnabled: ['bool', true],
                fillEnabled: ['bool', true],
                strokeStyleLineWidth: ['UntF', '#Pxl', 2],
                strokeStyleContent: ['Objc', 'solidColorLayer', { 'Clr ': rgb(255, 0, 0) }],
                strokeStyleOpacity: ['UntF', '#Prc', 100],
                strokeStyleLineAlignment: ['enum', 'strokeStyleLineAlignment', 'strokeStyleAlignInside'],
              }),
            ],
            ['lfx2', shadow],
          ],
        },
        {
          name: 'Title',
          top: 30,
          left: 70,
          bottom: 60,
          right: 130,
          channels: solid(70, 30, 130, 60, [0, 0, 0]),
          blocks: [['TySh', typeTool([2, 0, 0, 2, 100, 50], 'Hi\r', engine, [-10, -18, 10, 5])]],
        },
      ],
      [fill(W * H, 0), fill(W * H, 0), fill(W * H, 0)],
    );
    return importPsd(bytes, { keepMissingFonts: true });
  }

  it('文字图层变成能改的文字：字号乘上变换的缩放、居中、每段字的颜色和粗细、字距，字体按 PostScript 名拆出家族名', async () => {
    const { document, report } = await open();
    const nodes = Object.values(document.nodes) as SceneNode[];
    const text = nodes.find((n): n is TextNode => n.type === 'text')!;
    expect(text).toMatchObject({ name: 'Title', text: 'Hi', align: 'center', sizing: 'fixed' });
    expect(text.style).toMatchObject({ fontSize: 40, fontWeight: 400, fontFamily: { latin: 'Arial' } });
    expect(text.fill).toMatchObject({ color: { r: 1, g: 0, b: 0, a: 1 } });
    // 第二个字：黑色、粗体（Arial-BoldMT）、字距 100/1000 个字宽
    expect(text.spans).toEqual([
      { start: 1, end: 2, style: { fontWeight: 700, letterSpacing: 4, color: { r: 0, g: 0, b: 0, a: 1 } } },
    ]);
    // 原点（100, 50）是基线；居中的点文字：框的中线守在原点（bounds 左右 -10、10 乘上缩放 2，宽 40），框宽 40 × 1.5 + 40
    expect(text.size[0]).toBe(100);
    expect(text.transform[4] + text.size[0] / 2).toBeCloseTo(100, 5);
    expect(text.transform[5]).toBeLessThan(50);
    expect(report.issues.text).toBe(0);
  });

  it('形状图层变成路径（填充、描边、投影）；剪贴蒙版变成按透明度遮的蒙版组', async () => {
    const { document, report } = await open();
    const nodes = Object.values(document.nodes) as SceneNode[];
    const shape = nodes.find((n): n is PathNode => n.type === 'path' && n.name === 'Shape')!;
    expect([shape.transform[4], shape.transform[5], shape.size[0], shape.size[1]]).toEqual([10, 10, 20, 10]);
    expect(shape.subpaths[0]!.closed).toBe(true);
    expect(shape.fill).toMatchObject({ type: 'solid', color: { r: 0, g: 128 / 255, b: 1 } });
    expect(shape.stroke).toMatchObject({ color: { r: 1, g: 0, b: 0 }, width: 2, align: 'inside' });
    expect(shape.effects).toEqual([
      { type: 'dropShadow', color: { r: 0, g: 0, b: 0, a: 0.5 }, x: 0, y: 4, blur: 6, spread: 0 },
    ]);
    // 斜面浮雕认不了
    expect(report.issues.styles).toBe(1);

    const wrapper = nodes.find((n): n is GroupNode => n.type === 'group' && n.name === 'Base')!;
    const kids = (id: string) => nodes.filter((n) => n.parent === id).sort((a, b) => (a.index < b.index ? -1 : 1));
    const [base, masked] = kids(wrapper.id) as [RectNode, GroupNode];
    expect(base.type).toBe('rect');
    expect(masked.mask).toBe('alpha');
    const [clip, copy] = kids(masked.id) as [RectNode, RectNode];
    expect(clip.name).toBe('Clip');
    // 蒙版是底下图层的拷贝：同一张图、同样的位置
    expect(copy.fill).toEqual(base.fill);
    expect(copy.transform).toEqual(base.transform);
    expect(copy.id).not.toBe(base.id);
    expect(report.issues.clipping).toBe(0);
  });
});

describe('打开 PSD：渐变叠加、反相的矢量蒙版（#198 的补充）', () => {
  const W = 40;
  const H = 30;
  const solid = (l: number, t: number, r: number, b: number, rgbValue: [number, number, number]) =>
    [0, 1, 2].map((id) => ({ id, plane: fill((r - l) * (b - t), rgbValue[id]!) }));
  const empty = { top: 0, left: 0, bottom: 0, right: 0, channels: [] };
  const square: [number, number][] = [
    [10, 10],
    [20, 10],
    [20, 20],
    [10, 20],
  ];
  /** 黑到白的线性渐变叠加，从左到右，透明度 50%、缩放 50% */
  const gradientFx: Dv = [
    'Objc',
    'GrFl',
    {
      enab: ['bool', true],
      'Md  ': ['enum', 'BlnM', 'Nrml'],
      Opct: ['UntF', '#Prc', 50],
      Grad: [
        'Objc',
        'Grdn',
        {
          'Nm  ': ['TEXT', 'BW'],
          GrdF: ['enum', 'GrdF', 'CstS'],
          Intr: ['doub', 4096],
          Clrs: [
            'VlLs',
            [
              ['Objc', 'Clrt', { 'Clr ': rgb(0, 0, 0), Lctn: ['long', 0], Mdpn: ['long', 50] }],
              ['Objc', 'Clrt', { 'Clr ': rgb(255, 255, 255), Lctn: ['long', 4096], Mdpn: ['long', 50] }],
            ],
          ],
          Trns: [
            'VlLs',
            [
              ['Objc', 'TrnS', { Opct: ['UntF', '#Prc', 100], Lctn: ['long', 0], Mdpn: ['long', 50] }],
              ['Objc', 'TrnS', { Opct: ['UntF', '#Prc', 100], Lctn: ['long', 4096], Mdpn: ['long', 50] }],
            ],
          ],
        },
      ],
      Angl: ['UntF', '#Ang', 0],
      Type: ['enum', 'GrdT', 'Lnr '],
      'Scl ': ['UntF', '#Prc', 50],
    },
  ];
  const styleBlock = (items: Record<string, Dv>) =>
    descriptorBlock('null', { masterFXSwitch: ['bool', true], ...items }, [0]);
  const shapeLayer = (name: string, style: Record<string, Dv>, flags = 0) => ({
    name,
    ...empty,
    blocks: [
      ['SoCo', descriptorBlock('null', { 'Clr ': rgb(0, 128, 255) })],
      ['vmsk', vectorMaskBlock(square, W, H, flags)],
      ['lfx2', styleBlock(style)],
    ] as [string, Uint8Array][],
  });

  async function open() {
    const engine = engineData([
      '<< /EngineDict << /Editor << /Text ',
      engineString('Hi\r'),
      ' >> /StyleRun << /RunArray [ << /StyleSheet << /StyleSheetData << /Font 0 /FontSize 20.0 >> >> >> ] /RunLengthArray [ 3 ] >> >>',
      ' /ResourceDict << /FontSet [ << /Name ',
      engineString('ArialMT'),
      ' >> ] >> >>',
    ]);
    const bytes = psd(
      W,
      H,
      [
        shapeLayer('Gradient', { GrFl: gradientFx }),
        // 颜色叠加在渐变叠加上面：两个都有时是颜色
        shapeLayer('Both', {
          GrFl: gradientFx,
          SoFi: ['Objc', 'SoFi', { enab: ['bool', true], 'Clr ': rgb(255, 0, 0) }],
        }),
        // 反相的矢量蒙版（标志 1）：形状图层、像素图层
        { ...shapeLayer('Inverted', {}, 1), blocks: shapeLayer('Inverted', {}, 1).blocks.slice(0, 2) },
        {
          name: 'Photo',
          top: 0,
          left: 0,
          bottom: H,
          right: W,
          channels: solid(0, 0, W, H, [0, 200, 0]),
          blocks: [['vmsk', vectorMaskBlock(square, W, H, 1)]],
        },
        {
          name: 'Title',
          top: 0,
          left: 0,
          bottom: 20,
          right: 30,
          channels: solid(0, 0, 30, 20, [0, 0, 0]),
          blocks: [
            ['TySh', typeTool([1, 0, 0, 1, 5, 15], 'Hi\r', engine, [0, -15, 20, 5])],
            ['lfx2', styleBlock({ GrFl: gradientFx })],
          ],
        },
      ],
      [fill(W * H, 0), fill(W * H, 0), fill(W * H, 0)],
    );
    return importPsd(bytes, { keepMissingFonts: true });
  }

  it('渐变叠加：形状换成渐变填充（透明度乘进色标、缩放按中心缩短），文字变成渐变文字；和颜色叠加一起时颜色赢', async () => {
    const { document, report } = await open();
    const nodes = Object.values(document.nodes) as SceneNode[];
    const gradient = nodes.find((n): n is PathNode => n.type === 'path' && n.name === 'Gradient')!;
    expect(gradient.fill).toMatchObject({ type: 'gradient', kind: 'linear' });
    const g = gradient.fill as Extract<PathNode['fill'], { type: 'gradient' }>;
    expect(g.stops.map((stop) => [stop.offset, stop.color.r, stop.color.a])).toEqual([
      [0, 0, 0.5],
      [1, 1, 0.5],
    ]);
    // 从左到右、缩放 50%：从 0.25 到 0.75
    expect(g.start.x).toBeCloseTo(0.25, 5);
    expect(g.end.x).toBeCloseTo(0.75, 5);
    expect(g.start.y).toBeCloseTo(0.5, 5);
    const both = nodes.find((n): n is PathNode => n.type === 'path' && n.name === 'Both')!;
    expect(both.fill).toMatchObject({ type: 'solid', color: { r: 1, g: 0, b: 0 } });
    const text = nodes.find((n): n is TextNode => n.type === 'text')!;
    expect(text.fillGradient).toMatchObject({ type: 'gradient', kind: 'linear' });
    // 渐变叠加认得了，不再记一笔
    expect(report.issues.styles).toBe(0);
  });

  it('反相的矢量蒙版：整张画布减去路径（奇偶规则），形状图层和像素图层都是', async () => {
    const { document } = await open();
    const nodes = Object.values(document.nodes) as SceneNode[];
    const inverted = nodes.find((n): n is PathNode => n.type === 'path' && n.name === 'Inverted')!;
    expect(inverted.fillRule).toBe('evenodd');
    expect(inverted.subpaths).toHaveLength(2);
    expect([inverted.transform[4], inverted.transform[5], inverted.size[0], inverted.size[1]]).toEqual([0, 0, W, H]);
    const photo = nodes.find((n): n is GroupNode => n.type === 'group' && n.name === 'Photo')!;
    expect(photo.mask).toBe('shape');
    const shape = nodes.find((n): n is PathNode => n.type === 'path' && n.parent === photo.id)!;
    expect(shape.fillRule).toBe('evenodd');
    expect(shape.subpaths).toHaveLength(2);
    expect(shape.subpaths[1]!.anchors.map((a) => [a.x, a.y])).toEqual([
      [10, 10],
      [20, 10],
      [20, 20],
      [10, 20],
    ]);
  });
});
