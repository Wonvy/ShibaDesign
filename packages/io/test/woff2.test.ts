import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { extractFace, readFontFaces } from '../src/font/info';
import { FontFormatError, isWoff2, parseSfnt } from '../src/font/sfnt';
import { woff2ToSfnt } from '../src/font/woff2';
import { glyphPoints } from './variable-fixture';
import { WOFF2_SAMPLES } from './woff2-samples';

const require = createRequire(import.meta.url);
const file = (name: string): Uint8Array => new Uint8Array(readFileSync(require.resolve(`@fontsource/${name}`)));

/** 不经过我们的代码读 WOFF2 的目录，用 Node 自带的 Brotli 解压，切出每个表（变换过的是变换后的数据） */
function reference(bytes: Uint8Array): Map<string, { data: Uint8Array; transformed: boolean }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTables = view.getUint16(12);
  const compressedSize = view.getUint32(20);
  const known = [
    'cmap',
    'head',
    'hhea',
    'hmtx',
    'maxp',
    'name',
    'OS/2',
    'post',
    'cvt ',
    'fpgm',
    'glyf',
    'loca',
    'prep',
  ];
  let at = 48;
  const base128 = (): number => {
    let v = 0;
    for (;;) {
      const b = bytes[at++]!;
      v = v * 128 + (b & 0x7f);
      if (!(b & 0x80)) return v;
    }
  };
  const entries: { tag: string; length: number; transformed: boolean }[] = [];
  for (let i = 0; i < numTables; i++) {
    const flags = bytes[at++]!;
    let tag = known[flags & 0x3f] ?? `#${flags & 0x3f}`;
    if ((flags & 0x3f) === 63) {
      tag = String.fromCharCode(...bytes.subarray(at, at + 4));
      at += 4;
    }
    const version = flags >> 6;
    const orig = base128();
    const transformed = tag === 'glyf' || tag === 'loca' ? version === 0 : version !== 0;
    entries.push({ tag, length: transformed ? base128() : orig, transformed });
  }
  const data = new Uint8Array(brotliDecompressSync(bytes.subarray(at, at + compressedSize)));
  const out = new Map<string, { data: Uint8Array; transformed: boolean }>();
  let offset = 0;
  for (const e of entries) {
    out.set(e.tag, { data: data.subarray(offset, offset + e.length), transformed: e.transformed });
    offset += e.length;
  }
  return out;
}

/** 一个 WOFF2 文件的目录（原样的字节）、表数、解压出来的表数据 */
function pieces(bytes: Uint8Array): { directory: Uint8Array; count: number; data: Uint8Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint16(12);
  const compressedSize = view.getUint32(20);
  let at = 48;
  const base128 = (): void => {
    while (bytes[at++]! & 0x80);
  };
  for (let i = 0; i < count; i++) {
    const flags = bytes[at++]!;
    const index = flags & 0x3f;
    if (index === 63) at += 4;
    const version = flags >> 6;
    base128();
    // glyf（10）、loca（11）版本 0 是变换过的，多一个变换后的长度；别的表版本不是 0 才多
    if (index === 10 || index === 11 ? version === 0 : version !== 0) base128();
  }
  return {
    directory: bytes.subarray(48, at),
    count,
    data: new Uint8Array(brotliDecompressSync(bytes.subarray(at, at + compressedSize))),
  };
}

/**
 * 拿几个 WOFF2 拼一个 WOFF2 的字体集合（.ttc 压成的那种）：目录接起来，后面是集合头（每个字体用目录里的哪几张表），
 * 表的数据接起来重新压。glyf 照样是变换过的，和真文件一样
 */
