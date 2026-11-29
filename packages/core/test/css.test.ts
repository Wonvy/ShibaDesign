import { describe, expect, it } from 'vitest';
import {
  createNode,
  cssText,
  exportFileName,
  isExportList,
  jpegQuality,
  isMirrored,
  multiply,
  nodeCss,
  rgba,
  rotation,
  rotationOf,
  solid,
  translation,
  type FrameNode,
  type Matrix,
  type RectNode,
  type TextNode,
} from '../src';

const base = { parent: 'p', index: 'a0', seq: 1 };

describe('写成 CSS', () => {
  it('自动布局换行写成 flex-wrap，行间距单独设时写 row-gap；最小最大宽高写成 min / max', () => {
    const frame = createNode('frame', {
      ...base,
      size: [300, 100],
      cornerRadius: 0,
      fill: null,
      stroke: null,
      clip: true,
      layoutLimits: { minW: 100, maxH: 400 },
      layout: {
        direction: 'horizontal',
        gap: 8,
        rowGap: 16,
        wrap: true,
        padding: [0, 0, 0, 0],
        justify: 'start',
        align: 'start',
        sizing: { h: 'fixed', v: 'hug' },
      },
    });
    const css = nodeCss(frame, { width: 300, height: 100 });
    expect(css).toContainEqual({ property: 'flex-wrap', value: 'wrap' });
    expect(css).toContainEqual({ property: 'row-gap', value: '16px' });
    expect(css).toContainEqual({ property: 'column-gap', value: '8px' });
    expect(css).toContainEqual({ property: 'min-width', value: '100px' });
    expect(css).toContainEqual({ property: 'max-height', value: '400px' });
  });

  it('竖排换列：column-gap 是列和列之间、row-gap 是一列里的；各行的放法写成 align-content', () => {
    const frame = createNode('frame', {
      ...base,
      size: [300, 100],
      cornerRadius: 0,
      fill: null,
      stroke: null,
      clip: true,
      layout: {
        direction: 'vertical',
        gap: 8,
        rowGap: 16,
        wrap: true,
        alignContent: 'spaceBetween',
        padding: [0, 0, 0, 0],
        justify: 'start',
        align: 'start',
        sizing: { h: 'fixed', v: 'fixed' },
      },
    });
    const css = nodeCss(frame, { width: 300, height: 100 });
    expect(css).toContainEqual({ property: 'flex-direction', value: 'column' });
    expect(css).toContainEqual({ property: 'flex-wrap', value: 'wrap' });
    expect(css).toContainEqual({ property: 'column-gap', value: '16px' });
    expect(css).toContainEqual({ property: 'row-gap', value: '8px' });
    expect(css).toContainEqual({ property: 'align-content', value: 'space-between' });
  });

  it('外侧描边写成 outline，内侧和居中写成 border', () => {
    const rect = (align?: 'inside' | 'outside') =>
      createNode('rect', {
        ...base,
        size: [10, 10],
        cornerRadius: 0,
        fill: null,
        stroke: { color: rgba(0, 0, 0), width: 2, align },
      });
    expect(nodeCss(rect('outside'), { width: 10, height: 10 })).toContainEqual({
      property: 'outline',
      value: '2px solid #000000',
    });
    expect(nodeCss(rect('inside'), { width: 10, height: 10 }).map((d) => d.property)).toContain('border');
  });

  it('矩形：宽高、背景、边框、圆角、阴影、模糊、不透明度、混合模式', () => {
    const rect = createNode('rect', {
      ...base,
      transform: translation(10, 10),
      size: [120, 40],
      cornerRadius: 8,
      fill: solid(rgba(0.2, 0.4, 1)),
      stroke: { color: rgba(0, 0, 0, 0.5), width: 2, dash: [4, 2] },
      opacity: 0.8,
      blendMode: 'multiply',
      effects: [
        { type: 'dropShadow', color: rgba(0, 0, 0, 0.25), x: 0, y: 4, blur: 8, spread: 0 },
        { type: 'innerShadow', color: rgba(1, 1, 1), x: 0, y: 1, blur: 0, spread: 0 },
        { type: 'layerBlur', radius: 4 },
        { type: 'backgroundBlur', radius: 20, hidden: true },
      ],
    }) as RectNode;
    expect(cssText(nodeCss(rect, { width: 120, height: 40 }))).toBe(
      [
        'width: 120px;',
        'height: 40px;',
        'background: #3366ff;',
        'border: 2px dashed rgba(0, 0, 0, 0.5);',
        'border-radius: 8px;',
        'box-shadow: 0px 4px 8px 0px rgba(0, 0, 0, 0.25), inset 0px 1px 0px 0px #ffffff;',
        'filter: blur(2px);',
        'opacity: 0.8;',
        'mix-blend-mode: multiply;',
      ].join('\n'),
    );
  });

  it('四个角不一样的圆角、旋转', () => {
    const rect = createNode('rect', {
      ...base,
      transform: [0, 1, -1, 0, 0, 0],
      size: [100, 100],
      cornerRadius: 0,
      cornerRadii: [10, 0, 10, 0],
      fill: null,
      stroke: null,
    }) as RectNode;
    const css = nodeCss(rect, { width: 100, height: 100 });
    expect(css).toContainEqual({ property: 'border-radius', value: '10px 0px 10px 0px' });
    expect(css).toContainEqual({ property: 'transform', value: 'rotate(90deg)' });
  });

  it('自动布局的画框写成 flex；里面填满的子对象写成 flex: 1', () => {
    const frame = createNode('frame', {
      ...base,
      size: [300, 100],
      fill: null,
      stroke: null,
      cornerRadius: 0,
      clip: true,
      layout: {
        direction: 'vertical',
        gap: 12,
        padding: [16, 24, 16, 24],
        justify: 'center',
        align: 'end',
        sizing: { h: 'fixed', v: 'hug' },
      },
    }) as FrameNode;
    const css = cssText(nodeCss(frame, { width: 300, height: 100 }));
    expect(css).toContain('display: flex;');
    expect(css).toContain('flex-direction: column;');
    expect(css).toContain('justify-content: center;');
    expect(css).toContain('align-items: flex-end;');
    expect(css).toContain('gap: 12px;');
    expect(css).toContain('padding: 16px 24px;');
    expect(css).toContain('overflow: hidden;');
    const child = createNode('rect', {
      ...base,
      size: [10, 10],
      cornerRadius: 0,
      fill: null,
      stroke: null,
      layoutSizing: { h: 'fill', v: 'fill' },
    }) as RectNode;
    const childCss = nodeCss(child, { width: 10, height: 10, parentLayout: 'vertical' });
    expect(childCss).toContainEqual({ property: 'flex', value: '1 0 0' });
    expect(childCss).toContainEqual({ property: 'align-self', value: 'stretch' });
  });

  it('文字：字体、字号、字重、斜体、行高、字距、装饰线、对齐、颜色', () => {
    const text = createNode('text', {
      ...base,
      text: '你好',
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Noto Sans SC' },
        fontSize: 18,
        fontWeight: 700,
        lineHeight: 1.5,
        letterSpacing: 0.5,
        italic: true,
        underline: true,
      },
      align: 'center',
      sizing: 'auto',
      fill: solid(rgba(0.1, 0.1, 0.1)),
    }) as TextNode;
    expect(cssText(nodeCss(text, { width: 40, height: 27 }))).toBe(
      [
        'width: 40px;',
        'height: 27px;',
        'font-family: "Inter", "Noto Sans SC";',
        'font-size: 18px;',
        'font-weight: 700;',
        'font-style: italic;',
        'line-height: 1.5;',
        'letter-spacing: 0.5px;',
        'text-decoration: underline;',
        'text-align: center;',
        'color: #1a1a1a;',
      ].join('\n'),
    );
  });
});

