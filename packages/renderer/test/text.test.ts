import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  AssetStore,
  DocStore,
  GLYPH_LIBRARY_MIME,
  createNode,
  encodeGlyphLibrary,
  rgba,
  setCharacterStyle,
  solid,
  textAppearanceBasis,
  type TextNode,
} from '@shiba/core';
import {
  FontManager,
  GeometryCache,
  ImageCache,
  Renderer,
  NodeTypeRegistry,
  TextLayouts,
  createTextNodeType,
  TextAppearances,
  drawTextLayout,
  ensureTextFonts,
  loadCanvasKit,
  parseUnicodeRange,
  registerBuiltinNodeTypes,
  type CanvasKit,
  type FontFaceSource,
} from '../src';
import { TextShaper } from '../src/text/shaped';

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

function file(specifier: string): ArrayBuffer {
  const buffer = readFileSync(require.resolve(specifier));
  return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
}

/** 把 fontsource 的一个字体包登记成按分片加载的家族，并记录实际加载了哪些文件 */
function fontsourceFaces(pkg: string, prefix: string, loaded: string[]): FontFaceSource[] {
  const unicode = require(`${pkg}/unicode.json`) as Record<string, string>;
  const faces: FontFaceSource[] = [];
  for (const [key, range] of Object.entries(unicode)) {
    const chunk = key.replace(/[[\]]/g, '');
    for (const weight of [400, 700]) {
      for (const italic of [false, true]) {
        const name = `${prefix}-${chunk}-${weight}-${italic ? 'italic' : 'normal'}.woff2`;
        if (!existsSync(require.resolve(`${pkg}/package.json`).replace('package.json', `files/${name}`))) continue;
        faces.push({
          chunk,
          weight,
          italic,
          ranges: parseUnicodeRange(range),
          load: async () => {
            loaded.push(name);
            return file(`${pkg}/files/${name}`);
          },
        });
      }
    }
  }
  return faces;
}

function setup() {
  const loaded: string[] = [];
  const store = DocStore.create();
  const assets = new AssetStore();
  const fonts = new FontManager(ck);
  fonts.addFamily({ name: 'Inter', faces: fontsourceFaces('@fontsource/inter', 'inter', loaded) });
  fonts.addFamily({
    name: 'Noto Sans SC',
    faces: fontsourceFaces('@fontsource/noto-sans-sc', 'noto-sans-sc', loaded),
  });
  const layouts = new TextLayouts(ck, store, fonts);
  const appearances = new TextAppearances(ck, store, assets);
  const registry = registerBuiltinNodeTypes(new NodeTypeRegistry()).register(createTextNodeType(layouts, appearances));
  const geometry = new GeometryCache(ck, store, registry);
  fonts.onChange(() => {
    layouts.clear();
    geometry.invalidate((n) => n.type === 'text');
  });
  return { store, assets, fonts, layouts, appearances, geometry, loaded };
}

const FAMILIES = ['Inter', 'Noto Sans SC'];

function addText(store: DocStore, text: string, patch: Partial<TextNode> = {}): TextNode {
  return store.transact('text', (tx) =>
    tx.create(
      createNode('text', {
        parent: store.root.id,
        index: store.indexOnTop(store.root.id),
        seq: 1,
        text,
        style: {
          fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
          fontSize: 40,
          fontWeight: 400,
          lineHeight: 1.4,
          letterSpacing: 0,
        },
        align: 'left',
        sizing: 'auto',
        fill: solid(rgba(0, 0, 0)),
        ...patch,
      }),
    ),
  );
}

describe('parseUnicodeRange', () => {
  it('解析单个码点和区间', () => {
    expect(parseUnicodeRange('U+0000-00FF,U+0131, u+4e00')).toEqual([
      [0x0000, 0x00ff],
      [0x0131, 0x0131],
      [0x4e00, 0x4e00],
    ]);
  });
});

describe('FontManager', () => {
  it('只加载文字用到的分片', async () => {
    const { fonts, loaded } = setup();
    await fonts.ensure(FAMILIES, 'Hello', 400);
    expect(loaded).toEqual(['inter-latin-400-normal.woff2']);

    await fonts.ensure(FAMILIES, 'Hello 你好', 400);
    expect(loaded.filter((f) => f.startsWith('inter'))).toHaveLength(1);
    const noto = loaded.filter((f) => f.startsWith('noto'));
    expect(noto.length).toBeGreaterThanOrEqual(1);
    expect(noto.length).toBeLessThanOrEqual(2);
    // 西文字符由排在前面的 Inter 负责，不应该再去加载思源黑体的拉丁分片
    expect(noto).not.toContain('noto-sans-sc-latin-400-normal.woff2');
  });

  it('同一个文件不会重复加载，粗体按字重单独加载', async () => {
    const { fonts, loaded } = setup();
    await fonts.ensure(FAMILIES, 'abc', 400);
    await fonts.ensure(FAMILIES, 'cba', 400);
    expect(loaded).toEqual(['inter-latin-400-normal.woff2']);
    await fonts.ensure(FAMILIES, 'abc', 700);
    expect(loaded).toEqual(['inter-latin-400-normal.woff2', 'inter-latin-700-normal.woff2']);
  });

  it('加载完成后通知并递增 epoch', async () => {
    const { fonts } = setup();
    let notified = 0;
    fonts.onChange(() => notified++);
    const before = fonts.epoch;
    const first = fonts.resolve(FAMILIES, '字', 400);
    expect(first.pending).toBe(true);
    await fonts.ensure(FAMILIES, '字', 400);
    await Promise.resolve();
    expect(fonts.epoch).toBeGreaterThan(before);
    expect(notified).toBeGreaterThan(0);
    expect(fonts.resolve(FAMILIES, '字', 400).pending).toBe(false);
  });
});

