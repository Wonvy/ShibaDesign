import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { DocStore, createNode, rgba, solid, type TextNode } from '@shiba/core';
import { createEditor } from '@shiba/editor';
import { loadCanvasKit, type CanvasKit } from '@shiba/renderer';
import { aliasesForFamily, preferredChineseAlias } from '../src/font-names';
import {
  charPinyinInitials,
  extractInitialUnits,
  filterFontCandidates,
  loadRecentFonts,
  parseWeightQueryToken,
  recordRecentFont,
  searchFonts,
  type FontSearchCandidate,
} from '../src/font-search';
import { collectWeightOptions, createFontPreviewSession, describeActiveFont, formatWeightLabel } from '../src/font-ui';

const require = createRequire(import.meta.url);

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
  };
}

describe('字体别名、拼音首字母搜索与筛选', () => {
  it('提取汉字（含繁体与多音字）的拼音首字母与英文词首/驼峰单元', () => {
    expect(charPinyinInitials('思')).toEqual(['s']);
    expect(charPinyinInitials('源')).toEqual(['y']);
    expect(charPinyinInitials('重')).toEqual(['c', 'z']);
    expect(charPinyinInitials('長')).toEqual(['c', 'z']);

    const han = extractInitialUnits('思源黑体');
    expect(han.map((u) => u.initials[0])).toEqual(['s', 'y', 'h', 't']);
    expect(han.map((u) => u.charIndex)).toEqual([0, 1, 2, 3]);

    const traditional = extractInitialUnits('微軟正黑體');
    expect(traditional.map((u) => u.initials[0])).toEqual(['w', 'r', 'z', 'h', 't']);

    const camel = extractInitialUnits('Microsoft YaHei');
    expect(camel.map((u) => u.initials[0])).toEqual(['m', 'y', 'h']);

    const abbr = extractInitialUnits('Noto Sans SC');
    expect(abbr.map((u) => u.initials[0])).toEqual(['n', 's', 's', 'c']);
  });

  it('反向查找字体别名与中文优先显示名', () => {
    expect(preferredChineseAlias('Noto Sans SC')).toBe('思源黑体');
    expect(preferredChineseAlias('Noto Serif SC')).toBe('思源宋体');
    expect(preferredChineseAlias('Microsoft YaHei')).toBe('微软雅黑');
    expect(preferredChineseAlias('阿里巴巴普惠体')).toBeNull();
    expect(aliasesForFamily('Noto Sans SC')).toContain('Source Han Sans SC');
  });

  const makeCandidates = (): FontSearchCandidate[] => [
    {
      name: 'Noto Sans SC',
      primary: '思源黑体',
      secondary: 'Noto Sans SC',
      aliases: aliasesForFamily('Noto Sans SC'),
      origin: 'bundled',
    },
    {
      name: 'Noto Serif SC',
      primary: '思源宋体',
      secondary: 'Noto Serif SC',
      aliases: aliasesForFamily('Noto Serif SC'),
      origin: 'bundled',
    },
    {
      name: 'SimSun',
      primary: '宋体',
      secondary: 'SimSun',
      aliases: aliasesForFamily('SimSun'),
      origin: 'local',
    },
    {
      name: 'Microsoft YaHei',
      primary: '微软雅黑',
      secondary: 'Microsoft YaHei',
      aliases: aliasesForFamily('Microsoft YaHei'),
      origin: 'local',
    },
    {
      name: 'Inter',
      primary: 'Inter',
      aliases: [],
      origin: 'bundled',
    },
    {
      name: 'LXGW WenKai',
      primary: '霞鹜文楷',
      secondary: 'LXGW WenKai',
      aliases: aliasesForFamily('LXGW WenKai'),
      origin: 'document',
    },
  ];

  it('按拼音首字母（含完整覆盖排序、任意字词起始与多音字）命中并给出精确高亮下标', () => {
    const list = makeCandidates();

    const syht = searchFonts(list, 'syht', { slot: 'cjk' });
    expect(syht.map((h) => h.candidate.name)).toEqual(['Noto Sans SC']);
    expect(syht[0]!.primaryHighlights).toEqual([0, 1, 2, 3]);

    // `st` 完全覆盖 `宋体`，应排在仅以首字母匹配或子串相关的 `思源宋体` 前面
    const st = searchFonts(list, 'st', { slot: 'cjk' });
    expect(st[0]!.candidate.name).toBe('SimSun');
    expect(st[0]!.primaryHighlights).toEqual([0, 1]);

    // `yh` 从 `微软雅黑` 中途连续命中第 2、3 个字
    const yh = searchFonts(list, 'yh');
    expect(yh[0]!.candidate.name).toBe('Microsoft YaHei');
    expect(yh[0]!.primaryHighlights).toEqual([2, 3]);

    // 英文词首缩写 `nssc` 命中 Noto Sans SC，`lxgwwk` 命中 LXGW WenKai
    expect(searchFonts(list, 'nssc')[0]?.candidate.name).toBe('Noto Sans SC');
    expect(searchFonts(list, 'lxgwwk')[0]?.candidate.name).toBe('LXGW WenKai');
  });

  it('支持去空格、多词 AND 以及别名匹配', () => {
    const list = makeCandidates();
    expect(searchFonts(list, 'notosanssc').map((h) => h.candidate.name)).toEqual(['Noto Sans SC']);
    expect(searchFonts(list, 'noto sc').map((h) => h.candidate.name)).toEqual(['Noto Sans SC', 'Noto Serif SC']);
    expect(searchFonts(list, 'source han serif').map((h) => h.candidate.name)).toEqual(['Noto Serif SC']);
  });

  it('支持多音字匹配（如 重庆黑体 / 长城楷体）', () => {
    const polyList: FontSearchCandidate[] = [
      { name: 'ChongqingHei', primary: '重庆黑体', aliases: [], origin: 'local' },
      { name: 'ChangchengKai', primary: '长城楷体', aliases: [], origin: 'local' },
    ];
    expect(searchFonts(polyList, 'cqht').map((h) => h.candidate.name)).toEqual(['ChongqingHei']);
    expect(searchFonts(polyList, 'zqht').map((h) => h.candidate.name)).toEqual(['ChongqingHei']);
    expect(searchFonts(polyList, 'cckt').map((h) => h.candidate.name)).toEqual(['ChangchengKai']);
    expect(searchFonts(polyList, 'zckt').map((h) => h.candidate.name)).toEqual(['ChangchengKai']);
  });

  it('支持字体分类筛选与最近使用记录持久化（最多 6 条且去重置顶）', () => {
    const list = makeCandidates();
    const recentSet = new Set(['Inter', 'Noto Sans SC']);

    expect(filterFontCandidates(list, 'cjk', recentSet).map((c) => c.name)).toEqual([
      'Noto Sans SC',
      'Noto Serif SC',
      'SimSun',
      'Microsoft YaHei',
      'LXGW WenKai',
    ]);
    expect(filterFontCandidates(list, 'recent', recentSet).map((c) => c.name)).toEqual(['Noto Sans SC', 'Inter']);
    expect(filterFontCandidates(list, 'document', recentSet).map((c) => c.name)).toEqual(['LXGW WenKai']);
    expect(filterFontCandidates(list, 'bundled', recentSet).map((c) => c.name)).toEqual([
      'Noto Sans SC',
      'Noto Serif SC',
      'Inter',
    ]);

    const storage = memoryStorage();
    for (const f of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) recordRecentFont(f, storage);
    expect(loadRecentFonts(storage)).toEqual(['G', 'F', 'E', 'D', 'C', 'B']);
    recordRecentFont('C', storage);
    expect(loadRecentFonts(storage)).toEqual(['C', 'G', 'F', 'E', 'D', 'B']);
  });

  it('支持「字体名 + 字重/样式」联合搜索（如 微软雅黑 Light、微软雅黑light、wryh 细、思源黑体 粗）', () => {
    expect(parseWeightQueryToken('Light')).toBe(300);
    expect(parseWeightQueryToken('细')).toBe(300);
    expect(parseWeightQueryToken('Bold')).toBe(700);
    expect(parseWeightQueryToken('500')).toBe(500);

    const withWeights: FontSearchCandidate[] = [
      {
        name: 'Microsoft YaHei',
        primary: '微软雅黑',
        secondary: 'Microsoft YaHei',
        aliases: aliasesForFamily('Microsoft YaHei'),
        origin: 'local',
        weights: [300, 400, 700],
        weightStyles: { 300: 'Light', 400: 'Regular', 700: 'Bold' },
      },
      {
        name: 'Noto Sans SC',
        primary: '思源黑体',
        secondary: 'Noto Sans SC',
        aliases: aliasesForFamily('Noto Sans SC'),
        origin: 'bundled',
        weights: [400, 700],
        weightStyles: { 400: 'Regular', 700: 'Bold' },
      },
    ];

    for (const q of [
      '微软雅黑 light',
      '微软雅黑light',
      'Microsoft YaHei Light',
      'wryh light',
      '微软雅黑 细',
      'yahei 300',
    ]) {
      const hits = searchFonts(withWeights, q, { slot: 'cjk' });
      expect(hits[0]?.candidate.name).toBe('Microsoft YaHei');
      expect(hits[0]?.matchedWeight).toBe(300);
      expect(hits[0]?.matchedWeightLabel).toBe('Light');
    }

    // 思源黑体没有 300 Light，搜索 "思源黑体 light" 不应误匹配
    expect(searchFonts(withWeights, '思源黑体 light')).toEqual([]);
    // 思源黑体有 700 Bold，搜索 "思源黑体 粗" 精准命中 700
    const boldHit = searchFonts(withWeights, '思源黑体 粗');
    expect(boldHit[0]?.candidate.name).toBe('Noto Sans SC');
    expect(boldHit[0]?.matchedWeight).toBe(700);
  });
});

