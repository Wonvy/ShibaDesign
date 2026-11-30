import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { ArtboardNode, FrameNode, GroupNode, PathNode, RectNode, SceneNode, TextNode } from '@shiba/core';
import { PptxImportError, importPptx } from '../src';

const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function rels(items: [string, string, string][]): string {
  return `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(([id, type, target]) => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"/>`)
    .join('')}</Relationships>`;
}

const xfrm = (x: number, y: number, w: number, h: number, extra = '') =>
  `<a:xfrm${extra}><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm>`;

/** 4 × 2 的 PNG（只要文件头，量尺寸够了） */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 4, 0, 0, 0, 2, 8, 6, 0,
  0, 0, 1, 2, 3, 4,
]);

function samplePptx(): Uint8Array {
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
    ),
    'ppt/presentation.xml': strToU8(
      `${XML}<p:presentation ${NS}><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:defaultTextStyle><a:lvl1pPr><a:defRPr sz="1800"/></a:lvl1pPr></p:defaultTextStyle></p:presentation>`,
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      rels([
        ['rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'],
        ['rId2', 'slide', 'slides/slide1.xml'],
        ['rId3', 'slide', 'slides/slide2.xml'],
      ]),
    ),
    'ppt/theme/theme1.xml': strToU8(
      `${XML}<a:theme ${NS} name="T"><a:themeElements><a:clrScheme name="C"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2><a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2></a:clrScheme><a:fontScheme name="F"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="宋体"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`,
    ),
    'ppt/slideMasters/slideMaster1.xml': strToU8(
      `${XML}<p:sldMaster ${NS}><p:cSld><p:bg><p:bgPr><a:solidFill><a:schemeClr val="bg1"/></a:solidFill></p:bgPr></p:bg><p:spTree>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title Placeholder"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm(838200, 365125, 10515600, 1325563)}</p:spPr><p:txBody><a:bodyPr anchor="ctr"/><a:p/></p:txBody></p:sp>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Body Placeholder"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm(838200, 1825625, 10515600, 4351338)}</p:spPr><p:txBody><a:bodyPr/><a:p/></p:txBody></p:sp>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="4" name="Bar"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(0, 6667500, 12192000, 190500)}<a:prstGeom prst="rect"/><a:solidFill><a:schemeClr val="accent2"/></a:solidFill></p:spPr></p:sp>` +
        `</p:spTree></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2"/>` +
        `<p:txStyles><p:titleStyle><a:lvl1pPr><a:defRPr sz="4400"><a:latin typeface="+mj-lt"/></a:defRPr></a:lvl1pPr></p:titleStyle><p:bodyStyle><a:lvl1pPr marL="228600" indent="-228600"><a:buChar char="•"/><a:defRPr sz="2800"/></a:lvl1pPr><a:lvl2pPr marL="685800" indent="-228600"><a:buChar char="–"/><a:defRPr sz="2400"/></a:lvl2pPr></p:bodyStyle></p:txStyles></p:sldMaster>`,
    ),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': strToU8(rels([['rId1', 'theme', '../theme/theme1.xml']])),
    'ppt/slideLayouts/slideLayout1.xml': strToU8(
      `${XML}<p:sldLayout ${NS}><p:cSld><p:spTree>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p/></p:txBody></p:sp>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content 2"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr>${xfrm(838200, 1825625, 5181600, 4351338)}</p:spPr><p:txBody><a:bodyPr/><a:p/></p:txBody></p:sp>` +
        `</p:spTree></p:cSld></p:sldLayout>`,
    ),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': strToU8(
      rels([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
    ),
    'ppt/slides/slide1.xml': strToU8(
      `${XML}<p:sld ${NS}><p:cSld><p:spTree>` +
        // 标题：没写位置，用母版的；字号 44 磅、主题的标题字体
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:rPr lang="zh-CN"/><a:t>季度汇报</a:t></a:r></a:p></p:txBody></p:sp>` +
        // 正文：位置用版式的，两段，第二段是第二级，有一段粗体
        `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Content 2"/><p:cNvSpPr/><p:nvPr><p:ph idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>增长 </a:t></a:r><a:r><a:rPr b="1"/><a:t>20%</a:t></a:r></a:p><a:p><a:pPr lvl="1"/><a:r><a:t>新用户</a:t></a:r></a:p></p:txBody></p:sp>` +
        // 圆角矩形：强调色 1 调暗，红色虚线描边，末端三角箭头，里面有居中的字
        `<p:sp><p:nvSpPr><p:cNvPr id="5" name="Card"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(6858000, 1825625, 3810000, 1905000)}<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 20000"/></a:avLst></a:prstGeom><a:solidFill><a:schemeClr val="accent1"><a:lumMod val="75000"/></a:schemeClr></a:solidFill><a:ln w="25400"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill><a:prstDash val="dash"/><a:tailEnd type="triangle"/></a:ln></p:spPr><p:txBody><a:bodyPr anchor="ctr"/><a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="2000"><a:solidFill><a:schemeClr val="bg1"/></a:solidFill></a:rPr><a:t>OK</a:t></a:r></a:p></p:txBody></p:sp>` +
        // 图片：左边裁掉四分之一
        `<p:pic><p:nvPicPr><p:cNvPr id="6" name="Photo"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:srcRect l="25000"/><a:stretch/></p:blipFill><p:spPr>${xfrm(6858000, 4000000, 1905000, 952500)}</p:spPr></p:pic>` +
        // 编组：子坐标是一半大，里面的矩形放大一倍
        `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="7" name="Group"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="1905000"/><a:chOff x="0" y="0"/><a:chExt cx="952500" cy="952500"/></a:xfrm></p:grpSpPr>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="8" name="Inner"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(95250, 95250, 476250, 476250)}<a:prstGeom prst="ellipse"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></p:spPr></p:sp></p:grpSp>` +
        // 自定义形状：直线、圆弧（四分之一圆）、闭合
        `<p:sp><p:nvSpPr><p:cNvPr id="9" name="Custom"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(0, 3000000, 952500, 952500)}<a:custGeom><a:pathLst><a:path w="100" h="100"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="50" y="0"/></a:lnTo><a:arcTo wR="50" hR="50" stAng="-5400000" swAng="5400000"/><a:lnTo><a:pt x="0" y="100"/></a:lnTo><a:close/></a:path></a:pathLst></a:custGeom><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></p:spPr></p:sp>` +
        // 表格：两行两列，首行强调色
        `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="10" name="Table"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="5000000"/><a:ext cx="1905000" cy="762000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"/><a:tblGrid><a:gridCol w="952500"/><a:gridCol w="952500"/></a:tblGrid>` +
        `<a:tr h="381000"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>名称</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>数量</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr>` +
        `<a:tr h="381000"><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>苹果</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc><a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>3</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc></a:tr>` +
        `</a:tbl></a:graphicData></a:graphic></p:graphicFrame>` +
        // 图表：跳过，记一笔
        `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="11" name="Chart"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"/></a:graphic></p:graphicFrame>` +
        `</p:spTree></p:cSld><p:transition spd="med"><p:fade/></p:transition><p:timing><p:tnLst><p:par><p:cTn id="1"/></p:par></p:tnLst></p:timing></p:sld>`,
    ),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(
      rels([
        ['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'],
        ['rId2', 'image', '../media/image1.png'],
        ['rId3', 'notesSlide', '../notesSlides/notesSlide1.xml'],
      ]),
    ),
    'ppt/media/image1.png': PNG,
    'ppt/notesSlides/notesSlide1.xml': strToU8(
      `${XML}<p:notes ${NS}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/><a:p><a:r><a:t>讲一下增长</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>`,
    ),
    // 第二页：隐藏的，自己的深色背景，不画母版上的形状；竖排的字、垂直居中的字
    'ppt/slides/slide2.xml': strToU8(
      `${XML}<p:sld ${NS} show="0" showMasterSp="0"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="202020"/></a:solidFill></p:bgPr></p:bg><p:spTree>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Vertical"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(952500, 952500, 952500, 3810000)}</p:spPr><p:txBody><a:bodyPr vert="eaVert"/><a:p><a:r><a:rPr sz="2400"/><a:t>竖排文字</a:t></a:r></a:p></p:txBody></p:sp>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Centered"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(3810000, 952500, 3810000, 3810000)}</p:spPr><p:txBody><a:bodyPr anchor="ctr" wrap="none"/><a:p><a:r><a:rPr sz="2400"><a:latin typeface="Courier New"/></a:rPr><a:t>Hello</a:t></a:r></a:p></p:txBody></p:sp>` +
        `</p:spTree></p:cSld></p:sld>`,
    ),
    'ppt/slides/_rels/slide2.xml.rels': strToU8(rels([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml']])),
  };
  return zipSync(files);
}

const FONTS = {
  sans: { latin: 'Inter', cjk: 'Noto Sans SC' },
  serif: { latin: 'Tinos', cjk: 'Noto Serif SC' },
  mono: { latin: 'Cousine', cjk: 'Noto Sans SC' },
};

describe('打开 PPTX', () => {
  it('每页一个画板；母版、版式的占位框给位置和字号；配色、主题字体、形状、图片、编组、表格、备注、切换都读出来', async () => {
    const { document, assets, report } = await importPptx(samplePptx(), { fonts: FONTS });
    const nodes = document.nodes;
    const kids = (id: string) =>
      Object.values(nodes)
        .filter((n) => n.parent === id)
        .sort((a, b) => (a.index < b.index ? -1 : 1));
    const boards = kids(document.rootId) as ArtboardNode[];
    expect(boards).toHaveLength(2);
    expect(boards.map((b) => b.size)).toEqual([
      [1280, 720],
      [1280, 720],
    ]);
    expect(boards[1]!.transform[4]).toBe(1360);
    expect(report).toMatchObject({ slides: 2, issues: { charts: 1, animations: 0 } });
    const [first, second] = boards;
    expect(first!.fill).toEqual({ type: 'solid', color: { r: 1, g: 1, b: 1, a: 1 } });
    expect(first!.deck).toMatchObject({ notes: '讲一下增长', transition: { effect: 'fade', duration: 750 } });

    const items = kids(first!.id);
    // 母版上的装饰条先画（强调色 2）
    const bar = items[0] as RectNode;
    expect(bar.fill).toMatchObject({ color: { r: 0xed / 255, g: 0x7d / 255, b: 0x31 / 255 } });
    // 标题：位置用母版的（加上左边距），44 磅 = 58.67 像素，标题字体 Calibri Light 是无衬线
    const title = items.find((n) => n.type === 'text' && n.text === '季度汇报') as TextNode;
    expect(title.transform[4]).toBeCloseTo(838200 / 9525 + 9.6, 3);
    expect(title.style.fontSize).toBeCloseTo(58.67, 1);
    // 标题的中文字体没写：跟着标题字体（主题里是空的），按西文字体分类成无衬线
    expect(title.style.fontFamily).toEqual({ latin: 'Inter', cjk: 'Noto Sans SC' });
    // 垂直居中：比顶边往下挪了
    expect(title.transform[5]).toBeGreaterThan(365125 / 9525 + 4.8 + 10);
    // 正文：位置、宽度用版式的；两段项目符号，第二段第二级、换了符号；"20%" 是粗体
    const body = items.find((n) => n.type === 'text' && n.text.startsWith('增长')) as TextNode;
    expect(body.text).toBe('增长 20%\n新用户');
    expect(body.size[0]).toBeCloseTo(5181600 / 9525 - 19.2, 2);
    expect(body.style.fontSize).toBeCloseTo((28 * 4) / 3, 1);
    expect(body.paragraphs).toEqual([{ list: 'bullet' }, { list: 'bullet', bullet: '–', level: 1 }]);
    expect(body.spans?.find((s) => s.style.fontWeight === 700)).toMatchObject({ start: 3, end: 6 });
    expect(body.spans?.find((s) => s.style.fontSize !== undefined)).toMatchObject({ start: 7, end: 10 });
    // 宋体是衬线：中文用衬线那组
    expect(body.style.fontFamily.cjk).toBe('Noto Serif SC');

    // 圆角矩形：半径是短边的 20%，强调色 1 调暗到 75% 的亮度，红色虚线描边、末端箭头；字是白的、居中
    const card = items.find((n) => n.name === 'Card' && n.type === 'rect') as RectNode;
    expect(card.cornerRadius).toBeCloseTo((1905000 / 9525) * 0.2, 1);
    const fill = card.fill as { color: { r: number; g: number; b: number } };
    expect(fill.color.b).toBeLessThan(0xc4 / 255);
    expect(fill.color.b).toBeGreaterThan(fill.color.r);
    expect(card.stroke).toMatchObject({ color: { r: 1, g: 0, b: 0 }, arrowEnd: 'triangle' });
    expect(card.stroke!.width).toBeCloseTo(25400 / 9525, 2);
    // 虚线 dash：实线 4 倍线宽、空白 3 倍
    expect(card.stroke!.dash![0]).toBeCloseTo(4 * card.stroke!.width, 1);
    expect(card.stroke!.dash![1]).toBeCloseTo(3 * card.stroke!.width, 1);
    const ok = items.find((n) => n.name === 'Card' && n.type === 'text') as TextNode;
    expect(ok.fill).toEqual({ type: 'solid', color: { r: 1, g: 1, b: 1, a: 1 } });
    expect(ok.align).toBe('center');

    // 图片：裁过的放进裁剪的画框，里面整张图放大、往左挪
    const photo = items.find((n) => n.name === 'Photo') as FrameNode;
    expect(photo.type).toBe('frame');
    expect(photo.clip).toBe(true);
    const inner = kids(photo.id)[0] as RectNode;
    expect(inner.fill).toMatchObject({ type: 'image', fit: 'stretch' });
    expect(inner.size[0]).toBeCloseTo(200 / 0.75, 1);
    expect(inner.transform[4]).toBeCloseTo((-0.25 * 200) / 0.75, 1);
    expect(assets).toHaveLength(1);
    expect(assets[0]!.meta).toMatchObject({ mime: 'image/png', width: 4, height: 2 });

    // 编组：子坐标放大一倍
    const group = items.find((n) => n.name === 'Group') as GroupNode;
    expect(group.transform[0]).toBe(2);
    expect(kids(group.id)[0]).toMatchObject({ type: 'ellipse', size: [50, 50] });
    // 自定义形状：圆弧变成三次曲线
    const custom = items.find((n) => n.name === 'Custom') as PathNode;
    expect(custom.subpaths[0]!.closed).toBe(true);
    expect(custom.subpaths[0]!.anchors.length).toBeGreaterThanOrEqual(4);
    // 表格：四个格子，首行是强调色 1、白字
    const table = items.find((n) => n.name === 'Table') as GroupNode;
    const cells = kids(table.id);
    const rects = cells.filter((n) => n.type === 'rect') as RectNode[];
    expect(rects).toHaveLength(4);
    expect(rects[0]!.fill).toMatchObject({ color: { r: 0x44 / 255, g: 0x72 / 255, b: 0xc4 / 255 } });
    const header = cells.find((n) => n.type === 'text' && n.text === '名称') as TextNode;
    expect(header.fill).toEqual({ type: 'solid', color: { r: 1, g: 1, b: 1, a: 1 } });

    // 第二页：隐藏、深色背景、没有母版上的装饰条；竖排；等宽字体；不折行的垂直居中
    expect(second!.deck).toMatchObject({ skip: true });
    expect(second!.fill).toMatchObject({ color: { r: 0x20 / 255 } });
    const items2 = kids(second!.id) as SceneNode[];
    expect(items2.every((n) => n.type === 'text')).toBe(true);
    const vertical = items2.find((n) => n.name === 'Vertical') as TextNode;
    expect(vertical.vertical).toBe(true);
    const centered = items2.find((n) => n.name === 'Centered') as TextNode;
    expect(centered.sizing).toBe('auto');
    expect(centered.style.fontFamily.latin).toBe('Cousine');
    expect(centered.transform[5]).toBeGreaterThan(100 + 4.8 + 100);
  });

  it('原文件的字体：宿主说有的直接用，没有的保留原名（显示时由宿主换成替代字体）', async () => {
    const findFont = (name: string): string | null => (name.toLowerCase() === 'courier new' ? 'Courier New' : null);
    const { document } = await importPptx(samplePptx(), { fonts: FONTS, findFont, keepMissingFonts: true });
    const texts = Object.values(document.nodes).filter((n): n is TextNode => n.type === 'text');
    const byText = (prefix: string) => texts.find((n) => n.text.startsWith(prefix))!;
    // 标题字体 Calibri Light 没有：保留；中文字体主题里是空的，按西文字体的类别用替代的
    expect(byText('季度汇报').style.fontFamily).toEqual({ latin: 'Calibri Light', cjk: 'Noto Sans SC' });
    // 正文：Calibri 和宋体都保留原名
    expect(byText('增长').style.fontFamily).toEqual({ latin: 'Calibri', cjk: '宋体' });
    expect(texts.find((n) => n.name === 'Centered')!.style.fontFamily.latin).toBe('Courier New');
  });

  it('有密码的、不是 PPTX 的、没有幻灯片的：说清楚为什么打不开', async () => {
    const reason = async (bytes: Uint8Array) => {
      try {
        await importPptx(bytes);
        return 'ok';
      } catch (error) {
        return error instanceof PptxImportError ? error.reason : String(error);
      }
    };
    expect(await reason(new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]))).toBe('encrypted');
    expect(await reason(new Uint8Array([1, 2, 3, 4]))).toBe('invalid');
    expect(await reason(zipSync({ 'a.txt': strToU8('x') }))).toBe('invalid');
    expect(
      await reason(
        zipSync({ 'ppt/presentation.xml': strToU8(`${XML}<p:presentation ${NS}><p:sldIdLst/></p:presentation>`) }),
      ),
    ).toBe('empty');
  });
});