describe('TextLayouts', () => {
  const TEXT = 'Hi 你好，世界';

  it('中英文混排都能找到字形', async () => {
    const { store, fonts, layouts } = setup();
    const node = addText(store, TEXT);
    await fonts.ensure(FAMILIES, TEXT, 400);
    const layout = layouts.get(node);
    expect(layout.pending).toBe(false);
    expect(layout.blocks[0]!.paragraph.unresolvedCodepoints()).toEqual([]);
    expect(layout.lines).toHaveLength(1);
    expect(layout.height).toBeCloseTo(56, 0);
    expect(layout.width).toBeGreaterThan(200);
  });

  it('字体没加载完时先出结果，加载完后自动得到新的排版', async () => {
    const { store, fonts, layouts, geometry } = setup();
    const node = addText(store, '你好世界');
    const before = geometry.localBounds(node).w;
    expect(layouts.get(node).pending).toBe(true);
    await fonts.ensure(FAMILIES, '你好世界', 400);
    await Promise.resolve();
    expect(layouts.get(node).pending).toBe(false);
    const after = geometry.localBounds(node).w;
    // 四个 40 像素的汉字大约 160 宽；加载前没有字形，宽度不可能是这个数
    expect(after).toBeGreaterThan(150);
    expect(after).not.toBe(before);
  });

  it('已有完整排版时切换未加载的本机字体，加载完成前沿用旧排版不闪烁，完成后再切换', async () => {
    const { store, fonts, layouts } = setup();
    const node = addText(store, 'Hello 世界');
    await fonts.ensure(FAMILIES, 'Hello 世界', 400);
    const initial = layouts.get(node);
    expect(initial.pending).toBe(false);
    expect(initial.width).toBeGreaterThan(100);

    // 登记一个延迟加载的本机字体（与真实场景一致：origin 为 local、无 ranges）
    let resolveLoad!: (bytes: ArrayBuffer) => void;
    const interBytes = readFileSync(require.resolve('@fontsource/inter/files/inter-latin-400-normal.woff2'));
    fonts.addFamily({
      name: 'SlowLocal',
      origin: 'local',
      faces: [
        {
          chunk: 'all',
          weight: 400,
          load: () => new Promise<ArrayBuffer>((resolve) => (resolveLoad = resolve)),
        },
      ],
    });

    const switched: TextNode = {
      ...node,
      style: { ...node.style, fontFamily: { latin: 'SlowLocal', cjk: 'SlowLocal' } },
    };
    // 新字体还在加载时，直接沿用旧排版对象，不会闪成空白或塌缩
    const during = layouts.get(switched);
    expect(during).toBe(initial);
    expect(during.width).toBe(initial.width);

    // 加载完成后，fonts.epoch 递增，下一次 get 得到新排版
    let notified = 0;
    fonts.onChange(() => (notified += 1));
    resolveLoad(interBytes.buffer.slice(interBytes.byteOffset, interBytes.byteOffset + interBytes.byteLength));
    await new Promise((r) => setTimeout(r, 20));
    expect(notified).toBeGreaterThan(0);

    const after = layouts.get(switched);
    expect(after).not.toBe(initial);
    expect(after.pending).toBe(false);
    expect(after.width).toBeGreaterThan(100);
  });

  it('切换到的新字体加载失败时，通知重排并回退到兜底字体，不会卡在旧排版', async () => {
    const { store, fonts, layouts } = setup();
    const node = addText(store, 'Hello');
    await fonts.ensure(FAMILIES, 'Hello', 400);
    const initial = layouts.get(node);
    expect(initial.pending).toBe(false);

    let rejectLoad!: (err: Error) => void;
    fonts.addFamily({
      name: 'BrokenLocal',
      origin: 'local',
      faces: [
        {
          chunk: 'all',
          weight: 400,
          load: () => new Promise<ArrayBuffer>((_resolve, reject) => (rejectLoad = reject)),
        },
      ],
    });

    const switched: TextNode = {
      ...node,
      style: { ...node.style, fontFamily: { latin: 'BrokenLocal', cjk: 'BrokenLocal' } },
    };
    expect(layouts.get(switched)).toBe(initial);

    let notified = 0;
    fonts.onChange(() => (notified += 1));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    rejectLoad(new Error('load failed'));
    await new Promise((r) => setTimeout(r, 20));
    warn.mockRestore();

    expect(notified).toBeGreaterThan(0);
    const after = layouts.get(switched);
    expect(after).not.toBe(initial);
    expect(after.pending).toBe(false);
  });

  it('固定宽度正好等于一行字长时不折行（排版引擎默认把行宽向上取整再比，这里关掉了）', async () => {
    const { store, fonts, layouts } = setup();
    const words = 'Alpha item that is long';
    await fonts.ensure(FAMILIES, words + ' wrap', 400);
    const measured = addText(store, words);
    const width = layouts.caretRect(measured, words.length).x;
    // 宽度不是整数：取整后会比实际宽度大，默认的做法会把最后一个词挤下去
    expect(width % 1).not.toBe(0);
    const fixed = addText(store, words + ' wrap', { sizing: 'fixed', size: [width, 0] });
    expect(layouts.lineRange(fixed, 0)).toEqual({ start: 0, end: words.length });
    // 窄一点点就放不下了
    const narrower = addText(store, words + ' wrap', { sizing: 'fixed', size: [width - 0.05, 0] });
    expect(layouts.lineRange(narrower, 0).end).toBeLessThan(words.length);
  });

  it('光标位置随字符递增，且与点击位置互逆', async () => {
    const { store, fonts, layouts } = setup();
    const node = addText(store, TEXT);
    await fonts.ensure(FAMILIES, TEXT, 400);
    const xs = Array.from({ length: TEXT.length + 1 }, (_, i) => layouts.caretRect(node, i).x);
    for (let i = 1; i < xs.length; i++) expect(xs[i]!).toBeGreaterThan(xs[i - 1]!);
    expect(xs[0]).toBe(0);

    // 点在某个字符中间偏左，应该得到它前面的位置；偏右得到它后面的位置
    const i = TEXT.indexOf('世');
    const left = xs[i]!;
    const right = xs[i + 1]!;
    expect(layouts.offsetAt(node, left + (right - left) * 0.25, 20)).toBe(i);
    expect(layouts.offsetAt(node, left + (right - left) * 0.75, 20)).toBe(i + 1);
    expect(layouts.offsetAt(node, 99999, 20)).toBe(TEXT.length);
    expect(layouts.offsetAt(node, -50, 20)).toBe(0);
  });

  it('汉字是等宽的：每个字的选区矩形宽度等于字号', async () => {
    const { store, fonts, layouts } = setup();
    const node = addText(store, '你好世界');
    await fonts.ensure(FAMILIES, '你好世界', 400);
    for (let i = 0; i < 4; i++) {
      const [rect] = layouts.selectionRects(node, i, i + 1);
      expect(rect!.w).toBeCloseTo(40, 0);
    }
    expect(layouts.selectionRects(node, 2, 2)).toEqual([]);
  });

  it('换行符产生新行；空行和末尾空行上也有光标位置', async () => {
    const { store, fonts, layouts } = setup();
    const text = '第一行\n\n第三行\n';
    const node = addText(store, text);
    await fonts.ensure(FAMILIES, text, 400);
    const layout = layouts.get(node);
    expect(layout.lines).toHaveLength(4);
    const ys = [0, 4, 5, text.length].map((offset) => layouts.caretRect(node, offset).y);
    expect(ys[0]).toBeCloseTo(0, 0);
    expect(ys[1]).toBeCloseTo(56, 0);
    expect(ys[2]).toBeCloseTo(112, 0);
    expect(ys[3]).toBeCloseTo(168, 0);
    expect(layouts.caretRect(node, 4).x).toBe(0);
  });

  it('空文本也有一行的高度和一个光标位置', async () => {
    const { store, fonts, layouts } = setup();
    const node = addText(store, '');
    await fonts.ensure(FAMILIES, '', 400);
    const caret = layouts.caretRect(node, 0);
    expect(caret.h).toBeCloseTo(56, 0);
    expect(layouts.offsetAt(node, 10, 10)).toBe(0);
  });

  it('固定宽度时自动折行，上下移动光标保持横坐标', async () => {
    const { store, fonts, layouts } = setup();
    const text = '春眠不觉晓处处闻啼鸟夜来风雨声花落知多少';
    const node = addText(store, text, { sizing: 'fixed', size: [205, 0] });
    await fonts.ensure(FAMILIES, text, 400);
    const layout = layouts.get(node);
    expect(layout.width).toBe(205);
    expect(layout.lines).toHaveLength(4);
    expect(layout.lines.map((l) => l.startIndex)).toEqual([0, 5, 10, 15]);

    // 从第一行第 2 个字后面往下移，应该落到第二行第 2 个字后面
    const x = layouts.caretRect(node, 2).x;
    expect(layouts.verticalMove(node, 2, 1, x)).toBe(7);
    expect(layouts.verticalMove(node, 7, -1, x)).toBe(2);
    // 第一行再往上到开头，最后一行再往下到结尾
    expect(layouts.verticalMove(node, 2, -1, x)).toBe(0);
    expect(layouts.verticalMove(node, 17, 1, x)).toBe(text.length);
  });

  it('只是移动节点不会重新排版', async () => {
    const { store, fonts, layouts } = setup();
    const node = addText(store, 'abc');
    await fonts.ensure(FAMILIES, 'abc', 400);
    const first = layouts.get(node);
    const moved = store.transact('move', (tx) => tx.update(node.id, { transform: [1, 0, 0, 1, 50, 60] })) as TextNode;
    expect(layouts.get(moved)).toBe(first);
    const edited = store.transact('edit', (tx) => tx.update(node.id, { text: 'abcd' })) as TextNode;
    expect(layouts.get(edited)).not.toBe(first);
  });

  it('粗体比常规体宽', async () => {
    const { store, fonts, layouts } = setup();
    const text = 'Wide words';
    const regular = addText(store, text);
    const bold = addText(store, text, { style: { ...regular.style, fontWeight: 700 } });
    await fonts.ensure(FAMILIES, text, 400);
    await fonts.ensure(FAMILIES, text, 700);
    expect(layouts.get(bold).width).toBeGreaterThan(layouts.get(regular).width);
  });

  it('表情符号这类代理对不会把光标卡在半个字符上', async () => {
    const { store, fonts, layouts } = setup();
    const text = 'a😀b';
    const node = addText(store, text);
    await fonts.ensure(FAMILIES, text, 400);
    const afterA = layouts.caretRect(node, 1).x;
    const afterB = layouts.caretRect(node, text.length).x;
    expect(Number.isFinite(layouts.caretRect(node, 3).x)).toBe(true);
    expect(afterB).toBeGreaterThan(afterA);
  });
});