function woff2Collection(files: Uint8Array[]): Uint8Array {
  const parts = files.map(pieces);
  const flavor = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset).getUint32(4);
  const header: number[] = [0, 1, 0, 0, parts.length];
  let first = 0;
  parts.forEach((part, i) => {
    header.push(part.count, ...[24, 16, 8, 0].map((shift) => (flavor(files[i]!) >>> shift) & 0xff));
    for (let k = 0; k < part.count; k++) header.push(first + k);
    first += part.count;
  });
  const data = new Uint8Array(parts.reduce((n, p) => n + p.data.length, 0));
  let at = 0;
  for (const part of parts) {
    data.set(part.data, at);
    at += part.data.length;
  }
  const compressed = new Uint8Array(brotliCompressSync(data));
  const directory = parts.flatMap((p) => [...p.directory]);
  const out = new Uint8Array(48 + directory.length + header.length + compressed.length);
  const view = new DataView(out.buffer);
  out.set([0x77, 0x4f, 0x46, 0x32]); // wOF2
  view.setUint32(4, 0x74746366); // ttcf
  view.setUint32(8, out.length);
  view.setUint16(12, first);
  view.setUint32(16, data.length * 2);
  view.setUint32(20, compressed.length);
  view.setUint16(24, 1);
  out.set(directory, 48);
  out.set(header, 48 + directory.length);
  out.set(compressed, 48 + directory.length + header.length);
  return out;
}

describe('WOFF2', () => {
  it.each(WOFF2_SAMPLES)(
    '%s：没变换的表和 Node 的 Brotli 解压一样；glyf、loca、hmtx 还原出来能读、字形数对得上',
    (name) => {
      const woff2 = file(name);
      expect(isWoff2(woff2)).toBe(true);
      const font = parseSfnt(woff2ToSfnt(woff2));
      const ref = reference(woff2);
      expect(ref.get('glyf')?.transformed).toBe(true);
      for (const [tag, { data, transformed }] of ref) {
        if (transformed || tag === 'head' || tag.startsWith('#')) continue;
        const t = font.tables.get(tag)!;
        expect(font.bytes.subarray(t.offset, t.offset + t.length), tag).toEqual(data);
      }
      // 每个字形都读得出来；字形数和 maxp 一样
      for (let g = 0; g < font.numGlyphs; g++) expect(() => glyphPoints(font, g)).not.toThrow();
      const loca = font.tables.get('loca')!;
      expect(loca.length).toBe((font.numGlyphs + 1) * 4);
    },
  );

  it('字体集合（.ttc 压成的 WOFF2）解开成 .ttc：拆出来的每个字体和单独解开的一样', () => {
    const regular = file('inter/files/inter-latin-400-normal.woff2');
    const bold = file('inter/files/inter-latin-700-normal.woff2');
    const ttc = woff2ToSfnt(woff2Collection([regular, bold]));
    expect(String.fromCharCode(...ttc.subarray(0, 4))).toBe('ttcf');
    const faces = readFontFaces(ttc);
    expect(faces.map((f) => [f.family, f.weight])).toEqual([
      ['Inter', 400],
      ['Inter', 700],
    ]);
    [regular, bold].forEach((single, i) => {
      const alone = parseSfnt(woff2ToSfnt(single));
      const face = parseSfnt(extractFace(ttc, i));
      expect(face.numGlyphs).toBe(alone.numGlyphs);
      for (const tag of ['glyf', 'loca', 'hmtx', 'cmap']) {
        const a = alone.tables.get(tag)!;
        const b = face.tables.get(tag)!;
        expect(face.bytes.subarray(b.offset, b.offset + b.length), tag).toEqual(
          alone.bytes.subarray(a.offset, a.offset + a.length),
        );
      }
      for (let g = 0; g < face.numGlyphs; g++) expect(() => glyphPoints(face, g)).not.toThrow();
    });
    // 集合头里的表号超出目录：坏文件
    const bad = woff2Collection([regular]);
    const headerAt = bad.length - (bad.length - 48) + pieces(regular).directory.length;
    bad[headerAt + 5 + 5] = 250;
    expect(() => woff2ToSfnt(bad)).toThrow(FontFormatError);
  });

  it('坏文件抛 FontFormatError：截断的、压缩数据坏了的、不是 WOFF2 的', () => {
    const woff2 = file('inter/files/inter-latin-400-normal.woff2');
    expect(() => woff2ToSfnt(woff2.slice(0, 60))).toThrow(FontFormatError);
    const broken = woff2.slice();
    broken.fill(0xff, 200, 400);
    expect(() => woff2ToSfnt(broken)).toThrow(FontFormatError);
    expect(() => woff2ToSfnt(file('inter/files/inter-latin-400-normal.woff'))).toThrow(FontFormatError);
    expect(isWoff2(file('inter/files/inter-latin-400-normal.woff'))).toBe(false);
  });
});
