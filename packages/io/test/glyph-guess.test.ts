import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { validateDocument, type TextNode } from '@shiba/core';
import { GUESS_CANDIDATES, importPdf, type ReferenceGlyphs } from '../src';
import { readCmap } from '../src/font/cmap';
import { GlyphOutlines } from '../src/font/glyf';
import { parseSfnt } from '../src/font/sfnt';
import { woff2ToSfnt } from '../src/font/woff2';
import { bestMatch, shapeOf } from '../src/pdf/glyph-guess';
import { unknownText } from '../src/pdf/interpret';
import { environment, makePdf, stream } from './pdf-fixtures';

/**
 * 原文件没写是什么字的字形，拿参考字体比对形状猜。参考字体和测试的字体都是随应用带的 fontsource 文件（拉丁字母的分片），
 * 故意拿设计不同的两套比（Tinos 对 Noto Serif SC 这种）：真文件里常见的是思源宋体对 Noto Serif SC，同一套字形，只会更准。
 */

const require = createRequire(import.meta.url);

function fontFile(pkg: string, weight: number): Uint8Array {
  return woff2ToSfnt(
    new Uint8Array(readFileSync(require.resolve(`@fontsource/${pkg}/files/${pkg}-latin-${weight}-normal.woff2`))),
  );
}

/** 一个字体里候选字的轮廓 */
function candidates(pkg: string, weight = 400): Map<string, number[]> {
  const font = parseSfnt(fontFile(pkg, weight));
  const cmap = readCmap(font.bytes);
  const outlines = new GlyphOutlines(font);
  const out = new Map<string, number[]>();
  for (const char of GUESS_CANDIDATES) {
    const glyph = cmap.get(char.codePointAt(0)!);
    if (glyph !== undefined) out.set(char, outlines.get(glyph));
  }
  return out;
}

function referencesOf(...sets: Map<string, number[]>[]) {
  return sets.flatMap((set) => [...set].map(([char, outline]) => ({ char, shape: shapeOf(outline)! })));
}

describe('猜字：认出哪些字形是"不知道是什么字"', () => {
  it('替换字符、字符码直接当成的控制字符和私用区的字；普通的字不算', () => {
    expect(unknownText({ unicode: '�', originalCharCode: 62296 })).toBe(true);
    expect(unknownText({ unicode: '\u0015', originalCharCode: 0x15 })).toBe(true);
    expect(unknownText({ unicode: '', originalCharCode: 0xf358 })).toBe(true);
    // 按编码表本来就是这个字
    expect(unknownText({ unicode: 'A', originalCharCode: 65 })).toBe(false);
    // ToUnicode 明写成私用区的字（图标字体）：不是解析库凑的
    expect(unknownText({ unicode: '', originalCharCode: 12 })).toBe(false);
    expect(unknownText({ unicode: 'ab', originalCharCode: 1 })).toBe(false);
  });
});

describe('猜字：比对形状', () => {
  it('同一个字体：认得出的都对（只有 I 和 l 这种本来一样的不猜）', () => {
    for (const pkg of ['tinos', 'arimo', 'noto-serif-sc']) {
      const set = candidates(pkg);
      const references = referencesOf(set);
      const results = [...set].map(([char, outline]) => [char, bestMatch(shapeOf(outline)!, references)] as const);
      expect(
        results.filter(([char, guess]) => guess !== null && guess !== char),
        pkg,
      ).toEqual([]);
      expect(results.filter(([char, guess]) => guess === char).length, pkg).toBeGreaterThanOrEqual(68);
    }
  });

  it('设计不同的两套字体：没把握的不猜，猜了的几乎都对', () => {
    const pairs: [Map<string, number[]>, Map<string, number[]>[]][] = [
      [candidates('tinos'), [candidates('noto-serif-sc')]],
      [candidates('noto-serif-sc', 700), [candidates('tinos', 700)]],
      [candidates('arimo'), [candidates('noto-sans-sc')]],
      [candidates('inter'), [candidates('noto-sans-sc'), candidates('arimo')]],
      [candidates('noto-sans-sc', 700), [candidates('arimo', 700)]],
    ];
    let right = 0;
    let total = 0;
    const wrong: string[] = [];
    for (const [subject, refs] of pairs) {
      const references = referencesOf(...refs);
      for (const [char, outline] of subject) {
        total++;
        const guess = bestMatch(shapeOf(outline)!, references);
        if (guess === char) right++;
        else if (guess !== null) wrong.push(`${char}→${guess}`);
      }
    }
    // 定门槛时量的：360 个字认对 254 个，猜错的只有换一套设计本来就像的三个
    expect(total).toBe(360);
    expect(right).toBeGreaterThanOrEqual(250);
    expect(wrong.sort()).toEqual(['Q→O', 'g→q', 'l→I']);
  });

  it('空的、坏的轮廓没有形状', () => {
    expect(shapeOf([])).toBeNull();
    expect(shapeOf([0, 1, 1, 1, 1, 1, 4])).toBeNull();
    expect(shapeOf([0, NaN, 0, 1, 1, 1, 4])).toBeNull();
  });
});