describe('字符级样式', () => {
  it('字号都一样时每行一样高；有更大的字时那一行跟着长高，光标的高度按各自的行算', async () => {
    const { store, fonts, layouts } = setup();
    const node = addText(store, '中文 English\nbig line\nlast', {
      style: { ...addText(store, '').style, fontSize: 20 },
    });
    await fonts.ensure(FAMILIES, node.text, 400);
    await Promise.resolve();
    const even = layouts.get(store.require(node.id) as TextNode);
    expect(even.lineHeights.map((h) => Math.round(h))).toEqual([28, 28, 28]);

    store.transact('big', (tx) => tx.update(node.id, setCharacterStyle(node, 11, 14, { fontSize: 40 })));
    const grown = store.require(node.id) as TextNode;
    await ensureTextFonts(fonts, grown);
    await Promise.resolve();
    const layout = layouts.get(grown);
    expect(layout.lineHeights[1]!).toBeCloseTo(56, 0);
    expect(layout.lineTops[2]!).toBeCloseTo(layout.lineTops[1]! + layout.lineHeights[1]!, 5);
    expect(layout.height).toBeCloseTo(
      layout.lineHeights.reduce((a, b) => a + b, 0),
      5,
    );
    const caret = layouts.caretRect(grown, 20);
    expect(caret.y).toBeCloseTo(layout.lineTops[2]!, 5);
    expect(caret.h).toBeCloseTo(layout.lineHeights[2]!, 5);
  });

  it('斜体加载斜体文件；中文字体没有斜体就用正体', async () => {
    const { store, fonts, loaded } = setup();
    const node = addText(store, 'Hi 你');
    const italic = { ...node, ...setCharacterStyle(node, 0, 4, { italic: true }) } as TextNode;
    await ensureTextFonts(fonts, italic);
    expect(loaded.some((name) => name.startsWith('inter-latin-400-italic'))).toBe(true);
    expect(loaded.some((name) => name.includes('italic') && name.startsWith('noto'))).toBe(false);
    expect(fonts.hasItalic('Inter')).toBe(true);
    expect(fonts.hasItalic('Noto Sans SC')).toBe(false);
  });

  it('粗细、颜色、下划线不同的字排在同一段里，宽度跟着变', async () => {
    const { store, fonts, layouts } = setup();
    const node = addText(store, 'Hello world');
    await fonts.ensure(FAMILIES, node.text, 400);
    await Promise.resolve();
    const plain = layouts.get(store.require(node.id) as TextNode).width;
    store.transact('bold', (tx) =>
      tx.update(node.id, setCharacterStyle(node, 6, 11, { fontWeight: 700, underline: true, color: rgba(1, 0, 0) })),
    );
    const styled = store.require(node.id) as TextNode;
    await ensureTextFonts(fonts, styled);
    await Promise.resolve();
    expect(layouts.get(styled).width).toBeGreaterThan(plain);
    expect(layouts.get(styled).pending).toBe(false);
  });
});

describe('文本节点的几何', () => {
  it('轮廓是整个文本框，点在字间空白处也能命中', async () => {
    const { store, fonts, geometry } = setup();
    const text = 'A B';
    const node = addText(store, text);
    await fonts.ensure(FAMILIES, text, 400);
    await Promise.resolve();
    const bounds = geometry.localBounds(store.require(node.id));
    expect(bounds.h).toBeCloseTo(56, 0);
    expect(geometry.hitTest(bounds.w / 2, 28, [store.root.id], 0)?.id).toBe(node.id);
    expect(geometry.hitTest(bounds.w + 20, 28, [store.root.id], 0)).toBeNull();
  });
});

describe('保真外观', () => {
  /** 把一个 1 × 1 的方块字形放进资源库，返回带保真外观的文本 */
  async function frozen(env: ReturnType<typeof setup>): Promise<TextNode> {
    const square = [0, 0, 0, 1, 1, 0, 1, 1, 1, 1, 0, 1, 4];
    const meta = await env.assets.add(encodeGlyphLibrary([square]), { mime: GLYPH_LIBRARY_MIME, width: 0, height: 0 });
    const node = addText(env.store, 'AB', { size: [100, 50] });
    // 字号 10 的两个方块，基线在 y = 30；字形 y 向上，所以纵向乘 -10
    const appearance = {
      runs: [{ library: meta.id, matrix: [10, 0, 0, -10] as const, glyphs: [0, 5, 30, 0, 20, 30] }],
      basis: textAppearanceBasis(node),
      baseline: 30,
    };
    env.store.transact('freeze', (tx) => tx.update(node.id, { appearance }));
    return env.store.require(node.id) as TextNode;
  }

  it('按字形库里的轮廓和记录的位置拼出路径', async () => {
    const env = setup();
    const node = await frozen(env);
    const [only, ...rest] = env.appearances.paths(node)!;
    expect(rest).toHaveLength(0);
    expect(only!.color).toBeNull();
    expect(Array.from(only!.path.computeTightBounds())).toEqual([5, 20, 30, 30]);
    // 文本框就是原文件里的范围，和我们的排版结果无关
    expect(env.geometry.localBounds(node)).toEqual({ x: 0, y: 0, w: 100, h: 50 });
  });

  it('一行字中间换了颜色：按颜色分成几条路径', async () => {
    const env = setup();
    const node = await frozen(env);
    const [run] = node.appearance!.runs;
    const red = rgba(1, 0, 0);
    const runs = [
      { ...run!, glyphs: run!.glyphs.slice(0, 3) },
      { ...run!, glyphs: run!.glyphs.slice(3), color: red },
    ];
    env.store.transact('color', (tx) => tx.update(node.id, { appearance: { ...node.appearance!, runs } }));
    const paths = env.appearances.paths(env.store.require(node.id) as TextNode)!;
    expect(paths.map((p) => p.color)).toEqual([null, red]);
    expect(Array.from(paths[1]!.path.computeTightBounds())).toEqual([20, 20, 30, 30]);
  });

  it('文字改过之后改用正常排版', async () => {
    const env = setup();
    const node = await frozen(env);
    await env.fonts.ensure(FAMILIES, 'ABC', 400);
    env.store.transact('type', (tx) => tx.update(node.id, { text: 'ABC' }));
    const edited = env.store.require(node.id) as TextNode;
    expect(env.geometry.localBounds(edited).w).toBe(env.layouts.get(edited).width);
  });

  it('字形库缺失时也改用正常排版', async () => {
    const env = setup();
    const node = await frozen(env);
    env.assets.replaceAll([]);
    expect(env.appearances.paths(node)).toBeNull();
  });
});

describe('中英文自动间距', () => {
  it('汉字和西文之间多出四分之一个字宽，光标、选区跟着挪；不开时不变', async () => {
    const env = setup();
    const text = '中文Inter中文';
    const plain = addText(env.store, text);
    const spaced = addText(env.store, text, { autoSpace: true });
    await ensureTextFonts(env.fonts, spaced);
    await Promise.resolve();
    const a = env.layouts.get(env.store.require(plain.id) as TextNode);
    const b = env.layouts.get(env.store.require(spaced.id) as TextNode);
    // 字号 40：两处空隙，各 10
    expect(b.width - a.width).toBeCloseTo(20, 0);
    const caret = (node: TextNode, i: number) => env.layouts.caretRect(env.store.require(node.id) as TextNode, i).x;
    // "I" 前面多了一个空隙，"中"（第二组）前面多了两个
    expect(caret(spaced, 2) - caret(plain, 2)).toBeCloseTo(10, 0);
    expect(caret(spaced, 7) - caret(plain, 7)).toBeCloseTo(20, 0);
    // 字没变，字形也都找得到
    expect(b.pending).toBe(false);
    for (const block of b.blocks) expect(block.paragraph.unresolvedCodepoints()).toEqual([]);
  });

  it('空隙在两个字之间：行首的字不往右挪；正好在空隙处折行时去掉这处空隙', async () => {
    const env = setup();
    const node = addText(env.store, '中A', { autoSpace: true });
    await ensureTextFonts(env.fonts, node);
    await Promise.resolve();
    const fresh = env.store.require(node.id) as TextNode;
    expect(env.layouts.caretRect(fresh, 0).x).toBeCloseTo(0, 5);
    // 字号 40："中"宽 40，空隙 10
    expect(env.layouts.selectionRects(fresh, 1, 2)[0]!.x).toBeCloseTo(50, 0);
    // 点在空隙上：落在两个字之间
    expect(env.layouts.offsetAt(fresh, 45, 20)).toBe(1);

    // 固定宽度 60：放得下"中"和空隙放不下"A"，在空隙处折行；第二行从"A"开始，不缩进
    const narrow = addText(env.store, '中A', { autoSpace: true, sizing: 'fixed', size: [60, 0] });
    await Promise.resolve();
    const wrapped = env.store.require(narrow.id) as TextNode;
    const layout = env.layouts.get(wrapped);
    expect(layout.lines).toHaveLength(2);
    expect(env.layouts.caretRect(wrapped, 1).x).toBeCloseTo(0, 0);
    expect(layout.blocks[0]!.gaps).toEqual([]);
  });

  it('有字符级样式时也按样式分段再切开，样式不丢', async () => {
    const env = setup();
    const node = addText(env.store, '粗Bold', {
      autoSpace: true,
      spans: [{ start: 1, end: 5, style: { fontWeight: 700 } }],
    });
    await ensureTextFonts(env.fonts, node);
    await Promise.resolve();
    const plain = addText(env.store, '粗Bold', { spans: [{ start: 1, end: 5, style: { fontWeight: 700 } }] });
    const a = env.layouts.get(env.store.require(plain.id) as TextNode);
    const b = env.layouts.get(env.store.require(node.id) as TextNode);
    expect(b.width - a.width).toBeCloseTo(10, 0);
  });
});

