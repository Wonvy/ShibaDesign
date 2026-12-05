import { describe, expect, it } from 'vitest';
import {
  ICON_SETS,
  batches,
  collectionUrl,
  iconLabel,
  iconSet,
  iconSvg,
  iconsUrl,
  parseCollection,
  parseIcons,
  parseSearch,
  searchUrl,
} from '../src/icons/iconify';
import { sanitizeSvgBody, svgDocument } from '../src/icons/svg-sanitize';

describe('洗一段从网上取来的 SVG', () => {
  it('画图的标签和属性留着，别的扔掉', () => {
    const body = sanitizeSvgBody(
      '<path d="M0 0h24v24H0z" fill="currentColor" fill-rule="evenodd"/><circle cx="12" cy="12" r="5" stroke="#f00" stroke-width="2"/>',
    );
    expect(body).toContain('<path d="M0 0h24v24H0z" fill="currentColor" fill-rule="evenodd"/>');
    expect(body).toContain('<circle cx="12" cy="12" r="5" stroke="#f00" stroke-width="2"/>');
  });

  it('script、style、image、文字这些连同里面的东西一起扔掉', () => {
    expect(sanitizeSvgBody('<script>alert(1)</script><path d="M0 0"/>')).toBe('<path d="M0 0"/>');
    expect(sanitizeSvgBody('<style>*{x:y}</style><path d="M0 0"/>')).toBe('<path d="M0 0"/>');
    expect(sanitizeSvgBody('<image href="https://evil.example/x.png"/>')).toBe('');
    expect(sanitizeSvgBody('<foreignObject><div onclick="x()">hi</div></foreignObject>')).toBe('');
    expect(sanitizeSvgBody('<text x="0">文字</text>')).toBe('');
    // 丢掉的那一层里面的也一起丢，后面的照常留着
    expect(sanitizeSvgBody('<a href="https://evil.example"><path d="M1 1"/></a><path d="M2 2"/>')).toBe(
      '<path d="M2 2"/>',
    );
  });

  it('事件属性、javascript:、指到外面的引用都扔掉', () => {
    expect(sanitizeSvgBody('<path d="M0 0" onclick="alert(1)" onload="x"/>')).toBe('<path d="M0 0"/>');
    expect(sanitizeSvgBody('<path d="M0 0" fill="url(https://evil.example/x#a)"/>')).toBe('<path d="M0 0"/>');
    expect(sanitizeSvgBody('<use href="https://evil.example#a"/>')).toBe('<use/>');
    // 本段里的引用留着
    expect(sanitizeSvgBody('<path d="M0 0" fill="url(#a)" clip-path="url(#c)"/>')).toContain('fill="url(#a)"');
    expect(sanitizeSvgBody('<use href="#a"/>')).toBe('<use href="#a"/>');
  });

  it('编组、渐变、蒙版这些留着，没关的标签补上，值重新转义', () => {
    const body = sanitizeSvgBody(
      '<defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient></defs><g transform="translate(2 2)"><path d="M0 0">',
    );
    expect(body).toContain('<linearGradient id="g">');
    expect(body).toContain('<g transform="translate(2 2)">');
    expect(body.endsWith('</path></g>')).toBe(true);
    expect(sanitizeSvgBody('<path d="M0 0" id="a&quot;b"/>')).toContain('&quot;');
    expect(sanitizeSvgBody('<!-- 注释 --><path d="M0 0"/>')).toBe('<path d="M0 0"/>');
  });

  it('坏的、太长的、空的都不崩，返回空', () => {
    expect(sanitizeSvgBody('')).toBe('');
    expect(sanitizeSvgBody('<<<>>>')).toBe('');
    expect(sanitizeSvgBody('<path d="M0 0"')).toBe('');
    expect(sanitizeSvgBody('x'.repeat(300 * 1024))).toBe('');
    expect(sanitizeSvgBody(123 as unknown as string)).toBe('');
  });

  it('拼成整张 SVG：viewBox 是图标自己的画布，放多大另算', () => {
    expect(svgDocument('<path d="M0 0"/>', 24, 24)).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path d="M0 0"/></svg>',
    );
    // 长边放到 48：16 的画布放大三倍
    expect(svgDocument('<path/>', 16, 8, 48)).toContain('width="48" height="24" viewBox="0 0 16 8"');
    expect(svgDocument('<path/>', 0, -1)).toContain('viewBox="0 0 24 24"');
  });
});

