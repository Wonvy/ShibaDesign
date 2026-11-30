import { PATH_CLOSE, PATH_CUBIC, PATH_LINE, PATH_MOVE } from '@shiba/core';
import { child, children, path, type XmlElement } from '../xml';

/**
 * PPTX 里的图表（#197）：把图表的 XML（c:chartSpace）排成一组形状和文字，导入成能改的对象（不是一张图）。
 *
 * 图表的数据缓存在 XML 里（c:numCache、c:strCache，PowerPoint 存文件时写好的），不用读嵌着的 Excel。
 * 能画的：柱形图和条形图（簇状、堆积、百分比堆积）、折线图（数据点标记、平滑线）、面积图、饼图和圆环图，
 * 一张图里几种叠在一起（柱形加折线）也行，次坐标轴单独算刻度。标题、图例、坐标轴的刻度和标签、网格线、数据标签都画。
 * 散点图、气泡图、雷达图、股价图、曲面图、新式图表（瀑布图这些）画不了，返回 unsupported。
 *
 * 版面按 PowerPoint 自动排的样子近似：标题在上、图例按位置放、剩下的是绘图区，坐标轴的标签从绘图区里让出来；
 * 写了手动布局（c:manualLayout）的按它。没有字体的度量，文字宽度按字号估。
 * 这里只算位置，颜色、填充、线留着 XML（c:spPr），由读 PPTX 的那边按主题换成真的颜色；没写时给一个默认的颜色元素
 */

export interface ChartBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type ChartGeometry =
  { kind: 'rect'; radius: number } | { kind: 'ellipse' } | { kind: 'path'; data: number[]; open: boolean };

export interface ChartShape {
  kind: 'shape';
  geometry: ChartGeometry;
  /** 形状的位置和大小（图表的坐标，左上角是 0, 0）；路径的坐标相对 box 的左上角 */
  box: ChartBox;
  /** 填充和线（c:spPr）；没写时 null */
  spPr: XmlElement | null;
  /** spPr 没写填充时的颜色元素（a:schemeClr 这类）；null 是不填 */
  autoFill: XmlElement | null;
  /** spPr 没写线的颜色时的颜色元素；null 是不画线 */
  autoLine: XmlElement | null;
  /** spPr 没写线的粗细时的粗细（EMU） */
  lineWidth?: number;
  /** 名字（系列名、类别名这些文件里的字）；省略是没有 */
  name?: string;
}

export interface ChartLabel {
  kind: 'text';
  text: string;
  box: ChartBox;
  align: 'l' | 'ctr' | 'r';
  anchor: 't' | 'ctr' | 'b';
  /** 文字的格式（c:txPr：a:bodyPr、a:lstStyle、a:p 里的 a:defRPr） */
  txPr: XmlElement | null;
  /** 标题自己写的字（c:rich），有它时按它的段落和字的格式 */
  rich?: XmlElement;
  /** txPr 没写字号时的字号（百分之一磅） */
  size: number;
  bold: boolean;
  /** 折行（类别标签放在固定宽度里） */
  wrap?: boolean;
}

export type ChartMark = ChartShape | ChartLabel;

export interface ChartLayout {
  marks: ChartMark[];
  /** 有画不了的图表类型 */
  unsupported: boolean;
}

const PX_PER_PT = 4 / 3;
const PAD = 8;

const BAR_TYPES = new Set(['c:barChart', 'c:bar3DChart']);
const LINE_TYPES = new Set(['c:lineChart', 'c:line3DChart']);
const AREA_TYPES = new Set(['c:areaChart', 'c:area3DChart']);
const PIE_TYPES = new Set(['c:pieChart', 'c:pie3DChart', 'c:doughnutChart', 'c:ofPieChart']);
const UNSUPPORTED_TYPES = new Set([
  'c:scatterChart',
  'c:bubbleChart',
  'c:radarChart',
  'c:stockChart',
  'c:surfaceChart',
  'c:surface3DChart',
]);

function el(name: string, attrs: Record<string, string> = {}, kids: XmlElement[] = []): XmlElement {
  return { name, attrs, children: kids, text: '', content: kids };
}

/** 第几个系列（或点）的默认颜色：主题的强调色 1–6 轮着用，第二轮起调暗、第三轮调亮 */
export function autoColor(index: number): XmlElement {
  const i = Math.max(0, index);
  const round = Math.floor(i / 6);
  const mods =
    round === 0
      ? []
      : round % 2 === 1
        ? [el('a:lumMod', { val: '60000' })]
        : [el('a:lumMod', { val: '80000' }), el('a:lumOff', { val: '20000' })];
  return el('a:schemeClr', { val: `accent${(i % 6) + 1}` }, mods);
}

const GRID_GRAY = el('a:srgbClr', { val: 'D9D9D9' });
const AXIS_GRAY = el('a:srgbClr', { val: 'BFBFBF' });

const val = (e: XmlElement | null | undefined, fallback = ''): string => e?.attrs.val ?? fallback;
const num = (e: XmlElement | null | undefined, fallback: number): number => {
  const raw = e?.attrs.val;
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};
const on = (e: XmlElement | null | undefined, fallback = false): boolean =>
  e ? e.attrs.val === undefined || e.attrs.val === '1' || e.attrs.val === 'true' : fallback;

// ───────────── 读数据 ─────────────

interface Cache {
  values: string[];
  formatCode: string;
}

/** 数据的缓存（strRef / numRef / strLit / numLit / multiLvlStrRef 的最里一层），按 idx 排好 */
function cacheOf(source: XmlElement | null | undefined): Cache {
  const holder =
    path(source, 'c:strRef', 'c:strCache') ??
    path(source, 'c:numRef', 'c:numCache') ??
    child(source, 'c:strLit') ??
    child(source, 'c:numLit') ??
    child(path(source, 'c:multiLvlStrRef', 'c:multiLvlStrCache'), 'c:lvl');
  const count = Math.min(10_000, Math.max(0, num(child(holder, 'c:ptCount'), 0)));
  const values: string[] = new Array<string>(count).fill('');
  for (const pt of children(holder, 'c:pt')) {
    const idx = Number(pt.attrs.idx);
    if (!Number.isInteger(idx) || idx < 0 || idx >= 10_000) continue;
    while (values.length <= idx) values.push('');
    values[idx] = child(pt, 'c:v')?.text ?? '';
  }
  return { values, formatCode: child(holder, 'c:formatCode')?.text ?? 'General' };
}