describe('段落样式', () => {
  /** 一个三段的固定宽度文本 */
  async function three(paragraphs: TextNode['paragraphs'], text = 'alpha\nbeta\ngamma') {
    const env = setup();
    const node = addText(env.store, text, { sizing: 'fixed', size: [400, 0], paragraphs });
    await ensureTextFonts(env.fonts, node);
    await Promise.resolve();
    return { ...env, node: env.store.require(node.id) as TextNode };
  }

  it('每段单独对齐；段前段后距只加在段与段之间', async () => {
    const { layouts, node } = await three([null, { align: 'right', spaceBefore: 10, spaceAfter: 20 }]);
    const layout = layouts.get(node);
    const [a, b, c] = layout.blocks;
    expect(a!.y).toBe(0);
    expect(b!.y).toBeCloseTo(a!.height + 10, 5);
    expect(c!.y).toBeCloseTo(b!.y + b!.height + 20, 5);
    expect(layout.height).toBeCloseTo(c!.y + c!.height, 5);
    // 第二段右对齐：光标在段末时贴着右边
    expect(layouts.caretRect(node, 10).x).toBeCloseTo(400, 0);
    expect(layouts.caretRect(node, 0).x).toBe(0);
    // 光标的纵坐标跟着段落挪
    expect(layouts.caretRect(node, 11).y).toBeCloseTo(c!.y, 5);
    // 点在两段之间的空隙里，算离得近的那一段
    // （第二段右对齐，点在最左边就是这一段的开头）
    expect(layouts.offsetAt(node, 0, b!.y + b!.height + 2)).toBe(6);
    expect(layouts.offsetAt(node, 400, b!.y + b!.height + 2)).toBe(10);
    expect(layouts.offsetAt(node, 0, c!.y - 2)).toBe(11);
  });

  it('左缩进把整段往右挪，首行缩进只挪第一行', async () => {
    const text = 'aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj';
    const { layouts, node } = await three([{ indent: 30, firstLine: 50 }], text);
    const layout = layouts.get(node);
    expect(layout.lines.length).toBeGreaterThan(1);
    expect(layouts.caretRect(node, 0).x).toBeCloseTo(80, 0);
    const second = layout.lines[1]!.startIndex;
    expect(layouts.caretRect(node, second).x).toBeCloseTo(30, 0);
    // 点在缩进出来的空白里，落到这一行的开头
    expect(layouts.offsetAt(node, 5, 10)).toBe(0);
    // 首行缩进不影响字符位置
    expect(layouts.selectionRects(node, 0, 4)[0]!.x).toBeCloseTo(80, 0);
  });

  it('列表：符号和编号排在缩进出来的那一档里，文字从下一档开始；编号按段数', async () => {
    const { layouts, node } = await three([{ list: 'number' }, { list: 'number' }, { list: 'bullet', level: 1 }]);
    const layout = layouts.get(node);
    const [a, b, c] = layout.blocks;
    expect(a!.marker!.text).toBe('1.');
    expect(b!.marker!.text).toBe('2.');
    expect(c!.marker!.text).toBe('◦');
    // 字号 40：第一级文字从 72 开始，符号右边缘在 52；第二级再多一档
    expect(layouts.caretRect(node, 0).x).toBeCloseTo(72, 0);
    expect(a!.marker!.x + a!.marker!.paragraph.getMaxIntrinsicWidth()).toBeCloseTo(52, 0);
    expect(layouts.caretRect(node, 11).x).toBeCloseTo(144, 0);
    // 符号的基线和第一行对齐
    const markerBaseline = a!.marker!.y + a!.marker!.paragraph.getLineMetrics()[0]!.baseline;
    expect(markerBaseline).toBeCloseTo(layout.lines[0]!.baseline, 3);
  });

  it('空的一段也有一行和光标位置；自动宽度按最宽的一段（连同缩进）算', async () => {
    const env = setup();
    const node = addText(env.store, 'ab\n\ncd', { paragraphs: [null, null, { indent: 100 }] });
    await ensureTextFonts(env.fonts, node);
    await Promise.resolve();
    const fresh = env.store.require(node.id) as TextNode;
    const layout = env.layouts.get(fresh);
    expect(layout.lines).toHaveLength(3);
    expect(env.layouts.caretRect(fresh, 3).y).toBeCloseTo(layout.lineTops[1]!, 5);
    expect(layout.width).toBeGreaterThan(100 + env.layouts.caretRect(fresh, 6).x - env.layouts.caretRect(fresh, 4).x);
  });

  it('右缩进让右对齐的字离开右边；自动宽度的文本框连同右缩进一起变宽', async () => {
    const { layouts, node } = await three([{ align: 'right', indentRight: 40 }]);
    expect(layouts.caretRect(node, 5).x).toBeCloseTo(360, 0);
    expect(layouts.get(node).blocks[0]!.width).toBe(360);

    const env = setup();
    const plain = addText(env.store, 'abc');
    const wide = addText(env.store, 'abc', { paragraphs: [{ indentRight: 50 }] });
    await ensureTextFonts(env.fonts, wide);
    await Promise.resolve();
    const a = env.layouts.get(env.store.require(plain.id) as TextNode);
    const b = env.layouts.get(env.store.require(wide.id) as TextNode);
    expect(b.width - a.width).toBeCloseTo(50, 0);
  });

  it('每段自己的行高：这一段的行跟着变高，别的段不变', async () => {
    const text = 'aaaa bbbb cccc dddd eeee ffff gggg hhhh iiii jjjj\nkk\nmm';
    const { layouts, node } = await three([null, { lineHeight: 3 }], text);
    const layout = layouts.get(node);
    const [a, b, c] = layout.blocks;
    // 字号 40：默认行高 1.4 是每行 56，第二段 3 倍是 120
    expect(a!.height / a!.lines.length).toBeCloseTo(56, 0);
    expect(b!.height).toBeCloseTo(120, 0);
    expect(c!.height).toBeCloseTo(56, 0);
    // 光标的高度也按这一段的行高
    expect(layouts.caretRect(node, text.indexOf('kk')).h).toBeCloseTo(120, 0);
  });

  it('编号可以另起，项目符号可以换成自己的字', async () => {
    const { layouts, node } = await three([
      { list: 'number', listStart: 7 },
      { list: 'number' },
      { list: 'bullet', bullet: '★' },
    ]);
    expect(layouts.get(node).blocks.map((b) => b.marker?.text)).toEqual(['7.', '8.', '★']);
  });

  it('列表符号的字体也会预先加载', async () => {
    const env = setup();
    const node = addText(env.store, '中文', { paragraphs: [{ list: 'bullet' }] });
    await ensureTextFonts(env.fonts, node);
    await Promise.resolve();
    const layout = env.layouts.get(env.store.require(node.id) as TextNode);
    expect(layout.pending).toBe(false);
    expect(layout.blocks[0]!.marker!.paragraph.unresolvedCodepoints()).toEqual([]);
  });
});

describe('渐变文字', () => {
  it('字的形状不变，颜色换成渐变：左边的字偏红、右边的偏蓝，字以外的地方不画', async () => {
    const env = setup();
    const node = addText(env.store, 'MMMMMMMM', {
      fill: solid(rgba(0, 1, 0)),
      fillGradient: {
        type: 'gradient',
        kind: 'linear',
        start: { x: 0, y: 0.5 },
        end: { x: 1, y: 0.5 },
        stops: [
          { offset: 0, color: rgba(1, 0, 0) },
          { offset: 1, color: rgba(0, 0, 1) },
        ],
      },
    });
    await ensureTextFonts(env.fonts, node);
    const renderer = new Renderer(
      ck,
      {} as HTMLCanvasElement,
      env.store,
      createTextRegistry(env),
      env.geometry,
      new ImageCache(ck, env.assets),
    );
    const box = env.geometry.localBounds(env.store.get(node.id)!);
    const width = Math.ceil(box.w);
    const height = Math.ceil(box.h);
    const bitmap = renderer.renderToBitmap(node.id, width, height)!;
    // 每一列画上了的像素平均颜色
    const column = (x0: number, x1: number) => {
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let y = 0; y < bitmap.height; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * bitmap.width + x) * 4;
          if (bitmap.data[i + 3]! < 250) continue;
          r += bitmap.data[i]!;
          g += bitmap.data[i + 1]!;
          b += bitmap.data[i + 2]!;
          n++;
        }
      }
      return { r: r / n, g: g / n, b: b / n, n };
    };
    const left = column(0, Math.floor(bitmap.width * 0.15));
    const right = column(Math.floor(bitmap.width * 0.85), bitmap.width);
    expect(left.n).toBeGreaterThan(20);
    expect(left.r).toBeGreaterThan(200);
    expect(left.b).toBeLessThan(60);
    expect(right.b).toBeGreaterThan(200);
    expect(right.r).toBeLessThan(60);
    // 原来的绿色一点都没剩
    expect(left.g + right.g).toBeLessThan(5);
    // 字和字之间（M 的上方空白）是透明的
    let clear = 0;
    for (let i = 3; i < bitmap.data.length; i += 4) if (bitmap.data[i] === 0) clear++;
    expect(clear).toBeGreaterThan(bitmap.width * bitmap.height * 0.2);
  });
});

