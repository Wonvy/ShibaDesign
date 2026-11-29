import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { addSpaceGlyphs } from '../src/font/blank-glyph';
import { buildCmap, readCmap } from '../src/font/cmap';
import { buildSfnt, parseSfnt, toSfnt } from '../src/font/sfnt';

const require = createRequire(import.meta.url);

/** Inter 的拉丁字母分片（TrueType 轮廓），字符映射表里去掉空格、不换行的空格：像 PDF 里没有空格的字体子集 */
function interWithoutSpace(): Uint8Array {
  const file = require.resolve('@fontsource/inter/files/inter-latin-400-normal.woff');
  const font = parseSfnt(toSfnt(new Uint8Array(readFileSync(file))));
  const cmap = readCmap(font.bytes);
  cmap.delete(0x20);
  cmap.delete(0xa0);
  const view = new DataView(font.bytes.buffer, font.bytes.byteOffset, font.bytes.byteLength);
  const tables = [...font.tables].map(([tag, t]) => ({
    tag,
    data: tag === 'cmap' ? buildCmap(cmap) : font.bytes.slice(t.offset, t.offset + t.length),
  }));
  return buildSfnt(view.getUint32(0), tables);
}

describe('给字体补上空格', () => {
  it('没有空格的 TrueType 字体：末尾加一个空白字形（四分之一个字宽），空格、不换行的空格、全角空格指过去', () => {
    const before = parseSfnt(interWithoutSpace());
    const after = parseSfnt(addSpaceGlyphs(before.bytes));
    expect(after.numGlyphs).toBe(before.numGlyphs + 2);
    const cmap = readCmap(after.bytes);
    expect(cmap.get(0x20)).toBe(before.numGlyphs);
    expect(cmap.get(0xa0)).toBe(before.numGlyphs);
    expect(cmap.get(0x3000)).toBe(before.numGlyphs + 1);
    expect(after.advance(before.numGlyphs)).toBe(Math.round(after.unitsPerEm / 4));
    expect(after.advance(before.numGlyphs + 1)).toBe(after.unitsPerEm);
    // 原来的字形、宽度都不变
    expect(cmap.get(0x41)).toBe(readCmap(before.bytes).get(0x41));
    expect(after.advance(cmap.get(0x41)!)).toBe(before.advance(readCmap(before.bytes).get(0x41)!));
    // 给了宽度就用它
    expect(parseSfnt(addSpaceGlyphs(before.bytes, 300)).advance(before.numGlyphs)).toBe(300);
  });

  it('本来就有空格的原样返回', () => {
    const file = require.resolve('@fontsource/inter/files/inter-latin-400-normal.woff');
    const bytes = toSfnt(new Uint8Array(readFileSync(file)));
    expect(addSpaceGlyphs(bytes)).toBe(bytes);
  });
});
