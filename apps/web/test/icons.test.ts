import { describe, expect, it } from 'vitest';
import { iconNames } from 'lucide-react/dynamic';
import { ICON_CATEGORIES, chineseTerms, iconCategory, searchIcons } from '../src/icons/catalog';

describe('图标的分类', () => {
  it('按名字里的词归类，顺序靠前的类优先', () => {
    expect(iconCategory('arrow-up')).toBe('arrows');
    expect(iconCategory('circle-arrow-down')).toBe('arrows');
    expect(iconCategory('file-text')).toBe('files');
    expect(iconCategory('bold')).toBe('text');
    expect(iconCategory('circle-check')).toBe('interface');
    expect(iconCategory('circle')).toBe('shapes');
    expect(iconCategory('map-pin')).toBe('maps');
    expect(iconCategory('shopping-cart')).toBe('commerce');
    expect(iconCategory('heart-pulse')).toBe('health');
    expect(iconCategory('cloud-rain')).toBe('weather');
    expect(iconCategory('a-made-up-thing')).toBe('other');
  });

  it('全部图标都有类别，归到"其他"的不到三成，每一类都不空', () => {
    const counts = new Map<string, number>();
    for (const name of iconNames) counts.set(iconCategory(name), (counts.get(iconCategory(name)) ?? 0) + 1);
    expect((counts.get('other') ?? 0) / iconNames.length).toBeLessThan(0.3);
    for (const category of ICON_CATEGORIES) expect(counts.get(category) ?? 0).toBeGreaterThan(0);
  });
});

describe('搜图标', () => {
  const names = [
    'arrow-up',
    'chevron-up',
    'arrow-down',
    'cup-soda',
    'folder',
    'folder-open',
    'file',
    'shopping-cart',
    'shopping-bag',
    'house',
  ];

  it('英文按片段找，几个词都要对上', () => {
    expect(searchIcons(names, 'arr')).toEqual(['arrow-up', 'arrow-down']);
    expect(searchIcons(names, 'folder open')).toEqual(['folder-open']);
    expect(searchIcons(names, '')).toEqual(names);
  });

  it('中文按对照表切词：每段满足一个就行，几段都要满足；"上"按整词找，不会找出 cup', () => {
    expect(chineseTerms('向上箭头')).toEqual([['up'], ['arrow', 'chevron', 'arrows', 'chevrons']]);
    expect(searchIcons(names, '向上箭头')).toEqual(['arrow-up', 'chevron-up']);
    expect(searchIcons(names, '文件夹')).toEqual(['folder', 'folder-open']);
    expect(searchIcons(names, '购物车')).toEqual(['shopping-cart']);
    expect(searchIcons(names, '首页')).toEqual(['house']);
    // 对不上的中文找不到东西，不会全部列出来
    expect(searchIcons(names, '哈哈')).toEqual([]);
  });
});
