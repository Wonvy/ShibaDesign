import { unzlibSync, zlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { ArtboardNode, GroupNode, RectNode, SceneNode } from '@shiba/core';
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
      .u8(0)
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
