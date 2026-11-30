import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { DocStore, createNode, rgba, solid, type PageNode, type TextNode } from '@shiba/core';
import { createEditor } from '@shiba/editor';
import { buildSfnt, parseSfnt, toSfnt } from '@shiba/io';
import { loadCanvasKit, parseUnicodeRange, type CanvasKit, type FontFaceSource } from '@shiba/renderer';
import { variableInter } from '../../../packages/io/test/variable-fixture';
import { fontLookup } from '../src/font-names';
import { addFontFiles, attachFontSources, removeDocumentFamily } from '../src/font-sources';
import { substituteFont } from '../src/fonts';
import { groupLocalFonts } from '../src/local-fonts';

const require = createRequire(import.meta.url);

describe('本机字体分组', () => {
  it('按家族分组，样式名认出字重和斜体，"Condensed" 这类并进家族名；隐藏字体不要；同样字重留样式名短的', () => {
    const font = (family: string, style: string, postscriptName = `${family}-${style}`.replace(/\s/g, '')) => ({
      family,
      style,
      postscriptName,
    });
    const families = groupLocalFonts([
      font('Helvetica Neue', 'Regular'),
      font('Helvetica Neue', 'Bold Italic'),
      font('Helvetica Neue', 'Condensed Bold'),
      font('Helvetica Neue', 'UltraLight'),
      font('PingFang SC', 'Semibold'),
      font('Hiragino Sans', 'W6'),
      font('.SF NS', 'Regular'),
      font('LastResort', 'Regular'),
      font('Avenir', 'Book'),
      font('Avenir', 'Roman'),
    ]);
    const by = (name: string) => families.find((f) => f.name === name)!;
    expect(families.map((f) => f.name)).toEqual([
      'Avenir',
      'Helvetica Neue',
      'Helvetica Neue Condensed',
      'Hiragino Sans',
      'PingFang SC',
    ]);
    expect(by('Helvetica Neue').faces.map((f) => [f.weight, f.italic])).toEqual([
      [200, false],
      [400, false],
      [700, true],
    ]);
    expect(by('Helvetica Neue Condensed').faces).toMatchObject([
      { weight: 700, postscriptName: 'HelveticaNeue-CondensedBold' },
    ]);
    expect(by('PingFang SC').faces[0]!.weight).toBe(600);
    expect(by('Hiragino Sans').faces[0]!.weight).toBe(600);
    // Book 和 Roman 都是 400：留样式名短的那个
    expect(by('Avenir').faces).toHaveLength(1);
    expect(by('Avenir').faces[0]!.style).toBe('Book');
  });
});

describe('按原文件的字体名找字体', () => {
  const known = new Map([
    ['helvetica', 'Helvetica'],
    ['times new roman', 'Times New Roman'],
    ['arial', 'Arial'],
    ['microsoft yahei', 'Microsoft YaHei'],
  ]);
  const fonts = { canonical: (name: string) => known.get(name.toLowerCase()) ?? null };
  const lookup = fontLookup(fonts, (ps) => (ps === 'PingFangSC-Regular' ? 'PingFang SC' : null));

  it.each([
    ['Helvetica', 'Helvetica'],
    ['Helvetica-Bold', 'Helvetica'],
    ['TimesNewRomanPSMT', 'Times New Roman'],
    ['TimesNewRomanPS-BoldMT', 'Times New Roman'],
    ['ArialMT', 'Arial'],
    ['Arial,Bold', 'Arial'],
    ['PingFangSC-Regular', 'PingFang SC'],
    ['Bebas Neue', null],
    ['.SFNS-Regular', null],
    ['', null],
  ])('%s → %s', (name, expected) => {
    expect(lookup(name)).toBe(expected);
  });
});

describe('缺的字体换成什么显示', () => {
  it.each([
    ['Calibri', 'latin', 'Arimo'],
    ['Georgia', 'latin', 'Tinos'],
    ['Consolas', 'latin', 'Cousine'],
    ['微软雅黑', 'cjk', 'Noto Sans SC'],
    ['宋体', 'cjk', 'Noto Serif SC'],
    // 西文那一格写的是中文字体：用中文的替代字体（它也有西文字形）
    ['Microsoft YaHei', 'latin', 'Noto Sans SC'],
    // 中文那一格写的是西文字体：中文字要有着落，还是中文的替代字体
    ['Arial', 'cjk', 'Noto Sans SC'],
  ] as const)('%s（%s）→ %s', (name, slot, expected) => {
    expect(substituteFont(name, slot)).toBe(expected);
  });
});