/** 测试里的文字节点类型表（和 setup 里那份一样，渲染器要用） */
function createTextRegistry(env: ReturnType<typeof setup>) {
  return registerBuiltinNodeTypes(new NodeTypeRegistry()).register(createTextNodeType(env.layouts, env.appearances));
}

describe('按画面上的行找开头结尾', () => {
  it('折行的文字：Home / End 到这一行的开头、结尾，结尾不含折行处的空格；最后一行到段尾', async () => {
    const { store, fonts, layouts } = setup();
    const text = 'alpha beta gamma delta\nnext';
    const node = addText(store, text, { sizing: 'fixed', size: [200, 0] });
    await fonts.ensure(FAMILIES, text, 400);
    const layout = layouts.get(node);
    // 第一段折成至少两行
    const firstParagraphLines = layout.lines.filter((l) => l.startIndex < 22);
    expect(firstParagraphLines.length).toBeGreaterThanOrEqual(2);
    const second = firstParagraphLines[1]!;
    const range = layouts.lineRange(node, second.startIndex + 1);
    expect(range.start).toBe(second.startIndex);
    // 第一行：到折行处的空格前面
    const first = layouts.lineRange(node, 1);
    expect(first.start).toBe(0);
    expect(text[first.end]).toBe(' ');
    expect(text.slice(0, first.end).endsWith(' ')).toBe(false);
    // 段落的最后一行到段尾（换行符前面）；第二段整段是一行
    expect(layouts.lineRange(node, 21).end).toBe(22);
    expect(layouts.lineRange(node, 24)).toEqual({ start: 23, end: 27 });
  });
});

describe('上标、下标', () => {
  it('上标的字按缩小的字号占位置、画的时候抬高：后面的字照常往后排', async () => {
    const { store, fonts, layouts } = setup();
    const plain = addText(store, 'mc2x');
    const raised = addText(store, 'mc2x', { spans: [{ start: 2, end: 3, style: { script: 'super' } }] });
    await fonts.ensure(FAMILIES, 'mc2x', 400);
    // 没有上标时没有另外画的字
    expect(layouts.get(plain).scripts).toHaveLength(0);
    const layout = layouts.get(raised);
    expect(layout.scripts).toHaveLength(1);
    const run = layout.scripts[0]!;
    // 字号缩小到 0.65，基线抬高 0.35 个原字号
    expect(run.font.getSize()).toBeCloseTo(40 * 0.65, 3);
    const baseline = layout.lines[0]!.baseline;
    expect(run.positions[1]).toBeCloseTo(baseline - 40 * 0.35, 0);
    // "2" 变窄了，后面的 x 往左挪：比不缩小时近
    const width = (n: typeof plain, i: number) => layouts.caretRect(n, i + 1).x - layouts.caretRect(n, i).x;
    expect(width(raised, 2)).toBeCloseTo(width(plain, 2) * 0.65, 0);
    expect(width(raised, 3)).toBeCloseTo(width(plain, 3), 1);
  });

  it('下标往下降，整段都是上标时也按上标排', async () => {
    const { store, fonts, layouts } = setup();
    const lowered = addText(store, 'H2O', { spans: [{ start: 1, end: 2, style: { script: 'sub' } }] });
    const all = addText(store, 'TM', { style: { ...addText(store, '').style, script: 'super' } });
    await fonts.ensure(FAMILIES, 'H2OTM', 400);
    const layout = layouts.get(lowered);
    expect(layout.scripts[0]!.positions[1]).toBeCloseTo(layout.lines[0]!.baseline + 40 * 0.15, 0);
    expect(layouts.get(all).scripts).toHaveLength(1);
  });
});

describe('标点挤压、行首禁则、悬挂缩进', () => {
  it('标点挤压：连着的两个全角标点挤掉半个字，标点本身不动、后面的字往前挪；没打开时不挤', async () => {
    const { store, fonts, layouts } = setup();
    const plain = addText(store, '国。「国');
    const squeezed = addText(store, '国。「国', { squeezePunctuation: true });
    await fonts.ensure(FAMILIES, '国。「国', 400);
    const xs = (n: TextNode) => [0, 1, 2, 3, 4].map((i) => Math.round(layouts.caretRect(n, i).x));
    expect(xs(plain)).toEqual([0, 40, 80, 120, 160]);
    expect(xs(squeezed)).toEqual([0, 40, 60, 100, 140]);
  });

  it('挤压的标点落在行尾时不挤（下一行开头的标点前面本来就没有空白）', async () => {
    const { store, fonts, layouts } = setup();
    const node = addText(store, '一二三。「四', { squeezePunctuation: true, sizing: 'fixed', size: [160, 0] });
    await fonts.ensure(FAMILIES, node.text, 400);
    const layout = layouts.get(node);
    expect(layout.lines.map((l) => l.startIndex)).toEqual([0, 4]);
    // 第一行四个字整整 160，句号没有被挤
    expect(Math.round(layout.lines[0]!.width)).toBe(160);
  });

  it('行首禁则：间隔号、波浪号不会排到行首，前一个字跟着它到下一行', async () => {
    const { store, fonts, layouts } = setup();
    const dot = addText(store, '一二三四五·六', { sizing: 'fixed', size: [200, 0] });
    const wave = addText(store, '一二三四五～六', { sizing: 'fixed', size: [200, 0] });
    await fonts.ensure(FAMILIES, '一二三四五·～六', 400);
    expect(layouts.get(dot).lines.map((l) => l.startIndex)).toEqual([0, 4]);
    expect(layouts.get(wave).lines.map((l) => l.startIndex)).toEqual([0, 4]);
    // 加了看不见的连接符，光标位置照常：第二行开头在"五"前面
    expect(layouts.caretRect(dot, 4).x).toBe(0);
    expect(layouts.caretRect(dot, 6).x).toBeGreaterThan(layouts.caretRect(dot, 5).x);
  });

  it('悬挂缩进：第一行往左伸出去到左缩进减首行缩进，其余几行在左缩进处；交界处的光标在第二行开头', async () => {
    const { store, fonts, layouts } = setup();
    const text = '一二三四五六七八九十甲乙丙丁戊';
    const node = addText(store, text, {
      sizing: 'fixed',
      size: [300, 0],
      paragraphs: [{ indent: 80, firstLine: -80 }],
    });
    await fonts.ensure(FAMILIES, text, 400);
    const layout = layouts.get(node);
    // 第一行从 0 开始、宽 300（七个字放得下），其余几行从 80 开始、宽 220（五个字）
    expect(layout.lines.map((l) => l.startIndex)).toEqual([0, 7, 12]);
    expect(layouts.caretRect(node, 0).x).toBe(0);
    expect(layouts.caretRect(node, 7).x).toBeCloseTo(80, 0);
    expect(layouts.caretRect(node, 7).y).toBeCloseTo(layout.lineTops[1]!, 0);
    expect(layouts.caretRect(node, 12).x).toBeCloseTo(80, 0);
    // 点第二行的开头附近得到第二行的位置
    expect(layouts.offsetAt(node, 85, layout.lineTops[1]! + 10)).toBe(7);
    // 段落只有一行时整段往左伸出去
    const short = addText(store, '短句', { paragraphs: [{ indent: 80, firstLine: -80 }] });
    await fonts.ensure(FAMILIES, '短句', 400);
    expect(layouts.caretRect(short, 0).x).toBe(0);
  });
});

describe('后备字体（符号、表情）', () => {
  it('西文、中文字体里没有的字由后备字体画：盲文、箭头、表情都找得到字形；后备字体不出现在字体菜单里', async () => {
    const env = setup();
    env.fonts.addFamily({
      name: 'Noto Sans Symbols 2',
      faces: fontsourceFaces('@fontsource/noto-sans-symbols-2', 'noto-sans-symbols-2', env.loaded),
    });
    env.fonts.addFamily({
      name: 'Noto Emoji',
      faces: fontsourceFaces('@fontsource/noto-emoji', 'noto-emoji', env.loaded),
    });
    // 盲文和补充箭头只在符号字体里有，表情只在表情字体里有
    const text = 'A⠿🠖😀中';
    const without = addText(env.store, text);
    await env.fonts.ensure(FAMILIES, text, 400);
    // 没设后备字体时这三个字找不到字形
    expect(env.layouts.get(without).blocks[0]!.paragraph.unresolvedCodepoints().length).toBe(3);

    env.fonts.setFallbacks(['Noto Sans Symbols 2', 'Noto Emoji']);
    env.layouts.clear();
    await env.fonts.ensure(FAMILIES, text, 400);
    const withFallbacks = addText(env.store, text);
    const layout = env.layouts.get(withFallbacks);
    expect(layout.pending).toBe(false);
    expect(layout.blocks[0]!.paragraph.unresolvedCodepoints()).toEqual([]);
    expect(env.loaded.some((name) => name.startsWith('noto-sans-symbols-2-'))).toBe(true);
    expect(env.loaded.some((name) => name.startsWith('noto-emoji-'))).toBe(true);
    // 认字体文件（导出时用）也带上后备字体
    expect(env.fonts.loadedFaces(FAMILIES, 400).some((face) => face.family === 'Noto Emoji')).toBe(true);
    expect(env.fonts.familyNames()).toEqual(['Inter', 'Noto Sans SC']);
  });
});

