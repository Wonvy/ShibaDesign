import { describe, expect, it } from 'vitest';
import { aliasesForFamily, preferredChineseAlias } from '../src/font-names';
import {
  charPinyinInitials,
  extractInitialUnits,
  filterFontCandidates,
  loadRecentFonts,
  recordRecentFont,
  searchFonts,
  type FontSearchCandidate,
} from '../src/font-search';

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
});
