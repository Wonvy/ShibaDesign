import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { GroupNode, PathNode, RectNode, SceneNode, TextNode } from '@shiba/core';
import { formatValue, importPptx } from '../src';

const NS =
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"';
const C_NS = 'xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

function rels(items: [string, string, string][]): string {
  return `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(
      ([id, type, target]) =>
        `<Relationship Id="${id}" Type="${type.includes('://') ? type : `${REL}/${type}`}" Target="${target}"/>`,
    )
    .join('')}</Relationships>`;
}

/** 一页的 PPTX：主题有强调色 1–3，幻灯片的内容和关系、别的部件由调用方给 */
function onePagePptx(
  spTree: string,
  slideRels: [string, string, string][],
  parts: Record<string, string>,
  after = '',
): Uint8Array {
  const files: Record<string, Uint8Array> = {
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
      `${XML}<a:theme ${NS} name="T"><a:themeElements><a:clrScheme name="C"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3></a:clrScheme><a:fontScheme name="F"><a:majorFont><a:latin typeface="Calibri Light"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme></a:themeElements></a:theme>`,
    ),
    'ppt/slideMasters/slideMaster1.xml': strToU8(
      `${XML}<p:sldMaster ${NS}><p:cSld><p:spTree/></p:cSld><p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2"/></p:sldMaster>`,
    ),
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': strToU8(rels([['rId1', 'theme', '../theme/theme1.xml']])),
    'ppt/slideLayouts/slideLayout1.xml': strToU8(`${XML}<p:sldLayout ${NS}><p:cSld><p:spTree/></p:cSld></p:sldLayout>`),
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': strToU8(
      rels([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
    ),
    'ppt/slides/slide1.xml': strToU8(
      `${XML}<p:sld ${NS}><p:cSld><p:spTree>${spTree}</p:spTree></p:cSld>${after}</p:sld>`,
    ),
    'ppt/slides/_rels/slide1.xml.rels': strToU8(
      rels([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ...slideRels]),
    ),
  };
  for (const [name, text] of Object.entries(parts)) files[name] = strToU8(text);
  return zipSync(files);
}

const frame = (id: number, name: string, x: number, y: number, w: number, h: number, data: string) =>
  `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="${id}" name="${name}"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${w}" cy="${h}"/></p:xfrm><a:graphic>${data}</a:graphic></p:graphicFrame>`;