describe('彩色表情', () => {
  /** 假的彩色表情来源用的图：一张纯红的正方形 */
  function redSquare(): Uint8Array {
    const surface = ck.MakeSurface(16, 16)!;
    surface.getCanvas().clear(ck.Color(255, 0, 0, 1));
    const image = surface.makeImageSnapshot();
    const png = image.encodeToBytes()!;
    image.delete();
    surface.delete();
    return png;
  }

  async function emojiEnv(text: string, patch: Partial<TextNode> = {}, color = true) {
    const env = setup();
    env.fonts.addFamily({
      name: 'Noto Emoji',
      faces: fontsourceFaces('@fontsource/noto-emoji', 'noto-emoji', env.loaded),
    });
    env.fonts.setFallbacks(['Noto Emoji']);
    const asked: string[] = [];
    const png = redSquare();
    if (color) {
      env.fonts.setColorEmoji({
        png: (cluster) => {
          asked.push(cluster);
          return png;
        },
      });
    }
    await env.fonts.ensure(FAMILIES, text, 400);
    const node = addText(env.store, text, patch);
    return { ...env, node: env.store.get(node.id) as TextNode, asked, png };
  }

  /** 画出来，数一数红的、深色的像素，以及某一点的颜色 */
  function paint(layout: ReturnType<TextLayouts['get']>, at: { x: number; y: number }, dx = 0) {
    const surface = ck.MakeSurface(400, 120)!;
    const canvas = surface.getCanvas();
    canvas.clear(ck.WHITE);
    canvas.translate(dx, 10);
    drawTextLayout(canvas, layout);
    const image = surface.makeImageSnapshot();
    const pixels = image.readPixels(0, 0, {
      width: 400,
      height: 120,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array;
    image.delete();
    surface.delete();
    let red = 0;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i]! > 200 && pixels[i + 1]! < 60) red += 1;
    const k = (Math.round(at.y + 10) * 400 + Math.round(at.x + dx)) * 4;
    return { red, center: [pixels[k]!, pixels[k + 1]!, pixels[k + 2]!] };
  }

  it('表情的单色字形换成位图，摆在单色字形墨迹的位置、一样大；★ 这类默认按文字显示的不换', async () => {
    const env = await emojiEnv('A😀★B');
    const layout = env.layouts.get(env.node);
    expect(layout.straight).toBe(true);
    expect(layout.emoji.map((e) => e.cluster)).toEqual(['😀']);
    expect(env.asked).toEqual(['😀']);
    const [emoji] = layout.emoji;
    // 和单色字形一样大：边长接近一个字号（40）
    expect(emoji!.square.side).toBeGreaterThan(30);
    expect(emoji!.square.side).toBeLessThan(50);
    // 在 A 后面、★ 前面；中心在基线上方
    const middle = emoji!.x + emoji!.square.x + emoji!.square.side / 2;
    expect(middle).toBeGreaterThan(env.layouts.caretRect(env.node, 1).x);
    expect(middle).toBeLessThan(env.layouts.caretRect(env.node, 3).x);
    const centerY = emoji!.y + emoji!.square.y + emoji!.square.side / 2;
    expect(centerY).toBeLessThan(emoji!.y);
    // 画出来：正方形是红的，红的面积就是这个正方形
    const drawn = paint(layout, { x: middle, y: centerY });
    expect(drawn.center).toEqual([255, 0, 0]);
    expect(drawn.red).toBeGreaterThan(emoji!.square.side ** 2 * 0.9);
    expect(drawn.red).toBeLessThan((emoji!.square.side + 2) ** 2);

    // 没设彩色表情时照旧画单色的字形，排版一样
    const mono = await emojiEnv('A😀★B', {}, false);
    const monoLayout = mono.layouts.get(mono.node);
    expect(monoLayout.emoji).toEqual([]);
    expect(monoLayout.straight).toBe(false);
    expect(mono.layouts.caretRect(mono.node, 3)).toEqual(env.layouts.caretRect(env.node, 3));
    expect(paint(monoLayout, { x: middle, y: centerY }).red).toBe(0);
  });

  it('国旗：两个区域指示符合成一面旗，画在两个字的正中', async () => {
    const env = await emojiEnv('A🇨🇳B');
    const layout = env.layouts.get(env.node);
    expect(layout.emoji.map((e) => e.cluster)).toEqual(['🇨🇳']);
    expect(env.asked).toEqual(['🇨🇳']);
    const [flag] = layout.emoji;
    // 正中在两个字（🇨 从 1 到 3，🇳 从 3 到 5）的中间：A 后面那个位置和 B 前面那个位置之间的正中附近
    const left = env.layouts.caretRect(env.node, 1).x;
    const right = env.layouts.caretRect(env.node, 5).x;
    // 国旗是一个字：光标只停在它前后，旗后面的位置照常
    expect(right).toBeGreaterThan(left + 40);
    expect(flag!.x).toBeCloseTo((left + right) / 2, 0);
    // 旗和两个带框字母一样高，不比两个字加起来宽
    expect(flag!.square.side).toBeLessThan(right - left);
    const shaper = new TextShaper(ck, env.layouts, env.fonts, env.appearances);
    const shaped = shaper.shape(env.node);
    if (shaped === 'raster') throw new Error('raster');
    expect(shaped.emoji.map((e) => e.cluster)).toEqual(['🇨🇳']);
    expect(shaped.emoji[0]!.x).toBeCloseTo(flag!.x, 3);
    expect(shaped.runs.flatMap((run) => run.text).join('')).toBe('AB');
    shaper.dispose();
  });

  it('导出用的字：表情从字里拿出来，单独给出位置和 PNG；竖排时表情立着', async () => {
    const env = await emojiEnv('A😀B');
    const shaper = new TextShaper(ck, env.layouts, env.fonts, env.appearances);
    const shaped = shaper.shape(env.node);
    if (shaped === 'raster') throw new Error('raster');
    expect(shaped.runs.flatMap((run) => run.text).join('')).toBe('AB');
    expect(shaped.emoji).toHaveLength(1);
    const [emoji] = shaped.emoji;
    const [onCanvas] = env.layouts.get(env.node).emoji;
    expect(emoji!.at).toBe(1);
    expect(emoji!.png).toBe(env.png);
    expect(emoji!.x).toBeCloseTo(onCanvas!.x, 3);
    expect(emoji!.y).toBeCloseTo(onCanvas!.y, 3);
    expect(emoji!.square.side).toBeCloseTo(onCanvas!.square.side, 3);
    shaper.dispose();

    const vertical = await emojiEnv('中😀文', { vertical: true });
    const layout = vertical.layouts.get(vertical.node);
    expect(layout.emoji).toHaveLength(1);
    expect(layout.emoji[0]!.angle).toBe(0);
    // 竖排的一列在原点左边：表情的中心在列的中线上（列宽 40 × 1.4 = 56，中线在 −28）
    const middle = layout.emoji[0]!.x + layout.emoji[0]!.square.x + layout.emoji[0]!.square.side / 2;
    expect(middle).toBeCloseTo(-28, 0);
  });
});

describe('自己摆字时模拟的斜体、粗体', () => {
  /** 画出来，返回每个像素深不深 */
  function ink(layout: ReturnType<TextLayouts['get']>, dx: number): Uint8Array {
    const surface = ck.MakeSurface(200, 200)!;
    const canvas = surface.getCanvas();
    canvas.clear(ck.WHITE);
    canvas.translate(dx, 10);
    drawTextLayout(canvas, layout);
    const image = surface.makeImageSnapshot();
    const pixels = image.readPixels(0, 0, {
      width: 200,
      height: 200,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    }) as Uint8Array;
    image.delete();
    surface.delete();
    return Uint8Array.from({ length: 200 * 200 }, (_, i) => (pixels[i * 4]! < 128 ? 1 : 0));
  }
  const differ = (a: Uint8Array, b: Uint8Array): number => a.reduce((n, v, i) => n + (v !== b[i] ? 1 : 0), 0);
  const count = (a: Uint8Array): number => a.reduce((n, v) => n + v, 0);

  it('中文字体没有斜体、粗体文件：竖排时也斜切、描粗，和横排时排版引擎画的一样', async () => {
    const env = setup();
    const style = {
      fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
      fontSize: 40,
      fontWeight: 400,
      lineHeight: 1.4,
      letterSpacing: 0,
    };
    await env.fonts.ensure(FAMILIES, '中文', 400);
    await env.fonts.ensure(FAMILIES, '中文', 700);
    const upright = env.layouts.get(addText(env.store, '中文', { vertical: true, style }));
    const italic = env.layouts.get(addText(env.store, '中文', { vertical: true, style: { ...style, italic: true } }));
    const bold = env.layouts.get(addText(env.store, '中文', { vertical: true, style: { ...style, fontWeight: 800 } }));
    const plain = ink(upright, 100);
    // 斜切过：有相当一部分像素不一样，深的像素差不多一样多
    expect(differ(ink(italic, 100), plain)).toBeGreaterThan(count(plain) * 0.3);
    expect(count(ink(italic, 100))).toBeCloseTo(count(plain), -2);
    // 描粗过：深的像素多了
    expect(count(ink(bold, 100))).toBeGreaterThan(count(plain) * 1.1);
  });
});

