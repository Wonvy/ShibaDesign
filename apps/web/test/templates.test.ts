import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  DocStore,
  artboards,
  colorStyles,
  components,
  descendants,
  instancesOf,
  invert,
  multiply,
  rgba,
  slides,
  textStyles,
  transformRect,
  translation,
  validateDocument,
  worldTransform,
  type NodeId,
  type Rect,
  type SceneNode,
} from '@shiba/core';
import { createEditor, relayoutAll, type Editor } from '@shiba/editor';
import { loadCanvasKit, parseUnicodeRange, type CanvasKit, type FontFaceSource } from '@shiba/renderer';
import en from '../src/i18n/locales/en.json';
import { BUILTIN_TEMPLATES } from '../src/templates/builtin';
import { BLANK_PRESETS, blankDocument } from '../src/templates/presets';

const require = createRequire(import.meta.url);

/** 测试里用键名当文字，看得出每一处取的是哪条 */
const t = (key: string): string => `[${key}]`;

/** 节点上链接的样式和它的值对得上（对不上的话，下一次修改时整理器就会断开链接） */
function linksConsistent(store: DocStore, node: SceneNode): boolean {
  const colors = new Map(colorStyles(store).map((s) => [s.id, s.color]));
  const texts = new Map(textStyles(store).map((s) => [s.id, s.style]));
  if ('fill' in node && node.fill?.type === 'solid' && node.fill.colorStyle) {
    const color = colors.get(node.fill.colorStyle);
    if (!color || JSON.stringify(color) !== JSON.stringify(node.fill.color)) return false;
  }
  if (node.type === 'text' && node.textStyle) {
    const style = texts.get(node.textStyle);
    if (!style || JSON.stringify(style) !== JSON.stringify(node.style)) return false;
  }
  return true;
}

describe('空白尺寸', () => {
  it('演示稿是一页幻灯片，别的是普通画板，大小对', () => {
    for (const preset of BLANK_PRESETS) {
      const store = DocStore.fromJSON(blankDocument(preset));
      const [board] = artboards(store);
      expect(board!.size).toEqual(preset.size);
      expect(slides(store)).toHaveLength(preset.slides ? 1 : 0);
    }
  });
});

describe('内置模板', () => {
  for (const template of BUILTIN_TEMPLATES) {
    it(`${template.id}：能通过文件校验，样式链接都对得上，示例文字来自语言包`, () => {
      const data = template.build(t);
      expect(() => validateDocument(JSON.parse(JSON.stringify(data)))).not.toThrow();
      const store = DocStore.fromJSON(data);
      expect(slides(store).length > 0).toBe(template.slides);
      const all = [...store.all()];
      for (const node of all) expect(linksConsistent(store, node)).toBe(true);
      const texts = all.filter((n) => n.type === 'text');
      expect(texts.length).toBeGreaterThan(0);
      // 每段文字都是从语言包取的（"01"、"@shibadesign" 这种两种语言一样的也走语言包，这里只看不是空的）
      for (const text of texts) expect(text.type === 'text' && text.text.length > 0).toBe(true);
      // 样式名也来自语言包，每个都带用途
      for (const style of [...colorStyles(store), ...textStyles(store)]) {
        expect(style.name.startsWith('[template.styleName.')).toBe(true);
        expect(style.role).toBeDefined();
      }
      // 同一个父节点下的层序不重复
      for (const node of [store.root, ...descendants(store, store.root.id)]) {
        const kids = store.children(node.id).map((k) => k.index);
        expect(new Set(kids).size).toBe(kids.length);
      }
    });
  }

  it('演示稿的页脚是组件：主组件在画板外面，内容页放实例，改主组件时都跟着变', () => {
    const store = DocStore.fromJSON(BUILTIN_TEMPLATES.find((tpl) => tpl.id === 'minimal')!.build(t));
    const [main] = components(store);
    expect(main).toBeDefined();
    expect(main!.parent).toBe(store.root.id);
    const instances = instancesOf(store, main!.id);
    expect(instances.length).toBe(3);
    expect(instances.every((i) => store.get(i.parent!)?.type === 'artboard')).toBe(true);
    const footerText = store.children(main!.id).find((n) => n.type === 'text')!;
    store.transact('edit footer', (tx) => tx.update(footerText.id, { transform: translation(4, 0) }));
    for (const instance of instances) {
      const copy = store.children(instance.id).find((n) => n.source === footerText.id)!;
      expect(copy.transform).toEqual(translation(4, 0));
    }
  });

  it('改模板的标题样式，每一页的标题都跟着变', () => {
    const store = DocStore.fromJSON(BUILTIN_TEMPLATES.find((tpl) => tpl.id === 'dark')!.build(t));
    const title = textStyles(store).find((s) => s.role === 'title')!;
    store.transact('restyle', (tx) =>
      tx.update(store.root.id, {
        textStyles: textStyles(store).map((s) =>
          s.id === title.id ? { ...s, style: { ...s.style, fontSize: 72 } } : s,
        ),
      }),
    );
    const titles = [...store.all()].filter((n) => n.type === 'text' && n.textStyle === title.id);
    expect(titles.length).toBeGreaterThanOrEqual(slides(store).length);
    expect(titles.every((n) => n.type === 'text' && n.style.fontSize === 72)).toBe(true);
  });
});