describe('把字体文件加进文档', () => {
  let ck: CanvasKit;
  beforeAll(async () => {
    ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
  });

  function fontFile(specifier: string, name: string): File {
    return new File([readFileSync(require.resolve(specifier))], name);
  }

  /** 随应用带的只装 Inter 的拉丁分片；缺的字体换成 Inter */
  function setup() {
    const store = DocStore.create();
    const editor = createEditor({
      ck,
      store,
      theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
      defaultFonts: { latin: 'Inter', cjk: 'Inter' },
    });
    const unicode = require('@fontsource/inter/unicode.json') as Record<string, string>;
    const faces: FontFaceSource[] = [400, 700].map((weight) => ({
      chunk: 'latin',
      weight,
      ranges: parseUnicodeRange(unicode.latin!),
      load: async () => {
        const buffer = readFileSync(require.resolve(`@fontsource/inter/files/inter-latin-${weight}-normal.woff2`));
        return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
      },
    }));
    editor.fonts.addFamily({ name: 'Inter', faces });
    editor.fonts.setSubstitute(() => 'Inter');
    const sources = attachFontSources(editor);
    const text = store.transact('text', (tx) =>
      tx.create(
        createNode('text', {
          parent: store.root.id,
          index: store.indexOnTop(store.root.id),
          seq: 1,
          text: 'Hello',
          style: {
            fontFamily: { latin: 'Arimo', cjk: 'Inter' },
            fontSize: 40,
            fontWeight: 700,
            lineHeight: 1.4,
            letterSpacing: 0,
          },
          align: 'left',
          sizing: 'auto',
          fill: solid(rgba(0, 0, 0)),
        }),
      ),
    );
    return { editor, store, sources, text };
  }

  const width = async (editor: ReturnType<typeof setup>['editor'], node: TextNode): Promise<number> => {
    await editor.fontsReady(node.id);
    return editor.textLayouts.get(editor.store.get(node.id) as TextNode).width;
  };

  it('文档里缺的字体加进来以后自动换回原来的样子；文件跟着文档走，一步撤销；去掉以后又换回替代字体', async () => {
    const { editor, store, sources, text } = setup();
    expect(sources.missing().map((u) => u.family)).toEqual(['Arimo']);
    const substituted = await width(editor, text);

    const result = await addFontFiles(editor, [
      fontFile('@fontsource/arimo/files/arimo-latin-400-normal.woff', 'Arimo-Regular.woff'),
      fontFile('@fontsource/arimo/files/arimo-latin-700-normal.woff', 'Arimo-Bold.woff'),
    ]);
    expect(result).toEqual({ families: ['Arimo'], failed: [] });
    const fonts = (store.root as PageNode).fonts!;
    expect(fonts.map((f) => [f.family, f.weight, f.italic])).toEqual([
      ['Arimo', 400, false],
      ['Arimo', 700, false],
    ]);
    // 存进资源库的是解开的 TrueType 文件（导出 PDF、SVG 时能直接嵌）
    expect(editor.assets.meta(fonts[0]!.assetId)?.mime).toBe('font/ttf');
    expect(editor.fonts.familyInfos().find((f) => f.name === 'Arimo')).toMatchObject({
      origin: 'document',
      weights: [400, 700],
    });
    expect(sources.missing()).toEqual([]);
    const real = await width(editor, text);
    expect(Math.abs(real - substituted)).toBeGreaterThan(1);

    store.undo();
    expect((store.root as PageNode).fonts).toBeUndefined();
    expect(editor.fonts.isMissing('Arimo')).toBe(true);
    store.redo();
    expect(editor.fonts.isMissing('Arimo')).toBe(false);
    expect(await width(editor, text)).toBeCloseTo(real, 3);

    removeDocumentFamily(editor, 'Arimo');
    expect(sources.missing().map((u) => u.family)).toEqual(['Arimo']);
    expect(await width(editor, text)).toBeCloseTo(substituted, 3);
  });

  it('本机字体：读到以后按它排、按 PostScript 名找得到；轮廓画不了的（苹方那种）当缺字体，换成替代字体', async () => {
    const good = toSfnt(
      new Uint8Array(readFileSync(require.resolve('@fontsource/arimo/files/arimo-latin-400-normal.woff'))),
    );
    const inter = toSfnt(
      new Uint8Array(readFileSync(require.resolve('@fontsource/inter/files/inter-latin-400-normal.woff'))),
    );
    // 去掉 glyf、loca：像 macOS 26 的苹方那样，没有排版引擎认得的轮廓
    const bad = buildSfnt(
      0x00010000,
      [...parseSfnt(inter).tables]
        .filter(([tag]) => tag !== 'glyf' && tag !== 'loca')
        .map(([tag, t]) => ({ tag, data: inter.slice(t.offset, t.offset + t.length) })),
    );
    const data = (family: string, postscriptName: string, bytes: Uint8Array) => ({
      family,
      style: 'Regular',
      postscriptName,
      fullName: family,
      blob: async () => new Blob([bytes.slice()]),
    });
    const host = globalThis as { window?: unknown };
    host.window = {
      queryLocalFonts: async () => [data('Good Local', 'Good-Regular', good), data('Bad Local', 'Bad-Regular', bad)],
    };
    try {
      const { editor, store, sources } = setup();
      await sources.local.settled;
      await sources.local.request();
      expect(sources.local.state).toBe('ready');
      const local = () =>
        editor.fonts
          .familyInfos()
          .filter((f) => f.origin === 'local')
          .map((f) => f.name);
      expect(local()).toEqual(['Bad Local', 'Good Local']);
      expect(sources.lookup('Good-Regular')).toBe('Good Local');
      const text = (latin: string): TextNode =>
        store.transact('text', (tx) =>
          tx.create(
            createNode('text', {
              parent: store.root.id,
              index: store.indexOnTop(store.root.id),
              seq: 2,
              text: 'Hello',
              style: {
                fontFamily: { latin, cjk: 'Inter' },
                fontSize: 40,
                fontWeight: 400,
                lineHeight: 1.4,
                letterSpacing: 0,
              },
              align: 'left',
              sizing: 'auto',
              fill: solid(rgba(0, 0, 0)),
            }),
          ),
        );
      const goodText = text('Good Local');
      const badText = text('Bad Local');
      expect(editor.fonts.isMissing('Bad Local')).toBe(false);
      await editor.fontsReady(goodText.id);
      await editor.fontsReady(badText.id);
      await new Promise((resolve) => setTimeout(resolve, 0));
      // 画不了的：从字体菜单里去掉，当缺字体
      expect(local()).toEqual(['Good Local']);
      expect(editor.fonts.isMissing('Bad Local')).toBe(true);
      expect(sources.missing().map((u) => u.family)).toContain('Bad Local');
      // 画得了的照样用（宽度和 Arimo 一样，和替代的 Inter 不一样）
      const width = (node: TextNode) => editor.textLayouts.get(store.get(node.id) as TextNode).width;
      await editor.fontsReady(badText.id);
      expect(Math.abs(width(goodText) - width(badText))).toBeGreaterThan(1);
    } finally {
      delete host.window;
    }
  });

  it('可变字体的文件：记下粗细轴的范围（登记时按 100 一档展开，见 renderer 的测试）；和随应用带的同名时用随应用带的', async () => {
    const { editor, store } = setup();
    const result = await addFontFiles(editor, [new File([variableInter().slice()], 'InterVariable.ttf')]);
    expect(result).toEqual({ families: ['Inter'], failed: [] });
    const font = (store.root as PageNode).fonts!.find((f) => f.weightRange);
    expect(font).toMatchObject({ family: 'Inter', weight: 400, weightRange: [400, 700] });
    // 测试里 Inter 是随应用带的（setup 里登记的），同名时它优先
    expect(editor.fonts.familyInfos().find((f) => f.name === 'Inter')?.origin).toBe('bundled');
  });

  it('WOFF2 的字体文件：解开存成 TrueType；读不了的文件说清楚为什么（不是字体、坏了的 WOFF2）', async () => {
    const { editor, store } = setup();
    const broken = new Uint8Array(
      readFileSync(require.resolve('@fontsource/arimo/files/arimo-latin-700-normal.woff2')),
    );
    broken.fill(0xff, 200, 400);
    const result = await addFontFiles(editor, [
      fontFile('@fontsource/arimo/files/arimo-latin-400-normal.woff2', 'a.woff2'),
      new File([new Uint8Array(100)], 'b.ttf'),
      new File([broken], 'c.woff2'),
    ]);
    expect(result).toEqual({
      families: ['Arimo'],
      failed: [
        { file: 'b.ttf', reason: 'invalid' },
        { file: 'c.woff2', reason: 'invalid' },
      ],
    });
    const font = (store.root as PageNode).fonts![0]!;
    expect(font).toMatchObject({ family: 'Arimo', weight: 400 });
    const asset = editor.assets.get(font.assetId)!;
    expect(editor.assets.meta(font.assetId)?.mime).toBe('font/ttf');
    expect(new DataView(asset.buffer, asset.byteOffset).getUint32(0)).toBe(0x00010000);
  });
});