describe('竖排', () => {
  const POEM = '春眠不觉晓处处闻啼鸟';
  const style = {
    fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
    fontSize: 40,
    fontWeight: 400,
    lineHeight: 1.5,
    letterSpacing: 0,
  };

  async function vertical(text: string, patch: Partial<TextNode> = {}) {
    const env = setup();
    const node = addText(env.store, text, { vertical: true, style, ...patch });
    await env.fonts.ensure(FAMILIES, text, 400);
    return { ...env, node: env.store.get(node.id) as TextNode };
  }

  it('一列是一行横着排再转过来：列从右往左，文本框在原点左边；光标是横线', async () => {
    const { layouts, node } = await vertical(POEM, { sizing: 'fixed', size: [0, 200] });
    const layout = layouts.get(node);
    // 一列 200 长放五个 40 号的字，十个字两列，每列宽 60（1.5 倍行高）
    expect(layout.vertical).toBe(true);
    expect(layout.height).toBe(200);
    expect(layout.width).toBeCloseTo(120, 0);
    expect(layout.left).toBeCloseTo(-120, 0);
    expect(layouts.caretRect(node, 0)).toEqual({ x: -60, y: 0, w: 60, h: 0 });
    expect(layouts.caretRect(node, 2).y).toBeCloseTo(80, 0);
    // 第六个字在第二列的开头
    const second = layouts.caretRect(node, 5);
    expect(second.x).toBeCloseTo(-120, 0);
    expect(second.y).toBeCloseTo(0, 0);
    // 选区：第一列整列、第二列前两个字，每一块都是一列宽
    const rects = layouts.selectionRects(node, 0, 7);
    const column = (x: number) => rects.filter((r) => Math.round(r.x) === x);
    expect(rects.every((r) => Math.round(r.w) === 60)).toBe(true);
    expect(Math.max(...column(-60).map((r) => r.y + r.h))).toBeCloseTo(200, 0);
    expect(Math.max(...column(-120).map((r) => r.y + r.h))).toBeCloseTo(80, 0);
    expect(column(-60).length + column(-120).length).toBe(rects.length);
  });

  it('点击位置和光标互逆；换列时按沿着列的位置走；自动大小时一段是一列', async () => {
    const { layouts, node } = await vertical(POEM, { sizing: 'fixed', size: [0, 200] });
    expect(layouts.offsetAt(node, -30, 50)).toBe(1);
    expect(layouts.offsetAt(node, -90, 90)).toBe(7);
    expect(layouts.verticalMove(node, 2, 1, 80)).toBe(7);
    expect(layouts.verticalMove(node, 7, -1, 80)).toBe(2);
    const auto = await vertical('上句\n下句更长一些');
    const layout = auto.layouts.get(auto.node);
    expect(layout.width).toBeCloseTo(120, 0);
    expect(layout.height).toBeGreaterThan(240);
  });

  it('导出用的字形：汉字立着、表意字框的中心在列的中线上，西文横过来转 90 度', async () => {
    const env = await vertical('AB中文');
    const shaper = new TextShaper(ck, env.layouts, env.fonts, env.appearances);
    const shaped = shaper.shape(env.node);
    if (shaped === 'raster') throw new Error('raster');
    const latin = shaped.runs.find((run) => run.text.join('') === 'AB')!;
    // 两个汉字在不同的分片里，各是一段
    const zhong = shaped.runs.find((run) => run.text.join('') === '中')!;
    const wen = shaped.runs.find((run) => run.text.join('') === '文')!;
    expect([...latin.angles!].every((a) => Math.abs(a - Math.PI / 2) < 1e-6)).toBe(true);
    expect([...zhong.angles!, ...wen.angles!]).toEqual([0, 0]);
    // 列宽 60、中线在 30：40 号的汉字原点在中线往左半个字（x = −50），每个字往下 40
    expect(zhong.positions[0]).toBeCloseTo(-50, 1);
    expect(wen.positions[0]).toBeCloseTo(-50, 1);
    expect(wen.positions[1]! - zhong.positions[1]!).toBeCloseTo(40, 1);
    // 第一个汉字的格子从 A、B 后面开始，原点在格子中心往下 0.38 个字
    expect(zhong.positions[1]).toBeCloseTo(latin.end + 20 + 0.38 * 40, 1);
    shaper.dispose();
  });

  it('纵中横：两位数立着并排，整组居中在列的中线上；三位数照旧横过来', async () => {
    // 用两个一样的数字：Inter 的数字默认不等宽，一样的字才好算整组的中心
    const env = await vertical('11月345');
    const shaper = new TextShaper(ck, env.layouts, env.fonts, env.appearances);
    const shaped = shaper.shape(env.node);
    if (shaped === 'raster') throw new Error('raster');
    const glyphs = shaped.runs.flatMap((run) =>
      run.text.map((char, i) => ({
        char,
        x: run.positions[i * 2]!,
        y: run.positions[i * 2 + 1]!,
        angle: run.angles?.[i] ?? 0,
      })),
    );
    const [one, two] = glyphs;
    expect(one!.char).toBe('1');
    expect(two!.char).toBe('1');
    expect([one!.angle, two!.angle]).toEqual([0, 0]);
    // 并排：同一条基线，第二个字在第一个右边
    expect(two!.y).toBeCloseTo(one!.y, 3);
    expect(two!.x).toBeGreaterThan(one!.x);
    // 整组的中心在列的中线（x = −30）上
    const width = two!.x - one!.x;
    expect(one!.x + width).toBeCloseTo(-30, 0);
    // 三位数不并排：还是转 90 度
    const rest = glyphs.filter((g) => '345'.includes(g.char));
    expect(rest.every((g) => Math.abs(g.angle - Math.PI / 2) < 1e-6)).toBe(true);
    // 画布上的画法和导出一致：placedRuns 里字形块不为空
    expect(env.layouts.get(env.node).placedRuns.some((run) => run.blob)).toBe(true);
    shaper.dispose();
  });
});

describe('按字设置的纵中横', () => {
  const style = {
    fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
    fontSize: 40,
    fontWeight: 400,
    lineHeight: 1.5,
    letterSpacing: 0,
  };

  it('设了纵中横的四位数立着并排、字号缩小，整组不超过一个字宽、居中在列的中线上；画布和导出一样', async () => {
    const env = setup();
    const added = addText(env.store, '2024年', {
      vertical: true,
      style,
      spans: [{ start: 0, end: 4, style: { tcy: true } }],
    });
    await env.fonts.ensure(FAMILIES, '2024年', 400);
    const node = env.store.get(added.id) as TextNode;
    const shaper = new TextShaper(ck, env.layouts, env.fonts, env.appearances);
    const shaped = shaper.shape(node);
    if (shaped === 'raster') throw new Error('raster');
    const digits = shaped.runs.flatMap((run) =>
      run.text.flatMap((char, i) =>
        /[0-9]/.test(char)
          ? [{ x: run.positions[i * 2]!, y: run.positions[i * 2 + 1]!, angle: run.angles?.[i] ?? 0, size: run.size }]
          : [],
      ),
    );
    expect(digits).toHaveLength(4);
    // 立着（不转），同一条基线，从左到右
    expect(digits.every((d) => d.angle === 0)).toBe(true);
    expect(digits.every((d) => Math.abs(d.y - digits[0]!.y) < 1e-3)).toBe(true);
    for (let i = 1; i < 4; i++) expect(digits[i]!.x).toBeGreaterThan(digits[i - 1]!.x);
    // 字号缩小到 40 × 1 / (0.65 × 4) ≈ 15.4；整组宽不超过一个字（40）
    expect(digits[0]!.size).toBeCloseTo(40 / 2.6, 1);
    const right = digits[3]!.x + (digits[1]!.x - digits[0]!.x);
    expect(right - digits[0]!.x).toBeLessThan(40);
    // 整组的中心在列的中线（x = −30）上，差不到 2
    expect(Math.abs((digits[0]!.x + right) / 2 + 30)).toBeLessThan(2);
    // 没设的时候四位数横过来
    const plain = addText(env.store, '2024年', { vertical: true, style });
    const plainShaped = shaper.shape(env.store.get(plain.id) as TextNode);
    if (plainShaped === 'raster') throw new Error('raster');
    expect(plainShaped.runs.some((run) => run.angles?.some((a) => Math.abs(a - Math.PI / 2) < 1e-6))).toBe(true);
    shaper.dispose();
  });
});