/**
 * 拿真的 PPTX 测出来的（#197，一份"转盘式切换"的模板）：用背景填充的镜片形状、投影、空心圆、平滑切换按内容配对
 */
function carouselPptx(): Uint8Array {
  const lens = (id: number, name: string, rot: number) =>
    `<p:sp useBgFill="1"><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(952500, 0, 1905000, 1905000, ` rot="${rot}"`)}` +
    `<a:custGeom><a:pathLst><a:path w="100" h="100"><a:moveTo><a:pt x="50" y="0"/></a:moveTo><a:lnTo><a:pt x="100" y="100"/></a:lnTo><a:lnTo><a:pt x="0" y="100"/></a:lnTo><a:close/></a:path></a:pathLst></a:custGeom><a:ln><a:noFill/></a:ln>` +
    `<a:effectLst><a:outerShdw blurRad="508000" dist="95250" dir="5400000" sx="110000" sy="110000" algn="ctr" rotWithShape="0"><a:schemeClr val="tx1"><a:alpha val="70000"/></a:schemeClr></a:outerShdw><a:glow rad="10000"><a:srgbClr val="FF0000"/></a:glow></a:effectLst></p:spPr>` +
    `<p:style><a:lnRef idx="2"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></p:style></p:sp>`;
  const titled = (id: number, name: string, y: number, text: string) =>
    `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="${y}"/><a:ext cx="952500" cy="476250"/><a:chOff x="0" y="0"/><a:chExt cx="952500" cy="476250"/></a:xfrm></p:grpSpPr>` +
    `<p:sp><p:nvSpPr><p:cNvPr id="${id + 1}" name="Title"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(0, 0, 952500, 476250)}</p:spPr><p:txBody><a:bodyPr wrap="none"/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:grpSp>`;
  const morph = `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:p159="http://schemas.microsoft.com/office/powerpoint/2015/09/main"><mc:Choice Requires="p159"><p:transition spd="slow" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main" p14:dur="1500"><p159:morph option="byObject"/></p:transition></mc:Choice><mc:Fallback><p:transition spd="slow"><p:fade/></p:transition></mc:Fallback></mc:AlternateContent>`;
  const bg = `<p:bg><p:bgPr><a:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></a:blipFill><a:effectLst/></p:bgPr></p:bg>`;
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(
      `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
    ),
    'ppt/presentation.xml': strToU8(
      `${XML}<p:presentation ${NS}><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/><p:sldId id="258" r:id="rId4"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      rels([
        ['rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'],
        ['rId2', 'slide', 'slides/slide1.xml'],
        ['rId3', 'slide', 'slides/slide2.xml'],
        ['rId4', 'slide', 'slides/slide3.xml'],
      ]),
    ),
    'ppt/theme/theme1.xml': strToU8(
      `${XML}<a:theme ${NS} name="T"><a:themeElements><a:clrScheme name="C"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:accent1><a:srgbClr val="156082"/></a:accent1></a:clrScheme><a:fontScheme name="F"><a:majorFont><a:latin typeface="Calibri"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme>` +
        `<a:fmtScheme name="M"><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst><a:outerShdw blurRad="38100" dist="19050" dir="0"><a:schemeClr val="phClr"><a:alpha val="50000"/></a:schemeClr></a:outerShdw></a:effectLst></a:effectStyle></a:effectStyleLst></a:fmtScheme></a:themeElements></a:theme>`,
    ),
    'ppt/slideMasters/slideMaster1.xml': strToU8(
      `${XML}<p:sldMaster ${NS}><p:cSld><p:spTree/></p:cSld><p:clrMap bg1="lt1" tx1="dk1" accent1="accent1"/></p:sldMaster>`,
    ),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': strToU8(rels([['rId1', 'theme', '../theme/theme1.xml']])),
    'ppt/slideLayouts/slideLayout1.xml': strToU8(`${XML}<p:sldLayout ${NS}><p:cSld><p:spTree/></p:cSld></p:sldLayout>`),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': strToU8(
      rels([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
    ),
    'ppt/media/image1.png': PNG,
    // 第一页：背景是图片；镜片转 30°；两段标题（第二段在页面下面等着转上来）
    'ppt/slides/slide1.xml': strToU8(
      `${XML}<p:sld ${NS}><p:cSld>${bg}<p:spTree>${lens(2, 'Lens 4', 1800000)}${titled(3, 'Group 5', 952500, 'One')}${titled(5, 'Group 1', 7620000, 'Two')}</p:spTree></p:cSld></p:sld>`,
    ),
    // 第二页（平滑）：名字都换了，"Group 1" 是另一段字；镜片转到 120°
    'ppt/slides/slide2.xml': strToU8(
      `${XML}<p:sld ${NS}><p:cSld>${bg}<p:spTree>${lens(2, 'Lens 18', 7200000)}${titled(3, 'Group 24', -2857500, 'One')}${titled(5, 'Group 19', 952500, 'Two')}${titled(7, 'Group 1', 7620000, 'Three')}${titled(9, '!!Hero', 0, 'Original')}</p:spTree></p:cSld>${morph}</p:sld>`,
    ),
    // 第三页：空心圆（转成两个圈）、主题效果样式的投影（phClr 是 effectRef 的颜色）、!! 开头的名字强制配对
    'ppt/slides/slide3.xml': strToU8(
      `${XML}<p:sld ${NS}><p:cSld><p:spTree>` +
        `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Ring"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(0, 0, 952500, 952500)}<a:prstGeom prst="donut"><a:avLst><a:gd name="adj" fmla="val 30000"/></a:avLst></a:prstGeom><a:solidFill><a:srgbClr val="156082"/></a:solidFill></p:spPr>` +
        `<p:style><a:lnRef idx="0"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="2"><a:srgbClr val="FF0000"/></a:effectRef><a:fontRef idx="minor"/></p:style></p:sp>` +
        `${titled(3, '!!Hero', 0, 'Changed')}</p:spTree></p:cSld>${morph}</p:sld>`,
    ),
  };
  for (const i of [1, 2, 3]) {
    files[`ppt/slides/_rels/slide${i}.xml.rels`] = strToU8(
      rels([
        ['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'],
        ['rId2', 'image', '../media/image1.png'],
      ]),
    );
  }
  return zipSync(files);
}

