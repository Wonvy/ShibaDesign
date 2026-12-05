import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { chineseFamilyName, readFontDetails } from '../src/font/details';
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

/** 名字表里的一条，测试里自己写：Windows 平台（3）按 UTF-16 写，Mac 平台（1）的英文按单字节写 */
interface TestName {
  platform?: number;
  language: number;
  id: number;
  text: string;
}

function nameTable(records: readonly TestName[]): Uint8Array {
  const encoded = records.map((record) => {
    const platform = record.platform ?? 3;
    if (platform === 1) return [...record.text].map((ch) => ch.charCodeAt(0));
    const out: number[] = [];
    for (const ch of record.text) out.push(ch.charCodeAt(0) >> 8, ch.charCodeAt(0) & 0xff);
    return out;
  });
  const header = 6 + records.length * 12;
  const out = new Uint8Array(header + encoded.reduce((sum, e) => sum + e.length, 0));
  const view = new DataView(out.buffer);
  view.setUint16(2, records.length);
  view.setUint16(4, header);
  let offset = 0;
  records.forEach((record, i) => {
    const at = 6 + i * 12;
    const platform = record.platform ?? 3;
    view.setUint16(at, platform);
    view.setUint16(at + 2, platform === 3 ? 1 : 0);
    view.setUint16(at + 4, record.language);
    view.setUint16(at + 6, record.id);
    view.setUint16(at + 8, encoded[i]!.length);
    view.setUint16(at + 10, offset);
    out.set(encoded[i]!, header + offset);
    offset += encoded[i]!.length;
  });
  return out;
}

/** 把字体文件的名字表换成自己写的 */
function withNames(font: Uint8Array, records: readonly TestName[]): Uint8Array {
  const sfnt = toSfnt(font);
  const parsed = parseSfnt(sfnt);
  const tables = [...parsed.tables].map(([tag, t]) => ({
    tag,
    data: tag === 'name' ? nameTable(records) : sfnt.slice(t.offset, t.offset + t.length),
  }));
  return buildSfnt(new DataView(sfnt.buffer, sfnt.byteOffset).getUint32(0), tables);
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

describe('字体的详细信息（中文名、版本、厂商）', () => {
  const EN = 0x409;
  const ZH_CN = 0x804;
  const ZH_TW = 0x404;
  const base = fontsource('inter/files/inter-latin-400-normal.woff');

  it('读出中英文家族名、版本（去掉 Version）、厂商、设计师、版权', () => {
    const font = withNames(base, [
      { language: EN, id: 1, text: 'FZShuTi' },
      { language: ZH_CN, id: 1, text: '方正舒体' },
      { language: EN, id: 5, text: 'Version 5.10' },
      { language: EN, id: 8, text: 'Founder' },
      { language: ZH_CN, id: 8, text: '方正' },
      { language: EN, id: 9, text: 'Someone' },
      { language: EN, id: 0, text: '(c) Founder 2003' },
      { language: EN, id: 6, text: 'FZShuTi' },
    ]);
    const details = readFontDetails(font);
    expect(details.families).toEqual([{ english: 'FZShuTi', chinese: '方正舒体' }]);
    expect(details.version).toBe('5.10');
    expect(details.manufacturer).toEqual({ english: 'Founder', chinese: '方正' });
    expect(details.designer).toEqual({ english: 'Someone', chinese: null });
    expect(details.copyright.english).toBe('(c) Founder 2003');
    expect(details.variable).toBe(false);
    expect(chineseFamilyName(details, 'FZShuTi')).toBe('方正舒体');
    expect(chineseFamilyName(details, 'fzshuti')).toBe('方正舒体');
  });

  it('16 号排版家族名优先；1 号带字重的名字（"Light"）对得上时用 1 号的中文名；变体词照抄', () => {
    const details = readFontDetails(
      withNames(base, [
        { language: EN, id: 16, text: 'Microsoft YaHei' },
        { language: ZH_CN, id: 16, text: '微软雅黑' },
        { language: EN, id: 1, text: 'Microsoft YaHei Light' },
        { language: ZH_CN, id: 1, text: '微软雅黑 Light' },
      ]),
    );
    expect(details.families.map((f) => f.english)).toEqual(['Microsoft YaHei', 'Microsoft YaHei Light']);
    expect(chineseFamilyName(details, 'Microsoft YaHei')).toBe('微软雅黑');
    expect(chineseFamilyName(details, 'Microsoft YaHei Light')).toBe('微软雅黑 Light');
    expect(chineseFamilyName(details, 'Microsoft YaHei Condensed')).toBe('微软雅黑 Condensed');
    // 对不上的名字不猜
    expect(chineseFamilyName(details, 'Arial')).toBeNull();
  });

  it('简体没有时用繁体；中文那条写的还是英文时不算中文名；对上的名字没有中文时不借别的名字', () => {
    expect(
      readFontDetails(
        withNames(base, [
          { language: EN, id: 1, text: 'Microsoft JhengHei' },
          { language: ZH_TW, id: 1, text: '微軟正黑體' },
        ]),
      ).families,
    ).toEqual([{ english: 'Microsoft JhengHei', chinese: '微軟正黑體' }]);
    expect(
      readFontDetails(
        withNames(base, [
          { language: EN, id: 1, text: 'Arial' },
          { language: ZH_CN, id: 1, text: 'Arial' },
        ]),
      ).families,
    ).toEqual([{ english: 'Arial', chinese: null }]);
    const ui = readFontDetails(
      withNames(base, [
        { language: EN, id: 16, text: 'Microsoft YaHei' },
        { language: ZH_CN, id: 16, text: '微软雅黑' },
        { language: EN, id: 1, text: 'Microsoft YaHei UI' },
      ]),
    );
    expect(chineseFamilyName(ui, 'Microsoft YaHei UI')).toBeNull();
  });

  it('Mac 平台的英文名也认；字体集合里按 PostScript 名找那一个', () => {
    const regular = withNames(base, [
      { platform: 1, language: 0, id: 1, text: 'Kaiti SC' },
      { language: ZH_CN, id: 1, text: '楷体-简' },
      { language: EN, id: 6, text: 'STKaiti-SC-Regular' },
    ]);
    const bold = withNames(fontsource('inter/files/inter-latin-700-normal.woff'), [
      { language: EN, id: 1, text: 'Kaiti SC Black' },
      { language: ZH_CN, id: 1, text: '楷体-简 黑' },
      { language: EN, id: 6, text: 'STKaiti-SC-Black' },
    ]);
    const ttc = collection([regular, bold]);
    expect(readFontDetails(ttc).families[0]).toEqual({ english: 'Kaiti SC', chinese: '楷体-简' });
    expect(readFontDetails(ttc, 'STKaiti-SC-Black').families[0]).toEqual({
      english: 'Kaiti SC Black',
      chinese: '楷体-简 黑',
    });
    // 找不到时用第一个
    expect(readFontDetails(ttc, 'Nope').families[0]!.english).toBe('Kaiti SC');
  });

  it('坏文件抛 FontFormatError，不崩', () => {
    expect(() => readFontDetails(new Uint8Array([0x74, 0x74, 0x63, 0x66, 0, 1, 0, 0, 0, 0, 0, 0]))).toThrow(
      FontFormatError,
    );
    expect(() => readFontDetails(new Uint8Array(8))).toThrow(FontFormatError);
  });
});