describe('导出设置', () => {
  it('文件名：没写后缀时倍率不是 1 的位图加 @2x；矢量不加；写了后缀用后缀', () => {
    expect(exportFileName('图标', { scale: 1, format: 'png' })).toBe('图标.png');
    expect(exportFileName('图标', { scale: 2, format: 'png' })).toBe('图标@2x.png');
    expect(exportFileName('图标', { scale: 3, format: 'jpeg' })).toBe('图标@3x.jpg');
    expect(exportFileName('图标', { scale: 2, format: 'svg' })).toBe('图标.svg');
    expect(exportFileName('图标', { scale: 2, format: 'png', suffix: '-large' })).toBe('图标-large.png');
  });

  it('文件校验', () => {
    expect(
      isExportList([
        { scale: 2, format: 'png' },
        { scale: 1, format: 'pdf', suffix: '' },
      ]),
    ).toBe(true);
    expect(isExportList([{ scale: 0, format: 'png' }])).toBe(false);
    expect(isExportList([{ scale: 9, format: 'png' }])).toBe(false);
    expect(isExportList([{ scale: 1, format: 'gif' }])).toBe(false);
    expect(isExportList([{ scale: 1, format: 'png', suffix: 'x'.repeat(65) }])).toBe(false);
    expect(isExportList([{ scale: 1, format: 'jpeg', quality: 80 }])).toBe(true);
    expect(isExportList([{ scale: 1, format: 'jpeg', quality: 0 }])).toBe(false);
    expect(isExportList([{ scale: 1, format: 'jpeg', quality: 101 }])).toBe(false);
    expect(isExportList([{ scale: 1, format: 'jpeg', quality: 50.5 }])).toBe(false);
  });

  it('JPEG 质量：省略时是 0.92，夹在 0.01～1 之间', () => {
    expect(jpegQuality({})).toBe(0.92);
    expect(jpegQuality({ quality: 60 })).toBe(0.6);
    expect(jpegQuality({ quality: 300 })).toBe(1);
    expect(jpegQuality({ quality: -5 })).toBe(0.01);
  });
});

describe('翻转过的对象的角度', () => {
  const deg = (m: Matrix) => Math.round((rotationOf(m) * 180) / Math.PI);

  it('水平翻转读成 0°，竖直翻转读成 180°；翻转后再转 30°，读出来就是 30°', () => {
    expect(deg([-1, 0, 0, 1, 0, 0])).toBe(0);
    expect(deg([1, 0, 0, -1, 0, 0])).toBe(180);
    expect(isMirrored([-1, 0, 0, 1, 0, 0])).toBe(true);
    expect(isMirrored([0, 1, -1, 0, 0, 0])).toBe(false);
    const turned = multiply(rotation(Math.PI / 6), [-1, 0, 0, 1, 0, 0]);
    expect(deg(turned)).toBe(30);
    // 没翻转的照旧
    expect(deg(rotation(Math.PI / 6))).toBe(30);
  });

  it('写成 CSS：翻转过的加 scaleX(-1)', () => {
    const rect = createNode('rect', { ...base, size: [10, 10], cornerRadius: 0, fill: null, stroke: null });
    const flipped = { ...rect, transform: multiply(rotation(Math.PI / 6), [-1, 0, 0, 1, 0, 0]) } as RectNode;
    expect(nodeCss(flipped, { width: 10, height: 10 })).toContainEqual({
      property: 'transform',
      value: 'rotate(30deg) scaleX(-1)',
    });
  });
});
