import { unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import {
  rgba,
  type ArtboardNode,
  type GroupNode,
  type PathNode,
  type RectNode,
  type SceneNode,
  type TextNode,
} from '@shiba/core';
import { importPptx, writePptx } from '../src';
import { encodePng } from '../src/pdf/png';

describe('写出 PPTX (packages/io)', () => {
  it('生成合法的 OOXML 包、媒体去重、备注与隐藏页，并能由 importPptx 读回', async () => {
    const png = encodePng(
      2,
      2,
      new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]),
      4,
    );
    const bytes = writePptx({
      title: '测试演示',
      width: 960,
      height: 540,
      slides: [
        {
          name: '封面',
          notes: '第一页备注',
          background: {
            kind: 'linear',
            angle: 0,
            stops: [
              { offset: 0, color: rgba(0.1, 0.2, 0.4) },
              { offset: 1, color: rgba(0.2, 0.4, 0.8) },
            ],
          },
          elements: [
            {
              kind: 'shape',
              name: '圆角卡片',
              xfrm: { x: 40, y: 40, w: 200, h: 100, rot: 15 },
              geometry: { kind: 'roundRect', radius: 16 },
              fill: { kind: 'solid', color: rgba(1, 0.5, 0, 0.8) },
              stroke: {
                fill: { kind: 'solid', color: rgba(0, 0, 0) },
                width: 2,
                cap: 'round',
                join: 'round',
                dash: [6, 4],
              },
              effects: [{ type: 'dropShadow', color: rgba(0, 0, 0, 0.5), x: 3, y: 4, blur: 6 }],
            },
            {
              kind: 'shape',
              name: '自定义箭头',
              xfrm: { x: 280, y: 60, w: 120, h: 80 },
              geometry: {
                kind: 'custom',
                paths: [
                  {
                    w: 120,
                    h: 80,
                    fill: false,
                    cmds: [
                      { op: 'move', x: 0, y: 40 },
                      { op: 'cubic', x1: 40, y1: 0, x2: 80, y2: 80, x: 120, y: 40 },
                    ],
                  },
                ],
              },
              stroke: {
                fill: { kind: 'solid', color: rgba(0, 0.6, 0.2) },
                width: 3,
                tail: 'triangle',
              },
            },
            {
              kind: 'picture',
              name: '图片1',
              xfrm: { x: 440, y: 40, w: 80, h: 80 },
              image: { bytes: png, ext: 'png' },
            },
            {
              kind: 'text',
              name: '标题',
              xfrm: { x: 40, y: 200, w: 400, h: 80 },
              wrap: true,
              paragraphs: [
                {
                  align: 'center',
                  lineHeight: 1.5,
                  list: 'bullet',
                  bullet: '•',
                  runs: [
                    {
                      text: '你好 ',
                      latinFont: 'Inter',
                      cjkFont: 'Noto Sans SC',
                      fontSize: 24,
                      bold: true,
                      color: rgba(1, 1, 1),
                    },
                    {
                      text: 'Link',
                      latinFont: 'Inter',
                      cjkFont: 'Noto Sans SC',
                      fontSize: 24,
                      underline: true,
                      color: rgba(0.4, 0.8, 1),
                      link: 'https://example.com',
                    },
                  ],
                },
              ],
            },
            {
              kind: 'group',
              name: '编组',
              xfrm: { x: 560, y: 40, w: 100, h: 100 },
              childOff: { x: 0, y: 0 },
              childExt: { w: 100, h: 100 },
              children: [
                {
                  kind: 'shape',
                  name: '圆',
                  xfrm: { x: 10, y: 10, w: 80, h: 80 },
                  geometry: { kind: 'ellipse' },
                  fill: { kind: 'solid', color: rgba(1, 1, 0) },
                },
              ],
            },
          ],
        },
        {
          name: '隐藏页',
          hidden: true,
          background: { kind: 'solid', color: rgba(1, 1, 1) },
          elements: [
            {
              kind: 'picture',
              name: '复用图片',
              xfrm: { x: 20, y: 20, w: 40, h: 40 },
              image: { bytes: png, ext: 'png' },
            },
          ],
        },
      ],
    });

    // 检查 ZIP 结构和媒体去重
    const entries = unzipSync(bytes);
    expect(entries['[Content_Types].xml']).toBeDefined();
    expect(entries['ppt/presentation.xml']).toBeDefined();
    expect(entries['ppt/slides/slide1.xml']).toBeDefined();
    expect(entries['ppt/slides/slide2.xml']).toBeDefined();
    expect(entries['ppt/notesSlides/notesSlide1.xml']).toBeDefined();
    expect(entries['ppt/notesSlides/notesSlide2.xml']).toBeUndefined();
    const mediaKeys = Object.keys(entries).filter((k) => k.startsWith('ppt/media/'));
    expect(mediaKeys).toEqual(['ppt/media/image1.png']);

    // 用 importPptx 读回验证
    const imported = await importPptx(bytes, { keepMissingFonts: true });
    expect(imported.report.slides).toBe(2);
    const nodes = Object.values(imported.document.nodes) as SceneNode[];
    const childrenOf = (id: string) =>
      nodes.filter((n) => n.parent === id).sort((a, b) => (a.index < b.index ? -1 : 1));
    const [slide1, slide2] = childrenOf(imported.document.rootId) as [ArtboardNode, ArtboardNode];
    expect(slide1.size).toEqual([960, 540]);
    expect(slide1.deck?.notes).toBe('第一页备注');
    expect(slide1.deck?.skip).toBeUndefined();
    expect(slide2.deck?.skip).toBe(true);

    const s1Kids = childrenOf(slide1.id);
    const card = s1Kids[0] as RectNode;
    expect(card.type).toBe('rect');
    expect(card.cornerRadius).toBeCloseTo(16, 1);
    expect(card.effects?.[0]).toMatchObject({ type: 'dropShadow', x: 3, y: 4, blur: 6 });

    const curve = s1Kids[1] as PathNode;
    expect(curve.type).toBe('path');
    expect(curve.stroke?.arrowEnd).toBe('triangle');

    const title = s1Kids[3] as TextNode;
    expect(title.type).toBe('text');
    expect(title.text).toBe('你好 Link');
    expect(title.align).toBe('center');
    expect(title.paragraphs?.[0]?.list).toBe('bullet');
    expect(title.paragraphs?.[0]?.lineHeight).toBeCloseTo(1.5, 2);

    const group = s1Kids[4] as GroupNode;
    expect(group.type).toBe('group');
    expect(childrenOf(group.id)[0]?.type).toBe('ellipse');
  });

  it('生成的 OOXML 满足 Schema 结构要求并对超大尺寸和字体名做边界保护', () => {
    const bytes = writePptx({
      title: 'OOXML 合规校验',
      width: 9000,
      height: 6000,
      slides: [
        {
          name: '第一页',
          notes: '带前后空格的备注 ',
          elements: [
            {
              kind: 'text',
              xfrm: { x: 20, y: 20, w: 300, h: 60 },
              wrap: true,
              paragraphs: [
                {
                  align: 'left',
                  lineHeight: 1.2,
                  runs: [
                    {
                      text: '  Hello  ',
                      latinFont: 'VeryLongFontFamilyNameThatExceeds31CharactersLimit',
                      cjkFont: 'Noto Sans SC',
                      fontSize: 24,
                      link: 'https://example.com',
                      color: rgba(0, 0, 0),
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const dec = new TextDecoder();
    const entries = unzipSync(bytes);
    for (const [name, data] of Object.entries(entries)) {
      if (!name.endsWith('.xml') && !name.endsWith('.rels')) continue;
      const xml = dec.decode(data);
      expect(xml).not.toContain('NaN');
      expect(xml).not.toContain('Infinity');
      expect(xml).not.toContain('xml:space="preserve"');
    }

    // theme1.xml 里的 fmtScheme 四组样式均至少有 3 项，且包含 objectDefaults 与 extraClrSchemeLst
    const theme = dec.decode(entries['ppt/theme/theme1.xml']!);
    expect(theme).toContain('<a:objectDefaults/>');
    expect(theme).toContain('<a:extraClrSchemeLst/>');
    const fillMatch = /<a:fillStyleLst>([\s\S]*?)<\/a:fillStyleLst>/.exec(theme)?.[1] ?? '';
    expect((fillMatch.match(/<a:(?:solidFill|gradFill)\b/g) ?? []).length).toBeGreaterThanOrEqual(3);
    const lnMatch = /<a:lnStyleLst>([\s\S]*?)<\/a:lnStyleLst>/.exec(theme)?.[1] ?? '';
    expect((lnMatch.match(/<a:ln\b/g) ?? []).length).toBeGreaterThanOrEqual(3);
    const effectMatch = /<a:effectStyleLst>([\s\S]*?)<\/a:effectStyleLst>/.exec(theme)?.[1] ?? '';
    expect((effectMatch.match(/<a:effectStyle>/g) ?? []).length).toBeGreaterThanOrEqual(3);
    const bgMatch = /<a:bgFillStyleLst>([\s\S]*?)<\/a:bgFillStyleLst>/.exec(theme)?.[1] ?? '';
    expect((bgMatch.match(/<a:(?:solidFill|gradFill)\b/g) ?? []).length).toBeGreaterThanOrEqual(3);

    // slideMaster1.xml 包含 <p:bg>
    const master = dec.decode(entries['ppt/slideMasters/slideMaster1.xml']!);
    expect(master).toContain('<p:bg>');

    // app.xml 中 Slides 在 Application 之前
    const appXml = dec.decode(entries['docProps/app.xml']!);
    expect(appXml.indexOf('<Slides>')).toBeLessThan(appXml.indexOf('<Application>'));

    // presentation.xml 尺寸上限为 51206400 EMU
    const presXml = dec.decode(entries['ppt/presentation.xml']!);
    const sldSz = /<p:sldSz cx="(\d+)" cy="(\d+)"\/>/.exec(presXml)!;
    expect(Number(sldSz[1])).toBe(51206400);
    expect(Number(sldSz[2])).toBe(51206400);

    // slide1.xml 中 typeface 不超 31 字符且 endParaRPr 不含 hlinkClick
    const slide1 = dec.decode(entries['ppt/slides/slide1.xml']!);
    const typeface = /<a:latin typeface="([^"]+)"\/>/.exec(slide1)![1]!;
    expect(typeface.length).toBeLessThanOrEqual(31);
    const endPara = /<a:endParaRPr[\s\S]*?(?:<\/a:endParaRPr>|\/>)/.exec(slide1)![0]!;
    expect(endPara).not.toContain('hlinkClick');
  });
});