const strCache = (values: string[]) =>
  `<c:strRef><c:f>S!A1</c:f><c:strCache><c:ptCount val="${values.length}"/>${values
    .map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`)
    .join('')}</c:strCache></c:strRef>`;
const numCache = (values: number[], code = 'General') =>
  `<c:numRef><c:f>S!B1</c:f><c:numCache><c:formatCode>${code}</c:formatCode><c:ptCount val="${values.length}"/>${values
    .map((v, i) => `<c:pt idx="${i}"><c:v>${v}</c:v></c:pt>`)
    .join('')}</c:numCache></c:numRef>`;
const series = (idx: number, name: string, cats: string[], values: number[], extra = '') =>
  `<c:ser><c:idx val="${idx}"/><c:order val="${idx}"/><c:tx>${strCache([name])}</c:tx>${extra}<c:cat>${strCache(cats)}</c:cat><c:val>${numCache(values)}</c:val></c:ser>`;

const columnChart = `${XML}<c:chartSpace ${C_NS} ${NS}><c:chart><c:title><c:tx><c:rich><a:bodyPr/><a:p><a:r><a:rPr sz="1800" b="1"/><a:t>销售额</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title><c:autoTitleDeleted val="0"/><c:plotArea>
<c:barChart><c:barDir val="col"/><c:grouping val="clustered"/><c:varyColors val="0"/>
${series(0, '2023', ['一月', '二月', '三月'], [10, 20, 30])}
${series(1, '2024', ['一月', '二月', '三月'], [15, 25, 35], '<c:spPr><a:solidFill><a:srgbClr val="00B050"/></a:solidFill></c:spPr>')}
<c:dLbls><c:showLegendKey val="0"/><c:showVal val="1"/></c:dLbls><c:gapWidth val="100"/><c:axId val="1"/><c:axId val="2"/></c:barChart>
<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx>
<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:numFmt formatCode="General" sourceLinked="1"/><c:crossAx val="1"/></c:valAx>
</c:plotArea><c:legend><c:legendPos val="r"/><c:overlay val="0"/></c:legend></c:chart></c:chartSpace>`;

const pieChart = `${XML}<c:chartSpace ${C_NS} ${NS}><c:chart><c:autoTitleDeleted val="0"/><c:plotArea>
<c:doughnutChart><c:varyColors val="1"/>
${series(0, '份额', ['甲', '乙', '丙'], [50, 30, 20], '<c:dPt><c:idx val="2"/><c:spPr><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></c:spPr></c:dPt>')}
<c:dLbls><c:showPercent val="1"/></c:dLbls><c:firstSliceAng val="0"/><c:holeSize val="50"/></c:doughnutChart>
</c:plotArea><c:legend><c:legendPos val="b"/></c:legend></c:chart></c:chartSpace>`;

const stockChart = `${XML}<c:chartSpace ${C_NS} ${NS}><c:chart><c:plotArea><c:stockChart/></c:plotArea></c:chart></c:chartSpace>`;

/** 散点图、气泡图、雷达图（#197 的补充）用的数据 */
const xyPoint = (values: number[]) => numCache(values);
const xySeries = (idx: number, name: string, xs: number[], ys: number[], extra = '', sizes?: number[]) =>
  `<c:ser><c:idx val="${idx}"/><c:order val="${idx}"/><c:tx>${strCache([name])}</c:tx>${extra}<c:xVal>${xyPoint(xs)}</c:xVal><c:yVal>${xyPoint(ys)}</c:yVal>${
    sizes ? `<c:bubbleSize>${xyPoint(sizes)}</c:bubbleSize>` : ''
  }</c:ser>`;
const xyAxes = `<c:axId val="1"/><c:axId val="2"/></PLOT>
<c:valAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2"/></c:valAx>
<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="1"/></c:valAx>`;
const NO_LINE = '<c:spPr><a:ln><a:noFill/></a:ln></c:spPr>';
const scatterChart = `${XML}<c:chartSpace ${C_NS} ${NS}><c:chart><c:autoTitleDeleted val="1"/><c:plotArea>
<c:scatterChart><c:scatterStyle val="lineMarker"/><c:varyColors val="0"/>
${xySeries(0, '只有点', [1, 2, 3, 4], [2, 4, 3, 5], NO_LINE)}
${xySeries(1, '平滑线', [1, 2, 3, 4], [1, 3, 2, 4], '<c:smooth val="1"/>')}
${xyAxes.replace('</PLOT>', '</c:scatterChart>')}
</c:plotArea><c:legend><c:legendPos val="b"/></c:legend></c:chart></c:chartSpace>`;
const yearsChart = `${XML}<c:chartSpace ${C_NS} ${NS}><c:chart><c:autoTitleDeleted val="1"/><c:plotArea>
<c:scatterChart><c:scatterStyle val="lineMarker"/>
${xySeries(0, '人口', [2010, 2015, 2020], [100, 120, 130])}
${xyAxes.replace('</PLOT>', '</c:scatterChart>')}
</c:plotArea></c:chart></c:chartSpace>`;
const bubbleChart = `${XML}<c:chartSpace ${C_NS} ${NS}><c:chart><c:autoTitleDeleted val="1"/><c:plotArea>
<c:bubbleChart><c:varyColors val="0"/>
${xySeries(0, '市场', [1, 2, 3], [10, 20, 30], '', [1, 4, 9])}
<c:dLbls><c:showBubbleSize val="1"/></c:dLbls><c:bubbleScale val="100"/>
${xyAxes.replace('</PLOT>', '</c:bubbleChart>')}
</c:plotArea></c:chart></c:chartSpace>`;
const radar = (style: string) => `${XML}<c:chartSpace ${C_NS} ${NS}><c:chart><c:autoTitleDeleted val="1"/><c:plotArea>
<c:radarChart><c:radarStyle val="${style}"/><c:varyColors val="0"/>
${series(0, '甲', ['速度', '力量', '耐力', '技巧'], [4, 2, 3, 5])}
${series(1, '乙', ['速度', '力量', '耐力', '技巧'], [2, 5, 4, 1])}
<c:axId val="1"/><c:axId val="2"/></c:radarChart>
<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:majorGridlines/><c:crossAx val="2"/></c:catAx>
<c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="1"/></c:valAx>
</c:plotArea><c:legend><c:legendPos val="r"/></c:legend></c:chart></c:chartSpace>`;

/** 一页上五张图：散点、x 是年份的散点、气泡、雷达（带点）、雷达（填满） */
function xyPptx(): Uint8Array {
  const charts = [scatterChart, yearsChart, bubbleChart, radar('marker'), radar('filled')];
  return onePagePptx(
    charts
      .map((_, i) =>
        frame(
          10 + i,
          `XY ${i + 1}`,
          (i % 3) * 4000000,
          Math.floor(i / 3) * 3400000,
          3800000,
          3200000,
          chartData(`rId${20 + i}`),
        ),
      )
      .join(''),
    charts.map((_, i) => [`rId${20 + i}`, 'chart', `../charts/xy${i + 1}.xml`] as [string, string, string]),
    Object.fromEntries(charts.map((c, i) => [`ppt/charts/xy${i + 1}.xml`, c])),
  );
}

const chartData = (rId: string) =>
  `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart"><c:chart ${C_NS} r:id="${rId}"/></a:graphicData>`;

const DGM = 'http://schemas.openxmlformats.org/drawingml/2006/diagram';
const smartArtData = `<a:graphicData uri="${DGM}"><dgm:relIds xmlns:dgm="${DGM}" r:dm="rId10" r:lo="rId11" r:qs="rId12" r:cs="rId13"/></a:graphicData>`;
const dataModel = `${XML}<dgm:dataModel xmlns:dgm="${DGM}" ${NS}><dgm:ptLst/><dgm:extLst><a:ext uri="http://schemas.microsoft.com/office/drawing/2008/diagram"><dsp:dataModelExt xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" relId="rId14" minVer="http://schemas.openxmlformats.org/drawingml/2006/diagram"/></a:ext></dgm:extLst></dgm:dataModel>`;
const dspShape = (id: number, x: number, text: string, txXfrm: boolean) =>
  `<dsp:sp modelId="{${id}}"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr><dsp:spPr><a:xfrm><a:off x="${x}" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm><a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></dsp:spPr><dsp:txBody><a:bodyPr anchor="ctr"/><a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="2000"/><a:t>${text}</a:t></a:r></a:p></dsp:txBody>${
    txXfrm ? `<dsp:txXfrm><a:off x="${x + 95250}" y="95250"/><a:ext cx="1714500" cy="762000"/></dsp:txXfrm>` : ''
  }</dsp:sp>`;