interface Series {
  idx: number;
  order: number;
  name: string;
  values: (number | null)[];
  categories: string[];
  formatCode: string;
  spPr: XmlElement | null;
  /** 单独设了样子的点（c:dPt） */
  points: Map<number, XmlElement | null>;
  marker: XmlElement | null;
  smooth: boolean;
  dLbls: XmlElement | null;
}

function readSeries(ser: XmlElement): Series {
  const tx = child(ser, 'c:tx');
  const name = child(tx, 'c:v')?.text ?? cacheOf(tx).values[0] ?? '';
  const valCache = cacheOf(child(ser, 'c:val'));
  const catCache = cacheOf(child(ser, 'c:cat'));
  const points = new Map<number, XmlElement | null>();
  for (const dPt of children(ser, 'c:dPt')) points.set(num(child(dPt, 'c:idx'), -1), child(dPt, 'c:spPr'));
  return {
    idx: num(child(ser, 'c:idx'), 0),
    order: num(child(ser, 'c:order'), 0),
    name,
    values: valCache.values.map((v) => (v.trim() === '' || !Number.isFinite(Number(v)) ? null : Number(v))),
    categories: catCache.values,
    formatCode: valCache.formatCode,
    spPr: child(ser, 'c:spPr'),
    points,
    marker: child(ser, 'c:marker'),
    smooth: on(child(ser, 'c:smooth')),
    dLbls: child(ser, 'c:dLbls'),
  };
}

// ───────────── 数字格式、文字宽度 ─────────────

/** 按 Excel 的数字格式写数：常用的几种（General、0、0.0、#,##0、0%、带货币符号、引号里的字） */
export function formatValue(value: number, code: string): string {
  const section = (code || 'General').split(';')[value < 0 && code.includes(';') ? 1 : 0] ?? 'General';
  const abs = value < 0 && code.includes(';') ? Math.abs(value) : value;
  if (/^general$/i.test(section.trim())) return generalNumber(abs);
  // 引号里的字、反斜杠转义的字原样留着，[…] 是颜色、区域，去掉
  const cleaned = section.replace(/\[[^\]]*\]/g, '');
  const match = /[#0?][#0?,]*(\.[#0?]+)?/.exec(cleaned);
  if (!match) return generalNumber(abs);
  const percent = cleaned.includes('%');
  const decimals = match[1] ? match[1].length - 1 : 0;
  const grouped = match[0].includes(',') && /[#0?],[#0?]/.test(match[0]);
  const n = percent ? abs * 100 : abs;
  let body = Math.abs(n).toFixed(decimals);
  if (grouped) {
    const [int, frac] = body.split('.');
    body = int!.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (frac ? `.${frac}` : '');
  }
  if (n < 0 && !(value < 0 && code.includes(';'))) body = `-${body}`;
  const literal = (s: string): string =>
    s
      .replace(/"([^"]*)"/g, '$1')
      .replace(/\\(.)/g, '$1')
      .replace(/[_*]./g, '');
  const before = literal(cleaned.slice(0, match.index));
  const after = literal(cleaned.slice(match.index + match[0].length));
  return `${before}${body}${after}`.trim();
}

function generalNumber(n: number): string {
  if (Number.isInteger(n)) return String(n);
  const text = String(Number(n.toPrecision(10)));
  return text.length > 11 ? n.toPrecision(6).replace(/\.?0+(e|$)/, '$1') : text;
}