describe('在线图标库（Iconify）', () => {
  it('列出来的每一套都写了许可，前缀不重', () => {
    const prefixes = ICON_SETS.map((s) => s.prefix);
    expect(new Set(prefixes).size).toBe(prefixes.length);
    expect(ICON_SETS.length).toBeGreaterThan(20);
    for (const set of ICON_SETS) {
      expect(set.name.length).toBeGreaterThan(0);
      expect(set.license.length).toBeGreaterThan(0);
      expect(set.prefix).toMatch(/^[a-z0-9][a-z0-9-]*$/);
    }
    expect(iconSet('mdi')?.name).toBe('Material Design Icons');
    expect(iconSet('没有这套')).toBeNull();
    // 要署名的标出来了
    expect(ICON_SETS.find((s) => s.prefix === 'fa6-solid')?.attribution).toBe(true);
  });

  it('搜索、取数据的地址：前缀和图标名不合规矩的不往地址里拼', () => {
    expect(searchUrl('home')).toContain('query=home');
    expect(searchUrl('home', ['mdi', 'tabler'])).toContain('prefixes=mdi%2Ctabler');
    expect(searchUrl('home', ['../evil'])).not.toContain('evil');
    expect(iconsUrl('mdi', ['home', 'account'])).toBe('https://api.iconify.design/mdi.json?icons=home,account');
    expect(iconsUrl('mdi', ['bad name', 'home'])).toBe('https://api.iconify.design/mdi.json?icons=home');
    expect(() => iconsUrl('../evil', ['home'])).toThrow();
    expect(() => iconsUrl('mdi', ['../x'])).toThrow();
    expect(collectionUrl('tabler')).toContain('prefix=tabler');
  });

  it('按套分批，一批最多 32 个', () => {
    const icons = [
      ...Array.from({ length: 40 }, (_, i) => ({ prefix: 'mdi', name: `icon-${i}` })),
      { prefix: 'tabler', name: 'home' },
      { prefix: '坏的', name: 'home' },
    ];
    const groups = batches(icons);
    expect(groups.map((g) => [g.prefix, g.names.length])).toEqual([
      ['mdi', 32],
      ['mdi', 8],
      ['tabler', 1],
    ]);
  });

  it('读搜索结果和一套的目录；认不出的跳过', () => {
    expect(parseSearch({ icons: ['mdi:home', 'tabler:user', 'bad', 'x:../y', 5] })).toEqual([
      { prefix: 'mdi', name: 'home' },
      { prefix: 'tabler', name: 'user' },
    ]);
    expect(parseSearch(null)).toEqual([]);
    expect(parseSearch({ icons: 'nope' })).toEqual([]);
    const collection = parseCollection(
      { uncategorized: ['a', 'b'], categories: { Arrows: ['c'], Bad: ['坏的', 5] } },
      'mdi',
    );
    expect(collection.map((i) => i.name)).toEqual(['a', 'b', 'c']);
    expect(collection[0]!.prefix).toBe('mdi');
  });

  it('读一批图标：SVG 先洗一遍，大小用自己的、没有时用整套的', () => {
    const icons = parseIcons({
      width: 24,
      height: 24,
      icons: {
        home: { body: '<path d="M0 0"/><script>x()</script>' },
        small: { body: '<path d="M1 1"/>', width: 16, height: 16 },
        empty: { body: '<text>没有图形</text>' },
        bad: 5,
      },
    });
    expect([...icons.keys()]).toEqual(['home', 'small']);
    expect(icons.get('home')).toEqual({ body: '<path d="M0 0"/>', width: 24, height: 24 });
    expect(icons.get('small')!.width).toBe(16);
    expect(parseIcons(null).size).toBe(0);
    // 整套、单个都没写大小时按 16（Iconify 的默认）
    expect(parseIcons({ icons: { a: { body: '<path d="M0 0"/>' } } }).get('a')!.width).toBe(16);
  });

  it('放进文档的整张 SVG 和图标的名字', () => {
    const svg = iconSvg({ body: '<path d="M0 0"/>', width: 24, height: 24 }, 48);
    expect(svg).toContain('width="48" height="48" viewBox="0 0 24 24"');
    expect(iconLabel({ prefix: 'mdi', name: 'home' })).toBe('home (Material Design Icons)');
    expect(iconLabel({ prefix: 'unknown', name: 'home' })).toBe('home');
  });
});