describe('字体展示状态、字重标签与实时预览', () => {
  let ck: CanvasKit;
  beforeAll(async () => {
    ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
  });

  function setupEditor() {
    const store = DocStore.create();
    const editor = createEditor({
      ck,
      store,
      theme: { background: rgba(0, 0, 0), accent: '#00f', label: '#888', handleFill: '#fff' },
      defaultFonts: { latin: 'Inter', cjk: 'Noto Sans SC' },
    });
    editor.fonts.addFamily({
      name: 'Noto Sans SC',
      origin: 'bundled',
      faces: [
        { chunk: 'all', weight: 400, load: async () => new ArrayBuffer(0) },
        { chunk: 'all', weight: 700, load: async () => new ArrayBuffer(0) },
      ],
    });
    editor.fonts.addFamily({
      name: 'Microsoft YaHei',
      origin: 'local',
      aliases: ['微软雅黑'],
      faces: [
        { chunk: 'all', weight: 300, style: 'Light', load: async () => new ArrayBuffer(0) },
        { chunk: 'all', weight: 400, style: 'Regular', load: async () => new ArrayBuffer(0) },
        { chunk: 'all', weight: 700, style: 'Bold', load: async () => new ArrayBuffer(0) },
      ],
    });
    editor.fonts.addFamily({
      name: 'SimSun',
      origin: 'local',
      aliases: ['宋体'],
      faces: [{ chunk: 'all', weight: 400, style: 'Regular', load: async () => new ArrayBuffer(0) }],
    });
    return { store, editor };
  }

  const fakeT = (key: string): string => {
    const map: Record<string, string> = {
      'text.weightName.300': '细',
      'text.weightName.400': '常规',
      'text.weightName.700': '粗',
      'fonts.approxWeight': '近似',
    };
    return map[key] ?? key;
  };

  it('PDF 内嵌子集字体放在 latin 槽位时准确识别为内嵌子集，不再误显示为 cjk 槽位的思源黑体', () => {
    const { editor } = setupEditor();
    editor.fonts.setResolver((name) =>
      name === 'asset:pdf-song'
        ? { name, label: 'SimSun-Subset', faces: [{ chunk: 'all', weight: 400, load: async () => new ArrayBuffer(0) }] }
        : null,
    );

    const embedded = describeActiveFont(editor, { latin: 'asset:pdf-song', cjk: 'Noto Sans SC' }, true);
    expect(embedded.embedded).toBe(true);
    expect(embedded.primaryRaw).toBe('asset:pdf-song');
    expect(embedded.primaryLabel).toBe('SimSun-Subset');
    expect(embedded.secondaryLabel).toBe('思源黑体');
    expect(embedded.unifiedName).toBeNull();

    // 西文槽位放了中文字体且与 cjk 不同时标出 latinOverridesCjk
    const conflict = describeActiveFont(editor, { latin: 'SimSun', cjk: 'Noto Sans SC' }, true);
    expect(conflict.embedded).toBe(false);
    expect(conflict.composite).toBe(true);
    expect(conflict.latinOverridesCjk).toBe(true);
    expect(conflict.unifiedName).toBeNull();

    // 统一为同一字体时 unifiedName 返回规范名
    const unified = describeActiveFont(editor, { latin: 'Microsoft YaHei', cjk: 'Microsoft YaHei' }, true);
    expect(unified.embedded).toBe(false);
    expect(unified.composite).toBe(false);
    expect(unified.unifiedName).toBe('Microsoft YaHei');
    expect(unified.primaryLabel).toBe('微软雅黑');
  });

  it('字重标签同时展示中文粗细与英文样式名（如 微软雅黑 300 显示 "细 Light"，完整提示含数字）', () => {
    const { editor } = setupEditor();
    expect(formatWeightLabel(300, 'Light', fakeT, true)).toEqual({
      label: '细 Light',
      fullLabel: '细 Light · 300',
      shortLabel: '细 Light',
    });
    expect(formatWeightLabel(300, 'Light', fakeT, false)).toEqual({
      label: 'Light',
      fullLabel: 'Light · 300',
      shortLabel: 'Light',
    });

    const { options } = collectWeightOptions(
      editor,
      { latin: 'Microsoft YaHei', cjk: 'Microsoft YaHei' },
      300,
      fakeT,
      true,
    );
    expect(options.map((o) => o.label)).toEqual(['细 Light', '常规 Regular', '粗 Bold']);
    expect(options.map((o) => o.fullLabel)).toEqual(['细 Light · 300', '常规 Regular · 400', '粗 Bold · 700']);
    expect(options.every((o) => o.native)).toBe(true);
  });

  it('实时预览会话：取消时无痕还原且不留撤销记录，确认时合并为干净的一步撤销', () => {
    const { store, editor } = setupEditor();
    const node = store.transact('seed', (tx) =>
      tx.create(
        createNode('text', {
          parent: store.root.id,
          index: store.indexOnTop(store.root.id),
          seq: 1,
          text: '蔡老师',
          style: {
            fontFamily: { latin: 'Noto Sans SC', cjk: 'Noto Sans SC' },
            fontSize: 32,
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
    store.sealHistory();
    editor.select([node.id]);
    const initialHistoryLen = store.history().labels.length;

    // 预览多次然后取消：节点恢复原样，撤销栈和重做栈完全不变
    const session1 = createFontPreviewSession(editor);
    session1.preview({ fontFamily: { latin: 'Microsoft YaHei', cjk: 'Microsoft YaHei' }, fontWeight: 300 });
    expect((store.get(node.id) as TextNode).style.fontFamily.cjk).toBe('Microsoft YaHei');
    expect((store.get(node.id) as TextNode).style.fontWeight).toBe(300);
    session1.preview({ fontFamily: { latin: 'SimSun', cjk: 'SimSun' } });
    expect((store.get(node.id) as TextNode).style.fontFamily.cjk).toBe('SimSun');
    session1.cancel();
    expect((store.get(node.id) as TextNode).style.fontFamily.cjk).toBe('Noto Sans SC');
    expect((store.get(node.id) as TextNode).style.fontWeight).toBe(400);
    expect(store.history().labels.length).toBe(initialHistoryLen);
    expect(store.redoLabel).toBeNull();

    // 预览带字重的字体，最后确认不带字重的字体：先无痕撤销预览再提交，只多 1 步撤销且不会残留预览的字重 300
    const session2 = createFontPreviewSession(editor);
    session2.preview({ fontFamily: { latin: 'Microsoft YaHei', cjk: 'Microsoft YaHei' }, fontWeight: 300 });
    session2.commit({ fontFamily: { latin: 'SimSun', cjk: 'SimSun' } }, false);
    expect((store.get(node.id) as TextNode).style.fontFamily.cjk).toBe('SimSun');
    expect((store.get(node.id) as TextNode).style.fontWeight).toBe(400);
    expect(store.history().labels.length).toBe(initialHistoryLen + 1);
    store.undo();
    expect((store.get(node.id) as TextNode).style.fontFamily.cjk).toBe('Noto Sans SC');
  });
});