/** 一段字大约多宽（像素）：中文一个字宽，西文按字号的 0.55 倍 */
export function textWidth(text: string, sizePx: number): number {
  let width = 0;
  for (const ch of text)
    width += /[ᄀ-￿]/.test(ch) ? 1 : /[MW@%]/.test(ch) ? 0.85 : /[il.,:;|!' ]/.test(ch) ? 0.3 : 0.56;
  return width * sizePx;
}

interface TextFormat {
  txPr: XmlElement | null;
  size: number;
  bold: boolean;
}

/** 字号（百分之一磅）和粗细：txPr 里写的，没写时用 fallback */
function format(txPr: XmlElement | null, fallback: TextFormat | number): TextFormat {
  const base = typeof fallback === 'number' ? { txPr: null, size: fallback, bold: false } : fallback;
  const defRPr = path(txPr, 'a:p', 'a:pPr', 'a:defRPr');
  const sz = defRPr?.attrs.sz !== undefined ? Number(defRPr.attrs.sz) : NaN;
  return {
    txPr: txPr ?? base.txPr,
    size: Number.isFinite(sz) && sz > 0 ? sz : base.size,
    bold: defRPr?.attrs.b !== undefined ? defRPr.attrs.b === '1' : base.bold,
  };
}

const sizePx = (f: TextFormat): number => (f.size / 100) * PX_PER_PT;

function label(
  text: string,
  box: ChartBox,
  f: TextFormat,
  align: ChartLabel['align'],
  anchor: ChartLabel['anchor'],
  wrap = false,
): ChartLabel {
  return {
    kind: 'text',
    text,
    box,
    align,
    anchor,
    txPr: f.txPr,
    size: f.size,
    bold: f.bold,
    ...(wrap ? { wrap } : {}),
  };
}

// ───────────── 刻度 ─────────────

interface Scale {
  min: number;
  max: number;
  step: number;
  formatCode: string;
}

function niceStep(range: number, target: number): number {
  const rough = range / target;
  if (!(rough > 0) || !Number.isFinite(rough)) return 1;
  const power = 10 ** Math.floor(Math.log10(rough));
  const f = rough / power;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * power;
}

/** 值坐标轴的范围和刻度：数据的范围往外取整，写了最大最小值、主要单位的照写的 */
function valueScale(lo: number, hi: number, axis: XmlElement | null, formatCode: string): Scale {
  const scaling = child(axis, 'c:scaling');
  const fixedMin = child(scaling, 'c:min') ? num(child(scaling, 'c:min'), 0) : null;
  const fixedMax = child(scaling, 'c:max') ? num(child(scaling, 'c:max'), 1) : null;
  let min = fixedMin ?? Math.min(0, lo);
  let max = fixedMax ?? Math.max(0, hi);
  if (max <= min) max = min + 1;
  const unit = num(child(axis, 'c:majorUnit'), 0);
  const step = unit > 0 ? unit : niceStep(max - min, 5);
  if (fixedMin === null) min = Math.floor(min / step + 1e-9) * step;
  if (fixedMax === null) {
    max = Math.ceil(max / step - 1e-9) * step;
    // Excel 的习惯：最大的数离顶太近时多留一格
    if (hi > 0 && max - hi < step * 0.05 && hi !== 0) max += step;
  }
  const numFmt = child(axis, 'c:numFmt');
  const code = numFmt && numFmt.attrs.sourceLinked !== '1' ? (numFmt.attrs.formatCode ?? formatCode) : formatCode;
  return { min, max, step, formatCode: code };
}

function ticks(scale: Scale): number[] {
  const out: number[] = [];
  const count = Math.min(200, Math.round((scale.max - scale.min) / scale.step));
  for (let i = 0; i <= count; i++) out.push(Number((scale.min + i * scale.step).toPrecision(12)));
  return out;
}

// ───────────── 画路径 ─────────────

/** 圆弧（顺时针，角度从 12 点方向量，弧度），每不到 90 度一段三次曲线；先连到起点 */
function arc(data: number[], cx: number, cy: number, r: number, a0: number, a1: number, move: boolean): void {
  const at = (a: number): [number, number] => [cx + r * Math.sin(a), cy - r * Math.cos(a)];
  data.push(move ? PATH_MOVE : PATH_LINE, ...at(a0));
  const segments = Math.max(1, Math.ceil(Math.abs(a1 - a0) / (Math.PI / 2) - 1e-9));
  const delta = (a1 - a0) / segments;
  const k = (4 / 3) * Math.tan(delta / 4) * r;
  for (let i = 0; i < segments; i++) {
    const s = a0 + i * delta;
    const e = s + delta;
    const [sx, sy] = at(s);
    const [ex, ey] = at(e);
    // 切线方向：(cos a, sin a)（角度从 12 点顺时针量，y 向下）
    data.push(
      PATH_CUBIC,
      sx + k * Math.cos(s),
      sy + k * Math.sin(s),
      ex - k * Math.cos(e),
      ey - k * Math.sin(e),
      ex,
      ey,
    );
  }
}

/** 折线：直的，或者平滑的（Catmull-Rom 换成三次曲线） */
function polyline(data: number[], pts: [number, number][], smooth: boolean, move = true): void {
  pts.forEach(([x, y], i) => {
    if (i === 0) {
      data.push(move ? PATH_MOVE : PATH_LINE, x, y);
      return;
    }
    if (!smooth) {
      data.push(PATH_LINE, x, y);
      return;
    }
    const p0 = pts[i - 2] ?? pts[i - 1]!;
    const p1 = pts[i - 1]!;
    const p3 = pts[i + 1] ?? [x, y];
    data.push(
      PATH_CUBIC,
      p1[0] + (x - p0[0]) / 6,
      p1[1] + (y - p0[1]) / 6,
      x - (p3[0] - p1[0]) / 6,
      y - (p3[1] - p1[1]) / 6,
      x,
      y,
    );
  });
}

/** 路径数据整体挪到以 box 左上角为原点（EMF 的路径也用） */
export function localPath(data: number[], open: boolean): { geometry: ChartGeometry; box: ChartBox } {
  const argsOf = (cmd: number): number =>
    cmd === PATH_MOVE || cmd === PATH_LINE ? 2 : cmd === PATH_CUBIC ? 6 : cmd === PATH_CLOSE ? 0 : 4;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < data.length;) {
    const n = argsOf(data[i]!);
    for (let j = 0; j < n; j += 2) {
      minX = Math.min(minX, data[i + 1 + j]!);
      minY = Math.min(minY, data[i + 2 + j]!);
      maxX = Math.max(maxX, data[i + 1 + j]!);
      maxY = Math.max(maxY, data[i + 2 + j]!);
    }
    i += 1 + n;
  }
  const out = data.slice();
  for (let i = 0; i < out.length;) {
    const n = argsOf(out[i]!);
    for (let j = 0; j < n; j += 2) {
      out[i + 1 + j] = out[i + 1 + j]! - minX;
      out[i + 2 + j] = out[i + 2 + j]! - minY;
    }
    i += 1 + n;
  }
  return {
    geometry: { kind: 'path', data: out, open },
    box: { x: minX, y: minY, w: Math.max(0, maxX - minX), h: Math.max(0, maxY - minY) },
  };
}

function pathShape(
  data: number[],
  open: boolean,
  spPr: XmlElement | null,
  autoFill: XmlElement | null,
  autoLine: XmlElement | null,
  extra: Partial<ChartShape> = {},
): ChartShape | null {
  if (data.length === 0) return null;
  const { geometry, box } = localPath(data, open);
  return { kind: 'shape', geometry, box, spPr, autoFill, autoLine, ...extra };
}

function rectShape(
  box: ChartBox,
  spPr: XmlElement | null,
  autoFill: XmlElement | null,
  autoLine: XmlElement | null,
  extra: Partial<ChartShape> = {},
): ChartShape {
  return { kind: 'shape', geometry: { kind: 'rect', radius: 0 }, box, spPr, autoFill, autoLine, ...extra };
}

function line(x1: number, y1: number, x2: number, y2: number, spPr: XmlElement | null, color: XmlElement): ChartShape {
  return pathShape([PATH_MOVE, x1, y1, PATH_LINE, x2, y2], true, spPr, null, color, { lineWidth: 9525 })!;
}

/** 线是不是关掉了（spPr 里 a:ln 写了 noFill） */
const lineOff = (spPr: XmlElement | null): boolean => !!child(child(spPr, 'a:ln'), 'a:noFill');

/** 数据点标记的形状（符号、大小按磅），中心在 (x, y) */
function marker(
  symbol: string,
  sizePt: number,
  x: number,
  y: number,
  spPr: XmlElement | null,
  color: XmlElement,
  name: string,
): ChartShape | null {
  const s = Math.max(2, Math.min(72, sizePt)) * PX_PER_PT;
  const half = s / 2;
  const box = { x: x - half, y: y - half, w: s, h: s };
  const base = { spPr, autoFill: color, autoLine: color, lineWidth: 9525, name } as const;
  switch (symbol) {
    case 'none':
      return null;
    case 'square':
      return { kind: 'shape', geometry: { kind: 'rect', radius: 0 }, box, ...base };
    case 'diamond':
      return pathShape(
        [PATH_MOVE, x, y - half, PATH_LINE, x + half, y, PATH_LINE, x, y + half, PATH_LINE, x - half, y, PATH_CLOSE],
        false,
        spPr,
        color,
        color,
        { lineWidth: 9525, name },
      );
    case 'triangle':
      return pathShape(
        [PATH_MOVE, x, y - half, PATH_LINE, x + half, y + half, PATH_LINE, x - half, y + half, PATH_CLOSE],
        false,
        spPr,
        color,
        color,
        { lineWidth: 9525, name },
      );
    case 'x':
    case 'plus':
    case 'star':
    case 'dash':
    case 'dot':
    case 'circle':
    default:
      return { kind: 'shape', geometry: { kind: 'ellipse' }, box, ...base };
  }
}

