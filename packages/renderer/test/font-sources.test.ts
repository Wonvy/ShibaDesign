import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { DocStore, createNode, rgba, solid, type TextNode } from '@shiba/core';
import {
  FontManager,
  TextLayouts,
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
