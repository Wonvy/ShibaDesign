import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { brotliDecompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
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