describe('打开 PPTX：拿真文件测出来的（#197）', () => {
  it('用背景填充的形状变成按形状遮的蒙版组，里面是按页摆着的背景图；投影换成我们的，发光换成不偏移的投影', async () => {
    const { document, report } = await importPptx(carouselPptx(), { fonts: FONTS });
    const nodes = Object.values(document.nodes) as SceneNode[];
    const kids = (id: string) => nodes.filter((n) => n.parent === id).sort((a, b) => (a.index < b.index ? -1 : 1));
    const boards = nodes.filter((n) => n.type === 'artboard') as ArtboardNode[];
    const first = kids(boards[0]!.id);
    const lens = first.find((n) => n.name === 'Lens 4') as GroupNode;
    expect(lens.type).toBe('group');
    expect(lens.mask).toBe('shape');
    // 蒙版组带着形状的变换（平滑切换时跟着转）：转了 30°，中心在 (150, 100)
    expect(Math.round((Math.atan2(lens.transform[1], lens.transform[0]) * 180) / Math.PI)).toBe(30);
    const [back, mask] = kids(lens.id) as [RectNode, PathNode];
    expect(mask.type).toBe('path');
    expect(mask.fill).toEqual({ type: 'solid', color: { r: 1, g: 1, b: 1, a: 1 } });
    // 背景图：和页一样大，把形状的变换倒回去，正好摆在页的 (0, 0)
    expect(back.fill).toMatchObject({ type: 'image' });
    expect(back.size).toEqual([1280, 720]);
    const m = multiplyAll(lens.transform, back.transform);
    expect(m.map((v) => Math.round(v * 1000) / 1000)).toEqual([1, 0, 0, 1, 0, 0]);
    // 投影：模糊 53.33（40 磅），往下 10（rotWithShape="0"：按页的方向，形状转了 30° 就反着转回来），放大 110% 换成扩展 10
    const shadow = lens.effects![0]!;
    expect(shadow).toMatchObject({ type: 'dropShadow', blur: 53.33, spread: 10, color: { r: 0, g: 0, b: 0, a: 0.7 } });
    const [sx, sy] = [(shadow as { x: number }).x, (shadow as { y: number }).y];
    expect(Math.round(sx * 100) / 100).toBe(5);
    expect(Math.round(sy * 100) / 100).toBe(8.66);
    // 发光（半径 10000 EMU，1.05 像素）：不偏移，模糊六成、扩展四成
    expect(lens.effects![1]).toEqual({
      type: 'dropShadow',
      color: { r: 1, g: 0, b: 0, a: 1 },
      x: 0,
      y: 0,
      blur: 0.63,
      spread: 0.42,
    });
    expect(report.issues.effects).toBe(0);
  });

  it('空心圆是外圈加反着走的里圈；主题效果样式的投影（phClr 换成 effectRef 的颜色）', async () => {
    const { document, report } = await importPptx(carouselPptx(), { fonts: FONTS });
    const nodes = Object.values(document.nodes) as SceneNode[];
    const ring = nodes.find((n) => n.name === 'Ring') as PathNode;
    expect(ring.type).toBe('path');
    expect(ring.subpaths).toHaveLength(2);
    // 里圈的半径：外圈 50，圈粗 30%（30）
    const inner = ring.subpaths[1]!.anchors.map((a) => a.x);
    expect(Math.min(...inner)).toBeCloseTo(30, 5);
    expect(report.issues.shapes).toBe(0);
    expect(ring.effects).toEqual([
      { type: 'dropShadow', color: { r: 1, g: 0, b: 0, a: 0.5 }, x: 2, y: 0, blur: 4, spread: 0 },
    ]);
  });

  it('平滑切换按内容配对：名字换了的镜片、字一样的编组用上一页的 lineageId；同名不同内容的不配；!! 开头的名字强制配上', async () => {
    const { document } = await importPptx(carouselPptx(), { fonts: FONTS });
    const nodes = Object.values(document.nodes) as SceneNode[];
    const kids = (id: string) => nodes.filter((n) => n.parent === id);
    const boards = (nodes.filter((n) => n.type === 'artboard') as ArtboardNode[]).sort(
      (a, b) => a.transform[4] - b.transform[4],
    );
    const [one, two, three] = boards.map((b) => kids(b.id));
    const named = (list: SceneNode[] | undefined, name: string) => list!.find((n) => n.name === name)!;
    expect(named(two, 'Lens 18').lineageId).toBe(named(one, 'Lens 4').lineageId);
    expect(named(two, 'Group 24').lineageId).toBe(named(one, 'Group 5').lineageId);
    expect(named(two, 'Group 19').lineageId).toBe(named(one, 'Group 1').lineageId);
    // 同名的"Group 1"内容不一样（Two、Three）：不配
    expect(named(two, 'Group 1').lineageId).not.toBe(named(one, 'Group 1').lineageId);
    // 第二页的背景图和第一页是同一张，也配上（不闪）
    expect(two!.find((n) => n.type === 'rect')!.lineageId).toBe(one!.find((n) => n.type === 'rect')!.lineageId);
    // 第三页：!! 开头、名字一样的强制配上（字不一样）；空心圆没有对得上的
    expect(named(three, '!!Hero').lineageId).toBe(named(two, '!!Hero').lineageId);
    expect(two!.some((n) => n.lineageId === named(three, 'Ring').lineageId)).toBe(false);
  });
});