const drawing = `${XML}<dsp:drawing xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" ${NS}><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/>${dspShape(1, 0, '计划', true)}${dspShape(2, 2857500, '执行', false)}</dsp:spTree></dsp:drawing>`;

function chartsPptx(): Uint8Array {
  return onePagePptx(
    frame(4, 'Chart 1', 0, 0, 7620000, 4572000, chartData('rId2')) +
      frame(5, 'Chart 2', 7620000, 0, 4572000, 4572000, chartData('rId3')) +
      frame(6, 'Scatter', 0, 4572000, 952500, 952500, chartData('rId4')) +
      frame(7, 'Diagram 1', 952500, 4762500, 4762500, 952500, smartArtData),
    [
      ['rId2', 'chart', '../charts/chart1.xml'],
      ['rId3', 'chart', '../charts/chart2.xml'],
      ['rId4', 'chart', '../charts/chart3.xml'],
      ['rId10', 'diagramData', '../diagrams/data1.xml'],
      ['rId14', 'http://schemas.microsoft.com/office/2007/relationships/diagramDrawing', '../diagrams/drawing1.xml'],
    ],
    {
      'ppt/charts/chart1.xml': columnChart,
      'ppt/charts/chart2.xml': pieChart,
      'ppt/charts/chart3.xml': stockChart,
      'ppt/diagrams/data1.xml': dataModel,
      'ppt/diagrams/drawing1.xml': drawing,
    },
  );
}

