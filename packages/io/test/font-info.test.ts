import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { extractFace, findFaceIndex, outlineFormat, parseFontStyle, readFontFaces } from '../src/font/info';
import { FontFormatError, buildSfnt, parseSfnt, toSfnt } from '../src/font/sfnt';

const require = createRequire(import.meta.url);

function fontsource(file: string): Uint8Array {
  return new Uint8Array(readFileSync(require.resolve(`@fontsource/${file}`)));
}

/**
 * 把几个字体文件拼成一个字体集合（.ttc）：每个字体的表照抄，表目录里的位置改成在集合里的位置。
 * 系统字体大多是这种文件，测试不能依赖本机装了什么，所以自己拼一个
 */
function collection(fonts: Uint8Array[]): Uint8Array {
  const sfnts = fonts.map((f) => toSfnt(f));
  const header = 12 + sfnts.length * 4;
  const directories = sfnts.map((s) => 12 + new DataView(s.buffer, s.byteOffset).getUint16(4) * 16);
  let total = header + directories.reduce((a, b) => a + b, 0);
  const tableStart: number[] = [];
  for (const s of sfnts) {
    tableStart.push(total);
    total += s.length;
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x74746366);
  view.setUint32(4, 0x00010000);
  view.setUint32(8, sfnts.length);
  let at = header;
  sfnts.forEach((s, i) => {
    view.setUint32(12 + i * 4, at);
    const src = new DataView(s.buffer, s.byteOffset, s.byteLength);
    const count = src.getUint16(4);
    out.set(s.subarray(0, 12 + count * 16), at);
    for (let t = 0; t < count; t++) {
      const record = at + 12 + t * 16;
      view.setUint32(record + 8, src.getUint32(12 + t * 16 + 8) + tableStart[i]!);
    }
    out.set(s, tableStart[i]!);
    at += directories[i]!;
  });
  return out;
}

describe('字体文件的名字和样式', () => {
  it('单个字体文件：家族名、样式、PostScript 名、字重、正斜体', () => {
    const [face] = readFontFaces(fontsource('inter/files/inter-latin-700-italic.woff'));
    expect(face).toMatchObject({ index: 0, family: 'Inter', weight: 700, italic: true, variable: false });
    expect(face!.style).toMatch(/Bold Italic/);
    expect(face!.postscriptName).toMatch(/^Inter/);
  });

  it('中文字体：家族名用英文写法', () => {
    const [face] = readFontFaces(fontsource('noto-sans-sc/files/noto-sans-sc-119-400-normal.woff'));
    expect(face!.family).toBe('Noto Sans SC');
    expect(face!.weight).toBe(400);
  });

  it('字体集合：每个字体分别认出来，按 PostScript 名找到第几个，拆出来的是一个能用的普通字体文件', () => {
    const regular = fontsource('inter/files/inter-latin-400-normal.woff');
    const bold = fontsource('inter/files/inter-latin-700-normal.woff');
    const ttc = collection([regular, bold]);
    const faces = readFontFaces(ttc);
    expect(faces.map((f) => [f.index, f.family, f.weight])).toEqual([
      [0, 'Inter', 400],
      [1, 'Inter', 700],
    ]);
    const index = findFaceIndex(ttc, faces[1]!.postscriptName);
    expect(index).toBe(1);
    const single = parseSfnt(extractFace(ttc, 1));
    const original = parseSfnt(toSfnt(bold));
    expect(single.weight).toBe(700);
    expect(single.numGlyphs).toBe(original.numGlyphs);
    expect(single.advance(10)).toBe(original.advance(10));
    expect(findFaceIndex(ttc, 'NoSuchFont-Regular')).toBe(-1);
    // 不是集合的文件：总是第 0 个，原样返回
    expect(findFaceIndex(regular, 'whatever')).toBe(0);
    expect(() => extractFace(ttc, 5)).toThrow(FontFormatError);
  });

  it('轮廓格式：TrueType、CFF；没有 glyf 也没有 CFF 的（macOS 26 的苹方用 hvgl）是 null', () => {
    const inter = toSfnt(fontsource('inter/files/inter-latin-400-normal.woff'));
    expect(outlineFormat(inter)).toBe('truetype');
    const font = parseSfnt(inter);
    const tables = [...font.tables]
      .filter(([tag]) => tag !== 'glyf' && tag !== 'loca')
      .map(([tag, t]) => ({ tag, data: inter.slice(t.offset, t.offset + t.length) }));
    expect(outlineFormat(buildSfnt(0x00010000, tables))).toBeNull();
    expect(outlineFormat(buildSfnt(0x4f54544f, [...tables, { tag: 'CFF ', data: new Uint8Array(8) }]))).toBe('cff');
  });

  it('坏文件：抛 FontFormatError，不崩', () => {
    expect(() => readFontFaces(new Uint8Array(40))).toThrow(FontFormatError);
    const header = new Uint8Array(16);
    new DataView(header.buffer).setUint32(0, 0x74746366);
    new DataView(header.buffer).setUint32(8, 100000);
    expect(() => readFontFaces(header)).toThrow(FontFormatError);
  });
});

describe('样式名 → 字重、正斜体、变体', () => {
  it.each([
    ['Regular', 400, false, ''],
    ['Bold Italic', 700, true, ''],
    ['SemiBold', 600, false, ''],
    ['Semi Bold', 600, false, ''],
    ['ExtraLight Italic', 200, true, ''],
    ['UltraLight', 200, false, ''],
    ['Demi Bold', 600, false, ''],
    ['W6', 600, false, ''],
    ['Heavy', 800, false, ''],
    ['Black Oblique', 900, true, ''],
    ['Condensed Bold', 700, false, 'Condensed'],
    ['Condensed', 400, false, 'Condensed'],
    ['Display Medium', 500, false, 'Display'],
    ['BoldItalic', 700, true, ''],
    ['Semilight', 350, false, ''],
  ])('%s', (style, weight, italic, variant) => {
    expect(parseFontStyle(style)).toEqual({ weight, italic, variant });
  });
});