describe('猜字：打开 PDF', () => {
  /**
   * 内嵌一个 TrueType 字体的 CID 字体（Identity-H，字符码就是字形编号）。ToUnicode 里 mapped 的字照写，
   * replaced 的写成替换字符 U+FFFD（Illustrator 的写法），别的不写：解析库把字形编号当成字，编号小于 32 的是控制字符
   */
  function cidPdf(pkg: string, weight: number, text: string, mapped = '', replaced = ''): Uint8Array {
    const ttf = fontFile(pkg, weight);
    const cmap = readCmap(parseSfnt(ttf).bytes);
    const code = (char: string): string => cmap.get(char.codePointAt(0)!)!.toString(16).padStart(4, '0');
    const entries = [
      ...[...mapped].map((c) => `<${code(c)}> <${c.codePointAt(0)!.toString(16).padStart(4, '0')}>`),
      ...[...replaced].map((c) => `<${code(c)}> <FFFD>`),
    ];
    const toUnicode =
      '/CIDInit /ProcSet findresource begin 12 dict begin begincmap ' +
      '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def /CMapName /Adobe-Identity-UCS def ' +
      `/CMapType 2 def 1 begincodespacerange <0000> <FFFF> endcodespacerange ${entries.length} beginbfchar ` +
      `${entries.join(' ')} endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;
    const name = `ABCDEF+${pkg.replace(/-/g, '')}${weight >= 700 ? '-Bold' : ''}`;
    return makePdf(
      [{ content: `BT /F 20 Tf 10 50 Td <${[...text].map(code).join('')}> Tj ET`, resources: '/Font << /F {f} >>' }],
      {
        f: `<< /Type /Font /Subtype /Type0 /BaseFont /${name} /Encoding /Identity-H /DescendantFonts [{cid}] /ToUnicode {tu} >>`,
        cid:
          `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${name} /CIDToGIDMap /Identity /DW 500 ` +
          '/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor {fd} >>',
        fd:
          `<< /Type /FontDescriptor /FontName /${name} /Flags 6 /FontBBox [0 -220 1000 900] /ItalicAngle 0 ` +
          '/Ascent 890 /Descent -220 /CapHeight 660 /StemV 80 /FontFile2 {ff} >>',
        ff: stream('', ttf),
        tu: stream('', toUnicode),
      },
    );
  }

  /** 和网页里一样：衬线字体的参考是 Noto Serif SC 和 Tinos */
  const bundled: ReferenceGlyphs = async (category, bold) =>
    category === 'serif'
      ? [candidates('noto-serif-sc', bold ? 700 : 400), candidates('tinos', bold ? 700 : 400)]
      : [candidates('noto-sans-sc', bold ? 700 : 400), candidates('arimo', bold ? 700 : 400)];

  async function open(bytes: Uint8Array, referenceGlyphs?: ReferenceGlyphs) {
    const result = await importPdf(environment, bytes, referenceGlyphs ? { referenceGlyphs } : {});
    validateDocument(result.document);
    const texts = Object.values(result.document.nodes)
      .filter((n): n is TextNode => n.type === 'text')
      .map((n) => n.text);
    const font = result.assets.find((a) => a.meta.mime.startsWith('font/'));
    return { ...result, texts, cmap: font ? readCmap(font.bytes) : new Map<number, number>() };
  }

  it('猜出没写的数字和写成替换字符的字；没有参考字体时照旧', async () => {
    const bytes = cidPdf('tinos', 400, '2026AB', 'A', 'B');
    const plain = await open(bytes);
    expect(plain.texts).toEqual(['\u0015\u0013\u0015\u0019A�']);
    const guessed = await open(bytes, bundled);
    expect(guessed.texts).toEqual(['2026AB']);
  });

  it('猜出来的字补进内嵌字体的字符映射表，改字以后还是原来的字形；不知道是什么字的不往里写', async () => {
    const bytes = cidPdf('tinos', 400, '2026AB', 'A', 'B');
    const guessed = await open(bytes, bundled);
    for (const char of '026AB') expect(guessed.cmap.has(char.codePointAt(0)!), char).toBe(true);
    // 没猜的时候以前把解析库凑的控制字符也写进去了（U+FFFD 是 Tinos 自己就有的字）
    const plain = await open(bytes);
    expect([...plain.cmap.keys()].filter((code) => code < 0x20)).toEqual([]);
    expect(plain.cmap.has(0x41)).toBe(true);
  });

  it('设计不同的参考字体：这一行别的字是数字时，没把握的只和别的数字比', async () => {
    // Noto Serif SC 粗体的 0、1、8 拿 Tinos 比没把握（和 O、l、B 差不多像），2 有把握
    const bytes = cidPdf('noto-serif-sc', 700, '2018', '', '2018');
    const tinosOnly: ReferenceGlyphs = async (_category, bold) => [candidates('tinos', bold ? 700 : 400)];
    const guessed = await open(bytes, tinosOnly);
    expect(guessed.texts).toEqual(['2018']);
  });

  it('不像任何候选字的字形不猜（# 和 " 不在候选字里），一行里有字母时不只和数字比', async () => {
    const bytes = cidPdf('tinos', 400, '#"', '', '"');
    const guessed = await open(bytes, bundled);
    expect(guessed.texts).toEqual(['\u0006�']);
    // B 和 8 换一套设计有点像：一行里有猜出来的字母时，没把握的不往数字上靠
    const mixed = await open(cidPdf('noto-serif-sc', 700, 'AB8', '', 'AB8'), async () => [candidates('tinos', 700)]);
    expect(mixed.texts[0]!.startsWith('A')).toBe(true);
    expect(mixed.texts[0]).not.toContain('8B');
  });
});
