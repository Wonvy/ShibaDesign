import { gzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { rectOutline, toSubpaths, type DocumentData, type SceneNode } from '@shiba/core';
import { SvgImportError, encodePng, importSvg, looksLikeSvg } from '../src';
import { asSmoothRoundedRect } from '../src/pdf/geometry';
import { parseCssColor } from '../src/svg-import/color';
import { matchSelector, parseDeclarations, parseStyleSheet } from '../src/svg-import/css';
import { readFilter } from '../src/svg-import/filters';
import {
  parseAspectRatio,
  parseLength,
  parsePathData,
  parseTransform,
  viewBoxTransform,
} from '../src/svg-import/geometry';
import { parseXml } from '../src/xml';

const svg = (body: string, attrs = 'width="200" height="100"'): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${attrs}>${body}</svg>`;

/** 画板下面的节点，按层叠顺序；编组展开成 [编组, ...子节点] */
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

async function load(body: string, attrs?: string) {
  const result = await importSvg(svg(body, attrs), { families: ['Inter', 'Noto Sans SC'] });
  return { result, nodes: contents(result.document) };
}

describe('SVG 的几何', () => {
  it('路径数据：相对坐标、M 后面接着的坐标是直线、S 和 T 取对称的控制点、圆弧换成三次曲线', () => {
    expect(parsePathData('M10 10 20 20 l5 0 h5 v-5 z')).toEqual([
      0, 10, 10, 1, 20, 20, 1, 25, 20, 1, 30, 20, 1, 30, 15, 4,
    ]);
    const smooth = parsePathData('M0 0 C10 0 20 10 20 20 S30 40 40 40');
    expect(smooth.slice(10, 13)).toEqual([2, 20, 30]);
    const quad = parsePathData('M0 0 Q10 0 10 10 T10 20');
    expect(quad.slice(8)).toEqual([3, 10, 20, 10, 20]);
    // 半圆：从 (0,0) 到 (20,0)，半径 10，两段 90° 的三次曲线，经过 (10,10)
    const arc = parsePathData('M0 0 A10 10 0 0 0 20 0');
    expect(arc.filter((v) => v === 2)).toHaveLength(2);
    expect(arc[7]).toBeCloseTo(10);
    expect(arc[8]).toBeCloseTo(10);
    // 标志紧挨着写；数字连着写（"-.5.5"）
    expect(parsePathData('M0 0a5 5 0 0110 0').filter((v) => v === 2).length).toBeGreaterThan(0);
    expect(parsePathData('M-.5.5L1-1')).toEqual([0, -0.5, 0.5, 1, 1, -1]);
    // 写错的地方为止，前面的照样要
    expect(parsePathData('M0 0 L10 10 L oops')).toEqual([0, 0, 0, 1, 10, 10]);
    // 半径不够大时放大到正好够得着
    const small = parsePathData('M0 0 A1 1 0 0 1 20 0');
    expect(small[small.length - 2]).toBeCloseTo(20);
  });

  it('变换：几步依次乘起来，绕点旋转，写错整条不用', () => {
    expect(parseTransform('translate(10, 20) scale(2)')).toEqual([2, 0, 0, 2, 10, 20]);
    const r = parseTransform('rotate(90 10 10)')!;
    expect(r.map((v) => Math.round(v * 1000) / 1000 || 0)).toEqual([0, 1, -1, 0, 20, 0]);
    expect(parseTransform('matrix(1 0 0 1 5 6)')).toEqual([1, 0, 0, 1, 5, 6]);
    expect(parseTransform('translate(10) bogus(3)')).toBeNull();
    expect(parseTransform('scale(1 2 3)')).toBeNull();
  });

  it('viewBox 按 preserveAspectRatio 放进视口：居中缩到放得下、铺满裁掉、拉伸', () => {
    expect(viewBoxTransform([0, 0, 100, 50], 200, 200, parseAspectRatio(undefined))).toEqual([2, 0, 0, 2, 0, 50]);
    expect(viewBoxTransform([0, 0, 100, 50], 200, 200, parseAspectRatio('xMinYMin slice'))).toEqual([4, 0, 0, 4, 0, 0]);
    expect(viewBoxTransform([10, 10, 100, 50], 200, 200, parseAspectRatio('none'))).toEqual([2, 0, 0, 4, -20, -40]);
  });

  it('长度的单位：毫米、点、英寸、百分比、em', () => {
    expect(parseLength('25.4mm', 0)).toBeCloseTo(96);
    expect(parseLength('12pt', 0)).toBeCloseTo(16);
    expect(parseLength('1in', 0)).toBe(96);
    expect(parseLength('50%', 300)).toBe(150);
    expect(parseLength('2em', 0, 10)).toBe(20);
    expect(parseLength('3furlongs', 0)).toBeNull();
  });

  it('颜色：名字、四位的十六进制、rgb() 和 hsl()', () => {
    expect(parseCssColor('rebeccapurple')).toEqual({ r: 0.4, g: 0.2, b: 0.6, a: 1 });
    expect(parseCssColor('#f008')!.a).toBeCloseTo(0.533, 2);
    expect(parseCssColor('rgb(255 0 0 / 50%)')).toEqual({ r: 1, g: 0, b: 0, a: 0.5 });
    expect(parseCssColor('hsl(120, 100%, 25%)')!.g).toBeCloseTo(0.5);
    expect(parseCssColor('transparent')!.a).toBe(0);
    expect(parseCssColor('notacolor')).toBeNull();
  });

  it('平滑的圆角矩形：从路径认回半径和平滑度；普通圆角、别的形状不认', () => {
    const outline = rectOutline(120, 80, [20, 20, 10, 0], { smoothing: 0.6 });
    const shifted = {
      ...outline,
      anchors: outline.anchors.map((a) => ({
        ...a,
        x: a.x + 5,
        y: a.y + 7,
        inX: a.inX + 5,
        inY: a.inY + 7,
        outX: a.outX + 5,
        outY: a.outY + 7,
      })),
    };
    const found = asSmoothRoundedRect([shifted])!;
    expect(found.smoothing).toBeCloseTo(0.6, 2);
    expect(found.radii.map((r) => Math.round(r))).toEqual([20, 20, 10, 0]);
    expect(found.box.x0).toBeCloseTo(5);
    expect(asSmoothRoundedRect([rectOutline(100, 50, [10, 10, 10, 10])])).toBeNull();
    expect(asSmoothRoundedRect(toSubpaths([0, 0, 0, 1, 100, 0, 1, 50, 80, 4]))).toBeNull();
  });
});

describe('SVG 的样式表', () => {
  it('优先级：属性 < 样式表（id > 类 > 元素名，一样时后写的赢）< style 属性；认不了的选择器不用', () => {
    const rules = parseStyleSheet(`
      rect { fill: red }
      .a { fill: green; stroke: blue !important }
      #x { fill: yellow }
      g > .a { stroke-width: 3 }
      rect:hover { fill: black }
      @media print { rect { fill: white } }
    `);
    expect(rules.map((r) => Object.keys(r.declarations).join())).toEqual([
      'fill',
      'fill,stroke',
      'fill',
      'stroke-width',
    ]);
    const root = parseXml('<svg><g><rect id="x" class="a b"/></g><rect class="a"/></svg>');
    const g = root.children[0]!;
    const inner = g.children[0]!;
    const outer = root.children[1]!;
    expect(matchSelector(rules[3]!.selector, inner, [g, root])).toBe(true);
    expect(matchSelector(rules[3]!.selector, outer, [root])).toBe(false);
    expect(rules[2]!.selector.specificity).toBeGreaterThan(rules[1]!.selector.specificity);
    expect(parseDeclarations('fill: red; /* x */ stroke : #000 !important ;; bad')).toEqual({
      fill: 'red',
      stroke: '#000',
    });
  });

  it('类和元素名的样式、继承、style 属性都套上', async () => {
    const { nodes } = await load(`
      <style><![CDATA[ .cls-1{fill:#00f} g rect{stroke:red;stroke-width:4} ]]></style>
      <g fill="green"><rect class="cls-1" width="10" height="10"/><rect x="20" width="10" height="10" style="fill:#ff0"/>
      <rect x="40" width="10" height="10"/></g>`);
    const rects = nodes.filter((n) => n.type === 'rect');
    const color = (n: SceneNode) => ('fill' in n && n.fill?.type === 'solid' ? n.fill.color : null);
    expect(color(rects[0]!)).toEqual({ r: 0, g: 0, b: 1, a: 1 });
    expect(color(rects[1]!)).toEqual({ r: 1, g: 1, b: 0, a: 1 });
    expect(color(rects[2]!)?.g).toBeCloseTo(0.502, 2);
    expect(rects.every((r) => r.type === 'rect' && r.stroke?.width === 4)).toBe(true);
  });
});

describe('打开 SVG', () => {
  it('矩形、圆、椭圆是矩形、椭圆；转过的矩形带着旋转；斜切的、椭圆圆角的是路径；viewBox 的缩放乘进大小', async () => {
    const { nodes, result } = await load(
      `<rect x="10" y="10" width="40" height="20" rx="5"/>
       <rect width="10" height="10" transform="translate(100 50) rotate(30)"/>
       <rect width="10" height="10" transform="skewX(20)"/>
       <rect width="20" height="10" rx="6" ry="2"/>
       <circle cx="50" cy="50" r="10"/><ellipse cx="0" cy="0" rx="10" ry="5" transform="scale(2 1)"/>`,
      'width="400" height="200" viewBox="0 0 200 100"',
    );
    expect(result.report.width).toBe(400);
    expect(nodes.map((n) => n.type)).toEqual(['rect', 'rect', 'path', 'path', 'ellipse', 'ellipse']);
    const [first, rotated] = nodes;
    expect(first!.size).toEqual([80, 40]);
    expect(first!.transform).toEqual([1, 0, 0, 1, 20, 20]);
    expect(first!.type === 'rect' && first.cornerRadius).toBe(10);
    expect(rotated!.size).toEqual([20, 20]);
    expect(rotated!.transform[1]).toBeCloseTo(Math.sin(Math.PI / 6));
    expect(rotated!.transform[4]).toBe(200);
    expect(nodes[4]!.size).toEqual([40, 40]);
    expect(nodes[5]!.size).toEqual([80, 20]);
  });

  it('路径正好是矩形、椭圆、圆角矩形时还原成形状；描边、虚线、端点、拐角、斜接限制跟着缩放', async () => {
    const { nodes } = await load(
      `<path d="M10 10 H60 V40 H10 Z" fill="red"/>
       <path d="M100 50 a 20 10 0 1 0 40 0 a 20 10 0 1 0 -40 0" fill="blue"/>
       <path d="M10 60 L80 60 L80 90" fill="none" stroke="#000" stroke-width="2" stroke-dasharray="4 2 1"
             stroke-linecap="round" stroke-linejoin="bevel" transform="scale(2)"/>
       <polygon points="0,0 10,0 10,10" stroke="red" stroke-miterlimit="10"/>`,
    );
    expect(nodes.map((n) => n.type)).toEqual(['rect', 'ellipse', 'path', 'path']);
    const line = nodes[2]!;
    expect(line.type === 'path' && line.stroke).toMatchObject({
      width: 4,
      dash: [8, 4, 2, 8, 4, 2],
      cap: 'round',
      join: 'bevel',
    });
    expect(line.type === 'path' && line.subpaths[0]!.closed).toBe(false);
    expect(nodes[3]!.type === 'path' && nodes[3]!.stroke?.miterLimit).toBe(10);
  });

  it('编组是编组，名字取 id、data-name；只包着一个东西的编组去掉，名字和不透明度挪过去；display:none 不画', async () => {
    const { nodes } = await load(`
      <g id="Logo" opacity="0.5"><rect width="10" height="10"/></g>
      <g id="g12"><rect width="5" height="5"/><circle r="3"/></g>
      <g data-name="Icons" style="mix-blend-mode:multiply"><rect width="1" height="1"/><rect width="2" height="2"/></g>
      <rect width="9" height="9" display="none"/><rect width="9" height="9" visibility="hidden"/>`);
    expect(nodes.map((n) => `${n.type}:${n.name ?? ''}`)).toEqual([
      'rect:Logo',
      'group:',
      'rect:',
      'ellipse:',
      'group:Icons',
      'rect:',
      'rect:',
    ]);
    expect(nodes[0]!.opacity).toBe(0.5);
    expect(nodes[4]!.blendMode).toBe('multiply');
  });

  it('<use> 复制引用的东西，样式从 <use> 继承；<symbol> 按 viewBox 放进 width × height；自己引用自己不会转圈', async () => {
    const { nodes } = await load(`
      <defs><path id="p" d="M0 0 H10 V10 Z"/><symbol id="s" viewBox="0 0 10 10"><rect width="10" height="10"/></symbol>
      <g id="loop"><use href="#loop"/><rect width="1" height="1"/></g></defs>
      <use xlink:href="#p" x="20" y="5" fill="red"/>
      <use href="#s" x="50" y="0" width="40" height="40"/>
      <use href="#loop" x="100"/>`);
    const types = nodes.map((n) => n.type);
    expect(types).toEqual(['path', 'rect', 'rect']);
    expect(nodes[0]!.transform).toEqual([1, 0, 0, 1, 20, 5]);
    expect('fill' in nodes[0]! && nodes[0]!.fill).toMatchObject({ type: 'solid', color: { r: 1, g: 0, b: 0 } });
    expect(nodes[1]!.size).toEqual([40, 40]);
    expect(nodes[2]!.transform[4]).toBe(100);
  });

  it('按矩形裁剪的编组认成画框，前后同样大小的填充、描边矩形合进去；别的裁剪是蒙版组；<mask> 按亮度遮', async () => {
    const { nodes } = await load(`
      <defs><clipPath id="c"><rect x="10" y="10" width="50" height="30" rx="4"/></clipPath>
      <clipPath id="star"><path d="M0 0 L20 0 L10 20 Z"/></clipPath>
      <clipPath id="two"><circle cx="5" cy="5" r="5"/><circle cx="20" cy="5" r="5"/></clipPath>
      <mask id="m"><rect width="100" height="100" fill="#fff"/></mask></defs>
      <rect x="10" y="10" width="50" height="30" rx="4" fill="#eee"/>
      <g clip-path="url(#c)"><rect x="40" y="20" width="80" height="10" fill="red"/></g>
      <rect x="10" y="10" width="50" height="30" rx="4" fill="none" stroke="#000"/>
      <rect width="30" height="30" clip-path="url(#star)"/>
      <rect width="30" height="30" clip-path="url(#two)"/>
      <circle cx="50" cy="50" r="10" mask="url(#m)"/>`);
    const frame = nodes[0]!;
    expect(frame.type).toBe('frame');
    if (frame.type !== 'frame') return;
    expect(frame.transform).toEqual([1, 0, 0, 1, 10, 10]);
    expect(frame.size).toEqual([50, 30]);
    expect(frame.cornerRadius).toBe(4);
    expect(frame.fill?.type).toBe('solid');
    expect(frame.stroke?.width).toBe(1);
    expect(frame.clip).toBe(true);
    expect(nodes[1]!.transform).toEqual([1, 0, 0, 1, 30, 10]);
    const masks = nodes.filter((n) => n.type === 'group').map((n) => (n.type === 'group' ? n.mask : null));
    expect(masks.filter(Boolean)).toEqual(['shape', 'alpha', 'luminance']);
  });

  it('渐变：按包围盒和按用户坐标两种、gradientTransform、href 继承色标、径向的椭圆；图案铺成按形状裁剪的格子', async () => {
    const { nodes, result } = await load(`
      <defs>
        <linearGradient id="base"><stop offset="0" stop-color="#f00"/><stop offset="100%" stop-color="#00f" stop-opacity=".5"/></linearGradient>
        <linearGradient id="v" href="#base" x1="0" y1="0" x2="0" y2="1"/>
        <linearGradient id="u" xlink:href="#base" gradientUnits="userSpaceOnUse" x1="10" y1="0" x2="110" y2="0"/>
        <radialGradient id="r" href="#base" gradientTransform="translate(0.5 0.5) scale(1 0.5) translate(-0.5 -0.5)"/>
        <pattern id="pat" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="2" height="2"/></pattern>
      </defs>
      <rect width="100" height="50" fill="url(#v)"/>
      <rect x="10" width="100" height="50" fill="url(#u)"/>
      <rect width="100" height="100" fill="url(#r)"/>
      <rect width="10" height="10" fill="url(#pat) #0f0"/>`);
    const fills = nodes.map((n) => ('fill' in n ? n.fill : null));
    expect(fills[0]).toMatchObject({ type: 'gradient', kind: 'linear', start: { x: 0, y: 0 }, end: { x: 0, y: 1 } });
    expect(fills[0]?.type === 'gradient' && fills[0].stops[1]!.color.a).toBe(0.5);
    expect(fills[1]).toMatchObject({ type: 'gradient', start: { x: 0, y: 0 }, end: { x: 1, y: 0 } });
    expect(fills[2]).toMatchObject({ type: 'gradient', kind: 'radial', start: { x: 0.5, y: 0.5 }, aspect: 0.5 });
    // 图案：10 × 10 的形状里 4 × 4 的格子，铺 3 × 3 = 9 格，放进按形状裁剪的编组（形状是矩形时认成裁剪的画框）
    const frames = nodes.filter((n) => n.type === 'frame' && n.clip);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.size).toEqual([10, 10]);
    const tiles = nodes.filter((n) => n.type === 'rect' && n.size[0] === 2);
    expect(tiles).toHaveLength(9);
    expect(tiles.map((n) => [n.transform[4], n.transform[5]]).slice(0, 3)).toEqual([
      [0, 0],
      [4, 0],
      [8, 0],
    ]);
    expect(result.report.issues.patterns).toBe(0);
  });

  it('文字：一段段拼成几行，左对齐的几行合成一个文本，粗细和颜色不同的字是字符级样式；居中的用固定宽度', async () => {
    const { nodes } = await load(`
      <text x="10" y="30" font-family="'Inter', sans-serif" font-size="20" fill="#333">
        Hello   <tspan font-weight="bold" fill="red">big</tspan> world
        <tspan x="10" dy="24">Second line</tspan>
      </text>
      <text x="100" y="80" text-anchor="middle" font-family="Times New Roman" font-size="10" font-style="italic">中</text>`);
    const [first, second] = nodes;
    expect(first!.type).toBe('text');
    if (first!.type !== 'text' || second!.type !== 'text') return;
    expect(first.text).toBe('Hello big world\nSecond line');
    expect(first.style.fontFamily.latin).toBe('Inter');
    expect(first.style.lineHeight).toBe(1.2);
    expect(first.sizing).toBe('auto');
    expect(first.spans).toEqual([{ start: 6, end: 9, style: { fontWeight: 700, color: { r: 1, g: 0, b: 0, a: 1 } } }]);
    // 第一行的基线在 y = 30：顶边往上退一个"顶边到基线"的距离
    expect(first.transform[5]).toBeCloseTo(30 - 20 * ((1.2 - 1.16) / 2 + 0.93), 1);
    expect(second.align).toBe('center');
    expect(second.sizing).toBe('fixed');
    expect(second.transform[4] + second.size[0] / 2).toBeCloseTo(100, 5);
    expect(second.style.italic).toBe(true);
  });

  it('滤镜：我们导出的写法、Figma 的写法、feDropShadow、单独的模糊；认不了的记一笔', () => {
    const effects = (xml: string) => readFilter(parseXml(xml));
    const ours = effects(`<filter>
      <feMorphology in="SourceAlpha" operator="dilate" radius="2" result="e0s"/>
      <feOffset in="e0s" dx="1" dy="4" result="e0o"/><feGaussianBlur in="e0o" stdDeviation="3" result="e0b"/>
      <feFlood flood-color="#000000" flood-opacity="0.25"/><feComposite in2="e0b" operator="in" result="e0"/>
      <feComponentTransfer in="SourceAlpha" result="e1v"><feFuncA type="table" tableValues="1 0"/></feComponentTransfer>
      <feOffset in="e1v" dx="0" dy="2" result="e1o"/><feFlood flood-color="#ff0000"/>
      <feComposite in2="e1o" operator="in" result="e1c"/><feComposite in="e1c" in2="SourceAlpha" operator="in" result="e1"/>
      <feMerge result="merged"><feMergeNode in="e0"/><feMergeNode in="SourceGraphic"/><feMergeNode in="e1"/></feMerge>
      <feGaussianBlur in="merged" stdDeviation="1.5"/></filter>`);
    expect(ours.complete).toBe(true);
    expect(ours.effects).toEqual([
      { type: 'dropShadow', color: { r: 0, g: 0, b: 0, a: 0.25 }, x: 1, y: 4, blur: 6, spread: 2 },
      { type: 'innerShadow', color: { r: 1, g: 0, b: 0, a: 1 }, x: 0, y: 2, blur: 0, spread: 0 },
      { type: 'layerBlur', radius: 3 },
    ]);
    const figma = effects(`<filter><feFlood flood-opacity="0" result="BackgroundImageFix"/>
      <feColorMatrix in="SourceAlpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0" result="hardAlpha"/>
      <feOffset dy="4"/><feGaussianBlur stdDeviation="2"/><feComposite in2="hardAlpha" operator="out"/>
      <feColorMatrix type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.25 0"/>
      <feBlend mode="normal" in2="BackgroundImageFix" result="effect1_dropShadow"/>
      <feBlend mode="normal" in="SourceGraphic" in2="effect1_dropShadow" result="shape"/>
      <feColorMatrix in="SourceAlpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0" result="hardAlpha"/>
      <feOffset dx="2"/><feGaussianBlur stdDeviation="1"/><feComposite in2="hardAlpha" operator="arithmetic" k2="-1" k3="1"/>
      <feColorMatrix type="matrix" values="0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 0.5 0"/>
      <feBlend mode="normal" in2="shape" result="effect2_innerShadow"/></filter>`);
    expect(figma.effects).toEqual([
      { type: 'dropShadow', color: { r: 0, g: 0, b: 0, a: 0.25 }, x: 0, y: 4, blur: 4, spread: 0, knockout: true },
      { type: 'innerShadow', color: { r: 1, g: 1, b: 1, a: 0.5 }, x: 2, y: 0, blur: 2, spread: 0 },
    ]);
    expect(
      effects('<filter><feDropShadow dx="3" dy="3" stdDeviation="2" flood-color="red"/></filter>').effects[0],
    ).toMatchObject({
      type: 'dropShadow',
      blur: 4,
      color: { r: 1, g: 0, b: 0, a: 1 },
    });
    expect(effects('<filter><feGaussianBlur stdDeviation="5"/></filter>').effects).toEqual([
      { type: 'layerBlur', radius: 10 },
    ]);
    expect(effects('<filter><feTurbulence baseFrequency="0.05"/></filter>').complete).toBe(false);
  });

  it('标记变成箭头：三角、圆点、开口的箭头', async () => {
    const { nodes } = await load(`
      <defs><marker id="tri"><path d="M0 0 L10 5 L0 10 Z"/></marker><marker id="dot"><circle r="3"/></marker>
      <marker id="open"><polyline points="0,0 10,5 0,10" fill="none" stroke="#000"/></marker></defs>
      <line x1="0" y1="10" x2="100" y2="10" stroke="#000" marker-start="url(#dot)" marker-end="url(#tri)"/>
      <polyline points="0,40 50,40 50,80" fill="none" stroke="#000" marker-end="url(#open)"/>`);
    expect(nodes.map((n) => (n.type === 'path' ? [n.stroke?.arrowStart, n.stroke?.arrowEnd] : null))).toEqual([
      ['circle', 'triangle'],
      [undefined, 'arrow'],
    ]);
  });

  it('内嵌的图片是填了图片的矩形，按 preserveAspectRatio 放；内嵌的 SVG 拆开；链接到外面的跳过并记一笔', async () => {
    const png = encodePng(2, 1, new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255]), 4);
    const base64 = btoa(String.fromCharCode(...png));
    const inner = encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="red"/></svg>',
    );
    const { nodes, result } = await load(`
      <image x="10" y="10" width="40" height="40" href="data:image/png;base64,${base64}" preserveAspectRatio="xMinYMin slice"/>
      <image x="60" y="0" width="20" height="20" xlink:href="data:image/svg+xml,${inner}"/>
      <image href="https://example.com/a.png" width="10" height="10"/>`);
    const image = nodes[0]!;
    expect(image.type === 'rect' && image.fill).toMatchObject({ type: 'image', fit: 'cover', panX: -1, panY: -1 });
    expect(image.size).toEqual([40, 40]);
    const assetId = image.type === 'rect' && image.fill?.type === 'image' ? image.fill.assetId : '';
    expect(result.assets.map((a) => a.meta.id)).toEqual([assetId]);
    expect(result.assets[0]!.meta).toMatchObject({ mime: 'image/png', width: 2, height: 1 });
    expect(nodes[1]!.type).toBe('ellipse');
    expect(nodes[1]!.size).toEqual([20, 20]);
    expect(result.report.issues.images).toBe(1);
  });

  it('画板：大小从 width、height（带单位）或 viewBox 来，都没有时按内容；铺满的背景矩形变成画板的填充；<title> 是名字', async () => {
    const a = await importSvg(
      svg(
        '<title>Poster</title><rect width="100%" height="100%" fill="#123456"/><circle cx="5" cy="5" r="5"/>',
        'width="10mm" height="5mm"',
      ),
    );
    const board = Object.values(a.document.nodes).find((n) => n.type === 'artboard')!;
    expect(board.size[0]).toBeCloseTo(37.795, 2);
    expect(board.name).toBe('Poster');
    expect(board.type === 'artboard' && board.fill?.type).toBe('solid');
    expect(contents(a.document).map((n) => n.type)).toEqual(['ellipse']);
    const b = await importSvg(svg('<rect x="10" y="20" width="30" height="40"/>', ''));
    expect(b.report.width).toBe(40);
    expect(b.report.height).toBe(60);
  });

  it('.svgz 先解压；不是 SVG、什么都没有、<use> 一层层撑大时报错', async () => {
    const zipped = gzipSync(new TextEncoder().encode(svg('<rect width="10" height="10"/>')));
    expect((await importSvg(zipped)).report.objects).toBe(1);
    await expect(importSvg('<html></html>')).rejects.toMatchObject({ reason: 'invalid' });
    await expect(importSvg('not xml at all')).rejects.toBeInstanceOf(SvgImportError);
    await expect(importSvg(svg('<rect width="0" height="10"/>'))).rejects.toMatchObject({ reason: 'empty' });
    // 每一层引用上一层十次，十层就是一百亿个
    let defs = '<rect id="l0" width="1" height="1"/>';
    for (let i = 1; i <= 10; i++)
      defs += `<g id="l${i}">${Array.from({ length: 10 }, () => `<use href="#l${i - 1}"/>`).join('')}</g>`;
    await expect(importSvg(svg(`<defs>${defs}</defs><use href="#l10"/>`))).rejects.toMatchObject({
      reason: 'tooLarge',
    });
  });

  it('认得出粘贴的 SVG 代码', () => {
    expect(looksLikeSvg('<?xml version="1.0"?>\n<!-- x -->\n<svg viewBox="0 0 1 1"></svg>\n')).toBe(true);
    expect(looksLikeSvg('<svg>unclosed')).toBe(false);
    expect(looksLikeSvg('hello <svg></svg>')).toBe(false);
  });
});
