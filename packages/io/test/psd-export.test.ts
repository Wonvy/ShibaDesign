import { describe, expect, it } from 'vitest';
import {
  BLEND_MODES,
  EXTRA_BLEND_MODES,
  rgba,
  type BlendMode,
  type GroupNode,
  type PathNode,
  type RectNode,
  type SceneNode,
  type TextNode,
} from '@shiba/core';
import {
  gdflBlock,
  importPsd,
  lfx2Block,
  postscriptName,
  socoBlock,
  tyshBlock,
  vmskBlock,
  vstkBlock,
  writePsd,
  type PsdLayerInput,
} from '../src';
import { DescriptorReader, parseEngineData } from '../src/psd/descriptor';
import { encodePng } from '../src/pdf/png';

const fill = (w: number, h: number, r: number, g: number, b: number, a: number): Uint8Array => {
  const out = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    out[i * 4] = r;
    out[i * 4 + 1] = g;
    out[i * 4 + 2] = b;
    out[i * 4 + 3] = a;
  }
  return out;
};

describe('写出 PSD (packages/io)', () => {
  it('写出组、Unicode 名、蒙版、矢量形状、图层样式、原生文字图层和全部 27 种混合模式，并可被 importPsd 读回', async () => {
    const W = 120;
    const H = 80;
    const mergedRgba = fill(W, H, 255, 255, 255, 255);

    const rectSubpaths = [
      {
        closed: true,
        anchors: [
          { x: 10, y: 10, inX: 10, inY: 10, outX: 10, outY: 10 },
          { x: 60, y: 10, inX: 60, inY: 10, outX: 60, outY: 10 },
          { x: 60, y: 50, inX: 60, inY: 50, outX: 60, outY: 50 },
          { x: 10, y: 50, inX: 10, inY: 50, outX: 10, outY: 50 },
        ],
      },
    ];

    const shapeEffects = lfx2Block([
      { type: 'dropShadow', color: rgba(0, 0, 0, 0.5), x: 3, y: 4, blur: 6, spread: 1 },
      { type: 'innerShadow', color: rgba(1, 0, 0, 0.4), x: 1, y: 2, blur: 4, spread: 0 },
    ])!;

    const pointTextTysh = tyshBlock({
      text: 'Hello 世界',
      transform: [1, 0, 0, 1, 20, 40],
      shapeType: 0,
      boxWidth: 80,
      boxHeight: 24,
      bounds: [0, -18, 80, 6],
      runs: [
        {
          length: 6,
          postscriptFont: postscriptName('Inter', 700, false),
          fontSize: 20,
          lineHeight: 1.3,
          letterSpacing: 1,
          color: rgba(0.1, 0.2, 0.8),
        },
        {
          length: 3,
          postscriptFont: postscriptName('Noto Sans SC', 400, false),
          isCjk: true,
          fontSize: 20,
          lineHeight: 1.3,
          letterSpacing: 0,
          color: rgba(0.9, 0.1, 0.1),
        },
      ],
      paragraphs: [{ length: 9, align: 'left' }],
    });

    const boxTextTysh = tyshBlock({
      text: '段落文本框',
      transform: [1, 0, 0, 1, 15, 45],
      shapeType: 1,
      boxWidth: 90,
      boxHeight: 30,
      bounds: [0, 0, 90, 30],
      runs: [
        {
          length: 6,
          postscriptFont: postscriptName('Noto Sans SC', 400, false),
          isCjk: true,
          fontSize: 16,
          lineHeight: 1.5,
          letterSpacing: 0,
          color: rgba(0, 0, 0),
        },
      ],
      paragraphs: [{ length: 6, align: 'center' }],
    });

    const maskPlane = new Uint8Array(10 * 10).fill(255);
    maskPlane.fill(0, 0, 50); // 上半透明，下半不透明

    const layers: PsdLayerInput[] = [
      {
        name: '像素蒙版层',
        top: 10,
        left: 10,
        bottom: 20,
        right: 20,
        rgba: fill(10, 10, 20, 180, 90, 255),
        blendMode: 'normal',
        opacity: 0.8,
        mask: { top: 10, left: 10, bottom: 20, right: 20, defaultColor: 0, plane: maskPlane },
      },
      { name: '</Layer group>', top: 0, left: 0, bottom: 0, right: 0, blendMode: 'normal', opacity: 1, section: 3 },
      {
        name: '矢量矩形',
        top: 10,
        left: 10,
        bottom: 50,
        right: 60,
        rgba: fill(50, 40, 0, 128, 255, 255),
        blendMode: 'multiply',
        opacity: 0.9,
        blocks: [
          ['SoCo', socoBlock(rgba(0, 0.5, 1))],
          ['vmsk', vmskBlock(rectSubpaths, W, H)],
          [
            'vstk',
            vstkBlock(
              { color: rgba(1, 0, 0), width: 2, align: 'inside', cap: 'round', join: 'round', dash: [4, 2] },
              true,
            ),
          ],
          ['lfx2', shapeEffects],
        ],
      },
      {
        name: '渐变填充层',
        top: 0,
        left: 0,
        bottom: H,
        right: W,
        blendMode: 'screen',
        opacity: 1,
        blocks: [
          [
            'GdFl',
            gdflBlock(
              {
                type: 'gradient',
                kind: 'linear',
                start: { x: 0, y: 0.5 },
                end: { x: 1, y: 0.5 },
                stops: [
                  { offset: 0, color: rgba(1, 0, 0) },
                  { offset: 1, color: rgba(0, 0, 1) },
                ],
              },
              W,
              H,
            ),
          ],
          ['vmsk', vmskBlock(rectSubpaths, W, H)],
        ],
      },
      { name: '图形组', top: 0, left: 0, bottom: 0, right: 0, blendMode: 'pass', opacity: 1, section: 1 },
      {
        name: '点文字',
        top: 20,
        left: 20,
        bottom: 46,
        right: 100,
        rgba: fill(80, 26, 0, 0, 0, 255),
        blendMode: 'normal',
        opacity: 1,
        blocks: [['TySh', pointTextTysh]],
      },
      {
        name: '段落文字',
        top: 45,
        left: 15,
        bottom: 75,
        right: 105,
        rgba: fill(90, 30, 0, 0, 0, 255),
        blendMode: 'normal',
        opacity: 1,
        hidden: true,
        blocks: [['TySh', boxTextTysh]],
      },
    ];

    const psdBytes = writePsd({ width: W, height: H, mergedRgba, layers });
    expect(String.fromCharCode(...psdBytes.subarray(0, 4))).toBe('8BPS');

    const imported = await importPsd(psdBytes, { keepMissingFonts: true });
    expect(imported.report.width).toBe(W);
    expect(imported.report.height).toBe(H);
    expect(imported.report.issues.text).toBe(0);
    expect(imported.report.issues.unreadable).toBe(0);

    const nodes = Object.values(imported.document.nodes) as SceneNode[];
    const childrenOf = (id: string) =>
      nodes.filter((n) => n.parent === id).sort((a, b) => (a.index < b.index ? -1 : 1));
    const [board] = childrenOf(imported.document.rootId);
    const top = childrenOf(board!.id);
    expect(top.map((n) => n.name)).toEqual(['像素蒙版层', '图形组', '点文字', '段落文字']);

    const maskedImg = top[0] as RectNode;
    expect(maskedImg.opacity).toBeCloseTo(0.8, 2);
    const pngAsset = imported.assets.find(
      (a) => maskedImg.fill?.type === 'image' && a.meta.id === maskedImg.fill.assetId,
    );
    expect(pngAsset).toBeDefined();
    expect(encodePng).toBeTypeOf('function');

    const grp = top[1] as GroupNode;
    const grpKids = childrenOf(grp.id);
    const shape = grpKids[0] as PathNode;
    expect(shape.type).toBe('path');
    expect(shape.name).toBe('矢量矩形');
    expect(shape.blendMode).toBe('multiply');
    expect(shape.stroke).toMatchObject({ width: 2, align: 'inside', cap: 'round', join: 'round', dash: [4, 2] });
    expect(shape.effects).toHaveLength(2);
    expect(shape.effects?.[0]).toMatchObject({ type: 'dropShadow', x: 3, y: 4, blur: 6, spread: 1 });
    expect(shape.effects?.[1]).toMatchObject({ type: 'innerShadow', x: 1, y: 2, blur: 4, spread: 0 });

    const gradShape = grpKids[1] as PathNode;
    expect(gradShape.fill?.type).toBe('gradient');
    expect(gradShape.blendMode).toBe('screen');

    const pt = top[2] as TextNode;
    expect(pt.type).toBe('text');
    expect(pt.text).toBe('Hello 世界');
    expect(pt.sizing).toBe('auto');
    expect(pt.spans).toHaveLength(1);

    const bt = top[3] as TextNode;
    expect(bt.type).toBe('text');
    expect(bt.visible).toBe(false);
    expect(bt.sizing).toBe('fixed');
    expect(bt.align).toBe('center');
    expect(bt.size).toEqual([90, 30]);
    expect(bt.transform.slice(4)).toEqual([15, 45]);

    // 全部 27 种混合模式完整往返
    const allModes: BlendMode[] = [...BLEND_MODES, ...EXTRA_BLEND_MODES];
    const modeLayers: PsdLayerInput[] = allModes.map((mode) => ({
      name: mode,
      top: 0,
      left: 0,
      bottom: 2,
      right: 2,
      rgba: fill(2, 2, 100, 150, 200, 255),
      blendMode: mode,
      opacity: 1,
    }));
    const modesPsd = writePsd({ width: 4, height: 4, mergedRgba: fill(4, 4, 0, 0, 0, 255), layers: modeLayers });
    const modesIn = await importPsd(modesPsd);
    const modeNodes = Object.values(modesIn.document.nodes).filter((n) => n.type === 'rect') as RectNode[];
    expect(modeNodes.map((n) => n.blendMode)).toEqual(allModes);
  });

  it('TySh 写入标准 Rctn 边界、带小数点 EngineData 浮点数、DocumentResources 与末尾 \\r 长度匹配', () => {
    expect(postscriptName('MicrosoftYaHei', 400, false)).toBe('MicrosoftYaHei');
    expect(postscriptName('Microsoft YaHei', 700, false)).toBe('MicrosoftYaHei-Bold');

    const block = tyshBlock({
      text: 'ABC\n',
      transform: [1, 0, 0, 1, 10, 20],
      shapeType: 0,
      boxWidth: 60,
      boxHeight: 24,
      bounds: [0, -18, 60, 6],
      runs: [
        {
          length: 4,
          postscriptFont: 'Inter-Regular',
          fontSize: 20,
          lineHeight: 1.5,
          letterSpacing: 0,
          color: rgba(1, 1, 1),
        },
      ],
      paragraphs: [{ length: 4, align: 'left' }],
    });

    const reader = new DescriptorReader(block);
    reader.u16();
    for (let i = 0; i < 6; i++) reader.f64();
    reader.u16();
    expect(reader.u32()).toBe(16);
    const desc = reader.descriptor();
    expect(desc.TextIndex).toBe(0);
    expect((desc.bounds as { _class: string })._class).toBe('Rctn');
    expect((desc.boundingBox as { _class: string })._class).toBe('Rctn');

    const engineBytes = desc.EngineData as Uint8Array;
    const ascii = new TextDecoder('latin1').decode(engineBytes);
    expect(ascii).toContain('/ResourceDict');
    expect(ascii).toContain('/DocumentResources');
    expect(ascii).toContain('/AlternateGlyphRun');
    expect(ascii).toContain('/FontSize 20.0');
    expect(ascii).toContain('/Leading 30.0');
    expect(ascii).toContain('/HorizontalScale 1.0');
    expect(ascii).toContain('/PointBase [ 0.0 0.0 ]');
    expect(ascii).toContain('/Values [ 1.0 1.0 1.0 1.0 ]');

    const parsedEngine = parseEngineData(engineBytes) as {
      EngineDict: {
        Editor: { Text: string };
        StyleRun: { RunLengthArray: number[] };
        ParagraphRun: { RunLengthArray: number[] };
      };
      ResourceDict: { FontSet: { Name: string }[] };
      DocumentResources: { FontSet: { Name: string }[] };
    };
    expect(parsedEngine.ResourceDict.FontSet.map((f) => f.Name)).toContain('AdobeInvisFont');
    expect(parsedEngine.DocumentResources.FontSet.map((f) => f.Name)).toContain('AdobeInvisFont');
    const textLen = parsedEngine.EngineDict.Editor.Text.length;
    expect(textLen).toBe(5); // 'ABC\r\r'
    expect(parsedEngine.EngineDict.StyleRun.RunLengthArray.reduce((a, b) => a + b, 0)).toBe(textLen);
    expect(parsedEngine.EngineDict.ParagraphRun.RunLengthArray.reduce((a, b) => a + b, 0)).toBe(textLen);
  });
});