describe('打开 PPTX：图表、SmartArt（#197）', () => {
  it('柱形图：两个系列的柱子（默认强调色、自己写的颜色）、标题、图例、刻度、类别、数据标签都是能改的对象', async () => {
    const { document, report } = await importPptx(chartsPptx());
    const nodes = Object.values(document.nodes) as SceneNode[];
    const group = nodes.find((n) => n.name === 'Chart 1') as GroupNode;
    expect(group.type).toBe('group');
    const kids = nodes.filter((n) => n.parent === group.id);
    const bars = kids.filter((n): n is RectNode => n.type === 'rect' && (n.name === '2023' || n.name === '2024'));
    // 每个系列三根柱子，加上图例的两个小方块
    expect(bars.filter((b) => b.name === '2023' && b.size[1] > 20)).toHaveLength(3);
    const blue = bars.find((b) => b.name === '2023')!.fill;
    expect(blue).toMatchObject({ type: 'solid', color: { r: 0x44 / 255, g: 0x72 / 255, b: 0xc4 / 255 } });
    expect(bars.find((b) => b.name === '2024')!.fill).toMatchObject({ color: { r: 0, g: 0xb0 / 255, b: 0x50 / 255 } });
    // 柱子从同一条基线往上长，30 的比 10 的高三倍
    const series2023 = bars
      .filter((b) => b.name === '2023' && b.size[1] > 20)
      .sort((a, b) => a.transform[4] - b.transform[4]);
    const bottom = (b: RectNode) => b.transform[5] + b.size[1];
    expect(bottom(series2023[0]!)).toBeCloseTo(bottom(series2023[2]!), 1);
    expect(series2023[2]!.size[1] / series2023[0]!.size[1]).toBeCloseTo(3, 2);
    const texts = kids.filter((n): n is TextNode => n.type === 'text').map((t) => t.text);
    expect(texts).toEqual(expect.arrayContaining(['销售额', '2023', '2024', '一月', '三月', '0', '40', '35']));
    // 刻度从 0 开始（不往下多留一格）
    expect(texts).not.toContain('-10');
    const title = kids.find((n): n is TextNode => n.type === 'text' && n.text === '销售额')!;
    expect(title.style.fontSize).toBeCloseTo(24, 5);
    expect(title.style.fontWeight).toBe(700);
    // 股价图画不了，记一笔
    expect(report.issues.charts).toBe(1);
    expect(nodes.some((n) => n.name === 'Scatter')).toBe(false);
  });

  it('圆环图：每个扇区一个路径，单独写了颜色的点用它的颜色，百分比标签；图例按类别', async () => {
    const { document } = await importPptx(chartsPptx());
    const nodes = Object.values(document.nodes) as SceneNode[];
    const group = nodes.find((n) => n.name === 'Chart 2')!;
    const kids = nodes.filter((n) => n.parent === group.id);
    const slices = kids.filter((n): n is PathNode => n.type === 'path');
    expect(slices.map((s) => s.name)).toEqual(['甲', '乙', '丙']);
    expect(slices[2]!.fill).toMatchObject({ color: { r: 1, g: 0, b: 0 } });
    expect(slices[1]!.fill).toMatchObject({ color: { r: 0xed / 255 } });
    // 圆环：外圈和里圈两段弧
    expect(slices[0]!.subpaths[0]!.anchors.length).toBeGreaterThan(4);
    const texts = kids.filter((n): n is TextNode => n.type === 'text').map((t) => t.text);
    expect(texts).toEqual(expect.arrayContaining(['50%', '30%', '20%', '甲', '乙', '丙', '份额']));
  });

  it('散点图：只有点的系列画标记不画线，平滑线的系列是一条曲线加标记；点按 x、y 两根值坐标轴摆；图例、刻度都在', async () => {
    const { document, report } = await importPptx(xyPptx());
    expect(report.issues.charts).toBe(0);
    const nodes = Object.values(document.nodes) as SceneNode[];
    const kidsOf = (name: string) => {
      const group = nodes.find((n) => n.name === name)!;
      return nodes.filter((n) => n.parent === group.id);
    };
    const kids = kidsOf('XY 1');
    const dots = kids.filter((n) => n.name === '只有点');
    // 四个菱形的标记（自动的第一种符号），加图例的一个小方块，没有线
    const diamonds = dots.filter((n): n is PathNode => n.type === 'path');
    expect(diamonds).toHaveLength(4);
    expect(diamonds.every((d) => d.subpaths[0]!.closed)).toBe(true);
    // 点按 x 从左往右，(4, 5) 在最右、最高
    const xs = diamonds.map((d) => d.transform[4] + d.size[0] / 2);
    const ys = diamonds.map((d) => d.transform[5] + d.size[1] / 2);
    expect(xs.every((x, i) => i === 0 || x > xs[i - 1]!)).toBe(true);
    expect(Math.min(...ys)).toBe(ys[3]);
    const smooth = kids.filter(
      (n): n is PathNode => n.type === 'path' && n.name === '平滑线' && !n.subpaths[0]!.closed,
    );
    // 一条曲线（四个点），加图例里的一小段线
    expect(smooth.map((p) => p.subpaths[0]!.anchors.length).sort()).toEqual([2, 4]);
    smooth.sort((a, b) => b.subpaths[0]!.anchors.length - a.subpaths[0]!.anchors.length);
    expect(smooth[0]!.subpaths[0]!.anchors.some((a) => a.outX !== a.x || a.outY !== a.y)).toBe(true);
    expect(kids.filter((n) => n.type === 'rect' && n.name === '平滑线').length).toBeGreaterThanOrEqual(4);
    const texts = kids.filter((n): n is TextNode => n.type === 'text').map((t) => t.text);
    expect(texts).toEqual(expect.arrayContaining(['只有点', '平滑线', '0', '5', '6']));
    // x 是年份：不从 0 起（Excel 的规矩），刻度从 2010 开始
    const years = kidsOf('XY 2')
      .filter((n): n is TextNode => n.type === 'text')
      .map((t) => t.text);
    expect(years).toEqual(expect.arrayContaining(['2010', '2020']));
    expect(years).not.toContain('2000');
  });

  it('气泡图：每个点一个圆，面积按气泡大小（1、4、9 的直径是 1：2：3），标签写大小', async () => {
    const { document } = await importPptx(xyPptx());
    const nodes = Object.values(document.nodes) as SceneNode[];
    const group = nodes.find((n) => n.name === 'XY 3')!;
    const kids = nodes.filter((n) => n.parent === group.id);
    const bubbles = kids.filter((n) => n.type === 'ellipse' && n.name === '市场').sort((a, b) => a.size[0] - b.size[0]);
    expect(bubbles).toHaveLength(3);
    expect(bubbles[1]!.size[0] / bubbles[0]!.size[0]).toBeCloseTo(2, 3);
    expect(bubbles[2]!.size[0] / bubbles[0]!.size[0]).toBeCloseTo(3, 3);
    expect(bubbles[2]!.size[0]).toBeGreaterThan(30);
    const texts = kids.filter((n): n is TextNode => n.type === 'text').map((t) => t.text);
    expect(texts).toEqual(expect.arrayContaining(['1', '4', '9']));
  });

  it('雷达图：每个系列一个闭合的多边形（第一个类别在 12 点方向），网格是一圈圈的多边形，类别名在外头；filled 的填满不画线', async () => {
    const { document } = await importPptx(xyPptx());
    const nodes = Object.values(document.nodes) as SceneNode[];
    const kidsOf = (name: string) => {
      const group = nodes.find((n) => n.name === name)!;
      return nodes.filter((n) => n.parent === group.id);
    };
    const kids = kidsOf('XY 4');
    const shapes = kids.filter(
      (n): n is PathNode =>
        n.type === 'path' && n.name === '甲' && n.subpaths[0]!.anchors.length === 4 && n.size[0] > 30,
    );
    expect(shapes).toHaveLength(1);
    const poly = shapes[0]!;
    expect(poly.subpaths[0]!.closed).toBe(true);
    expect(poly.fill).toBeNull();
    expect(poly.stroke).not.toBeNull();
    // 第一个点（速度 4）在正上方：和第三个点（耐力，正下方）横坐标一样
    const [top, , bottom] = poly.subpaths[0]!.anchors;
    expect(top!.x).toBeCloseTo(bottom!.x, 3);
    expect(top!.y).toBeLessThan(bottom!.y);
    // 带点的样式：每个点一个标记
    expect(kids.filter((n) => n.name === '甲' && n !== poly).length).toBeGreaterThanOrEqual(4);
    // 网格：几圈没有名字的多边形
    expect(
      kids.filter((n) => n.type === 'path' && n.name !== '甲' && n.name !== '乙' && n.size[0] > 30).length,
    ).toBeGreaterThanOrEqual(3);
    const texts = kids.filter((n): n is TextNode => n.type === 'text').map((t) => t.text);
    expect(texts).toEqual(expect.arrayContaining(['速度', '力量', '耐力', '技巧', '甲', '乙', '0', '5']));
    const filled = kidsOf('XY 5').find(
      (n): n is PathNode =>
        n.type === 'path' && n.name === '乙' && n.subpaths[0]!.anchors.length === 4 && n.size[0] > 30,
    )!;
    expect(filled.fill).toMatchObject({ type: 'solid', color: { r: 0xed / 255 } });
    expect(filled.stroke).toBeNull();
  });

  it('SmartArt 用存着的绘图：形状照普通形状导入，txXfrm 里的字另起一个文本框', async () => {
    const { document, report } = await importPptx(chartsPptx());
    const nodes = Object.values(document.nodes) as SceneNode[];
    const group = nodes.find((n) => n.name === 'Diagram 1') as GroupNode;
    expect(group.transform[4]).toBeCloseTo(100, 5);
    const kids = nodes.filter((n) => n.parent === group.id);
    expect(kids.filter((n) => n.type === 'rect')).toHaveLength(2);
    const texts = kids.filter((n): n is TextNode => n.type === 'text');
    expect(texts.map((t) => t.text).sort()).toEqual(['执行', '计划']);
    expect(report.issues.diagrams).toBe(0);
  });

  it('数字格式', () => {
    expect(formatValue(1234.5, '#,##0')).toBe('1,235');
    expect(formatValue(0.256, '0.0%')).toBe('25.6%');
    expect(formatValue(3, '"¥"0.00')).toBe('¥3.00');
    expect(formatValue(2.5, 'General')).toBe('2.5');
    expect(formatValue(-4, '0;(0)')).toBe('(4)');
  });

  it('表格样式：首行强调色、白色粗体字，隔行深浅两种，里面的线是白线；格子自己写的填充盖过样式', async () => {
    const STYLE = '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}';
    const line = (side: string, w: number, color: string) =>
      `<a:${side}><a:ln w="${w}"><a:solidFill><a:schemeClr val="${color}"/></a:solidFill></a:ln></a:${side}>`;
    const tableStyles = `${XML}<a:tblStyleLst ${NS} def="${STYLE}"><a:tblStyle styleId="${STYLE}" styleName="Medium Style 2 - Accent 1">
<a:wholeTbl><a:tcTxStyle><a:fontRef idx="minor"/><a:schemeClr val="dk1"/></a:tcTxStyle><a:tcStyle><a:tcBdr>${line('left', 12700, 'lt1')}${line('right', 12700, 'lt1')}${line('top', 12700, 'lt1')}${line('bottom', 12700, 'lt1')}${line('insideH', 12700, 'lt1')}${line('insideV', 12700, 'lt1')}</a:tcBdr><a:fill><a:solidFill><a:schemeClr val="accent1"><a:tint val="20000"/></a:schemeClr></a:solidFill></a:fill></a:tcStyle></a:wholeTbl>
<a:band1H><a:tcStyle><a:tcBdr/><a:fill><a:solidFill><a:schemeClr val="accent1"><a:tint val="40000"/></a:schemeClr></a:solidFill></a:fill></a:tcStyle></a:band1H>
<a:firstRow><a:tcTxStyle b="on"><a:fontRef idx="minor"/><a:schemeClr val="lt1"/></a:tcTxStyle><a:tcStyle><a:tcBdr>${line('bottom', 38100, 'lt1')}</a:tcBdr><a:fill><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></a:fill></a:tcStyle></a:firstRow>
</a:tblStyle></a:tblStyleLst>`;
    const cell = (text: string, pr = '<a:tcPr/>') =>
      `<a:tc><a:txBody><a:bodyPr/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></a:txBody>${pr}</a:tc>`;
    const row = (cells: string) => `<a:tr h="381000">${cells}</a:tr>`;
    const tbl = `<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1" bandRow="1"><a:tableStyleId>${STYLE}</a:tableStyleId></a:tblPr><a:tblGrid><a:gridCol w="952500"/><a:gridCol w="952500"/></a:tblGrid>${row(cell('名称') + cell('数量'))}${row(cell('苹果') + cell('3'))}${row(cell('梨') + cell('5', '<a:tcPr><a:solidFill><a:srgbClr val="FFFF00"/></a:solidFill></a:tcPr>'))}</a:tbl></a:graphicData>`;
    const bytes = onePagePptx(frame(4, 'Table 1', 0, 0, 1905000, 1143000, tbl), [], {
      'ppt/tableStyles.xml': tableStyles,
    });
    const { document } = await importPptx(bytes);
    const nodes = Object.values(document.nodes) as SceneNode[];
    const group = nodes.find((n) => n.name === 'Table 1')!;
    const kids = nodes.filter((n) => n.parent === group.id);
    const rects = kids.filter((n): n is RectNode => n.type === 'rect');
    const at = (x: number, y: number) => rects.find((r) => r.transform[4] === x && r.transform[5] === y)!;
    const accent = { r: 0x44 / 255, g: 0x72 / 255, b: 0xc4 / 255 };
    expect(at(0, 0).fill).toMatchObject({ color: accent });
    expect(at(0, 0).stroke).toBeNull();
    // 第一行数据是 band1H（40% 的浅色），第二行是整个表的（20%）；格子自己写的黄色
    expect((at(0, 40).fill as { color: { r: number } }).color.r).toBeLessThan(
      (at(0, 80).fill as { color: { r: number } }).color.r,
    );
    expect(at(100, 80).fill).toMatchObject({ color: { r: 1, g: 1, b: 0 } });
    const header = kids.find((n): n is TextNode => n.type === 'text' && n.text === '名称')!;
    expect(header.fill).toMatchObject({ color: { r: 1, g: 1, b: 1 } });
    expect(header.style.fontWeight).toBe(700);
    const body = kids.find((n): n is TextNode => n.type === 'text' && n.text === '苹果')!;
    expect(body.fill).toMatchObject({ color: { r: 0, g: 0, b: 0 } });
    expect(body.style.fontWeight).toBe(400);
    // 边框：白色的线，首行下面那条 3 磅
    const borders = kids.filter((n): n is PathNode => n.type === 'path');
    expect(borders.every((b) => b.stroke?.color.r === 1)).toBe(true);
    const thick = borders.filter((b) => b.stroke!.width === 4);
    expect(thick.map((b) => [b.transform[4], b.transform[5]])).toEqual([
      [0, 40],
      [100, 40],
    ]);
  });

  it('动画：主序列的效果换成我们的（单击、同时、之后，延迟、时长、方向），按段落的合成一条，形状和字编成一组再动', async () => {
    const effect = (
      ctn: number,
      cls: string,
      preset: number,
      subtype: number,
      node: string,
      spid: number,
      dur: number,
      delay = 0,
      extra = '',
      target = '',
    ) =>
      `<p:par><p:cTn id="${ctn}" presetID="${preset}" presetClass="${cls}" presetSubtype="${subtype}" fill="hold" nodeType="${node}"><p:stCondLst><p:cond delay="${delay}"/></p:stCondLst><p:childTnLst>` +
      `<p:set><p:cBhvr><p:cTn id="${ctn + 100}" dur="1" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst></p:cTn><p:tgtEl><p:spTgt spid="${spid}">${target}</p:spTgt></p:tgtEl><p:attrNameLst><p:attrName>style.visibility</p:attrName></p:attrNameLst></p:cBhvr><p:to><p:strVal val="visible"/></p:to></p:set>` +
      `<p:animEffect transition="in" filter="fade"><p:cBhvr><p:cTn id="${ctn + 200}" dur="${dur}"/><p:tgtEl><p:spTgt spid="${spid}">${target}</p:spTgt></p:tgtEl></p:cBhvr></p:animEffect>${extra}` +
      `</p:childTnLst></p:cTn></p:par>`;
    const click = (inner: string) =>
      `<p:par><p:cTn id="900" fill="hold"><p:stCondLst><p:cond delay="indefinite"/></p:stCondLst><p:childTnLst><p:par><p:cTn id="901" fill="hold"><p:stCondLst><p:cond delay="0"/></p:stCondLst><p:childTnLst>${inner}</p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par>`;
    const para = (n: number) => `<p:txEl><p:pRg st="${n}" end="${n}"/></p:txEl>`;
    const timing =
      `<p:timing><p:tnLst><p:par><p:cTn id="1" dur="indefinite" restart="never" nodeType="tmRoot"><p:childTnLst>` +
      `<p:seq concurrent="1" nextAc="seek"><p:cTn id="2" dur="indefinite" nodeType="mainSeq"><p:childTnLst>` +
      click(effect(10, 'entr', 10, 0, 'clickEffect', 4, 500)) +
      click(
        effect(11, 'entr', 2, 8, 'clickEffect', 5, 750) +
          effect(12, 'emph', 8, 0, 'withEffect', 5, 2000, 250) +
          effect(13, 'entr', 21, 1, 'afterEffect', 6, 1000),
      ) +
      click(effect(14, 'exit', 22, 4, 'clickEffect', 5, 500)) +
      click(
        effect(
          15,
          'path',
          0,
          0,
          'clickEffect',
          4,
          2000,
          0,
          '<p:animMotion origin="layout" path="M 0 0 L 0.25 0.1 E" pathEditMode="relative"><p:cBhvr><p:cTn id="401" dur="2000"/><p:tgtEl><p:spTgt spid="4"/></p:tgtEl></p:cBhvr></p:animMotion>',
        ),
      ) +
      click(
        effect(16, 'entr', 10, 0, 'clickEffect', 7, 500, 0, '', para(0)) +
          effect(17, 'entr', 10, 0, 'clickEffect', 7, 500, 0, '', para(1)),
      ) +
      `</p:childTnLst></p:cTn></p:seq>` +
      // 触发器（单击某个形状才播）：不导入
      `<p:seq concurrent="1" nextAc="seek"><p:cTn id="50" restart="whenNotActive" fill="hold" evtFilter="cancelBubble" nodeType="interactiveSeq"><p:childTnLst>${click(effect(51, 'entr', 10, 0, 'clickEffect', 6, 500))}</p:childTnLst></p:cTn></p:seq>` +
      `</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>`;
    const box = (id: number, name: string, x: number, body: string, fill = '') =>
      `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm><a:prstGeom prst="rect"/>${fill}</p:spPr><p:txBody><a:bodyPr/>${body}</p:txBody></p:sp>`;
    const p = (t: string) => `<a:p><a:r><a:t>${t}</a:t></a:r></a:p>`;
    const bytes = onePagePptx(
      box(4, 'Card', 0, p('Hello'), '<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>') +
        box(5, 'Plain', 2000000, p('Fly')) +
        box(6, 'Wheel', 4000000, p('Wheel')) +
        box(7, 'List', 6000000, p('One') + p('Two')),
      [],
      {},
      timing,
    );
    const { document, report } = await importPptx(bytes);
    const nodes = Object.values(document.nodes) as SceneNode[];
    const board = nodes.find((n) => n.type === 'artboard') as unknown as {
      deck: { animations: Record<string, unknown>[] };
    };
    const animations = board.deck.animations;
    const byName = (id: unknown) => nodes.find((n) => n.id === id)!;
    expect(animations.map((a) => [a.effect, a.start, a.duration, a.delay, a.direction])).toEqual([
      ['entrance.fade', 'onClick', 500, 0, undefined],
      ['entrance.fly', 'onClick', 750, 0, 'left'],
      ['emphasis.spin', 'withPrevious', 2000, 250, undefined],
      ['entrance.fade', 'afterPrevious', 1000, 0, undefined],
      ['exit.wipe', 'onClick', 500, 0, 'bottom'],
      ['motion.custom', 'onClick', 2000, 0, undefined],
      ['entrance.fade', 'onClick', 500, 0, undefined],
    ]);
    // 有填充又有字的 Card 编成一组，动画对着这一组；只有字的直接对着文本
    const card = byName(animations[0]!.target) as GroupNode;
    expect(card.type).toBe('group');
    expect(nodes.filter((n) => n.parent === card.id).map((n) => n.type)).toEqual(['rect', 'text']);
    expect(animations[5]!.target).toBe(card.id);
    expect(byName(animations[1]!.target)).toMatchObject({ type: 'text', text: 'Fly' });
    // 动作路径：幻灯片宽高的比例换成像素
    expect((animations[5]!.path as { anchors: { x: number; y: number }[] }).anchors.map((a) => [a.x, a.y])).toEqual([
      [0, 0],
      [320, 72],
    ]);
    // 按段落、每段单击一次
    expect(animations[6]).toMatchObject({ textUnit: 'paragraph', paragraphClick: true });
    expect(byName(animations[6]!.target)).toMatchObject({ text: 'One\nTwo' });
    // 轮子换成了淡入，触发器没导入
    expect(report.issues.animations).toBe(2);
  });

  it('艺术字：整段字一样的渐变用在整个文本上、字的投影放到文本上；变形、轮廓记一笔', async () => {
    const rPr = `<a:rPr sz="4800" b="1"><a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill><a:effectLst><a:outerShdw blurRad="38100" dist="38100" dir="2700000"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw></a:effectLst></a:rPr>`;
    const art = `<p:sp><p:nvSpPr><p:cNvPr id="4" name="WordArt"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="4762500" cy="952500"/></a:xfrm></p:spPr><p:txBody><a:bodyPr wrap="none"><a:prstTxWarp prst="textArchUp"/></a:bodyPr><a:p><a:r>${rPr}<a:t>彩虹</a:t></a:r><a:r>${rPr}<a:t> Text</a:t></a:r></a:p></p:txBody></p:sp>`;
    const outline = `<p:sp><p:nvSpPr><p:cNvPr id="5" name="Hollow"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="0" y="952500"/><a:ext cx="4762500" cy="952500"/></a:xfrm></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr><a:ln w="12700"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:ln><a:noFill/></a:rPr><a:t>Hollow</a:t></a:r></a:p></p:txBody></p:sp>`;
    const { document, report } = await importPptx(onePagePptx(art + outline, [], {}));
    const nodes = Object.values(document.nodes) as SceneNode[];
    const text = nodes.find((n): n is TextNode => n.type === 'text' && n.text === '彩虹 Text')!;
    expect(text.fillGradient).toMatchObject({
      type: 'gradient',
      kind: 'linear',
      start: { x: 0, y: 0.5 },
      end: { x: 1, y: 0.5 },
    });
    expect(text.fill).toMatchObject({ color: { r: 1, g: 0, b: 0 } });
    expect(text.effects).toEqual([
      expect.objectContaining({ type: 'dropShadow', color: { r: 0, g: 0, b: 0, a: 0.4 } }),
    ]);
    // 只有轮廓的字：用轮廓的颜色
    const hollow = nodes.find((n): n is TextNode => n.type === 'text' && n.text === 'Hollow')!;
    expect(hollow.fill).toMatchObject({ color: { r: 0, g: 1, b: 0 } });
    expect(report.issues.effects).toBe(2);
  });

  it('EMF 图片：矩形、折线、字、位图换成编组里能改的对象，按 frame 缩放到图片框里', async () => {
    const records: Uint8Array[] = [];
    const record = (type: number, body: number[] | ((v: DataView) => void), size?: number) => {
      const length = size ?? 8 + (Array.isArray(body) ? body.length * 4 : 0);
      const bytes = new Uint8Array(length);
      const v = new DataView(bytes.buffer);
      v.setUint32(0, type, true);
      v.setUint32(4, length, true);
      if (Array.isArray(body)) body.forEach((n, i) => v.setInt32(8 + i * 4, n, true));
      else body(v);
      records.push(bytes);
    };
    const colorRef = (r: number, g: number, b: number) => r | (g << 8) | (b << 16);
    record(17, [8]); // 各向异性
    record(9, [100, 50]);
    record(11, [100, 50]);
    record(39, [1, 0, colorRef(255, 0, 0), 0]);
    record(37, [1]);
    record(38, [2, 0, 2, 0, colorRef(0, 0, 255)]);
    record(37, [2]);
    record(43, [10, 10, 40, 30]);
    record(
      87,
      (v) => {
        [50, 10, 70, 30].forEach((n, i) => v.setInt32(8 + i * 4, n, true));
        v.setUint32(24, 3, true);
        [50, 10, 60, 30, 70, 10].forEach((n, i) => v.setInt16(28 + i * 2, n, true));
      },
      40,
    );
    record(
      82,
      (v) => {
        v.setUint32(8, 3, true);
        v.setInt32(12, -10, true);
        v.setInt32(28, 700, true);
        [...'Arial'].forEach((c, i) => v.setUint16(40 + i * 2, c.charCodeAt(0), true));
      },
      104,
    );
    record(37, [3]);
    record(24, [colorRef(0, 255, 0)]);
    record(22, [24]);
    record(
      84,
      (v) => {
        v.setUint32(24, 1, true);
        v.setInt32(36, 10, true);
        v.setInt32(40, 45, true);
        v.setUint32(44, 2, true);
        v.setUint32(48, 76, true);
        v.setUint16(76, 'H'.charCodeAt(0), true);
        v.setUint16(78, 'i'.charCodeAt(0), true);
      },
      80,
    );
    record(
      81,
      (v) => {
        v.setInt32(24, 80, true);
        v.setInt32(28, 35, true);
        v.setInt32(40, 2, true);
        v.setInt32(44, 2, true);
        v.setUint32(48, 80, true);
        v.setUint32(52, 40, true);
        v.setUint32(56, 120, true);
        v.setUint32(60, 16, true);
        v.setUint32(68, 0x00cc0020, true);
        v.setInt32(72, 10, true);
        v.setInt32(76, 10, true);
        // BITMAPINFOHEADER：2 × 2，24 位，从下往上
        v.setUint32(80, 40, true);
        v.setInt32(84, 2, true);
        v.setInt32(88, 2, true);
        v.setUint16(92, 1, true);
        v.setUint16(94, 24, true);
        const px = [0, 0, 255, 255, 255, 255, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0];
        px.forEach((b, i) => v.setUint8(120 + i, b));
      },
      136,
    );
    record(14, [0, 16, 20]);
    const body = records.reduce((n, r) => n + r.length, 0);
    const header = new Uint8Array(88);
    const h = new DataView(header.buffer);
    h.setUint32(0, 1, true);
    h.setUint32(4, 88, true);
    [0, 0, 99, 49, 0, 0, 1000, 500].forEach((n, i) => h.setInt32(8 + i * 4, n, true));
    h.setUint32(40, 0x464d4520, true);
    h.setUint32(44, 0x10000, true);
    h.setUint32(48, 88 + body, true);
    h.setUint32(52, records.length + 1, true);
    h.setUint16(56, 4, true);
    [1000, 1000, 100, 100].forEach((n, i) => h.setInt32(72 + i * 4, n, true));
    const emf = new Uint8Array(88 + body);
    emf.set(header, 0);
    let at = 88;
    for (const r of records) {
      emf.set(r, at);
      at += r.length;
    }
    const pic = `<p:pic><p:nvPicPr><p:cNvPr id="4" name="Vector"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId5"/><a:stretch/></p:blipFill><p:spPr><a:xfrm><a:off x="952500" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm></p:spPr></p:pic>`;
    const bytes = onePagePptx(pic, [['rId5', 'image', '../media/image1.emf']], {});
    // 二进制的部件另外放进去
    const { unzipSync, zipSync } = await import('fflate');
    const files = unzipSync(bytes);
    files['ppt/media/image1.emf'] = emf;
    const { document, assets, report } = await importPptx(zipSync(files));
    const nodes = Object.values(document.nodes) as SceneNode[];
    const group = nodes.find((n) => n.name === 'Vector') as GroupNode;
    expect(group.type).toBe('group');
    expect(group.transform[4]).toBeCloseTo(100, 5);
    const kids = nodes.filter((n) => n.parent === group.id);
    const paths = kids.filter((n): n is PathNode => n.type === 'path');
    // 矩形：红色填充、蓝色 2 个单位的线（放大两倍是 4）
    const rect = paths.find((p) => p.fill)!;
    expect(rect.fill).toMatchObject({ color: { r: 1, g: 0, b: 0 } });
    expect(rect.stroke).toMatchObject({ color: { r: 0, g: 0, b: 1 }, width: 4 });
    expect([rect.transform[4], rect.transform[5], rect.size[0], rect.size[1]]).toEqual([20, 20, 60, 40]);
    const polyline = paths.find((p) => !p.fill)!;
    expect(polyline.subpaths[0]!.closed).toBe(false);
    expect(polyline.subpaths[0]!.anchors).toHaveLength(3);
    const text = kids.find((n): n is TextNode => n.type === 'text')!;
    expect(text).toMatchObject({
      text: 'Hi',
      fill: { color: { r: 0, g: 1, b: 0 } },
      style: { fontSize: 20, fontWeight: 700 },
    });
    const image = kids.find((n): n is RectNode => n.type === 'rect')!;
    expect([image.transform[4], image.transform[5], image.size[0], image.size[1]]).toEqual([160, 70, 20, 20]);
    expect(assets.some((a) => a.meta.mime === 'image/png' && a.meta.width === 2)).toBe(true);
    expect(report.issues.images).toBe(0);
  });
});