/** 两个变换相乘（先 b 后 a） */
function multiplyAll(a: readonly number[], b: readonly number[]): number[] {
  return [
    a[0]! * b[0]! + a[2]! * b[1]!,
    a[1]! * b[0]! + a[3]! * b[1]!,
    a[0]! * b[2]! + a[2]! * b[3]!,
    a[1]! * b[2]! + a[3]! * b[3]!,
    a[0]! * b[4]! + a[2]! * b[5]! + a[4]!,
    a[1]! * b[4]! + a[3]! * b[5]! + a[5]!,
  ];
}

/** 第二份真文件（一份毕业答辩模板）测出来的：编组的填充（grpFill）、弧和箭头标注、渐变的线、窄字体的数字 */
function groupFillPptx(): Uint8Array {
  const sp = (id: number, name: string, box: string, geom: string, fill: string, extra = '') =>
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr>${box}${geom}${fill}${extra}</p:spPr></p:sp>`;
  const rect = '<a:prstGeom prst="rect"/>';
  const grp = (id: number, name: string, xf: string, fill: string, body: string) =>
    `<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr>${xf}${fill}</p:grpSpPr>${body}</p:grpSp>`;
  // 1 像素 = 9525 EMU
  const e = (pxv: number) => pxv * 9525;
  const groupXfrm = (x: number, y: number, w: number, h: number, cw = w, ch = h, cx = 0, cy = 0) =>
    `<a:xfrm><a:off x="${e(x)}" y="${e(y)}"/><a:ext cx="${e(w)}" cy="${e(h)}"/><a:chOff x="${e(cx)}" y="${e(cy)}"/><a:chExt cx="${e(cw)}" cy="${e(ch)}"/></a:xfrm>`;
  const slide =
    `${XML}<p:sld ${NS}><p:cSld><p:spTree>` +
    // 编组：强调色填充，子坐标是一半大；里面一个 grpFill 的形状，和一个 grpFill 的编组里再套一个 grpFill 的形状
    grp(
      2,
      'Solid group',
      groupXfrm(0, 0, 200, 200, 100, 100),
      '<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>',
      sp(3, 'Inherits', xfrm(0, 0, e(50), e(50)), rect, '<a:grpFill/>') +
        grp(
          4,
          'Nested',
          groupXfrm(50, 50, 50, 50),
          '<a:grpFill/>',
          sp(5, 'Deep', xfrm(e(50), e(50), e(25), e(25)), rect, '<a:grpFill/>'),
        ),
    ) +
    // 编组：从左到右的红蓝渐变，宽 200；里面左右两半各一个 grpFill 的矩形，拼起来是一整片渐变
    grp(
      6,
      'Gradient group',
      // 子坐标和父坐标一样（PowerPoint 存的文件大多这样）
      groupXfrm(300, 0, 200, 100, 200, 100, 300, 0),
      '<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill>',
      sp(7, 'Left half', xfrm(e(300), 0, e(100), e(100)), rect, '<a:grpFill/>') +
        sp(8, 'Right half', xfrm(e(400), 0, e(100), e(100)), rect, '<a:grpFill/>'),
    ) +
    sp(
      9,
      'Arc',
      xfrm(0, e(300), e(100), e(100)),
      '<a:prstGeom prst="arc"/>',
      '<a:noFill/>',
      '<a:ln w="12700"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>',
    ) +
    sp(
      10,
      'Down callout',
      xfrm(e(200), e(300), e(100), e(100)),
      '<a:prstGeom prst="downArrowCallout"/>',
      '<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>',
    ) +
    sp(
      11,
      'Up callout',
      xfrm(e(400), e(300), e(100), e(100)),
      '<a:prstGeom prst="upArrowCallout"/>',
      '<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>',
    ) +
    // 渐变的线、圆头、圆角拐角
    `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="12" name="Fancy line"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr>${xfrm(0, e(500), e(200), 0)}<a:prstGeom prst="line"/><a:ln w="25400" cap="rnd"><a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill><a:round/></a:ln></p:spPr></p:cxnSp>` +
    // 窄字体的数字：框里正好放得下 "01"（左右各留 21 像素），换成的字体宽了要放宽，居中的往两边放
    `<p:sp><p:nvSpPr><p:cNvPr id="13" name="Number"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(e(600), e(300), e(132), e(128))}<a:prstGeom prst="rect"/><a:noFill/></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square" lIns="${e(21)}" rIns="${e(21)}"><a:spAutoFit/></a:bodyPr><a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="6600"><a:latin typeface="Bahnschrift SemiBold Condensed"/></a:rPr><a:t>01</a:t></a:r></a:p></p:txBody></p:sp>` +
    // 正常的一段话：词都放得下，不放宽
    `<p:sp><p:nvSpPr><p:cNvPr id="14" name="Prose"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr>${xfrm(e(800), e(300), e(300), e(100))}<a:prstGeom prst="rect"/><a:noFill/></p:spPr>` +
    `<p:txBody><a:bodyPr wrap="square"/><a:p><a:r><a:rPr sz="1800"/><a:t>Short words wrap normally here</a:t></a:r></a:p></p:txBody></p:sp>` +
    `</p:spTree></p:cSld></p:sld>`;
  return zipSync({
    '[Content_Types].xml': strToU8(
      `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
    ),
    'ppt/presentation.xml': strToU8(
      `${XML}<p:presentation ${NS}><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`,
    ),
    'ppt/_rels/presentation.xml.rels': strToU8(
      rels([
        ['rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'],
        ['rId2', 'slide', 'slides/slide1.xml'],
      ]),
    ),
    'ppt/theme/theme1.xml': strToU8(
      `${XML}<a:theme ${NS} name="T"><a:themeElements><a:clrScheme name="C"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:accent1><a:srgbClr val="004394"/></a:accent1></a:clrScheme><a:fontScheme name="F"><a:majorFont><a:latin typeface="Arial"/></a:majorFont><a:minorFont><a:latin typeface="Arial"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`,
    ),
    'ppt/slideMasters/slideMaster1.xml': strToU8(
      `${XML}<p:sldMaster ${NS}><p:cSld><p:spTree/></p:cSld><p:clrMap bg1="lt1" tx1="dk1" accent1="accent1"/></p:sldMaster>`,
    ),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': strToU8(rels([['rId1', 'theme', '../theme/theme1.xml']])),
    'ppt/slideLayouts/slideLayout1.xml': strToU8(`${XML}<p:sldLayout ${NS}><p:cSld><p:spTree/></p:cSld></p:sldLayout>`),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': strToU8(
      rels([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
    ),
    'ppt/slides/slide1.xml': strToU8(slide),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(rels([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml']])),
  });
}

describe('打开 PPTX：第二份真文件测出来的（#197）', () => {
  it('写 grpFill 的形状用编组的填充（套着的编组接着往里传）；编组的渐变按整个编组铺，几个形状拼起来是一整片', async () => {
    const { document } = await importPptx(groupFillPptx(), { fonts: FONTS });
    const nodes = Object.values(document.nodes) as SceneNode[];
    const named = (name: string) => nodes.find((n) => n.name === name) as RectNode;
    const blue = { type: 'solid', color: { r: 0, g: 0x43 / 255, b: 0x94 / 255, a: 1 } };
    expect(named('Inherits').fill).toEqual(blue);
    expect(named('Deep').fill).toEqual(blue);
    // 左边那块：编组的渐变 0–200 落在它的 0–100 上，两端是 0 和 2；右边那块是 -1 和 1
    expect(named('Left half').fill).toMatchObject({ type: 'gradient', start: { x: 0, y: 0.5 }, end: { x: 2, y: 0.5 } });
    expect(named('Right half').fill).toMatchObject({ start: { x: -1, y: 0.5 }, end: { x: 1, y: 0.5 } });
  });

  it('弧是只描边的一段弧；上下箭头标注有箭头的尖；渐变的线、圆头、圆角拐角照原样', async () => {
    const { document, report } = await importPptx(groupFillPptx(), { fonts: FONTS });
    const nodes = Object.values(document.nodes) as SceneNode[];
    const named = (name: string) => nodes.find((n) => n.name === name) as PathNode;
    expect(report.issues.shapes).toBe(0);
    const arc = named('Arc');
    expect(arc.fill).toBeNull();
    expect(arc.subpaths[0]!.closed).toBe(false);
    // 默认从 270°（正上方）顺时针到 0°（右边）：从 (50, 0) 到 (100, 50)
    const ends = arc.subpaths[0]!.anchors;
    expect([Math.round(ends[0]!.x), Math.round(ends[0]!.y)]).toEqual([50, 0]);
    expect([Math.round(ends.at(-1)!.x), Math.round(ends.at(-1)!.y)]).toEqual([100, 50]);
    const down = named('Down callout').subpaths[0]!.anchors;
    expect(down.some((a) => Math.abs(a.x - 50) < 0.01 && Math.abs(a.y - 100) < 0.01)).toBe(true);
    const up = named('Up callout').subpaths[0]!.anchors;
    expect(up.some((a) => Math.abs(a.x - 50) < 0.01 && a.y === 0)).toBe(true);
    const line = named('Fancy line').stroke!;
    expect(line).toMatchObject({ cap: 'round', join: 'round', gradient: { type: 'gradient', kind: 'linear' } });
  });

  it('窄字体的数字在折行的框里放不下时放宽框（居中的往两边放）；词都放得下的不动', async () => {
    const { document } = await importPptx(groupFillPptx(), { fonts: FONTS });
    const nodes = Object.values(document.nodes) as SceneNode[];
    const number = nodes.find((n) => n.name === 'Number') as TextNode;
    // 原来里面宽 90；"01" 在 88 像素的替代字体里估出来 102.08 宽：放宽 14 到 104，往左挪一半
    expect(number.size[0]).toBe(104);
    expect(number.transform[4]).toBeCloseTo(600 + 21 - 7, 5);
    const prose = nodes.find((n) => n.name === 'Prose') as TextNode;
    expect(prose.size[0]).toBe(300 - 9.6 * 2);
  });
});
