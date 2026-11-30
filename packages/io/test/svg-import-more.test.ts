import { describe, expect, it } from 'vitest';
import type { DocumentData, SceneNode, TextNode } from '@shiba/core';
import { importSvg } from '../src';
import { applyColorMatrix, colorMatrixOf } from '../src/svg-import/color-matrix';
import { mediaMatches, parseStyleSheet } from '../src/svg-import/css';
import { markerVertices } from '../src/svg-import/markers';
import { spreadGradient } from '../src/svg-import/spread';

const svg = (body: string, attrs = 'width="200" height="100"'): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${attrs}>${body}</svg>`;

function contents(document: DocumentData): SceneNode[] {
  const nodes = Object.values(document.nodes);
  const board = nodes.find((n) => n.type === 'artboard')!;
  const out: SceneNode[] = [];
  const visit = (parent: string): void => {
    for (const n of nodes.filter((x) => x.parent === parent).sort((a, b) => (a.index < b.index ? -1 : 1))) {
      out.push(n);
      visit(n.id);
    }
  };
  visit(board.id);
  return out;
}

async function load(body: string, options: Parameters<typeof importSvg>[1] = {}) {
  const result = await importSvg(svg(body), { families: ['Inter'], ...options });
  return { result, nodes: contents(result.document) };
}

const texts = (nodes: SceneNode[]): TextNode[] => nodes.filter((n): n is TextNode => n.type === 'text');

describe('打开 SVG 的补充（#200）', () => {
  it('沿路径的字：变成沿路径排列的文本，路径换到画板坐标，startOffset 按长度或百分比，side="right" 翻到另一侧', async () => {
    const { nodes, result } = await load(`
      <defs><path id="arc" d="M10 50 L110 50" transform="translate(0 10)"/></defs>
      <g transform="translate(5 0)">
        <text font-size="10"><textPath href="#arc" startOffset="20%">Hello <tspan font-weight="bold">path</tspan></textPath></text>
        <text font-size="10"><textPath path="M0 0 L50 0" side="right">Back</textPath></text>
      </g>
      <text font-size="10"><textPath href="#missing">Lost</textPath></text>`);
    const [first, second, lost] = texts(nodes);
    expect(first!.text).toBe('Hello path');
    expect(first!.onPath!.subpaths[0]!.anchors.map((a) => [a.x, a.y])).toEqual([
      [15, 60],
      [115, 60],
    ]);
    expect(first!.onPath!.offset).toBe(20);
    expect(first!.transform).toEqual([1, 0, 0, 1, 0, 0]);
    expect(first!.spans?.some((span) => span.style.fontWeight === 700)).toBe(true);
    expect(second!.onPath!.flip).toBe(true);
    // 找不到路径：照普通文字，记一笔
    expect(lost!.onPath).toBeUndefined();
    expect(result.report.issues.text).toBe(1);
  });

  it('竖排：writing-mode 是 vertical-rl / tb 的变成竖排的文本，第一列的中线在 x 上，几列的列距按 x 的间隔', async () => {
    const { nodes } = await load(`
      <text x="100" y="10" font-size="20" writing-mode="tb">竖排</text>
      <text x="60" y="10" font-size="20" style="writing-mode: vertical-rl"><tspan x="60">一列</tspan><tspan x="30" y="10">二列</tspan></text>`);
    const [one, two] = texts(nodes);
    expect(one!.vertical).toBe(true);
    expect(one!.text).toBe('竖排');
    // 右上角在 x + 半个行宽（行高 1.2 × 字号 20 的一半）
    expect(one!.transform[4]).toBeCloseTo(112, 5);
    expect(one!.transform[5]).toBe(10);
    expect(two!.text).toBe('一列\n二列');
    expect(two!.style.lineHeight).toBe(1.5);
    expect(two!.transform[5]).toBe(10);
  });

  it('竖排从左往右（vertical-lr）的几列：每列单独一个竖排文本，第二列在第一列右边', async () => {
    const { nodes } = await load(`
      <text x="30" y="10" font-size="20" style="writing-mode: vertical-lr"><tspan x="30">一列</tspan><tspan x="60" y="10">二列</tspan></text>
      <text x="100" y="10" font-size="20" writing-mode="vertical-lr">单列</text>`);
    const [first, second, single] = texts(nodes);
    expect([first!.text, second!.text, single!.text]).toEqual(['一列', '二列', '单列']);
    expect([first, second, single].every((n) => n!.vertical)).toBe(true);
    // 每列的中线在自己的 x 上：右上角是 x + 半个行宽（12）；第一列没写 y 时从 <text> 的 y 开始（以前是 0）
    expect([first!.transform[5], second!.transform[5]]).toEqual([10, 10]);
    expect(first!.transform[4]).toBeCloseTo(42, 5);
    expect(second!.transform[4]).toBeCloseTo(72, 5);
    expect(single!.transform[4]).toBeCloseTo(112, 5);
  });

  it('图案：非矩形的形状是按形状裁剪的蒙版组；patternTransform 转过的照样铺满；格子太多时换成后备的颜色', async () => {
    const { nodes, result } = await load(`
      <defs>
        <pattern id="dots" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <circle cx="5" cy="5" r="2" fill="#f00"/>
        </pattern>
        <pattern id="tiny" width="0.5" height="0.5" patternUnits="userSpaceOnUse"><rect width="0.2" height="0.2"/></pattern>
      </defs>
      <ellipse cx="50" cy="50" rx="40" ry="30" fill="url(#dots)" fill-opacity="0.5" stroke="#000"/>
      <rect x="120" width="60" height="60" fill="url(#tiny) #00f"/>`);
    const group = nodes.find((n) => n.type === 'group' && n.mask === 'shape')!;
    expect(group.opacity).toBe(0.5);
    const dots = nodes.filter((n) => n.type === 'ellipse' && n.size[0] === 4);
    expect(dots.length).toBeGreaterThan(30);
    // 形状自己留着描边，填充去掉了
    const outline = nodes.find(
      (n) => n.type === 'ellipse' && n.size[0] === 80 && n.parent === group.parent && n.id !== group.id,
    );
    expect(outline && 'fill' in outline && outline.fill).toBeNull();
    // 60 × 60 里 0.5 的格子：一万四千多格，太多，换成后备的蓝色
    const blue = nodes.find((n) => n.type === 'rect' && n.size[0] === 60)!;
    expect('fill' in blue && blue.fill).toMatchObject({ type: 'solid', color: { r: 0, g: 0, b: 1 } });
    expect(result.report.issues.patterns).toBe(1);
  });

  it('渐变的重复、反射：色标按形状的范围一遍遍抄进去，反射的奇数遍倒过来，径向的半径拉长', async () => {
    const { nodes } = await load(`
      <defs>
        <linearGradient id="rep" x2="0.25" spreadMethod="repeat"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/></linearGradient>
        <linearGradient id="ref" x2="0.5" spreadMethod="reflect"><stop offset="0" stop-color="#000"/><stop offset="1" stop-color="#fff"/></linearGradient>
      </defs>
      <rect width="100" height="20" fill="url(#rep)"/>
      <rect y="30" width="100" height="20" fill="url(#ref)"/>`);
    const [rep, ref] = nodes.map((n) => ('fill' in n ? n.fill : null));
    expect(rep?.type === 'gradient' && rep.stops.map((s) => s.offset)).toEqual([
      0, 0.25, 0.25, 0.5, 0.5, 0.75, 0.75, 1,
    ]);
    expect(rep?.type === 'gradient' && rep.end.x).toBeCloseTo(1, 5);
    expect(ref?.type === 'gradient' && ref.stops.map((s) => [s.offset, Math.round(s.color.r)])).toEqual([
      [0, 0],
      [0.5, 1],
      [0.5, 1],
      [1, 0],
    ]);
    // 径向：中心到角是半径的两倍，展开成两遍
    const radial = spreadGradient(
      {
        kind: 'radial',
        stops: [
          { offset: 0, color: { r: 0, g: 0, b: 0, a: 1 } },
          { offset: 1, color: { r: 1, g: 1, b: 1, a: 1 } },
        ],
        x0: 0,
        y0: 0,
        x1: 0,
        y1: 0,
        r0: 0,
        r1: 10,
        matrix: [1, 0, 0, 1, 0, 0],
      },
      'repeat',
      [{ x: 20, y: 0 }],
    );
    expect(radial.r1).toBe(20);
    expect(radial.stops).toHaveLength(4);
  });

  it('调色的滤镜：feColorMatrix 直接算进颜色（默认在线性 RGB 里，sRGB 时按原值）；有图片时记一笔', async () => {
    const { nodes, result } = await load(`
      <defs>
        <filter id="gray"><feColorMatrix type="saturate" values="0"/></filter>
        <filter id="gray-srgb" color-interpolation-filters="sRGB"><feColorMatrix type="saturate" values="0"/></filter>
      </defs>
      <rect width="10" height="10" fill="#f00" filter="url(#gray)"/>
      <g filter="url(#gray-srgb)"><rect y="20" width="10" height="10" fill="#f00" stroke="#0f0"/><text y="50" fill="#00f">Hi</text></g>`);
    const fills = nodes.map((n) => ('fill' in n && n.fill?.type === 'solid' ? n.fill.color : null));
    // 线性 RGB：红的亮度 0.2126（按 saturate 的系数 0.213），换回 sRGB 大约 0.5
    expect(fills[0]!.r).toBeCloseTo(0.5, 1);
    expect(fills[0]!.r).toBe(fills[0]!.g);
    const srgb = nodes.find((n) => n.type === 'rect' && n.transform[5] === 20)!;
    expect('fill' in srgb && srgb.fill?.type === 'solid' && srgb.fill.color.r).toBeCloseTo(0.213, 3);
    expect('stroke' in srgb && srgb.stroke!.color.g).toBeCloseTo(0.715, 3);
    const text = texts(nodes)[0]!;
    expect(text.fill!.color.b).toBeCloseTo(0.072, 3);
    expect(result.report.issues.filters).toBe(0);
    expect(applyColorMatrix(colorMatrixOf('hueRotate', [180])!, { r: 1, g: 0, b: 0, a: 1 }, false).g).toBeGreaterThan(
      0.2,
    );
    expect(colorMatrixOf('saturate', [Number.NaN])).toBeNull();
  });

  it('标记：中间的 marker-mid、闭合形状上的标记照标记里画的放到每个顶点上，按方向转、按线宽缩放；箭头的大小按标记的大小', async () => {
    const { nodes } = await load(`
      <defs>
        <marker id="dot" markerWidth="4" markerHeight="4" refX="2" refY="2" viewBox="0 0 4 4">
          <circle cx="2" cy="2" r="2" fill="#f00"/>
        </marker>
        <marker id="tri" markerWidth="10" markerHeight="10" refX="0" refY="5" orient="auto" viewBox="0 0 10 10">
          <path d="M0 0 L10 5 L0 10 z"/>
        </marker>
      </defs>
      <polyline points="10,10 50,10 50,50" fill="none" stroke="#000" stroke-width="2" marker-mid="url(#dot)" marker-end="url(#tri)"/>
      <polygon points="100,10 150,10 125,50" fill="none" stroke="#000" marker-start="url(#dot)"/>`);
    const dots = nodes.filter((n) => n.type === 'ellipse');
    // 折线中间一个点（线宽 2：直径 4 × 2 = 8），多边形起点一个
    expect(dots.map((d) => d.size[0])).toEqual([8, 4]);
    expect(dots[0]!.transform[4]).toBeCloseTo(46, 5);
    const line = nodes.find((n) => n.type === 'path' && 'stroke' in n && n.stroke?.arrowEnd)!;
    // 箭头长 10 × 线宽 2 = 20，默认长 2 × 4 + 4 = 12
    expect('stroke' in line && line.stroke!.arrowScale).toBeCloseTo(1.67, 2);
    const vertices = markerVertices([0, 0, 0, 1, 10, 0, 1, 10, 10]);
    expect(vertices.map((v) => [v.kind, Math.round(v.angle)])).toEqual([
      ['start', 0],
      ['mid', 45],
      ['end', 90],
    ]);
  });

  it('标记里伸出视口的部分裁掉（裁剪内容的画框），overflow="visible" 的、没伸出去的不裁', async () => {
    const { nodes } = await load(`
      <defs>
        <marker id="big" markerWidth="4" markerHeight="4" refX="2" refY="2" markerUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="4" fill="#f00"/>
        </marker>
        <marker id="free" markerWidth="4" markerHeight="4" refX="2" refY="2" markerUnits="userSpaceOnUse" overflow="visible">
          <circle cx="2" cy="2" r="4" fill="#0f0"/>
        </marker>
        <marker id="fits" markerWidth="4" markerHeight="4" refX="2" refY="2" markerUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="2" fill="#00f"/>
        </marker>
      </defs>
      <polyline points="10,10 50,10 90,10" fill="none" stroke="#000" marker-mid="url(#big)"/>
      <polyline points="10,40 50,40 90,40" fill="none" stroke="#000" marker-mid="url(#free)"/>
      <polyline points="10,70 50,70 90,70" fill="none" stroke="#000" marker-mid="url(#fits)"/>`);
    // 裁剪的范围是标记的视口：4 × 4，中心对准顶点 (50, 10)（按视口遮的蒙版组认成了裁剪内容的画框）
    const frames = nodes.filter((n) => n.type === 'frame');
    expect(frames).toHaveLength(1);
    expect(frames[0]!.size).toEqual([4, 4]);
    expect([frames[0]!.transform[4], frames[0]!.transform[5]]).toEqual([48, 8]);
    const circles = nodes.filter((n) => n.type === 'ellipse');
    expect(circles).toHaveLength(3);
    expect(circles[0]!.parent).toBe(frames[0]!.id);
    expect(circles.slice(1).every((c) => c.parent !== frames[0]!.id)).toBe(true);
  });

  it('CSS：:first-child、:nth-child、:last-child 认得，:hover 这类整条不用；@media 按 SVG 的大小，打印、深色模式不算', async () => {
    const { nodes } = await load(`
      <style>
        rect:first-child { fill: #f00 }
        rect:nth-child(even) { fill: #0f0 }
        g > rect:last-child { stroke: #00f }
        rect:hover { fill: #ff0 }
        @media (max-width: 100px) { rect { opacity: 0.5 } }
        @media print { rect { fill: #000 } }
        @media screen and (min-width: 150px) { rect { stroke-width: 3 } }
      </style>
      <g><rect width="10" height="10"/><rect x="20" width="10" height="10"/><rect x="40" width="10" height="10"/></g>`);
    const rects = nodes.filter((n) => n.type === 'rect') as (SceneNode & {
      fill: { color: { r: number; g: number } } | null;
      stroke: { width: number } | null;
    })[];
    expect(rects[0]!.fill!.color.r).toBe(1);
    expect(rects[1]!.fill!.color.g).toBe(1);
    expect(rects[2]!.stroke).toMatchObject({ width: 3 });
    expect(rects.every((r) => r.opacity === 1)).toBe(true);
    expect(mediaMatches('(prefers-color-scheme: dark)')).toBe(false);
    expect(mediaMatches('not print')).toBe(true);
    expect(parseStyleSheet('a:hover{fill:red} b:nth-child(2n+1){fill:red}')).toHaveLength(1);
  });

  it('CSS：兄弟组合（+、~）、属性的几种比法、后代选择器配不下去时换一个祖先再试', async () => {
    const { nodes } = await load(`
      <style>
        .a + rect { fill: #f00 }
        .a ~ .b { stroke: #00f }
        rect[data-k~="two"] { opacity: 0.5 }
        rect[id^="pre"] { stroke-width: 4 }
        g.outer > g rect.deep { fill: #0f0 }
      </style>
      <g class="outer">
        <rect class="a" width="10" height="10"/>
        <rect x="20" width="10" height="10"/>
        <rect x="40" class="b" width="10" height="10" data-k="one two"/>
        <rect x="60" id="prefix" class="b" width="10" height="10"/>
        <g><g class="x"><rect class="deep" x="80" width="10" height="10"/></g></g>
      </g>`);
    const rects = nodes.filter((n) => n.type === 'rect') as (SceneNode & {
      fill: { color: { r: number; g: number; b: number } } | null;
      stroke: { width: number; color: { b: number } } | null;
    })[];
    // .a + rect：只有紧挨着的第二个
    expect(rects.map((r) => r.fill?.color.r ?? null)).toEqual([0, 1, 0, 0, 0]);
    // .a ~ .b：后面所有的 .b
    expect(rects.map((r) => (r.stroke ? r.stroke.color.b : null))).toEqual([null, null, 1, 1, null]);
    expect(rects.map((r) => r.opacity)).toEqual([1, 1, 0.5, 1, 1]);
    expect(rects[3]!.stroke!.width).toBe(4);
    // g.outer > g rect.deep：最近的 g（.x）的父元素不是 .outer，要换外面那个 g 再试（以前不回溯，配不上）
    expect(rects[4]!.fill!.color.g).toBe(1);
    // 括号里的加号和空格不当成组合符；组合符写在开头、结尾、两个挨着的整条不用
    expect(parseStyleSheet('rect:nth-child(2n + 1){fill:red}')).toHaveLength(1);
    expect(parseStyleSheet('+ rect{fill:red} rect >{fill:red} a > + b{fill:red}')).toHaveLength(0);
  });

  it('<switch> 按用户的语言挑子元素，requiredExtensions 不成立；SMIL 动画记一笔', async () => {
    const body = `
      <switch>
        <text requiredExtensions="http://example.com/x" y="10">ext</text>
        <text systemLanguage="zh,ja" y="10">中文</text>
        <text y="10">English</text>
      </switch>
      <rect width="10" height="10"><animate attributeName="x" to="50" dur="1s"/></rect>`;
    const zh = await load(body, { language: 'zh-CN' });
    expect(texts(zh.nodes).map((n) => n.text)).toEqual(['中文']);
    expect(zh.result.report.issues.animations).toBe(1);
    const en = await load(body, { language: 'en-US' });
    expect(texts(en.nodes).map((n) => n.text)).toEqual(['English']);
  });
});

describe('打开 SVG 时的字体', () => {
  const family = async (fontFamily: string, options: Parameters<typeof importSvg>[1] = {}) => {
    const { nodes } = await load(
      `<text x="10" y="30" font-family="${fontFamily}" font-size="20">Hi 你好</text>`,
      options,
    );
    return texts(nodes)[0]!.style.fontFamily;
  };
  const findFont = (name: string): string | null =>
    ({ arial: 'Arial', 'pingfang sc': 'PingFang SC' })[name.toLowerCase()] ?? null;

  it('列表里第一个宿主有的字体直接用；中文字体放进中文那一格', async () => {
    expect(await family("'Helvetica Neue', Arial, sans-serif", { findFont })).toEqual({
      latin: 'Arial',
      cjk: 'Noto Sans SC',
    });
    expect((await family("'PingFang SC', sans-serif", { findFont })).cjk).toBe('PingFang SC');
  });

  it('都没有时：保留第一个字体名（keepMissingFonts），或者照旧换成替代字体；只写通用名字的用替代字体', async () => {
    expect((await family("'Bebas Neue', sans-serif", { findFont, keepMissingFonts: true })).latin).toBe('Bebas Neue');
    expect((await family("'Bebas Neue', sans-serif", { findFont })).latin).toBe('Inter');
    expect((await family('sans-serif', { findFont, keepMissingFonts: true })).latin).toBe('Inter');
  });
});
