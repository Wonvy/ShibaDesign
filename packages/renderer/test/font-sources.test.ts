import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { DocStore, createNode, rgba, solid, type TextNode } from '@shiba/core';
import { parseSfnt, readCmap } from '@shiba/io';
import { compatible, glyphPoints, interStatic, variableInter } from '../../io/test/variable-fixture';
import { exportFont } from '../src/text/embed';
import {
  FontManager,
  TextLayouts,
  drawTextLayout,
  ensureTextFonts,
  loadCanvasKit,
  parseUnicodeRange,
  type CanvasKit,
  type FontFaceSource,
} from '../src';

/**
 * 字体的几种来源合到一起（随应用带的、本机的、文档里带的）以后 FontManager 要做的：按别名认字体、
 * 缺的字体换成替代字体显示、增删家族以后只在用到的字体换了着落时才通知重排
 */

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

function file(specifier: string): ArrayBuffer {
  const buffer = readFileSync(require.resolve(specifier));
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

function fontsourceFaces(pkg: string, prefix: string): FontFaceSource[] {
  const unicode = require(`${pkg}/unicode.json`) as Record<string, string>;
  const dir = require.resolve(`${pkg}/package.json`).replace('package.json', 'files/');
  const faces: FontFaceSource[] = [];
  for (const [key, range] of Object.entries(unicode)) {
    const chunk = key.replace(/[[\]]/g, '');
    for (const weight of [400, 700]) {
      const name = `${prefix}-${chunk}-${weight}-normal.woff2`;
      if (!existsSync(dir + name)) continue;
      faces.push({ chunk, weight, ranges: parseUnicodeRange(range), load: async () => file(`${pkg}/files/${name}`) });
    }
  }
  return faces;
}

/** Inter、思源黑体随应用带；缺的西文字体换成 Arimo（和 Arial 等宽，宽度和 Inter 不一样，看得出换没换），中文换成思源黑体 */
function setup() {
  const store = DocStore.create();
  const fonts = new FontManager(ck);
  fonts.addFamily({ name: 'Inter', faces: fontsourceFaces('@fontsource/inter', 'inter') });
  fonts.addFamily({ name: 'Noto Sans SC', faces: fontsourceFaces('@fontsource/noto-sans-sc', 'noto-sans-sc') });
  fonts.addFamily({ name: 'Arimo', faces: fontsourceFaces('@fontsource/arimo', 'arimo') });
  fonts.setSubstitute((_name, slot) => (slot === 'cjk' ? 'Noto Sans SC' : 'Arimo'));
  const layouts = new TextLayouts(ck, store, fonts);
  let notified = 0;
  fonts.onChange(() => {
    notified += 1;
    layouts.clear();
  });
  return { store, fonts, layouts, notified: () => notified };
}

function addText(store: DocStore, text: string, latin: string): TextNode {
  return store.transact('text', (tx) =>
    tx.create(
      createNode('text', {
        parent: store.root.id,
        index: store.indexOnTop(store.root.id),
        seq: 1,
        text,
        style: {
          fontFamily: { latin, cjk: 'Noto Sans SC' },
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
}

async function width(layouts: TextLayouts, fonts: FontManager, node: TextNode): Promise<number> {
  await ensureTextFonts(fonts, node);
  return layouts.get(node).width;
}

describe('按名字认字体', () => {
  it('大小写不同、登记时带的别名、别名表里的写法，都认到同一个家族', () => {
    const { fonts } = setup();
    fonts.addFamily({ name: 'PingFang SC', origin: 'local', aliases: ['苹方-简'], faces: [] });
    fonts.setAliases({ 苹方: ['PingFang SC'], 'Source Han Sans SC': ['Noto Sans SC'] });
    expect(fonts.canonical('inter')).toBe('Inter');
    expect(fonts.canonical('苹方-简')).toBe('PingFang SC');
    expect(fonts.canonical('苹方')).toBe('PingFang SC');
    expect(fonts.canonical('source han sans sc')).toBe('Noto Sans SC');
    expect(fonts.canonical('Bebas Neue')).toBeNull();
    expect(fonts.isMissing('INTER')).toBe(false);
  });

  it('本机字体后来读到了中文名：换别名不重新登记，按中文名也认得出；一样的别名不算变', () => {
    const { fonts } = setup();
    fonts.addFamily({ name: 'FZShuTi', origin: 'local', faces: [] });
    expect(fonts.canonical('方正舒体')).toBeNull();
    const revision = fonts.revision;
    expect(fonts.setFamilyAliases('FZShuTi', ['方正舒体'])).toBe(true);
    expect(fonts.revision).toBeGreaterThan(revision);
    expect(fonts.canonical('方正舒体')).toBe('FZShuTi');
    expect(fonts.familyInfos().find((f) => f.name === 'FZShuTi')!.aliases).toEqual(['方正舒体']);
    expect(fonts.setFamilyAliases('FZShuTi', ['方正舒体'])).toBe(false);
    expect(fonts.setFamilyAliases('Nope', ['x'])).toBe(false);
  });

  it('字体菜单按来源分组：随应用带的、本机的、文档里带的；字重含斜体的', () => {
    const { fonts } = setup();
    fonts.addFamily({
      name: 'Avenir Next',
      origin: 'local',
      faces: [
        { chunk: 'all', weight: 500, italic: true, load: async () => new ArrayBuffer(0) },
        { chunk: 'all', weight: 700, load: async () => new ArrayBuffer(0) },
      ],
    });
    fonts.addFamily({ name: 'Bebas Neue', origin: 'document', faces: [] });
    const infos = fonts.familyInfos();
    expect(infos.map((f) => [f.name, f.origin])).toEqual([
      ['Inter', 'bundled'],
      ['Noto Sans SC', 'bundled'],
      ['Arimo', 'bundled'],
      ['Avenir Next', 'local'],
      ['Bebas Neue', 'document'],
    ]);
    expect(infos.find((f) => f.name === 'Avenir Next')).toMatchObject({ weights: [500, 700], italic: true });
  });
});

describe('缺的字体', () => {
  it('换成替代字体排：和直接写替代字体排出来一样宽，字体名不变', async () => {
    const { store, fonts, layouts } = setup();
    const missing = addText(store, 'Hello 世界', 'Bebas Neue');
    const arimo = addText(store, 'Hello 世界', 'Arimo');
    const inter = addText(store, 'Hello 世界', 'Inter');
    expect(fonts.isMissing('Bebas Neue')).toBe(true);
    expect(fonts.substituteOf('Bebas Neue', 'latin')).toBe('Arimo');
    expect(fonts.substituteOf('Inter', 'latin')).toBeNull();
    const w = await width(layouts, fonts, missing);
    expect(w).toBeCloseTo(await width(layouts, fonts, arimo), 3);
    expect(Math.abs(w - (await width(layouts, fonts, inter)))).toBeGreaterThan(1);
    expect((store.get(missing.id) as TextNode).style.fontFamily.latin).toBe('Bebas Neue');
  });

  it('后来有了这个字体（本机字体读到了、加进了文档）：refresh 以后通知重排，按它排', async () => {
    const { store, fonts, layouts, notified } = setup();
    const node = addText(store, 'Hello', 'My Inter');
    const before = await width(layouts, fonts, node);
    // 和用到的字体无关的家族：不通知（字体还没加载完时重排会把自动布局推乱）
    fonts.addFamily({ name: 'Unused Font', origin: 'local', faces: [] });
    const epoch = fonts.epoch;
    const count = notified();
    fonts.refresh();
    await Promise.resolve();
    expect(notified()).toBe(count);
    expect(fonts.epoch).toBe(epoch);
    // 用到的名字有了着落：通知，排版缓存作废
    fonts.addFamily({ name: 'My Inter', origin: 'document', faces: fontsourceFaces('@fontsource/inter', 'inter') });
    fonts.refresh();
    await Promise.resolve();
    expect(notified()).toBeGreaterThan(count);
    expect(fonts.epoch).toBeGreaterThan(epoch);
    expect(fonts.isMissing('My Inter')).toBe(false);
    const after = await width(layouts, fonts, node);
    expect(after).toBeCloseTo(await width(layouts, fonts, addText(store, 'Hello', 'Inter')), 3);
    expect(Math.abs(after - before)).toBeGreaterThan(1);
  });

  it('去掉再登记同名的家族：换一个内部名字，不和排版引擎里登记过的旧文件混在一起', async () => {
    const { store, fonts, layouts } = setup();
    fonts.addFamily({ name: 'Doc Font', origin: 'document', faces: fontsourceFaces('@fontsource/inter', 'inter') });
    const node = addText(store, 'Hello', 'Doc Font');
    const first = fonts.resolve(['Doc Font', 'Noto Sans SC'], 'Hello', 400).names[0];
    await width(layouts, fonts, node);
    fonts.removeFamily('Doc Font');
    expect(fonts.isMissing('Doc Font')).toBe(true);
    fonts.addFamily({ name: 'Doc Font', origin: 'document', faces: fontsourceFaces('@fontsource/arimo', 'arimo') });
    fonts.refresh();
    const second = fonts.resolve(['Doc Font', 'Noto Sans SC'], 'Hello', 400).names[0];
    expect(second).not.toBe(first);
    expect(await width(layouts, fonts, node)).toBeCloseTo(
      await width(layouts, fonts, addText(store, 'Hello', 'Arimo')),
      3,
    );
  });
});

describe('可变字体', () => {
  /** 测试用的可变字体（Inter 常规和粗体拼的，粗细轴 400～700，见 io 的 variable-fixture）和静态的 Inter 粗体 */
  function variableSetup() {
    const env = setup();
    const bytes = variableInter();
    let loads = 0;
    env.fonts.addFamily({
      name: 'Inter Variable',
      origin: 'document',
      faces: [
        {
          chunk: 'all',
          weight: 400,
          weightRange: [400, 700],
          load: async () => {
            loads += 1;
            return bytes.slice().buffer as ArrayBuffer;
          },
        },
      ],
    });
    return { ...env, loads: () => loads };
  }

  function ink(layout: ReturnType<TextLayouts['get']>): number {
    const surface = ck.MakeSurface(600, 120)!;
    const canvas = surface.getCanvas();
    canvas.clear(ck.WHITE);
    canvas.translate(0, 10);
    drawTextLayout(canvas, layout);
    const image = surface.makeImageSnapshot();
    const pixels = image.readPixels(0, 0, {
      width: 600,
      height: 120,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array;
    image.delete();
    surface.delete();
    let sum = 0;
    for (let i = 0; i < pixels.length; i += 4) sum += 255 - pixels[i]!;
    return sum / 255;
  }

  it('按粗细轴的范围展开成 100 一档的几个字重，用到哪档只加载那一档（都是同一个文件）', async () => {
    const { store, fonts, layouts, loads } = variableSetup();
    expect(fonts.familyInfos().find((f) => f.name === 'Inter Variable')?.weights).toEqual([400, 500, 600, 700]);
    // 粗细轴的范围：文字面板据此让人输 650 这种（#215）；普通字体没有
    expect(fonts.weightRangeOf('Inter Variable')).toEqual([400, 700]);
    expect(fonts.weightRangeOf('Inter')).toBeNull();
    expect(fonts.weightRangeOf('没有这个字体')).toBeNull();
    const node = addText(store, 'Hello', 'Inter Variable');
    await width(layouts, fonts, node);
    expect(loads()).toBe(1);
    expect(fonts.variationsFor(fonts.resolve(['Inter Variable', 'Noto Sans SC'], 'Hello', 400).names, 650)).toEqual([
      { axis: 'wght', value: 650 },
    ]);
  });

  it('粗体按粗细轴排：和静态的粗体文件一样宽、一样黑（引擎没有再模拟加粗一次）；550 在两者之间', async () => {
    const { store, fonts, layouts } = variableSetup();
    const styled = (family: string, weight: number): TextNode => {
      const node = addText(store, 'Hamburgefonstiv', family);
      store.transact('w', (tx) => tx.update(node.id, { style: { ...node.style, fontWeight: weight } }));
      return store.get(node.id) as TextNode;
    };
    const variable700 = styled('Inter Variable', 700);
    const static700 = styled('Inter', 700);
    const variable400 = styled('Inter Variable', 400);
    const variable550 = styled('Inter Variable', 550);
    const w700 = await width(layouts, fonts, variable700);
    // 引擎给可变字体的字宽取整的地方和静态字体不完全一样：十几个字差不到 1.5 像素
    expect(Math.abs(w700 - (await width(layouts, fonts, static700)))).toBeLessThan(1.5);
    const w400 = await width(layouts, fonts, variable400);
    expect(Math.abs(w400 - (await width(layouts, fonts, styled('Inter', 400))))).toBeLessThan(1.5);
    const w550 = await width(layouts, fonts, variable550);
    expect(w550).toBeGreaterThan(w400 + 1);
    expect(w550).toBeLessThan(w700 - 1);
    const a = ink(layouts.get(variable700));
    const b = ink(layouts.get(static700));
    expect(Math.abs(a - b) / b).toBeLessThan(0.02);
  });

  it('导出用的字体：按排版时的粗细实例化，字宽和粗体文件一样；超出范围的取边上', async () => {
    const { store, fonts, layouts } = variableSetup();
    const node = addText(store, 'H', 'Inter Variable');
    store.transact('w', (tx) => tx.update(node.id, { style: { ...node.style, fontWeight: 650 } }));
    await width(layouts, fonts, store.get(node.id) as TextNode);
    const name = fonts.resolve(['Inter Variable', 'Noto Sans SC'], 'H', 650).names[0]!;
    const face = fonts.loadedFace(name, 650)!;
    expect(face.variation).toEqual({ wght: 650 });
    expect(face.weight).toBe(650);
    expect(fonts.loadedFace(name, 900)!.variation).toEqual({ wght: 700 });
    const bold = parseSfnt(interStatic(700));
    const regular = parseSfnt(interStatic(400));
    const exported = await exportFont(fonts.loadedFace(name, 700)!);
    const h = readCmap(exported.bytes).get(0x48)!;
    expect(compatible(glyphPoints(regular, h), glyphPoints(bold, h))).toBe(true);
    expect(exported.advance(h)).toBe(bold.advance(h));
    expect(glyphPoints(exported, h).xs).toEqual(glyphPoints(bold, h).xs);
    expect(exported.tables.has('gvar')).toBe(false);
  });
});

describe('本机、文档里带的字体的覆盖范围', () => {
  it('加载完读出覆盖哪些字：加载前不给后面的字体下载分片；没有的字（中文）交给后面的字体，最后有中文的兜底', async () => {
    const store = DocStore.create();
    const fonts = new FontManager(ck);
    const loaded: string[] = [];
    const track = (pkg: string, prefix: string): FontFaceSource[] =>
      fontsourceFaces(pkg, prefix).map((face) => ({
        ...face,
        load: async () => {
          loaded.push(`${prefix}#${face.chunk}`);
          return face.load();
        },
      }));
    fonts.addFamily({ name: 'Noto Sans SC', faces: track('@fontsource/noto-sans-sc', 'noto-sans-sc') });
    // 只有拉丁字母的字体当文档里带的字体（不声明区间，像本机字体那样）
    const arimo = readFileSync(require.resolve('@fontsource/arimo/files/arimo-latin-400-normal.woff'));
    fonts.addFamily({
      name: 'Latin Only',
      origin: 'document',
      faces: [
        {
          chunk: 'all',
          weight: 400,
          load: async () => {
            loaded.push('latin-only');
            return arimo.buffer.slice(arimo.byteOffset, arimo.byteOffset + arimo.byteLength) as ArrayBuffer;
          },
        },
      ],
    });
    fonts.setLastResort(['Noto Sans SC']);
    const layouts = new TextLayouts(ck, store, fonts);
    fonts.onChange(() => layouts.clear());

    // 西文、中文两格都是这个只有拉丁字母的字体：加载前不下载思源黑体的分片
    const first = fonts.resolve(['Latin Only', 'Latin Only'], 'Hello 你好', 400);
    expect(first.pending).toBe(true);
    await Promise.resolve();
    expect(loaded).toEqual(['latin-only']);
    // 加载完：英文归它，中文交给兜底的思源黑体，只下载用到的分片
    await fonts.ensure(['Latin Only', 'Latin Only'], 'Hello 你好', 400);
    expect(loaded[0]).toBe('latin-only');
    expect(loaded.length).toBeGreaterThan(1);
    expect(loaded.slice(1).every((name) => name.startsWith('noto-sans-sc#'))).toBe(true);
    const node = addText(store, 'Hello 你好', 'Latin Only');
    store.transact('cjk', (tx) =>
      tx.update(node.id, { style: { ...node.style, fontFamily: { latin: 'Latin Only', cjk: 'Latin Only' } } }),
    );
    const layout = layouts.get(store.get(node.id) as TextNode);
    expect(layout.blocks[0]!.paragraph.unresolvedCodepoints()).toEqual([]);
    // 只有英文时不下载中文字体
    loaded.length = 0;
    await fonts.ensure(['Latin Only', 'Latin Only'], 'Hello', 400);
    expect(loaded).toEqual([]);
  });
});

describe('本机的可变字体', () => {
  it('系统把命名样子分开列（同一个文件）：按 PostScript 名对上命名实例，用它的轴值；对不上时按字重设粗细轴', async () => {
    const store = DocStore.create();
    const fonts = new FontManager(ck);
    const bytes = variableInter();
    const face = (weight: number, postscriptName: string, style: string): FontFaceSource => ({
      chunk: 'all',
      weight,
      instance: { postscriptName, style },
      load: async () => bytes.slice().buffer as ArrayBuffer,
    });
    fonts.addFamily({
      name: 'Inter Local',
      origin: 'local',
      faces: [
        face(400, 'Inter-Regular', 'Regular'),
        face(700, 'Inter-Bold', 'Bold'),
        face(600, 'Inter-SemiBold', 'SemiBold'),
      ],
    });
    const layouts = new TextLayouts(ck, store, fonts);
    fonts.onChange(() => layouts.clear());
    for (const weight of [400, 600, 700]) await fonts.ensure(['Inter Local'], 'H', weight);
    const name = fonts.resolve(['Inter Local'], 'H', 700).names[0]!;
    expect(fonts.loadedFace(name, 700)!.variation).toEqual({ wght: 700 });
    expect(fonts.variationsFor([name], 700)).toEqual([{ axis: 'wght', value: 700 }]);
    // 文件里没有 SemiBold 这个命名实例：按字重设粗细轴
    expect(fonts.loadedFace(name, 600)!.variation).toEqual({ wght: 600 });
    expect(fonts.loadedFace(name, 400)!.variation).toEqual({ wght: 400 });
  });
});

describe('区间重叠、字重样式名、静态字重校准与内置补充字重', () => {
  it('分片区间有重叠时二分查找不漏查码点（如 noto-sans-sc 的 latin 与 inter 的 latin-ext）', () => {
    const { fonts } = setup();
    // noto-sans-sc 的 latin (0x00-0xFF) 与编号分片 118 (0x0D) 重叠：© (0xA9) 与 ± (0xB1) 必须命中 latin 分片
    const notoRes = fonts.resolve(['Noto Sans SC'], '©±×÷', 400);
    expect(notoRes.names).toContain('Noto Sans SC#latin');
    // inter 的 latin-ext (0x0100-0x02BA) 与 vietnamese 重叠：Ē (0x112) 必须命中 latin-ext 分片
    const interRes = fonts.resolve(['Inter'], 'ĒĔė', 400);
    expect(interRes.names).toContain('Inter#latin-ext');
  });

  it('家族名末尾带字重后缀（如 "微软雅黑 Light"）能回退识别到原家族，且保留各字重真实样式名', () => {
    const { fonts } = setup();
    fonts.addFamily({
      name: 'Microsoft YaHei',
      origin: 'local',
      aliases: ['微软雅黑'],
      faces: [
        { chunk: 'all', weight: 300, style: 'Light', load: async () => new ArrayBuffer(0) },
        { chunk: 'all', weight: 400, style: 'Regular', load: async () => new ArrayBuffer(0) },
        { chunk: 'all', weight: 700, style: 'Bold', load: async () => new ArrayBuffer(0) },
      ],
    });
    expect(fonts.canonical('微软雅黑 Light')).toBe('Microsoft YaHei');
    expect(fonts.canonical('Microsoft YaHei Light')).toBe('Microsoft YaHei');
    expect(fonts.canonical('Microsoft YaHei Bold')).toBe('Microsoft YaHei');
    expect(fonts.weightStylesOf('Microsoft YaHei')).toEqual({ 300: 'Light', 400: 'Regular', 700: 'Bold' });
  });

  it('内置家族补充本机额外字重后：保留 origin=bundled、400/700 仍走内置分片，额外字重命中补充分片', async () => {
    const { fonts } = setup();
    let supLoaded = 0;
    const arimoBytes = file('@fontsource/arimo/files/arimo-latin-400-normal.woff');
    fonts.setSupplementalFaces('Inter', [
      { chunk: 'all', weight: 400, style: 'Regular', load: async () => arimoBytes },
      {
        chunk: 'all',
        weight: 500,
        style: 'Medium',
        load: async () => {
          supLoaded += 1;
          return arimoBytes;
        },
      },
    ]);
    const info = fonts.familyInfos().find((f) => f.name === 'Inter')!;
    expect(info.origin).toBe('bundled');
    expect(info.weights).toEqual([400, 500, 700]);
    expect(info.weightStyles?.[500]).toBe('Medium');

    // 请求 400 仍走原内置分片，不加载补充分片
    const r400 = fonts.resolve(['Inter'], 'Hello', 400);
    expect(r400.names[0]).toBe('Inter#latin');
    expect(supLoaded).toBe(0);

    // 请求 500 命中补充分片并触发加载
    await fonts.ensure(['Inter'], 'Hello', 500);
    const r500 = fonts.resolve(['Inter'], 'Hello', 500);
    expect(r500.names[0]).toContain('~sup');
    expect(supLoaded).toBe(1);
    // 静态字体内部是 400，但登记为 500：校准后加载字节里的 OS/2 weight 为 500
    const loaded = fonts.loadedFace(r500.names[0]!, 500)!;
    expect(parseSfnt(new Uint8Array(loaded.bytes)).weight).toBe(500);
  });
});