const AUTO_MARKERS = ['diamond', 'square', 'triangle', 'x', 'star', 'circle', 'plus', 'dot', 'dash'];

// ───────────── 排版 ─────────────

interface Region {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 手动布局（c:layout/c:manualLayout，x、y、w、h 是图表宽高的比例）；没写时 null */
function manual(layoutParent: XmlElement | null, W: number, H: number): (Region & { inner: boolean }) | null {
  const m = path(layoutParent, 'c:layout', 'c:manualLayout');
  if (!m) return null;
  const x = num(child(m, 'c:x'), NaN);
  const y = num(child(m, 'c:y'), NaN);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  // 只认"相对边"的写法（xMode、yMode 是 edge）；factor 是相对默认位置挪多少，没法知道默认位置，不认
  if (val(child(m, 'c:xMode'), 'factor') !== 'edge' || val(child(m, 'c:yMode'), 'factor') !== 'edge') return null;
  const w = num(child(m, 'c:w'), NaN);
  const h = num(child(m, 'c:h'), NaN);
  return {
    x: x * W,
    y: y * H,
    w: Number.isFinite(w) ? w * W : NaN,
    h: Number.isFinite(h) ? h * H : NaN,
    inner: val(child(m, 'c:layoutTarget'), 'outer') === 'inner',
  };
}

interface Plot {
  type: string;
  el: XmlElement;
  series: Series[];
  /** 柱形还是条形（条形是横着的） */
  horizontal: boolean;
  grouping: string;
  catAx: XmlElement | null;
  valAx: XmlElement | null;
}

/** 排一张图表。W、H 是图表框的宽高（像素） */
export function layoutChart(space: XmlElement, W: number, H: number): ChartLayout {
  const chart = child(space, 'c:chart');
  const plotArea = child(chart, 'c:plotArea');
  const marks: ChartMark[] = [];
  let unsupported = false;
  if (!chart || !plotArea || !(W > 0) || !(H > 0)) return { marks, unsupported: true };

  const baseText = format(child(space, 'c:txPr'), 1000);
  const axes = new Map<string, XmlElement>();
  for (const c of plotArea.children) {
    if (c.name === 'c:catAx' || c.name === 'c:valAx' || c.name === 'c:dateAx' || c.name === 'c:serAx') {
      axes.set(val(child(c, 'c:axId')), c);
    }
  }
  const plots: Plot[] = [];
  for (const c of plotArea.children) {
    if (UNSUPPORTED_TYPES.has(c.name) || c.name === 'mc:AlternateContent') {
      unsupported = true;
      continue;
    }
    if (!BAR_TYPES.has(c.name) && !LINE_TYPES.has(c.name) && !AREA_TYPES.has(c.name) && !PIE_TYPES.has(c.name))
      continue;
    const ids = children(c, 'c:axId').map((a) => val(a));
    const linked = ids.map((id) => axes.get(id)).filter((a): a is XmlElement => !!a);
    plots.push({
      type: c.name,
      el: c,
      series: children(c, 'c:ser')
        .map(readSeries)
        .sort((a, b) => a.order - b.order),
      horizontal: BAR_TYPES.has(c.name) && val(child(c, 'c:barDir'), 'col') === 'bar',
      grouping: val(child(c, 'c:grouping'), BAR_TYPES.has(c.name) ? 'clustered' : 'standard'),
      catAx: linked.find((a) => a.name === 'c:catAx' || a.name === 'c:dateAx') ?? null,
      valAx: linked.find((a) => a.name === 'c:valAx') ?? null,
    });
  }
  const allSeries = plots.flatMap((p) => p.series);

  // 图表区、绘图区的底
  const spaceSpPr = child(space, 'c:spPr');
  if (spaceSpPr) marks.push(rectShape({ x: 0, y: 0, w: W, h: H }, spaceSpPr, null, null));

  // 标题
  let top = PAD;
  const titleEl = child(chart, 'c:title');
  const autoDeleted = on(child(chart, 'c:autoTitleDeleted'));
  const rich = path(titleEl, 'c:tx', 'c:rich');
  let titleText: string | null = null;
  if (titleEl) {
    titleText = rich
      ? children(rich, 'a:p')
          .map((p) =>
            children(p, 'a:r')
              .map((r) => child(r, 'a:t')?.text ?? '')
              .join(''),
          )
          .join('\n')
      : (cacheOf(child(titleEl, 'c:tx')).values[0] ?? (allSeries.length === 1 ? allSeries[0]!.name : ''));
  } else if (!autoDeleted && allSeries.length === 1 && plots.every((p) => PIE_TYPES.has(p.type))) {
    titleText = allSeries[0]!.name;
  }
  if (titleText && titleText.trim()) {
    const f = format(child(titleEl, 'c:txPr') ?? (rich ? el('c:txPr', {}, children(rich, 'a:p').slice(0, 1)) : null), {
      txPr: baseText.txPr,
      size: Math.round(baseText.size * 1.4),
      bold: false,
    });
    const lines = titleText.split('\n');
    const h = lines.length * sizePx(f) * 1.25;
    const m = manual(titleEl, W, H);
    const width = Math.max(...lines.map((l) => textWidth(l, sizePx(f)))) + 4;
    const box = m ? { x: m.x, y: m.y, w: width, h } : { x: (W - width) / 2, y: top, w: width, h };
    const mark = label(titleText, box, f, 'ctr', 't');
    marks.push(rich ? { ...mark, rich } : mark);
    if (!m && !on(child(titleEl, 'c:overlay'))) top += h + PAD / 2;
  }

  // 图例：条目、位置
  const legendEl = child(chart, 'c:legend');
  const pieOnly = plots.length > 0 && plots.every((p) => PIE_TYPES.has(p.type));
  const deleted = new Set(
    children(legendEl, 'c:legendEntry')
      .filter((e) => on(child(e, 'c:delete')))
      .map((e) => num(child(e, 'c:idx'), -1)),
  );
  interface Entry {
    text: string;
    spPr: XmlElement | null;
    color: XmlElement;
    line: boolean;
  }
  const entries: Entry[] = [];
  if (legendEl) {
    if (pieOnly) {
      const s = plots[0]!.series[0];
      if (s) {
        const count = Math.max(s.values.length, s.categories.length);
        for (let i = 0; i < count; i++) {
          entries.push({
            text: s.categories[i] || String(i + 1),
            spPr: s.points.get(i) ?? s.spPr,
            color: autoColor(i),
            line: false,
          });
        }
      }
    } else {
      for (const p of plots) {
        for (const s of p.series) {
          entries.push({ text: s.name, spPr: s.spPr, color: autoColor(s.idx), line: LINE_TYPES.has(p.type) });
        }
      }
    }
  }
  const visibleEntries = entries.filter((_, i) => !deleted.has(i));
  const legendFormat = format(child(legendEl, 'c:txPr'), baseText);
  const legendPx = sizePx(legendFormat);
  const swatch = legendPx * 0.65;
  const entryWidth = (e: Entry): number => (e.line ? legendPx * 1.6 : swatch) + 4 + textWidth(e.text, legendPx);
  let left = PAD;
  let right = W - PAD;
  let bottom = H - PAD;
  if (visibleEntries.length > 0) {
    const pos = val(child(legendEl, 'c:legendPos'), 'r');
    const vertical = pos === 'r' || pos === 'l' || pos === 'tr';
    const rowH = legendPx * 1.35;
    const widths = visibleEntries.map(entryWidth);
    const legendW = vertical ? Math.max(...widths) : widths.reduce((s, w) => s + w + legendPx, -legendPx);
    const legendH = vertical ? rowH * visibleEntries.length : rowH;
    const m = manual(legendEl, W, H);
    let lx: number;
    let ly: number;
    if (m) {
      lx = m.x;
      ly = m.y;
    } else if (pos === 'r' || pos === 'tr') {
      lx = right - legendW;
      ly = pos === 'tr' ? top : top + (bottom - top - legendH) / 2;
    } else if (pos === 'l') {
      lx = left;
      ly = top + (bottom - top - legendH) / 2;
    } else if (pos === 't') {
      lx = (W - legendW) / 2;
      ly = top;
    } else {
      lx = (W - legendW) / 2;
      ly = bottom - legendH;
    }
    if (!m && !on(child(legendEl, 'c:overlay'))) {
      if (pos === 'r' || pos === 'tr') right = lx - PAD;
      else if (pos === 'l') left = lx + legendW + PAD;
      else if (pos === 't') top = ly + legendH + PAD / 2;
      else bottom = ly - PAD / 2;
    }
    let cx = lx;
    let cy = ly;
    visibleEntries.forEach((e, i) => {
      const mid = cy + rowH / 2;
      if (e.line) {
        const sample = line(cx, mid, cx + legendPx * 1.6, mid, e.spPr, e.color);
        marks.push({ ...sample, lineWidth: 28575, name: e.text });
      } else {
        marks.push(
          rectShape({ x: cx, y: mid - swatch / 2, w: swatch, h: swatch }, e.spPr, e.color, null, { name: e.text }),
        );
      }
      const tx = cx + (e.line ? legendPx * 1.6 : swatch) + 4;
      marks.push(
        label(e.text, { x: tx, y: cy, w: textWidth(e.text, legendPx) + 2, h: rowH }, legendFormat, 'l', 'ctr'),
      );
      if (vertical) cy += rowH;
      else cx += widths[i]! + legendPx;
    });
  }

  // 绘图区：手动布局的按它，不然是剩下的地方（坐标轴的标签从里面让出来）
  const plotManual = manual(plotArea, W, H);
  const outer: Region =
    plotManual && Number.isFinite(plotManual.w) && Number.isFinite(plotManual.h)
      ? { x: plotManual.x, y: plotManual.y, w: plotManual.w, h: plotManual.h }
      : { x: left, y: top, w: Math.max(1, right - left), h: Math.max(1, bottom - top) };
  const plotSpPr = child(plotArea, 'c:spPr');

  if (pieOnly) {
    if (plotSpPr) marks.push(rectShape(outer, plotSpPr, null, null));
    for (const p of plots) drawPie(p, outer, marks, baseText);
    return { marks, unsupported };
  }
  const axisPlots = plots.filter((p) => !PIE_TYPES.has(p.type));
  if (axisPlots.length === 0) return { marks, unsupported: unsupported || plots.length === 0 };

  // 值坐标轴：每根轴按用它的系列算范围（堆积的按每个类别加起来）
  const horizontal = axisPlots[0]!.horizontal;
  const categories = Math.max(
    1,
    ...axisPlots.flatMap((p) => p.series.map((s) => Math.max(s.values.length, s.categories.length))),
  );
  const catNames = (() => {
    for (const p of axisPlots) for (const s of p.series) if (s.categories.some((c) => c)) return s.categories;
    return Array.from({ length: categories }, (_, i) => String(i + 1));
  })();
  const scales = new Map<XmlElement | null, Scale>();
  for (const p of axisPlots) {
    const prev = scales.get(p.valAx);
    let lo = prev ? prev.min : Infinity;
    let hi = prev ? prev.max : -Infinity;
    const percent = p.grouping === 'percentStacked';
    const stacked = p.grouping === 'stacked' || percent;
    if (percent) {
      lo = Math.min(lo, 0);
      hi = Math.max(hi, 1);
    } else if (stacked) {
      for (let i = 0; i < categories; i++) {
        let pos = 0;
        let neg = 0;
        for (const s of p.series) {
          const v = s.values[i] ?? 0;
          if (v >= 0) pos += v;
          else neg += v;
        }
        lo = Math.min(lo, neg);
        hi = Math.max(hi, pos);
      }
    } else {
      for (const s of p.series)
        for (const v of s.values) if (v !== null) ((lo = Math.min(lo, v)), (hi = Math.max(hi, v)));
    }
    if (!Number.isFinite(lo)) lo = 0;
    if (!Number.isFinite(hi)) hi = 1;
    const code = percent ? '0%' : (p.series[0]?.formatCode ?? 'General');
    scales.set(p.valAx, valueScale(lo, hi, p.valAx, code));
  }

  // 坐标轴的标签让出来的地方
  const valueAxes = [...scales.entries()];
  const shown = (axis: XmlElement | null): boolean =>
    !!axis && !on(child(axis, 'c:delete')) && val(child(axis, 'c:tickLblPos'), 'nextTo') !== 'none';
  const axisFormat = (axis: XmlElement | null): TextFormat => format(child(axis, 'c:txPr'), baseText);
  const catAxis = axisPlots[0]!.catAx;
  const plot: Region = { ...outer };
  if (!(plotManual?.inner && Number.isFinite(plotManual.w))) {
    for (const [axis, scale] of valueAxes) {
      if (!shown(axis)) continue;
      const f = axisFormat(axis);
      const secondary = val(child(axis, 'c:axPos'), horizontal ? 'b' : 'l');
      if (horizontal) {
        const h = sizePx(f) * 1.4;
        if (secondary === 't') ((plot.y += h), (plot.h -= h));
        else plot.h -= h;
      } else {
        const widest = Math.max(...ticks(scale).map((t) => textWidth(formatValue(t, scale.formatCode), sizePx(f))));
        if (secondary === 'r') plot.w -= widest + 6;
        else ((plot.x += widest + 6), (plot.w -= widest + 6));
      }
    }
    if (shown(catAxis)) {
      const f = axisFormat(catAxis);
      if (horizontal) {
        const widest = Math.max(...catNames.map((c) => textWidth(c, sizePx(f))));
        const w = Math.min(widest + 6, outer.w * 0.4);
        plot.x += w;
        plot.w -= w;
      } else {
        const band = plot.w / categories;
        const lines = Math.max(...catNames.map((c) => Math.ceil(textWidth(c, sizePx(f)) / Math.max(1, band - 2))));
        const h = sizePx(f) * 1.3 * Math.min(3, Math.max(1, lines)) + 4;
        plot.h -= h;
      }
    }
    plot.w = Math.max(1, plot.w);
    plot.h = Math.max(1, plot.h);
  }
  if (plotSpPr) marks.push(rectShape(plot, plotSpPr, null, null));

  // 类别的位置：条形图从下往上（第一个在最下面），柱形图从左往右；坐标轴反过来（maxMin）时倒过来
  const reversed = val(path(catAxis, 'c:scaling', 'c:orientation'), 'minMax') === 'maxMin';
  const band = (horizontal ? plot.h : plot.w) / categories;
  const bandStart = (i: number): number => {
    const k = reversed !== horizontal ? categories - 1 - i : i;
    return (horizontal ? plot.y : plot.x) + k * band;
  };
  const valueAt = (scale: Scale, v: number): number => {
    const t = (v - scale.min) / (scale.max - scale.min);
    const flip = val(path(axisPlots[0]!.valAx, 'c:scaling', 'c:orientation'), 'minMax') === 'maxMin';
    const tt = flip ? 1 - t : t;
    return horizontal ? plot.x + tt * plot.w : plot.y + plot.h - tt * plot.h;
  };

  // 网格线（值坐标轴的主要网格线；类别轴的画在类别之间）
  const primary = valueAxes[0]!;
  for (const [axis, scale] of valueAxes.slice(0, 1)) {
    const grid = child(axis, 'c:majorGridlines');
    if (!grid) continue;
    const spPr = child(grid, 'c:spPr');
    if (lineOff(spPr)) continue;
    for (const t of ticks(scale)) {
      const p = valueAt(scale, t);
      marks.push(
        horizontal
          ? line(p, plot.y, p, plot.y + plot.h, spPr, GRID_GRAY)
          : line(plot.x, p, plot.x + plot.w, p, spPr, GRID_GRAY),
      );
    }
  }
  const catGrid = child(catAxis, 'c:majorGridlines');
  if (catGrid && !lineOff(child(catGrid, 'c:spPr'))) {
    for (let i = 0; i <= categories; i++) {
      const p = (horizontal ? plot.y : plot.x) + i * band;
      marks.push(
        horizontal
          ? line(plot.x, p, plot.x + plot.w, p, child(catGrid, 'c:spPr'), GRID_GRAY)
          : line(p, plot.y, p, plot.y + plot.h, child(catGrid, 'c:spPr'), GRID_GRAY),
      );
    }
  }

  // 系列：面积在最下面，然后柱形、折线
  const order = [...axisPlots].sort((a, b) => rank(a.type) - rank(b.type));
  const dataLabels: ChartMark[] = [];
  for (const p of order) {
    const scale = scales.get(p.valAx) ?? primary[1];
    const percent = p.grouping === 'percentStacked';
    const stacked = p.grouping === 'stacked' || percent;
    const totals = Array.from({ length: categories }, (_, i) =>
      p.series.reduce((sum, s) => sum + Math.abs(s.values[i] ?? 0), 0),
    );
    const shown = (s: Series, i: number): number | null => {
      const v = s.values[i];
      if (v === null || v === undefined) return null;
      return percent ? (totals[i]! > 0 ? v / totals[i]! : 0) : v;
    };
    const labelsOf = (s: Series): XmlElement | null => s.dLbls ?? child(p.el, 'c:dLbls');

    if (BAR_TYPES.has(p.type)) {
      const gap = num(child(p.el, 'c:gapWidth'), 150) / 100;
      const overlap = stacked ? 1 : num(child(p.el, 'c:overlap'), 0) / 100;
      const n = stacked ? 1 : Math.max(1, p.series.length);
      const group = band / (1 + gap);
      const barW = group / (n - (n - 1) * overlap);
      const stepW = barW * (1 - overlap);
      const pos = new Array<number>(categories).fill(0);
      const neg = new Array<number>(categories).fill(0);
      p.series.forEach((s, si) => {
        const varied = on(child(p.el, 'c:varyColors')) && p.series.length === 1;
        for (let i = 0; i < categories; i++) {
          const v = shown(s, i);
          if (v === null) continue;
          let from = 0;
          let to = v;
          if (stacked) {
            from = v >= 0 ? pos[i]! : neg[i]!;
            to = from + v;
            if (v >= 0) pos[i] = to;
            else neg[i] = to;
          }
          const a = valueAt(scale, Math.max(scale.min, Math.min(scale.max, from)));
          const b = valueAt(scale, Math.max(scale.min, Math.min(scale.max, to)));
          const slot =
            bandStart(i) + (band - group) / 2 + (stacked ? 0 : (horizontal !== reversed ? n - 1 - si : si) * stepW);
          const box = horizontal
            ? { x: Math.min(a, b), y: slot, w: Math.abs(b - a), h: barW }
            : { x: slot, y: Math.min(a, b), w: barW, h: Math.abs(b - a) };
          const spPr = s.points.get(i) ?? s.spPr;
          marks.push(rectShape(box, spPr, autoColor(varied ? i : s.idx), null, { name: s.name }));
          const lbl = labelsOf(s);
          if (lbl && on(child(lbl, 'c:showVal'))) {
            const f = format(child(lbl, 'c:txPr'), baseText);
            const text = formatValue(s.values[i]!, labelCode(lbl, s));
            const tw = textWidth(text, sizePx(f)) + 2;
            const th = sizePx(f) * 1.3;
            const position = val(child(lbl, 'c:dLblPos'), stacked ? 'ctr' : 'outEnd');
            const cx = box.x + box.w / 2;
            const cy = box.y + box.h / 2;
            let lb: ChartBox;
            if (position === 'ctr') lb = { x: cx - tw / 2, y: cy - th / 2, w: tw, h: th };
            else if (horizontal) {
              const end = v >= 0 ? box.x + box.w : box.x;
              const inside = position === 'inEnd' ? -1 : position === 'inBase' ? 0 : 1;
              const x =
                inside === 0
                  ? v >= 0
                    ? box.x + 2
                    : box.x + box.w - tw - 2
                  : v >= 0
                    ? inside > 0
                      ? end + 2
                      : end - tw - 2
                    : inside > 0
                      ? end - tw - 2
                      : end + 2;
              lb = { x, y: cy - th / 2, w: tw, h: th };
            } else {
              const end = v >= 0 ? box.y : box.y + box.h;
              const inside = position === 'inEnd' ? -1 : position === 'inBase' ? 0 : 1;
              const y =
                inside === 0
                  ? v >= 0
                    ? box.y + box.h - th - 2
                    : box.y + 2
                  : v >= 0
                    ? inside > 0
                      ? end - th - 2
                      : end + 2
                    : inside > 0
                      ? end + 2
                      : end - th - 2;
              lb = { x: cx - tw / 2, y, w: tw, h: th };
            }
            dataLabels.push(label(text, lb, f, 'ctr', 'ctr'));
          }
        }
      });
      continue;
    }

    // 折线、面积：点在类别的中间（面积图、写了 midCat 的在类别的边上）
    const midCat = val(child(p.valAx, 'c:crossBetween'), AREA_TYPES.has(p.type) ? 'midCat' : 'between') === 'midCat';
    const at = (i: number): number => {
      if (!midCat) return bandStart(i) + band / 2;
      const span = horizontal ? plot.h : plot.w;
      const step = categories > 1 ? span / (categories - 1) : 0;
      const k = reversed !== horizontal ? categories - 1 - i : i;
      return (horizontal ? plot.y : plot.x) + k * step;
    };
    const point = (c: number, v: number): [number, number] => {
      const vv = valueAt(scale, Math.max(scale.min, Math.min(scale.max, v)));
      return horizontal ? [vv, c] : [c, vv];
    };
    const running = new Array<number>(categories).fill(0);
    const layers: { s: Series; pts: [number, number][]; base: [number, number][] }[] = [];
    for (const s of p.series) {
      const pts: [number, number][] = [];
      const base: [number, number][] = [];
      for (let i = 0; i < categories; i++) {
        const v = shown(s, i);
        if (v === null && !stacked) continue;
        const from = stacked ? running[i]! : 0;
        const to = from + (v ?? 0);
        if (stacked) running[i] = to;
        pts.push(point(at(i), to));
        base.push(point(at(i), from));
      }
      layers.push({ s, pts, base });
    }
    if (AREA_TYPES.has(p.type)) {
      for (const { s, pts, base } of layers) {
        if (pts.length === 0) continue;
        const data: number[] = [];
        polyline(data, pts, false);
        polyline(data, [...base].reverse(), false, false);
        data.push(PATH_CLOSE);
        const shape = pathShape(data, false, s.spPr, autoColor(s.idx), null, { name: s.name });
        if (shape) marks.push(shape);
      }
    } else {
      const showMarkers = on(child(p.el, 'c:marker'), true);
      for (const { s, pts } of layers) {
        if (pts.length === 0) continue;
        const color = autoColor(s.idx);
        if (!lineOff(s.spPr)) {
          const data: number[] = [];
          polyline(data, pts, s.smooth);
          const shape = pathShape(data, true, s.spPr, null, color, { lineWidth: 28575, name: s.name });
          if (shape) marks.push(shape);
        }
        const symbol = val(
          path(s.marker, 'c:symbol'),
          showMarkers ? AUTO_MARKERS[s.idx % AUTO_MARKERS.length]! : 'none',
        );
        const sizePt = num(path(s.marker, 'c:size'), 5);
        for (const [x, y] of pts) {
          const m = marker(symbol, sizePt, x, y, child(s.marker, 'c:spPr'), color, s.name);
          if (m) marks.push(m);
        }
      }
    }
    for (const { s, pts } of layers) {
      const lbl = labelsOf(s);
      if (!lbl || !on(child(lbl, 'c:showVal'))) continue;
      const f = format(child(lbl, 'c:txPr'), baseText);
      let k = 0;
      for (let i = 0; i < categories; i++) {
        const v = s.values[i];
        if (v === null || v === undefined) {
          if (stacked) k++;
          continue;
        }
        const [x, y] = pts[k++]!;
        const text = formatValue(v, labelCode(lbl, s));
        const tw = textWidth(text, sizePx(f)) + 2;
        const th = sizePx(f) * 1.3;
        const position = val(child(lbl, 'c:dLblPos'), AREA_TYPES.has(p.type) ? 'ctr' : 'r');
        const lb =
          position === 't'
            ? { x: x - tw / 2, y: y - th - 4, w: tw, h: th }
            : position === 'b'
              ? { x: x - tw / 2, y: y + 4, w: tw, h: th }
              : position === 'l'
                ? { x: x - tw - 6, y: y - th / 2, w: tw, h: th }
                : position === 'ctr'
                  ? { x: x - tw / 2, y: y - th / 2, w: tw, h: th }
                  : { x: x + 6, y: y - th / 2, w: tw, h: th };
        dataLabels.push(label(text, lb, f, 'ctr', 'ctr'));
      }
    }
  }

  // 坐标轴的线、刻度标签
  if (catAxis && !on(child(catAxis, 'c:delete'))) {
    const spPr = child(catAxis, 'c:spPr');
    if (!lineOff(spPr)) {
      const [, scale] = primary;
      const z = valueAt(scale, Math.max(scale.min, Math.min(scale.max, 0)));
      marks.push(
        horizontal
          ? line(z, plot.y, z, plot.y + plot.h, spPr, AXIS_GRAY)
          : line(plot.x, z, plot.x + plot.w, z, spPr, AXIS_GRAY),
      );
    }
  }
  if (shown(catAxis)) {
    const f = axisFormat(catAxis);
    for (let i = 0; i < categories; i++) {
      const text = catNames[i] ?? '';
      if (!text) continue;
      const s = bandStart(i);
      const th = sizePx(f) * 1.3;
      if (horizontal) {
        const w = Math.min(textWidth(text, sizePx(f)) + 2, plot.x - outer.x);
        marks.push(label(text, { x: plot.x - w - 4, y: s + band / 2 - th / 2, w, h: th }, f, 'r', 'ctr'));
      } else {
        marks.push(label(text, { x: s, y: plot.y + plot.h + 3, w: band, h: th }, f, 'ctr', 't', true));
      }
    }
  }
  for (const [axis, scale] of valueAxes) {
    if (!axis) continue;
    const spPr = child(axis, 'c:spPr');
    const pos = val(child(axis, 'c:axPos'), horizontal ? 'b' : 'l');
    // 值坐标轴的线：只在写了线的时候画（PowerPoint 2013 以后默认不画）
    if (path(spPr, 'a:ln', 'a:solidFill')) {
      const x = pos === 'r' ? plot.x + plot.w : plot.x;
      const y = pos === 't' ? plot.y : plot.y + plot.h;
      marks.push(
        horizontal
          ? line(plot.x, y, plot.x + plot.w, y, spPr, AXIS_GRAY)
          : line(x, plot.y, x, plot.y + plot.h, spPr, AXIS_GRAY),
      );
    }
    if (!shown(axis)) continue;
    const f = axisFormat(axis);
    const th = sizePx(f) * 1.3;
    for (const t of ticks(scale)) {
      const text = formatValue(t, scale.formatCode);
      const tw = textWidth(text, sizePx(f)) + 2;
      const p = valueAt(scale, t);
      if (horizontal) {
        const y = pos === 't' ? plot.y - th - 3 : plot.y + plot.h + 3;
        marks.push(label(text, { x: p - tw / 2, y, w: tw, h: th }, f, 'ctr', 't'));
      } else if (pos === 'r') {
        marks.push(label(text, { x: plot.x + plot.w + 4, y: p - th / 2, w: tw, h: th }, f, 'l', 'ctr'));
      } else {
        marks.push(label(text, { x: plot.x - tw - 4, y: p - th / 2, w: tw, h: th }, f, 'r', 'ctr'));
      }
    }
  }
  marks.push(...dataLabels);
  return { marks, unsupported };
}

function rank(type: string): number {
  return AREA_TYPES.has(type) ? 0 : BAR_TYPES.has(type) ? 1 : 2;
}

/** 数据标签的数字格式：标签自己写的，不然是系列的 */
function labelCode(lbl: XmlElement, s: Series): string {
  const f = child(lbl, 'c:numFmt');
  return f && f.attrs.sourceLinked !== '1' ? (f.attrs.formatCode ?? s.formatCode) : s.formatCode;
}

/** 饼图、圆环图：从 12 点方向（加上第一扇区的角度）顺时针排；每个扇区一个形状 */
function drawPie(p: Plot, region: Region, marks: ChartMark[], baseText: TextFormat): void {
  const s = p.series[0];
  if (!s) return;
  const doughnut = p.type === 'c:doughnutChart';
  const values = s.values.map((v) => Math.max(0, v ?? 0));
  const total = values.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return;
  const r = Math.max(1, Math.min(region.w, region.h) / 2 - 2);
  const cx = region.x + region.w / 2;
  const cy = region.y + region.h / 2;
  const hole = doughnut ? (Math.max(10, Math.min(90, num(child(p.el, 'c:holeSize'), 50))) / 100) * r : 0;
  let angle = (num(child(p.el, 'c:firstSliceAng'), 0) * Math.PI) / 180;
  const varied = on(child(p.el, 'c:varyColors'), true);
  const lbl = s.dLbls ?? child(p.el, 'c:dLbls');
  const f = format(child(lbl, 'c:txPr'), baseText);
  values.forEach((v, i) => {
    if (v <= 0) return;
    const sweep = (v / total) * Math.PI * 2;
    const a0 = angle;
    const a1 = angle + sweep;
    angle = a1;
    const data: number[] = [];
    if (sweep >= Math.PI * 2 - 1e-6) {
      arc(data, cx, cy, r, 0, Math.PI * 2, true);
      data.push(PATH_CLOSE);
      if (hole > 0) {
        arc(data, cx, cy, hole, Math.PI * 2, 0, true);
        data.push(PATH_CLOSE);
      }
    } else if (hole > 0) {
      arc(data, cx, cy, r, a0, a1, true);
      arc(data, cx, cy, hole, a1, a0, false);
      data.push(PATH_CLOSE);
    } else {
      data.push(PATH_MOVE, cx, cy);
      arc(data, cx, cy, r, a0, a1, false);
      data.push(PATH_CLOSE);
    }
    const name = s.categories[i] || s.name;
    const shape = pathShape(data, false, s.points.get(i) ?? s.spPr, autoColor(varied ? i : s.idx), null, { name });
    if (shape) marks.push(shape);
    if (lbl && (on(child(lbl, 'c:showVal')) || on(child(lbl, 'c:showPercent')) || on(child(lbl, 'c:showCatName')))) {
      const parts: string[] = [];
      if (on(child(lbl, 'c:showCatName')) && s.categories[i]) parts.push(s.categories[i]!);
      if (on(child(lbl, 'c:showVal'))) parts.push(formatValue(s.values[i]!, labelCode(lbl, s)));
      if (on(child(lbl, 'c:showPercent'))) parts.push(formatValue(v / total, '0%'));
      const text = parts.join(val(child(lbl, 'c:separator'), parts.length > 2 ? '; ' : '\n') === '\n' ? '\n' : '; ');
      const mid = (a0 + a1) / 2;
      const position = val(child(lbl, 'c:dLblPos'), 'bestFit');
      const dist = position === 'outEnd' ? r + sizePx(f) * 1.2 : hole > 0 ? (r + hole) / 2 : r * 0.65;
      const lines = text.split('\n');
      const tw = Math.max(...lines.map((l) => textWidth(l, sizePx(f)))) + 2;
      const th = sizePx(f) * 1.3 * lines.length;
      const x = cx + dist * Math.sin(mid);
      const y = cy - dist * Math.cos(mid);
      marks.push(label(text, { x: x - tw / 2, y: y - th / 2, w: tw, h: th }, f, 'ctr', 'ctr'));
    }
  });
}