describe('界面模板排出来的样子', () => {
  /** 英文的示例文字（测试里只装了 Inter，不装中文字体） */
  const english = (key: string): string =>
    key.split('.').reduce<unknown>((at, part) => (at as Record<string, unknown>)[part], en.strings) as string;

  let ck: CanvasKit;
  beforeAll(async () => {
    ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
  });

  /** 打开一个模板：装上 Inter，等字体到了，按实际的字体排好 */
  async function open(id: string) {
    const store = DocStore.fromJSON(BUILTIN_TEMPLATES.find((tpl) => tpl.id === id)!.build(english));
    const editor = createEditor({
      ck,
      store,
      theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
      defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
    });
    addInter(editor);
    const [board] = artboards(store);
    await editor.fontsReady(board!.id);
    relayoutAll(editor);
    /** 节点在画板坐标里的外框 */
    const box = (nodeId: NodeId): Rect =>
      transformRect(
        multiply(invert(worldTransform(store, board!.id))!, worldTransform(store, nodeId)),
        editor.geometry.localBounds(store.get(nodeId)!),
      );
    return { store, editor, board: board!, box };
  }

  it('每个界面模板的东西都在画板里面，文字都排出了高度', async () => {
    for (const template of BUILTIN_TEMPLATES.filter((tpl) => tpl.ui)) {
      const { store, board, box } = await open(template.id);
      for (const node of descendants(store, board.id)) {
        const b = box(node.id);
        expect(b.x, `${template.id} ${node.type}`).toBeGreaterThanOrEqual(-0.5);
        expect(b.y, `${template.id} ${node.type}`).toBeGreaterThanOrEqual(-0.5);
        expect(b.x + b.w, `${template.id} ${node.type}`).toBeLessThanOrEqual(board.size[0] + 0.5);
        expect(b.y + b.h, `${template.id} ${node.type}`).toBeLessThanOrEqual(board.size[1] + 0.5);
        if (node.type === 'text') expect(b.h).toBeGreaterThan(10);
      }
    }
  });

  it('设置页：每一行和卡片一样宽，开关靠右；关着的开关排过以后还是关着的样子', async () => {
    const { store, box } = await open('settings');
    const [toggle] = components(store);
    const [on, off] = instancesOf(store, toggle!.id);
    for (const instance of [on!, off!]) {
      const row = box(instance.parent!);
      expect(row.w).toBeCloseTo(361, 3);
      expect(box(instance.id).x + 51).toBeCloseTo(row.x + row.w - 16, 3);
    }
    // 每一行里的东西都在左右 16 的内边距里面（两段自动宽度的字也一样）
    for (const row of store.all()) {
      if (row.type !== 'frame' || row.layout?.direction !== 'horizontal') continue;
      const outer = box(row.id);
      for (const child of store.children(row.id)) {
        const inner = box(child.id);
        expect(inner.x + inner.w).toBeLessThanOrEqual(outer.x + outer.w - row.layout.padding[1] + 0.5);
      }
    }
    const knob = store.children(off!.id).find((n) => n.type === 'ellipse')!;
    expect(knob.transform).toEqual(translation(2, 2));
    expect(knob.overrides).toEqual(['transform']);
  });

  it('卡片列表：六张卡片排成两行三列，每张都是组件的实例', async () => {
    const { store, box } = await open('cards');
    const [card] = components(store);
    const cards = instancesOf(store, card!.id).map((i) => box(i.id));
    expect(cards).toHaveLength(6);
    const xs = [...new Set(cards.map((c) => Math.round(c.x)))];
    const ys = [...new Set(cards.map((c) => Math.round(c.y)))];
    expect(xs).toHaveLength(3);
    expect(ys).toHaveLength(2);
    // 第二行在第一行最高的卡片下面隔 24
    const firstRow = cards.filter((c) => Math.round(c.y) === Math.min(...ys));
    expect(Math.max(...ys)).toBeCloseTo(Math.min(...ys) + Math.max(...firstRow.map((c) => c.h)) + 24, 0);
  });

  it('仪表盘：四张数据卡片一样宽，柱子平分宽度、底边对齐，最后一张卡片的变化是红色', async () => {
    const { store, box } = await open('dashboard');
    const [stat] = components(store);
    const stats = instancesOf(store, stat!.id);
    expect(new Set(stats.map((s) => Math.round(box(s.id).w))).size).toBe(1);
    const last = descendants(store, stats[3]!.id).find((n) => n.type === 'text' && n.overrides?.includes('fill'));
    expect(last).toBeDefined();
    const bars = [...store.all()].filter((n) => n.type === 'rect').map((n) => box(n.id));
    expect(bars).toHaveLength(12);
    expect(new Set(bars.map((b) => Math.round(b.y + b.h))).size).toBe(1);
    expect(new Set(bars.map((b) => Math.round(b.w * 100))).size).toBe(1);
  });

  it('落地页：整页从上铺到下，行动号召那一段把剩下的高度占满', async () => {
    const { store, board, box } = await open('landing');
    const [page] = store.children(board.id);
    const sections = store.children(page!.id).map((n) => box(n.id));
    expect(sections[0]!.y).toBeCloseTo(0, 3);
    for (let i = 1; i < sections.length; i++) {
      expect(sections[i]!.y).toBeCloseTo(sections[i - 1]!.y + sections[i - 1]!.h, 3);
    }
    expect(sections.at(-1)!.y + sections.at(-1)!.h).toBeCloseTo(board.size[1], 3);
    expect(sections.at(-2)!.h).toBeGreaterThan(200);
  });
});

function addInter(editor: Editor): void {
  const pkg = '@fontsource/inter';
  const unicode = require(`${pkg}/unicode.json`) as Record<string, string>;
  const dir = path.dirname(require.resolve(`${pkg}/package.json`));
  const faces: FontFaceSource[] = [];
  for (const [key, range] of Object.entries(unicode)) {
    const chunk = key.replace(/[[\]]/g, '');
    for (const weight of [400, 700]) {
      const name = `inter-${chunk}-${weight}-normal`;
      if (!existsSync(path.join(dir, 'files', `${name}.woff2`))) continue;
      faces.push({
        chunk,
        weight,
        italic: false,
        ranges: parseUnicodeRange(range),
        load: async () => {
          const buffer = readFileSync(path.join(dir, 'files', `${name}.woff2`));
          return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength) as ArrayBuffer;
        },
      });
    }
  }
  editor.fonts.addFamily({ name: 'Inter', faces });
}