describe('沿路径排列', () => {
  const style = {
    fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
    fontSize: 20,
    fontWeight: 400,
    lineHeight: 1.2,
    letterSpacing: 0,
  };
  const anchor = (x: number, y: number) => ({ x, y, inX: x, inY: y, outX: x, outY: y });
  const line = (x0: number, y0: number, x1: number, y1: number) => ({
    subpaths: [{ closed: false, anchors: [anchor(x0, y0), anchor(x1, y1)] }],
  });

  async function onPath(text: string, path: TextNode['onPath']) {
    const env = setup();
    const node = addText(env.store, text, { style, onPath: path });
    await env.fonts.ensure(FAMILIES, text, 400);
    const shaper = new TextShaper(ck, env.layouts, env.fonts, env.appearances);
    return { ...env, node: env.store.get(node.id) as TextNode, shaper };
  }

  it('沿水平的直线：字的位置和横排一样，基线就是这条线；光标垂直于路径', async () => {
    const env = await onPath('Path', line(10, 100, 500, 100));
    const plain = setup();
    const flat = addText(plain.store, 'Path', { style });
    await plain.fonts.ensure(FAMILIES, 'Path', 400);
    const shaped = env.shaper.shape(env.node);
    const reference = new TextShaper(ck, plain.layouts, plain.fonts, plain.appearances).shape(flat);
    if (shaped === 'raster' || reference === 'raster') throw new Error('raster');
    const [run] = shaped.runs;
    const [ref] = reference.runs;
    const baseline = ref!.positions[1]!;
    for (let i = 0; i < run!.glyphs.length; i++) {
      expect(run!.positions[i * 2]).toBeCloseTo(ref!.positions[i * 2]! + 10, 1);
      expect(run!.positions[i * 2 + 1]).toBeCloseTo(100, 1);
      expect(run!.angles![i]).toBeCloseTo(0, 5);
    }
    expect(baseline).toBeGreaterThan(0);
    const [top, bottom] = env.layouts.caretShape(env.node, 0);
    expect(top.x).toBeCloseTo(10, 1);
    expect(bottom.x).toBeCloseTo(10, 1);
    expect(top.y).toBeLessThan(100);
    expect(bottom.y).toBeGreaterThan(100);
    // 文本框是字和路径一起的外框
    const layout = env.layouts.get(env.node);
    expect(layout.left).toBeCloseTo(10, 0);
    expect(layout.top).toBeLessThan(100 - 10);
    expect(layout.left + layout.width).toBeCloseTo(500, 0);
  });

  it('沿竖直的线：字转 90 度；路径比字短时后面的字不画；起点可以往后挪；点击位置找最近的字', async () => {
    const down = await onPath('Down', line(50, 0, 50, 400));
    const shaped = down.shaper.shape(down.node);
    if (shaped === 'raster') throw new Error('raster');
    expect([...shaped.runs[0]!.angles!].every((a) => Math.abs(a - Math.PI / 2) < 1e-5)).toBe(true);

    const short = await onPath('Too long for the path', line(0, 50, 60, 50));
    const cut = short.shaper.shape(short.node);
    if (cut === 'raster') throw new Error('raster');
    const drawn = cut.runs.reduce((sum, run) => sum + run.glyphs.length, 0);
    expect(drawn).toBeGreaterThan(0);
    expect(drawn).toBeLessThan('Toolongforthepath'.length);

    const moved = await onPath('Move', { ...line(0, 50, 400, 50), offset: 100 });
    const movedShape = moved.shaper.shape(moved.node);
    if (movedShape === 'raster') throw new Error('raster');
    expect(movedShape.runs[0]!.positions[0]).toBeCloseTo(100, 1);
    // 点在第三个字（v）的右半边上：光标在它后面
    const [a] = moved.layouts.caretShape(moved.node, 3);
    expect(moved.layouts.offsetAt(moved.node, a.x - 1, 45)).toBe(3);
  });
});

describe('行高按精确的值摆（不取整）', () => {
  it('12 号字 1.125 倍：每行 13.5，8 行一共 108（排版引擎取整成 14 时是 112）；光标、点击、选区、导出的字都按精确的行', async () => {
    const { store, fonts, layouts, appearances } = setup();
    const lines = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
    const node = addText(store, lines.join('\n'), {
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 12,
        fontWeight: 400,
        lineHeight: 1.125,
        letterSpacing: 0,
      },
    });
    await fonts.ensure(FAMILIES, node.text, 400);
    const layout = layouts.get(store.require(node.id) as TextNode);
    expect(layout.straight).toBe(true);
    expect(layout.height).toBeCloseTo(108, 6);
    expect(layout.lineTops.map((y) => Math.round(y * 10) / 10)).toEqual([0, 13.5, 27, 40.5, 54, 67.5, 81, 94.5]);
    // 相邻两行的基线差 13.5
    const baselines = layout.lines.map((line) => line.baseline);
    for (let i = 1; i < baselines.length; i++) expect(baselines[i]! - baselines[i - 1]!).toBeCloseTo(13.5, 6);
    const current = store.require(node.id) as TextNode;
    // 第 6 行（"six"）的开头：光标在精确的位置；点它的中间回到这一行
    const six = current.text.indexOf('six');
    const caret = layouts.caretRect(current, six);
    expect(caret.y).toBeCloseTo(67.5, 6);
    expect(caret.h).toBeCloseTo(13.5, 6);
    expect(layouts.offsetAt(current, 1, 67.5 + 6)).toBe(six);
    // 选中整行：矩形在精确的行里
    const rects = layouts.selectionRects(current, six, six + 3);
    expect(rects[0]!.y).toBeCloseTo(67.5, 6);
    expect(rects[0]!.h).toBeCloseTo(13.5, 6);
    // 往下一行
    expect(layouts.verticalMove(current, six, 1, caret.x)).toBe(current.text.indexOf('seven'));
    // 导出（PDF、SVG、转轮廓）用的字的基线也按精确的行
    const shaper = new TextShaper(ck, layouts, fonts, appearances);
    const shaped = shaper.shape(current);
    if (shaped === 'raster') throw new Error('raster');
    const ys = shaped.runs.map((run) => run.positions[1]!);
    for (let i = 1; i < ys.length; i++) expect(ys[i]! - ys[i - 1]!).toBeCloseTo(13.5, 1);
    shaper.dispose();
  });

  it('行高乘字号是整数时照旧用排版引擎画（不用自己摆）', async () => {
    const { store, fonts, layouts } = setup();
    const node = addText(store, 'a\nb');
    await fonts.ensure(FAMILIES, node.text, 400);
    const layout = layouts.get(store.require(node.id) as TextNode);
    // 40 × 1.4 = 56
    expect(layout.straight).toBe(false);
    expect(layout.height).toBeCloseTo(112, 6);
  });
});

describe('列表项的续行退回到符号的位置', () => {
  it('第一行的正文和平常一样，第二行从符号那一档开始；符号的位置不变', async () => {
    const { store, fonts, layouts } = setup();
    const text = 'Clause text that is long enough to wrap onto a second line in this box';
    const normal = addText(store, text, { sizing: 'fixed', size: [400, 0], paragraphs: [{ list: 'number' }] });
    const wrap = addText(store, text, {
      sizing: 'fixed',
      size: [400, 0],
      paragraphs: [{ list: 'number', listWrap: 'marker' }],
    });
    await fonts.ensure(FAMILIES, text + '1.', 400);
    const a = layouts.get(store.require(normal.id) as TextNode);
    const b = layouts.get(store.require(wrap.id) as TextNode);
    expect(a.lines.length).toBeGreaterThan(1);
    // 第一行正文的起点一样
    expect(layouts.caretRect(store.require(wrap.id) as TextNode, 0).x).toBeCloseTo(
      layouts.caretRect(store.require(normal.id) as TextNode, 0).x,
      3,
    );
    // 第二行往左一档（40 号字一档 72）
    const second = (layout: typeof a) => layout.lines[1]!.left;
    expect(second(a) - second(b)).toBeCloseTo(1.8 * 40, 0);
    // 符号在同一个地方
    expect(b.blocks[0]!.marker!.x).toBeCloseTo(a.blocks[0]!.marker!.x, 3);
  });
});
