import {
  AssetStore,
  IDENTITY,
  applyToPoint,
  normalizeStops,
  DOCUMENT_VERSION,
  GLYPH_LIBRARY_MIME,
  GLYPH_PATH_ARITY,
  DOCUMENT_FONT_PREFIX,
  createNode,
  encodeGlyphLibrary,
  invert,
  isGlyphPath,
  multiply,
  normalizeParagraphs,
  spansFromStyles,
  textAppearanceBasis,
  keyBetween,
  keysBetween,
  rgba,
  solid,
  type Asset,
  type ArtboardNode,
  type BlendMode,
  type CharacterStyle,
  type Color,
  type DocumentData,
  type Fill,
  type GlyphRun,
  type GradientFill,
  type ImageFill,
  type Matrix,
  type NodeId,
  type RectNode,
  type SceneNode,
  type Stroke,
  type TextNode,
  type TextSpan,
} from '@shiba/core';
import { recoverArrows } from './arrows';
import {
  fontCategory,
  fontItalic,
  fontWeight,
  isCjkFamily,
  type FontChoices,
  type FontLookup,
  type FontPair,
} from './fonts';
import { addSpaceGlyphs } from '../font/blank-glyph';
import { addUnicodeMappings } from '../font/cmap';
import { appendTransformed } from './geometry';
import {
  asAxisRect,
  asEllipse,
  asRectangle,
  asRoundedRect,
  asSmoothRoundedRect,
  boxContains,
  boxesOverlap,
  controlBounds,
  intersectBoxes,
  shiftSubpaths,
  tightBounds,
  toSubpaths,
} from './geometry';
import {
  CLOSE,
  LINE,
  MOVE,
  emptyIssues,
  type Box,
  type PathData,
  type PdfClip,
  type PdfGlyph,
  type PdfGradient,
  type PdfGroupItem,
  type PdfImageItem,
  type PdfImageSource,
  type PdfIssues,
  type PdfItem,
  type PdfPage,
  type PdfPathItem,
  type PdfSoftMask,
  type PdfTableGrid,
  type PdfTextFont,
  type PdfTextItem,
  type PdfTextStyleRun,
} from './ir';
import { detectTables } from './tables';
import { cleanText, groupLines, listParagraphs, plainHanzi, shapeMarker, type TextBlock } from './paragraphs';
import { encodePng } from './png';

/**
 * 第二步：把页面上的对象变成文档节点。
 *
 * 每页一个画板；能认出来的形状还原成矩形和椭圆，其余的是钢笔路径；图片是带图片填充的矩形；
 * 文字拼回段落，变成可以编辑的文本，同时带上原文件的字形（保真外观），改动之前看起来和原文件一样。
 */

export interface PdfBuildOptions {
  /** 文字换用的字体，按无衬线、衬线、等宽分类。省略的类别用无衬线那组 */
  fonts?: Partial<FontChoices>;
  /**
   * 没有内嵌的字体，宿主看看手里有没有（本机装的，比如 Mac 上的 Helvetica），有就改字时用它，见 FontLookup。
   * 问的是 PDF 里的字体名（"Helvetica-Bold"、"ArialMT" 这种 PostScript 名，已经去掉子集前缀）
   */
  findFont?: FontLookup;
  /** 画板之间的间距 */
  gap?: number;
  /** 图片长边超过这个值就缩小 */
  maxImageSide?: number;
}

/** 画板、坐标的范围上限：超出的多半是坏数据 */
const MAX_COORDINATE = 1e7;
/** 节点名最长保留多少个字 */
const MAX_NAME = 80;

type Draft = SceneNode;

const round = (v: number): number => Math.round(v * 1000) / 1000;

/** 字体文件的类型：OpenType（CFF 轮廓，以 OTTO 开头）、TrueType；认不出的不要 */
function sniffFont(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null;
  const tag = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
  if (tag === 'OTTO') return 'font/otf';
  if (tag === 'true' || (bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0)) return 'font/ttf';
  return null;
}
/** 方向这类单位长度的量多留几位小数 */
const fine = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * 估算文本框顶边到第一行基线的距离用的字体上下沿（以字号为单位），接近大多数字体的平均值。
 * 只影响文字还按原样显示时文本框的位置；换成正常排版的那一刻，编辑器会按真实的排版结果把基线对齐。
 */
/** 判断"铺满整页"时允许差多少：页面尺寸是取整过的 */
const PAGE_SLACK = 0.5;
export const ASCENT = 0.93;
export const DESCENT = 0.23;
const DEFAULT_PAIR = { latin: 'Inter', cjk: 'Noto Sans SC' };

/** 一个字体的字形库：字形轮廓按第一次出现的顺序编号，同时记下每个字形代表的文字和步进宽度 */
interface Library {
  key: string;
  index: Map<ArrayLike<number>, number>;
  outlines: ArrayLike<number>[];
  text: string[];
  advances: number[];
  /** 每个字形在内嵌字体里对应的字符（没有内嵌字体时都是空串） */
  chars: string[];
  /** 内嵌字体转换好的文件：画布上直接用它画字（见 core 的 GlyphRun.font） */
  fontData: Uint8Array | null;
  /** 这个字体画过的字：Unicode → 字符码，补 Unicode 映射用 */
  fontUnicode: Map<number, number> | null;
}

function sameColor(a: Color, b: Color): boolean {
  const close = (x: number, y: number): boolean => Math.abs(x - y) < 1e-3;
  return close(a.r, b.r) && close(a.g, b.g) && close(a.b, b.b) && close(a.a, b.a);
}

/**
 * PDF 的渐变 → 节点的渐变填充。渐变的几何先换到节点的本地坐标，再按节点外框换成相对位置。
 * 径向渐变：我们的是从圆心开始的正圆，PDF 的是两个圆之间的过渡。两个圆同心时把色标按半径重新排就完全一样；
 * 圆心不同（焦点偏移）时近似成以外圆为准的同心圆。节点没有面积、或者坐标算不出来时返回 null
 */
export function gradientFill(
  gradient: PdfGradient,
  transform: Matrix,
  size: readonly [number, number],
): GradientFill | null {
  const inverse = invert(transform);
  const [w, h] = size;
  if (!inverse || !(w > 0) || !(h > 0)) return null;
  const m = multiply(inverse, gradient.matrix);
  const unit = (x: number, y: number): { x: number; y: number } => {
    const [lx, ly] = applyToPoint(m, x, y);
    return { x: fine(lx / w), y: fine(ly / h) };
  };
  let stops = gradient.stops.map((s) => ({ offset: s.offset, color: s.color }));
  let start: { x: number; y: number };
  let end: { x: number; y: number };
  let aspect: number | undefined;
  if (gradient.kind === 'radial') {
    // 正圆经过线性变换是椭圆：长短轴的长度和方向就是变换的奇异值和奇异向量
    const [a, b, c, d] = m;
    const p = a * a + c * c;
    const q = a * b + c * d;
    const r = b * b + d * d;
    const spread = Math.sqrt(((p - r) / 2) ** 2 + q * q);
    const major = Math.sqrt(Math.max(0, (p + r) / 2 + spread));
    const minor = Math.sqrt(Math.max(0, (p + r) / 2 - spread));
    const angle = Math.atan2(2 * q, p - r) / 2;
    const radius = gradient.r1 * major;
    const [cx, cy] = applyToPoint(m, gradient.x1, gradient.y1);
    start = { x: fine(cx / w), y: fine(cy / h) };
    end = { x: fine((cx + radius * Math.cos(angle)) / w), y: fine((cy + radius * Math.sin(angle)) / h) };
    if (major > 0 && minor / major < 0.999) aspect = fine(minor / major);
    const { r0, r1 } = gradient;
    if (r0 > 0 && r1 > r0) stops = stops.map((s) => ({ ...s, offset: fine((r0 + s.offset * (r1 - r0)) / r1) }));
  } else {
    start = unit(gradient.x0, gradient.y0);
    end = unit(gradient.x1, gradient.y1);
  }
  const values = [start.x, start.y, end.x, end.y];
  if (!values.every((v) => Number.isFinite(v) && Math.abs(v) < MAX_COORDINATE)) return null;
  const fill: GradientFill = { type: 'gradient', kind: gradient.kind, start, end, stops: normalizeStops(stops) };
  return aspect === undefined ? fill : { ...fill, aspect };
}

/** 转换好的一个节点，以及它还没还原的裁剪和软蒙版 */
interface Entry {
  draft: Draft;
  cut: PdfClip | null;
  softMask: PdfSoftMask | null;
  /** 画这个对象时生效的裁剪，和它的路径（页面坐标，形状才有）：认回画框时用，见 recoverFrames */
  origin: { clip: PdfClip | null; data: PathData | null };
}

/** 按某个键把连续相同的元素分成一段段 */
function runsBy<T, K>(items: readonly T[], key: (item: T) => K): T[][] {
  const runs: T[][] = [];
  for (const item of items) {
    const last = runs[runs.length - 1];
    if (last && key(last[0]!) === key(item)) last.push(item);
    else runs.push([item]);
  }
  return runs;
}

function isFiniteData(data: ArrayLike<number>): boolean {
  for (let i = 0; i < data.length; i++) {
    const v = data[i]!;
    if (!(v > -MAX_COORDINATE && v < MAX_COORDINATE)) return false;
  }
  return true;
}

function toStroke(stroke: PdfPathItem['stroke']): Stroke | null {
  if (!stroke) return null;
  return {
    color: stroke.color,
    width: round(stroke.width),
    ...(stroke.dash ? { dash: stroke.dash.map(round) } : {}),
    ...(stroke.dash && stroke.dashOffset ? { dashOffset: round(stroke.dashOffset) } : {}),
    ...(stroke.cap ? { cap: stroke.cap } : {}),
    ...(stroke.join ? { join: stroke.join } : {}),
    ...(stroke.miterLimit !== undefined ? { miterLimit: round(stroke.miterLimit) } : {}),
  };
}

/** 文本节点挪了 (-dx, -dy) 时，保真外观的字形挪回去（画出来还在原处），第一行基线的位置跟着挪 */
function shiftAppearance(text: TextNode, dx: number, dy: number): TextNode {
  const appearance = text.appearance!;
  const runs = appearance.runs.map((run) => ({
    ...run,
    glyphs: run.glyphs.map((v, i) => (i % 3 === 1 ? round(v + dx) : i % 3 === 2 ? round(v + dy) : v)),
  }));
  const baseline = appearance.baseline !== undefined ? { baseline: round(appearance.baseline + dy) } : {};
  return { ...text, appearance: { ...appearance, runs, ...baseline } };
}

function boxPath(box: Box): PathData {
  return [MOVE, box.x0, box.y0, LINE, box.x1, box.y0, LINE, box.x1, box.y1, LINE, box.x0, box.y1, CLOSE];
}

function grow(box: Box, by: number): Box {
  return { x0: box.x0 - by, y0: box.y0 - by, x1: box.x1 + by, y1: box.y1 + by };
}

/**
 * 一张占据 image 范围的图片，要透过 box 这个框去看：算出图片填充该怎么缩放和移动，才能让图片留在原来的位置。
 * 与渲染器里铺图片的算法对应：cover 先按"铺满框"来缩放，再乘 zoom；pan 在图片比框多出来的余量里移动，±1 是移到头。
 */
function placeInBox(image: Box, box: Box): Pick<ImageFill, 'fit' | 'zoom' | 'panX' | 'panY'> {
  const width = image.x1 - image.x0;
  const height = image.y1 - image.y0;
  const boxWidth = box.x1 - box.x0;
  const boxHeight = box.y1 - box.y0;
  // 铺满框时图片的宽度：按宽对齐和按高对齐里较大的那个
  const coverWidth = Math.max(boxWidth, (boxHeight * width) / height);
  const pan = (start: number, boxStart: number, full: number, visible: number): number =>
    full - visible < 1e-6
      ? 0
      : Math.min(1, Math.max(-1, (2 * (start - boxStart) + (full - visible)) / (full - visible)));
  return {
    fit: 'cover',
    zoom: Math.max(1, round(width / coverWidth)),
    panX: round(pan(image.x0, box.x0, width, boxWidth)),
    panY: round(pan(image.y0, box.y0, height, boxHeight)),
  };
}

const pointCounts = new WeakMap<ArrayLike<number>, number>();

/** 一个字形轮廓有多少个点（每条命令算一个） */
function pointCount(outline: ArrayLike<number>): number {
  let count = pointCounts.get(outline);
  if (count === undefined) {
    count = 0;
    for (let i = 0; i < outline.length; i += 1 + (GLYPH_PATH_ARITY[outline[i]!] ?? outline.length)) count++;
    pointCounts.set(outline, count);
  }
  return count;
}

/** 把一串字形的轮廓摆到页面上，合成一条路径 */
function composeGlyphs(glyphs: readonly PdfGlyph[]): PathData {
  const data: PathData = [];
  for (const glyph of glyphs) appendTransformed(data, glyph.outline, glyph.matrix);
  return data;
}

/** 把各种格式的像素统一成 PNG 编码器要的样子，并在需要时上色、缩小 */
function toPixels(
  source: PdfImageSource,
  tint: Color | null,
): { width: number; height: number; data: Uint8Array | Uint8ClampedArray; channels: 1 | 3 | 4 } | null {
  const { width, height, data } = source;
  const rowBytes = (width + 7) >> 3;
  if (source.format === 'rgba') return data.length >= width * height * 4 ? { width, height, data, channels: 4 } : null;
  if (source.format === 'rgb') return data.length >= width * height * 3 ? { width, height, data, channels: 3 } : null;
  if (data.length < rowBytes * height) return null;
  if (source.format === 'bw') {
    const out = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        out[y * width + x] = data[y * rowBytes + (x >> 3)]! & (0x80 >> (x & 7)) ? 255 : 0;
      }
    }
    return { width, height, data: out, channels: 1 };
  }
  // 蒙版：0 的地方涂上颜色，1 的地方透明
  const color = tint ?? rgba(0, 0, 0);
  const [r, g, b] = [Math.round(color.r * 255), Math.round(color.g * 255), Math.round(color.b * 255)];
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[y * rowBytes + (x >> 3)]! & (0x80 >> (x & 7))) continue;
      const at = (y * width + x) * 4;
      out[at] = r;
      out[at + 1] = g;
      out[at + 2] = b;
      out[at + 3] = 255;
    }
  }
  return { width, height, data: out, channels: 4 };
}

/** 按整数倍缩小：每 factor × factor 个像素取平均。带透明度的图按预乘后的颜色平均，边缘才不会发黑 */
function downscale(
  image: { width: number; height: number; data: Uint8Array | Uint8ClampedArray; channels: 1 | 3 | 4 },
  factor: number,
): typeof image {
  const { channels, data } = image;
  const width = Math.max(1, Math.floor(image.width / factor));
  const height = Math.max(1, Math.floor(image.height / factor));
  const out = new Uint8Array(width * height * channels);
  const sums = [0, 0, 0, 0];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      sums.fill(0);
      let count = 0;
      for (let dy = 0; dy < factor; dy++) {
        const sy = y * factor + dy;
        if (sy >= image.height) break;
        for (let dx = 0; dx < factor; dx++) {
          const sx = x * factor + dx;
          if (sx >= image.width) break;
          const at = (sy * image.width + sx) * channels;
          const alpha = channels === 4 ? data[at + 3]! / 255 : 1;
          for (let c = 0; c < Math.min(channels, 3); c++) sums[c]! += data[at + c]! * alpha;
          sums[3]! += alpha;
          count++;
        }
      }
      const at = (y * width + x) * channels;
      const weight = channels === 4 ? sums[3]! : count;
      for (let c = 0; c < Math.min(channels, 3); c++) out[at + c] = weight > 0 ? Math.round(sums[c]! / weight) : 0;
      if (channels === 4) out[at + 3] = Math.round((sums[3]! / count) * 255);
    }
  }
  return { width, height, data: out, channels };
}

export class PdfDocumentBuilder {
  private readonly nodes: Record<NodeId, SceneNode> = {};
  private readonly rootId: NodeId;
  private readonly assets = new AssetStore();
  private readonly encoded = new WeakMap<PdfImageSource, Map<string, Promise<string | null>>>();
  private readonly seq = new Map<string, number>();
  private readonly fonts: FontChoices;
  private readonly findFont: FontLookup | null;
  /** 内嵌字体的家族名占位（"embedded:字体标识"）→ 换不成文档字体时用的西文替代字体，见 familyFor */
  private readonly embeddedFamilies = new Map<string, string>();
  /** 按字体分的字形库，键是解析库给字体的标识 */
  private readonly libraries = new Map<string, Library>();
  /** 当成列表符号的小图形的字形轮廓，同样的图形共用一个（字形库按轮廓去重） */
  private readonly shapeOutlines = new Map<string, ArrayLike<number>>();
  private readonly gap: number;
  private readonly maxImageSide: number;
  private nextX = 0;
  private lastOrder: string | null = null;
  private lastIndex: string | null = null;
  private pages = 0;
  /** 画板之外的节点数 */
  objects = 0;
  /** 刚转换完的那个对象有没有还没还原的裁剪；addItems 读走后清空 */
  private cut: PdfClip | null = null;
  private lastPlaced: Draft[] = [];
  /** 画布上要画的点数：路径的锚点，加上文字里每个字形的点。一页密排的正文就有好几万个 */
  anchors = 0;
  readonly issues: PdfIssues = emptyIssues();

  constructor(options: PdfBuildOptions = {}) {
    const sans = options.fonts?.sans ?? DEFAULT_PAIR;
    this.fonts = { sans, serif: options.fonts?.serif ?? sans, mono: options.fonts?.mono ?? sans };
    this.findFont = options.findFont ?? null;
    this.gap = options.gap ?? 80;
    this.maxImageSide = options.maxImageSide ?? 4096;
    const root = createNode('page', { parent: null, index: 'a0', seq: 1 });
    this.rootId = root.id;
    this.nodes[root.id] = root;
  }

  async addPage(page: PdfPage): Promise<void> {
    const width = Math.min(Math.max(1, round(page.width)), MAX_COORDINATE);
    const height = Math.min(Math.max(1, round(page.height)), MAX_COORDINATE);
    this.lastIndex = keyBetween(this.lastIndex, null);
    this.lastOrder = keyBetween(this.lastOrder, null);
    // 很多 PDF（演示软件导出的尤其如此）先画一个铺满整页的矩形当底色：把它变成画板的背景色，
    // 而不是一个盖住整页、一点就选中的大矩形。我们自己导出的 PDF 也是这样写画板背景的
    let items = page.items;
    // 整页只有一个显示的图层（Illustrator 默认的"图层 1"）时不套编组：不然点哪里都先选中整个图层
    while (items.length === 1 && items[0]!.kind === 'group' && items[0]!.layer && !items[0]!.hidden) {
      items = items[0]!.items;
    }
    let background: ArtboardNode['fill'] = solid(rgba(1, 1, 1));
    // 底色矩形也可能是第一个图层里最先画的
    const firstLayer = items[0]?.kind === 'group' && items[0].layer && !items[0].hidden ? items[0] : null;
    const first = firstLayer ? firstLayer.items[0] : items[0];
    if (first?.kind === 'path' && this.isBackground(first, width, height)) {
      // 铺满整页的渐变也能当背景：画板的背景支持渐变
      const gradient = first.gradient ? gradientFill(first.gradient, IDENTITY, [width, height]) : null;
      background = gradient ?? solid(first.fill!);
      items = firstLayer ? [{ ...firstLayer, items: firstLayer.items.slice(1) }, ...items.slice(1)] : items.slice(1);
    }
    const board = createNode('artboard', {
      parent: this.rootId,
      index: this.lastIndex,
      seq: ++this.pages,
      transform: [1, 0, 0, 1, this.nextX, 0],
      size: [width, height],
      fill: background,
      deck: { order: this.lastOrder, notes: '' },
    });
    this.nodes[board.id] = board;
    this.nextX = round(this.nextX + width + this.gap);

    for (const key of Object.keys(page.issues) as (keyof PdfIssues)[]) this.issues[key] += page.issues[key];
    // 画了格子线的表格：格子线和格子里的字放进一个编组，见 tables.ts
    await this.addItems(detectTables(items), board.id);
  }

  /** 不透明、没有描边、正常混合、铺满整页的矩形 */
  private isBackground(item: PdfPathItem, width: number, height: number): boolean {
    if (!item.fill || item.fill.a < 1 || item.stroke || item.blendMode !== 'normal' || item.softMask) return false;
    if (item.gradient && item.gradient.stops.some((s) => s.color.a < 1)) return false;
    const covers = (box: Box): boolean =>
      box.x0 <= PAGE_SLACK && box.y0 <= PAGE_SLACK && box.x1 >= width - PAGE_SLACK && box.y1 >= height - PAGE_SLACK;
    if (item.clip && !(item.clip.exact && covers(item.clip))) return false;
    const box = asAxisRect(item.data);
    return box !== null && covers(box);
  }

  async finish(): Promise<{ document: DocumentData; assets: Asset[] }> {
    // 字形库要等所有页都转换完才完整，这时才编码成资源，再把文字里的临时标识换成资源 id
    const ids = new Map<string, string>();
    /** 字形库 → 内嵌字体文件的资源 id（有的话） */
    const fonts = new Map<string, string>();
    for (const library of this.libraries.values()) {
      // 内嵌字体：转换好的文件也放进资源库，字形库记下每个字形对应的字符，画布上直接用这个字体画。
      // 字体里的字符常常是私用区的码，补上每个字形代表的那个字（Unicode），改字之后排版引擎也找得到原来的字形
      const fontMime = library.fontData ? sniffFont(library.fontData) : null;
      if (library.fontData && fontMime) {
        const added = new Map<number, number>(library.fontUnicode ?? []);
        library.text.forEach((text, i) => {
          const chars = Array.from(text);
          const code = library.chars[i]?.codePointAt(0);
          if (chars.length === 1 && code !== undefined && !added.has(chars[0]!.codePointAt(0)!)) {
            added.set(chars[0]!.codePointAt(0)!, code);
          }
        });
        let fontBytes: Uint8Array = library.fontData.slice();
        try {
          if (added.size > 0) fontBytes = addUnicodeMappings(library.fontData, added);
        } catch {
          // 字符映射表读不懂：照样能按字形画，只是改字之后用不上
        }
        try {
          // 子集里常常没有空格（PDF 里不画空格）：补一个空白字形，改字时打的空格还是这个字体的
          fontBytes = addSpaceGlyphs(fontBytes);
        } catch {
          // 读不懂：空格照旧落到别的字体
        }
        const meta = await this.assets.add(fontBytes, { mime: fontMime, width: 0, height: 0 });
        fonts.set(library.key, meta.id);
      }
      const bytes = encodeGlyphLibrary(library.outlines, {
        text: library.text,
        advances: library.advances,
        ...(fonts.has(library.key) ? { chars: library.chars } : {}),
      });
      const meta = await this.assets.add(bytes, { mime: GLYPH_LIBRARY_MIME, width: 0, height: 0 });
      ids.set(library.key, meta.id);
    }
    // 内嵌字体的家族名占位换成文档字体（"asset:资源 id"）；没放进资源库的换回替代字体
    const familyName = (name: string): string => {
      if (!name.startsWith('embedded:')) return name;
      const asset = fonts.get(`font:${name.slice('embedded:'.length)}`);
      return asset ? `${DOCUMENT_FONT_PREFIX}${asset}` : (this.embeddedFamilies.get(name) ?? name);
    };
    const family = <T extends { latin: string; cjk: string } | undefined>(pair: T): T =>
      (pair ? { latin: familyName(pair.latin), cjk: familyName(pair.cjk) } : pair) as T;
    for (const [id, node] of Object.entries(this.nodes)) {
      if (node.type !== 'text') continue;
      let text: TextNode = {
        ...node,
        style: { ...node.style, fontFamily: family(node.style.fontFamily) },
        ...(node.spans
          ? {
              spans: node.spans.map((span) =>
                span.style.fontFamily
                  ? { ...span, style: { ...span.style, fontFamily: family(span.style.fontFamily) } }
                  : span,
              ),
            }
          : {}),
      };
      if (text.appearance) {
        const runs = text.appearance.runs.map((run) => {
          const font = fonts.get(run.library);
          return { ...run, library: ids.get(run.library) ?? run.library, ...(font ? { font } : {}) };
        });
        // 字体家族换了名字，指纹跟着更新（外观本身不变）
        text = { ...text, appearance: { ...text.appearance, runs } };
        text = { ...text, appearance: { ...text.appearance!, basis: textAppearanceBasis(text) } };
      }
      this.nodes[id] = text;
    }
    return {
      document: { version: DOCUMENT_VERSION, rootId: this.rootId, nodes: this.nodes },
      assets: this.assets.all(),
    };
  }

  get pageCount(): number {
    return this.pages;
  }

  // ───────────── 对象 → 节点 ─────────────

  /** 把一组对象放进 parent，返回实际生成了几个节点 */
  private async addItems(items: readonly PdfItem[], parent: NodeId): Promise<number> {
    const entries: Entry[] = [];
    const take = (
      draft: Draft | null,
      softMask: PdfSoftMask | undefined,
      origin: Entry['origin'] = { clip: null, data: null },
    ): void => {
      const cut = this.cut;
      this.cut = null;
      if (!draft) return;
      // 内侧、外侧描边紧跟在同一个形状的填充后面：合成一个既有填充又有描边的对象（导出时是分开写的）
      const previous = entries[entries.length - 1];
      if (
        previous &&
        mergesStroke(previous.draft, draft) &&
        !cut &&
        !previous.cut &&
        previous.softMask === (softMask ?? null)
      ) {
        previous.draft = { ...previous.draft, stroke: (draft as { stroke: Stroke }).stroke } as Draft;
        return;
      }
      // 带箭头的线（导出时是一条缩短的线加一个填充的箭头）：认回成一条带箭头的线
      const arrowed =
        previous && !cut && !previous.cut && previous.softMask === (softMask ?? null)
          ? recoverArrows(previous.draft, draft)
          : null;
      if (arrowed) {
        previous!.draft = arrowed;
        return;
      }
      entries.push({ draft, cut, softMask: softMask ?? null, origin });
    };
    // 连续的几行文字先攒起来，一起拼成段落
    let lines: PdfTextItem[] = [];
    // 当成列表符号的小图形（见 shapeMarker）：没配上对、单独成了一段时还原成图形
    const shapes = new Map<PdfTextItem, PdfPathItem>();
    const flush = (): void => {
      for (const block of groupLines(lines, this.styleOf)) {
        this.cut = null;
        const shape = block.lines.length === 1 ? shapes.get(block.lines[0]!) : undefined;
        if (shape) {
          take(this.pathNode(shape.data, shape.fillRule, shape, parent), shape.softMask, {
            clip: shape.clip,
            data: shape.data,
          });
        } else {
          take(this.textNode(block, parent), block.lines[0]!.softMask, { clip: block.lines[0]!.clip, data: null });
        }
      }
      lines = [];
      shapes.clear();
    };
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      if (item.kind === 'text' && this.editable(item)) {
        lines.push(item);
        continue;
      }
      // 竖排的一列：单独成一个竖排的文本节点
      if (item.kind === 'text' && this.verticalEditable(item)) {
        flush();
        this.cut = null;
        take(this.verticalTextNode(item, parent), item.softMask, { clip: item.clip, data: null });
        continue;
      }
      const next = items[i + 1];
      if (item.kind === 'path' && next?.kind === 'text' && this.editable(next)) {
        const marker = shapeMarker(item, next);
        if (marker) {
          // 同样的图形共用一个字形轮廓，字形库里只存一份
          const glyph = marker.glyphs[0]!;
          const key = Array.from(glyph.outline, (v) => Math.round(v * 1000)).join(',');
          let outline = this.shapeOutlines.get(key);
          if (!outline) this.shapeOutlines.set(key, (outline = glyph.outline));
          marker.glyphs[0] = { ...glyph, outline };
          shapes.set(marker, item);
          lines.push(marker);
          continue;
        }
      }
      flush();
      this.cut = null;
      take(await this.convert(item, parent), item.softMask, {
        clip: item.clip,
        data: item.kind === 'path' ? item.data : null,
      });
    }
    flush();

    const drafts = await this.wrapMasks(this.recoverFrames(entries), parent);
    this.place(drafts, parent);
    return drafts.length;
  }

  /**
   * 认回画框：我们导出画框时写成"填充的矩形、按画框的轮廓裁剪的内容、描边的矩形"三样（没有填充或描边时少一样）。
   * 读回来时里面的东西有的按裁剪切过、有的整个在里面没切，看结果认不出来，所以看画每个对象时生效的裁剪：
   * 填充的矩形后面紧跟着一串"裁剪正好是这个矩形的轮廓"的对象（再跟着一个同样的描边矩形）时，合成一个裁剪内容的画框，
   * 里面的东西换到画框的坐标里，不再套按这个轮廓遮的蒙版组。没有填充时从后面的描边矩形往前认。
   * 别的软件画的"背景矩形 + 同样大小的剪切组"也会认成画框，看起来一样，还更好编辑。
   * 里面有东西还要按别的形状裁（裁剪叠了好几层）、软蒙版不一样时不认
   */
  private recoverFrames(entries: readonly Entry[]): Entry[] {
    const out = [...entries];
    const outline = (e: Entry | undefined, part: 'fill' | 'stroke'): PathData | null =>
      e && e.origin.data && plainRect(e.draft, part) ? e.origin.data : null;
    for (let i = 0; i < out.length; i++) {
      let fill: Entry | null = null;
      let data = outline(out[i], 'fill');
      let first = i;
      if (data) {
        fill = out[i]!;
        first = i + 1;
      } else {
        // 没有填充：一串裁剪一样的对象后面跟着描边矩形
        const clip = out[i]!.origin.clip;
        let k = i;
        while (k < out.length && out[k]!.origin.clip === clip && clip) k++;
        data = k > i ? outline(out[k], 'stroke') : null;
        if (!data || (i > 0 && outline(out[i - 1], 'fill'))) continue;
      }
      const bounds = controlBounds(data);
      if (!bounds) continue;
      let end = first;
      while (end < out.length && clipIsOutline(out[end]!.origin.clip, data, bounds)) end++;
      const contents = out.slice(first, end);
      if (contents.length === 0) continue;
      const softMask = (fill ?? contents[0]!).softMask;
      // 里面的东西只按画框裁：要的蒙版组正好是这个轮廓（或者不用裁），软蒙版和外面一样
      if (contents.some((e) => e.softMask !== softMask || (e.cut && !clipIsOutline(e.cut, data, bounds)))) continue;
      const after = out[end];
      const strokeData = outline(after, 'stroke');
      const stroke =
        after &&
        strokeData &&
        sameData(strokeData, data) &&
        after.softMask === softMask &&
        after.cut === (fill?.cut ?? null)
          ? after
          : null;
      if (!fill && !stroke) continue;
      const shape = (fill ?? stroke)!.draft as RectNode;
      const inverse = invert(shape.transform);
      if (!inverse) continue;
      const frame = createNode('frame', {
        parent: shape.parent,
        index: '',
        seq: this.nextSeq('frame'),
        transform: shape.transform,
        size: shape.size,
        cornerRadius: shape.cornerRadius,
        ...(shape.cornerRadii ? { cornerRadii: shape.cornerRadii } : {}),
        ...(shape.cornerStyle ? { cornerStyle: shape.cornerStyle } : {}),
        ...(shape.cornerSmoothing ? { cornerSmoothing: shape.cornerSmoothing } : {}),
        fill: fill ? (fill.draft as RectNode).fill : null,
        stroke: stroke ? (stroke.draft as RectNode).stroke : null,
        clip: true,
      });
      this.place(
        contents.map((e) => ({ ...e.draft, transform: multiply(inverse, e.draft.transform) }) as Draft),
        frame.id,
      );
      const start = fill ? i : first;
      const count = end - start + (stroke ? 1 : 0);
      out.splice(start, count, {
        draft: frame,
        cut: (fill ?? stroke)!.cut,
        softMask,
        origin: { clip: (fill ?? stroke)!.origin.clip, data: null },
      });
      i = start;
    }
    return out;
  }

  /** 把一串节点按顺序放到父节点下面。最后放的这一批记在 lastPlaced 里 */
  private place(drafts: readonly Draft[], parent: NodeId): void {
    const indices = keysBetween(null, null, drafts.length);
    this.lastPlaced = drafts.map((draft, i) => {
      const node = { ...draft, parent, index: indices[i]! } as Draft;
      this.nodes[draft.id] = node;
      this.objects++;
      return node;
    });
  }

  /**
   * 裁剪和软蒙版还原成蒙版组：同一个软蒙版下连续的对象放进一个按亮度（或透明度）遮的蒙版组，
   * 里面同一个裁剪下连续的对象再放进一个按裁剪形状遮的蒙版组。
   * PDF 里常见"先设裁剪，再画一串东西"（比如 Illustrator 的剪切组），这样还原出来的结构也一样
   */
  private async wrapMasks(entries: readonly Entry[], parent: NodeId): Promise<Draft[]> {
    const out: Draft[] = [];
    for (const run of runsBy(entries, (e) => e.softMask)) {
      const softMask = run[0]!.softMask;
      if (!softMask) {
        out.push(...this.clipGroups(run, parent));
        continue;
      }
      const group = createNode('group', {
        parent,
        index: '',
        seq: this.nextSeq('group'),
        mask: softMask.subtype === 'alpha' ? 'alpha' : 'luminance',
      });
      const contents = this.clipGroups(run, group.id);
      // 蒙版里画的东西转成节点，装进一个组放在最上面当蒙版；只有一个对象时直接用它
      const holder = createNode('group', { parent: group.id, index: '', seq: this.nextSeq('group') });
      const count = await this.addItems(softMask.items, holder.id);
      if (count === 0) {
        // 蒙版是空的：读不出它遮了什么，内容照原样放
        this.issues.softMasks += run.length;
        out.push(...contents);
        continue;
      }
      // addItems 最后一次 place 放的就是蒙版组里的直接成员
      const inner = this.lastPlaced;
      let mask: Draft = holder;
      if (inner.length === 1) {
        mask = inner[0]!;
        delete this.nodes[mask.id];
        this.objects--;
      }
      this.place([...contents, mask], group.id);
      out.push(group);
    }
    return out;
  }

  /** 同一个裁剪下连续的对象放进按裁剪形状遮的蒙版组 */
  private clipGroups(entries: readonly Entry[], parent: NodeId): Draft[] {
    const out: Draft[] = [];
    for (const run of runsBy(entries, (e) => e.cut)) {
      const clip = run[0]!.cut;
      const drafts = run.map((e) => e.draft);
      const group = clip ? this.clipGroup(clip, drafts, parent) : null;
      if (group) out.push(group);
      else out.push(...drafts.map((d) => ({ ...d, parent })));
    }
    return out;
  }

  /**
   * 裁剪还原成蒙版组：一个裁剪形状一层，几个形状叠出来的裁剪就一层套一层（交集）。
   * 设过的矩形裁剪比这些形状的范围还小时，最外面再套一层矩形
   */
  private clipGroup(clip: PdfClip, drafts: readonly Draft[], parent: NodeId): Draft | null {
    const shapes = (clip.shapes ?? (clip.shape ? [clip.shape] : [])).filter((s) => isFiniteData(s.data));
    const layers: { data: PathData; fillRule: 'nonzero' | 'evenodd' }[] = [...shapes];
    let reach: Box | null = null;
    for (const shape of shapes) {
      const b = controlBounds(shape.data);
      if (b) reach = reach ? intersectBoxes(reach, b) : b;
    }
    if (!reach || !boxContains(clip, reach, 0.01)) layers.push({ data: boxPath(clip), fillRule: 'nonzero' });

    let contents: Draft[] = [...drafts];
    let group: Draft | null = null;
    for (const layer of layers) {
      const next = createNode('group', { parent, index: '', seq: this.nextSeq('group'), mask: 'shape' });
      const mask = this.shapeNode(layer.data, layer.fillRule, true, {
        parent: next.id,
        index: '',
        blendMode: 'normal',
        fill: solid(rgba(0, 0, 0)),
        stroke: null,
      });
      if (!mask) continue;
      this.place([...contents, mask], next.id);
      contents = [next];
      group = next;
    }
    if (!group) this.issues.clips += drafts.length;
    return group;
  }

  private nextSeq(type: string): number {
    const value = (this.seq.get(type) ?? 0) + 1;
    this.seq.set(type, value);
    return value;
  }

  private async convert(item: PdfItem, parent: NodeId): Promise<Draft | null> {
    switch (item.kind) {
      case 'path':
        return this.pathNode(item.data, item.fillRule, item, parent);
      case 'text':
        // 竖排、描边、没有填充的文字还没法变成可编辑的文本，按原样变成轮廓，节点名就是那段文字
        if (item.glyphs.length > 0)
          return this.pathNode(composeGlyphs(item.glyphs), 'nonzero', item, parent, item.text);
        return this.textNode(groupLines([item], this.styleOf)[0]!, parent);
      case 'image':
        return this.imageNode(item, parent);
      case 'group':
        return item.grid ? this.tableNode(item, item.grid, parent) : this.groupNode(item, parent);
    }
  }

  /**
   * 画了格子线的表格换成自动布局（#189）：表格是竖排的自动布局画框（宽固定、高包住内容），每一行是横排的（高包住内容，
   * 最小是原来的行高），每一格是一个画框（宽固定，在这一行里高度拉齐；自己竖排、包住内容，内边距按字原来离格子边多远），
   * 格子线变成格子的描边（居中画，相邻两格的描边正好叠在同一条线上），铺在格子上的底色变成格子的填充。
   * 改字时那一格变高、这一行跟着变高、下面的行往下挪（排列由编辑器的整理器做）。
   * 生成时直接按排出来的样子摆好（和原来的位置一样），没改字之前看起来不变
   */
  private async tableNode(item: PdfGroupItem, grid: PdfTableGrid, parent: NodeId): Promise<Draft | null> {
    const { xs, ys } = grid;
    const x0 = xs[0]!;
    const y0 = ys[0]!;
    const width = round(xs[xs.length - 1]! - x0);
    const height = round(ys[ys.length - 1]! - y0);
    const stroke: Stroke = { color: grid.line.color, width: round(Math.max(0.1, grid.line.width)) };
    const table = createNode('frame', {
      parent,
      index: '',
      seq: this.nextSeq('frame'),
      transform: [1, 0, 0, 1, round(x0), round(y0)],
      size: [width, height],
      cornerRadius: 0,
      fill: null,
      stroke: null,
      clip: false,
      layout: {
        direction: 'vertical',
        gap: 0,
        padding: [0, 0, 0, 0],
        justify: 'start',
        align: 'start',
        sizing: { h: 'fixed', v: 'hug' },
      },
    });
    this.nodes[table.id] = table;
    // 格子里的字：按中心落在哪一格
    const texts = item.items.flatMap((row) => (row.kind === 'group' ? row.items : [row]));
    const center = (t: PdfItem): [number, number] =>
      t.kind === 'text' ? [t.x + (t.dirX * t.length) / 2, t.y - t.size * 0.3] : [NaN, NaN];
    const rows: Draft[] = [];
    for (let r = 0; r + 1 < ys.length; r++) {
      const rowHeight = round(ys[r + 1]! - ys[r]!);
      const row = createNode('frame', {
        parent: table.id,
        index: '',
        seq: this.nextSeq('frame'),
        transform: [1, 0, 0, 1, 0, round(ys[r]! - y0)],
        size: [width, rowHeight],
        cornerRadius: 0,
        fill: null,
        stroke: null,
        clip: false,
        layout: {
          direction: 'horizontal',
          gap: 0,
          padding: [0, 0, 0, 0],
          justify: 'start',
          align: 'start',
          sizing: { h: 'fixed', v: 'hug' },
        },
        layoutLimits: { minH: rowHeight },
      });
      this.nodes[row.id] = row;
      const cells: Draft[] = [];
      for (const cell of grid.cells.filter((c) => c.row === r).sort((a, b) => a.column - b.column)) {
        const box = cell.box;
        const cellWidth = round(box.x1 - box.x0);
        const frame = createNode('frame', {
          parent: row.id,
          index: '',
          seq: this.nextSeq('frame'),
          transform: [1, 0, 0, 1, round(box.x0 - x0), 0],
          size: [cellWidth, rowHeight],
          cornerRadius: 0,
          fill: cell.fill ? solid(cell.fill) : null,
          stroke,
          clip: false,
          layoutSizing: { h: 'fixed', v: 'fill' },
          layout: {
            direction: 'vertical',
            gap: 0,
            padding: [0, 0, 0, 0],
            justify: 'start',
            align: 'start',
            sizing: { h: 'fixed', v: 'hug' },
          },
        });
        this.nodes[frame.id] = frame;
        const inside = texts.filter((t) => {
          const [cx, cy] = center(t);
          return cx >= box.x0 && cx <= box.x1 && cy >= box.y0 && cy <= box.y1;
        });
        if (inside.length > 0) await this.addItems(inside, frame.id);
        this.fitTableCell(frame.id, [box.x0, ys[r]!], cellWidth, rowHeight);
        cells.push(this.nodes[frame.id]!);
      }
      this.place(cells, row.id);
      rows.push(this.nodes[row.id]!);
    }
    this.place(rows, table.id);
    return this.nodes[table.id]!;
  }

  /**
   * 表格的一格：里面的东西换到格子的坐标里，按原来离格子边多远定内边距（左右一样宽，字填满中间、改字时在格子里折行），
   * 上下按原来的位置留，几段字之间按原来的距离；排出来和原来的位置一样
   */
  private fitTableCell(cellId: NodeId, origin: [number, number], cellWidth: number, rowHeight: number): void {
    const toCell = (t: Matrix): Matrix => [t[0], t[1], t[2], t[3], round(t[4] - origin[0]), round(t[5] - origin[1])];
    const kids = Object.values(this.nodes)
      .filter((n) => n.parent === cellId)
      .sort((a, b) => a.transform[5] - b.transform[5]);
    if (kids.length === 0) return;
    for (const kid of kids) this.nodes[kid.id] = { ...kid, transform: toCell(kid.transform) } as Draft;
    const placed = kids.map((k) => this.nodes[k.id]!);
    const left = Math.max(0, Math.min(...placed.map((n) => n.transform[4])));
    const right = Math.max(...placed.map((n) => n.transform[4] + n.size[0]));
    const inset = round(Math.max(0, Math.min(left, cellWidth - right)));
    const top = Math.max(0, Math.min(...placed.map((n) => n.transform[5])));
    const bottom = Math.max(...placed.map((n) => n.transform[5] + n.size[1]));
    const gaps = placed.slice(1).map((n, i) => n.transform[5] - (placed[i]!.transform[5] + placed[i]!.size[1]));
    const gap = gaps.length > 0 ? round(Math.max(0, gaps.reduce((sum, g) => sum + g, 0) / gaps.length)) : 0;
    const inner = round(Math.max(1, cellWidth - inset * 2));
    let y = round(top);
    for (const node of placed) {
      let next: Draft = {
        ...node,
        transform: [node.transform[0], node.transform[1], node.transform[2], node.transform[3], inset, y],
      } as Draft;
      // 横排的字：宽度填满格子（左右各留 inset），改字时在格子里折行；保真外观按原来的字形照样画（指纹跟着更新）
      if (next.type === 'text' && !next.vertical && !next.onPath && Math.abs(next.transform[1]) < 1e-6) {
        let text: TextNode = {
          ...next,
          sizing: 'fixed',
          size: [inner, next.size[1]],
          layoutSizing: { h: 'fill', v: 'fixed' },
        };
        if (text.appearance) text = { ...text, appearance: { ...text.appearance, basis: textAppearanceBasis(text) } };
        // 字挪了位置（不是从左内边距开始的一行字、几段字之间的距离取了平均）：保真外观的字形挪回原来的位置
        const dx = node.transform[4] - inset;
        const dy = node.transform[5] - y;
        if (text.appearance && (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01)) text = shiftAppearance(text, dx, dy);
        next = text;
      }
      this.nodes[node.id] = next;
      y = round(y + next.size[1] + gap);
    }
    const frame = this.nodes[cellId] as Extract<Draft, { type: 'frame' }>;
    const padBottom = round(Math.max(0, rowHeight - bottom));
    this.nodes[cellId] = {
      ...frame,
      layout: { ...frame.layout!, gap, padding: [round(top), inset, padBottom, inset] },
    } as Draft;
  }

  /**
   * 对象和它的裁剪范围是什么关系：
   * outside 完全在外面，看不见；inside 完全在里面，裁剪不起作用；cut 被裁掉了一部分。
   */
  private clipVerdict(clip: PdfClip | null, bounds: Box): 'outside' | 'inside' | 'cut' {
    if (!clip) return 'inside';
    if (!boxesOverlap(clip, bounds)) return 'outside';
    return clip.exact && boxContains(clip, bounds, 0.01) ? 'inside' : 'cut';
  }

  private pathNode(
    data: PathData,
    rule: 'nonzero' | 'evenodd',
    item: PdfPathItem | PdfTextItem,
    parent: NodeId,
    text?: string,
  ): Draft | null {
    if (!isFiniteData(data)) return null;
    const rough = controlBounds(data);
    if (!rough) return null;
    let stroke = toStroke(item.stroke);
    let fillRule = rule;

    let { clip } = item;
    // 内侧、外侧描边的写法（我们自己导出的就是这样）：两倍宽的描边按自己的形状裁（内侧），或者按"一大块减去自己"裁（外侧）。
    // 还原成一条按内侧、外侧画的描边，不套蒙版组
    const align = stroke && !item.fill && item.kind === 'path' ? strokeAlignFromClip(data, clip) : null;
    if (stroke && align) {
      stroke = { ...stroke, width: round(stroke.width / 2), align };
      clip = null;
    }
    const verdict = this.clipVerdict(clip, grow(rough, stroke ? stroke.width / 2 : 0));
    if (verdict === 'outside') return null;
    if (verdict === 'cut' && clip) {
      // 没旋转的纯色矩形有两种情况可以精确还原：
      // 被矩形裁剪，结果还是矩形；盖住了整个裁剪形状，结果就是那个形状
      const box = stroke ? null : asAxisRect(data);
      if (box && clip.exact) {
        data = boxPath(intersectBoxes(box, clip));
      } else if (box && clip.shape && boxContains(box, clip, 0.01) && isFiniteData(clip.shape.data)) {
        data = clip.shape.data;
        fillRule = clip.shape.fillRule;
      } else {
        // 别的情况交给 addItems：放进一个按裁剪形状遮的蒙版组
        this.cut = clip;
      }
    }

    const node = this.shapeNode(data, fillRule, text === undefined, {
      parent,
      index: '',
      name: text === undefined ? undefined : cleanText(text).slice(0, MAX_NAME) || undefined,
      blendMode: item.blendMode,
      fill: item.fill ? solid(item.fill) : null,
      stroke,
    });
    // 渐变要等形状的位置和大小定下来，才能换算到它的本地坐标里
    let result = node;
    if (result && item.kind === 'path' && item.gradient && 'fill' in result) {
      const fill = gradientFill(item.gradient, result.transform, result.size);
      if (fill) result = { ...result, fill } as Draft;
      else this.issues.gradients++;
    }
    // 渐变描边：同样按形状的外框换算
    if (result && item.stroke?.gradient && 'stroke' in result && result.stroke) {
      const gradient = gradientFill(item.stroke.gradient, result.transform, result.size);
      if (gradient) result = { ...result, stroke: { ...result.stroke, gradient } } as Draft;
      else this.issues.gradients++;
    }
    return result;
  }

  /**
   * 用一条路径建一个形状节点。recognize 不为 false 时，能认出来的就还原成矩形、圆角矩形、椭圆，
   * 这样用户拿到的是可以直接改大小、改圆角的形状，而不是一堆锚点；传 'upright' 表示不接受旋转过的矩形。
   */
  private shapeNode(
    data: PathData,
    fillRule: 'nonzero' | 'evenodd',
    recognize: boolean | 'upright',
    common: {
      parent: NodeId;
      index: string;
      name?: string;
      blendMode: BlendMode;
      fill: Fill | null;
      stroke: Stroke | null;
    },
  ): Draft | null {
    if (recognize) {
      const frame = asRectangle(data, common.stroke !== null);
      if (frame && (frame.axisAligned || recognize !== 'upright')) {
        const t = frame.transform;
        return createNode('rect', {
          ...common,
          seq: this.nextSeq('rect'),
          transform: [t[0], t[1], t[2], t[3], round(t[4]), round(t[5])],
          size: [round(frame.width), round(frame.height)],
          cornerRadius: 0,
        });
      }
    }

    const subpaths = toSubpaths(data);
    const bounds = tightBounds(subpaths);
    if (!bounds) return null;
    const size: [number, number] = [round(bounds.x1 - bounds.x0), round(bounds.y1 - bounds.y0)];
    const transform: Matrix = [1, 0, 0, 1, round(bounds.x0), round(bounds.y0)];
    if (recognize) {
      if (asEllipse(subpaths))
        return createNode('ellipse', { ...common, seq: this.nextSeq('ellipse'), transform, size });
      const rounded = asRoundedRect(subpaths);
      if (rounded) {
        const radii = rounded.radii.map(round) as [number, number, number, number];
        const cornerRadius = radii[0];
        const uniform = radii.every((r) => r === cornerRadius);
        return createNode('rect', {
          ...common,
          seq: this.nextSeq('rect'),
          transform,
          size,
          cornerRadius,
          // 四个角不一样（PDF 里只能写成路径）：还原成分别设的四个角
          ...(uniform ? {} : { cornerRadii: radii }),
        });
      }
      // 平滑的圆角（我们自己导出的、Figma 的"圆角平滑"）：还原成带平滑度的圆角矩形
      const smooth = asSmoothRoundedRect(subpaths);
      if (smooth) {
        const radii = smooth.radii;
        const uniform = radii.every((r) => r === radii[0]);
        return createNode('rect', {
          ...common,
          seq: this.nextSeq('rect'),
          transform,
          size,
          cornerRadius: radii[0],
          ...(uniform ? {} : { cornerRadii: radii }),
          cornerSmoothing: smooth.smoothing,
        });
      }
    }
    for (const sub of subpaths) this.anchors += sub.anchors.length;
    return createNode('path', {
      ...common,
      seq: this.nextSeq('path'),
      transform,
      size,
      subpaths: shiftSubpaths(subpaths, -transform[4], -transform[5]),
      fillRule,
    });
  }

  // ───────────── 文字 ─────────────

  /** 能变成可编辑文本的行：横排或者斜着排，只有填充 */
  private editable(item: PdfTextItem): boolean {
    return !item.vertical && item.fill !== null && item.stroke === null;
  }

  /** 能变成可编辑竖排文本的一列：从上往下排（没转过角度），只有填充 */
  private verticalEditable(item: PdfTextItem): boolean {
    return (
      item.vertical &&
      item.fill !== null &&
      item.stroke === null &&
      Math.abs(item.dirX) < 1e-3 &&
      item.dirY > 0.999 &&
      item.text.trim().length > 0
    );
  }

  /**
   * 竖排的一列 → 竖排的文本节点（见 core 的 TextNode.vertical）。PDF 竖排时每个字的原点在字框顶边的正中，
   * 一列从上往下排：这一列的中线就是起点的 x，第一个字的字框从起点的 y 开始。竖排文本节点的原点在文本框的右上角，
   * 一列宽 1.2 个字号，所以原点放在中线往右半列宽处。有字形时带上保真外观。
   * 每一列单独一个节点（几列拼成一段还没做）
   */
  private verticalTextNode(item: PdfTextItem, parent: NodeId): Draft | null {
    const size = round(item.size);
    const { text } = item;
    if (!(size > 0) || !isFiniteData([item.x, item.y, item.length])) return null;
    const lineHeight = 1.2;
    const width = round(size * lineHeight);
    const height = round(Math.max(item.length, size));
    const transform: Matrix = [1, 0, 0, 1, round(item.x + width / 2), round(item.y)];
    const verdict = this.clipVerdict(item.clip, {
      x0: item.x - width / 2,
      y0: item.y,
      x1: item.x + width / 2,
      y1: item.y + height,
    });
    if (verdict === 'outside') return null;
    if (verdict === 'cut') this.cut = item.clip;
    const fill = item.fill ?? rgba(0, 0, 0);
    const plain: TextNode = createNode('text', {
      parent,
      index: '',
      seq: this.nextSeq('text'),
      transform,
      size: [width, height],
      blendMode: item.blendMode,
      text,
      style: {
        fontFamily: this.familyFor(item.font),
        fontSize: size,
        fontWeight: fontWeight(item.font),
        lineHeight,
        letterSpacing: 0,
        ...(fontItalic(item.font) ? { italic: true } : {}),
      },
      align: 'left',
      sizing: 'auto',
      vertical: true,
      fill: solid(fill),
    });
    // 按单独一行的块来换算字符级样式和字形（每个字一份样式）
    const styles = item.styles.flatMap((run) => Array.from({ length: run.length }, () => run));
    const block: TextBlock = {
      lines: [item],
      dirX: item.dirX,
      dirY: item.dirY,
      originX: item.x,
      originY: item.y,
      left: 0,
      right: item.length,
      spacing: 0,
      align: 'left',
      text,
      styles,
    };
    const node: TextNode = { ...plain, spans: this.characterSpans(plain, block) };
    const runs = this.glyphRuns(block, transform, fill);
    if (!runs) {
      this.issues.fallbackText++;
      return node;
    }
    return { ...node, appearance: { runs, basis: textAppearanceBasis(node), baseline: 0 } };
  }

  /**
   * 文字用的字体：有内嵌字体时西文字体就是它（先记一个占位的名字，生成完把字体文件放进资源库后换成 "asset:资源 id"，
   * 改字之后照样用原来的字体，原字体里没有的字依次落到中文字体、后备字体），中文字体还是替代的；没有内嵌字体时按类别换成替代字体
   */
  private familyFor(font: PdfTextFont): FontPair {
    const fallback = this.fonts[fontCategory(font)];
    if (!font.embedded) {
      const name = font.name.replace(/^[A-Z]{6}\+/, '');
      const found = name ? this.findFont?.(name) : null;
      if (!found) return fallback;
      return isCjkFamily(found) ? { latin: fallback.latin, cjk: found } : { latin: found, cjk: fallback.cjk };
    }
    const key = `embedded:${font.embedded}`;
    this.embeddedFamilies.set(key, fallback.latin);
    return { latin: key, cjk: fallback.cjk };
  }

  /** 字体的类别和粗细：不同的不拼成一段 */
  private readonly styleOf = (item: PdfTextItem): string =>
    `${fontCategory(item.font)}/${fontWeight(item.font) >= 600 ? 'bold' : 'regular'}`;

  private library(font: string): Library {
    let library = this.libraries.get(font);
    if (!library) {
      library = {
        key: `font:${font}`,
        index: new Map(),
        outlines: [],
        text: [],
        advances: [],
        chars: [],
        fontData: null,
        fontUnicode: null,
      };
      this.libraries.set(font, library);
    }
    return library;
  }

  /**
   * 一段文字 → 文本节点。
   * 节点的本地坐标系跟着文字方向走（斜着排的文字就是转过角度的文本框），左上角是文本框的左上角。
   * 有字形的时候带上保真外观：每个字形在本地坐标里的位置，改动之前按它们画。
   */
  private textNode(block: TextBlock, parent: NodeId): Draft | null {
    const first = block.lines[0]!;
    const size = round(first.size);
    const { text, dirX, dirY } = block;
    const numbers = [block.originX, block.originY, dirX, dirY, block.left, block.right, block.spacing, size];
    if (!text || !(size > 0) || !isFiniteData(numbers)) return null;

    const count = block.lines.length;
    const lineHeight = count > 1 ? Math.min(4, Math.max(0.8, round(block.spacing / size))) : 1.2;
    const width = round(Math.max(block.right - block.left, size * 0.5));
    // 列表项之间多出来的距离是段前距，也算进高度
    const itemSpace = round(block.itemSpace ?? 0);
    const items = block.list?.length ?? 0;
    const height = round(
      (count > 1 ? block.spacing * (count - 1) + lineHeight * size : lineHeight * size) +
        itemSpace * Math.max(0, items - 1),
    );
    const baseline = round(size * ((lineHeight - (ASCENT + DESCENT)) / 2 + ASCENT));
    // 文本框左上角：从第一行基线的起点沿文字方向走到最左边，再往上退一个"顶边到基线"的距离
    const transform: Matrix = [
      fine(dirX),
      fine(dirY),
      fine(-dirY),
      fine(dirX),
      round(block.originX + dirX * block.left + dirY * baseline),
      round(block.originY + dirY * block.left - dirX * baseline),
    ];

    const corners = [
      [0, 0],
      [width, 0],
      [0, height],
      [width, height],
    ].map(([x, y]) => [
      transform[0] * x! + transform[2] * y! + transform[4],
      transform[1] * x! + transform[3] * y! + transform[5],
    ]);
    const bounds: Box = {
      x0: Math.min(...corners.map((c) => c[0]!)),
      y0: Math.min(...corners.map((c) => c[1]!)),
      x1: Math.max(...corners.map((c) => c[0]!)),
      y1: Math.max(...corners.map((c) => c[1]!)),
    };
    const verdict = this.clipVerdict(first.clip, bounds);
    if (verdict === 'outside') return null;
    if (verdict === 'cut') this.cut = first.clip;

    const font = first.font;
    const fill = first.fill ?? rgba(0, 0, 0);
    let plain: TextNode = createNode('text', {
      parent,
      index: '',
      seq: this.nextSeq('text'),
      transform,
      size: [width, height],
      blendMode: first.blendMode,
      text,
      style: {
        fontFamily: this.familyFor(font),
        fontSize: size,
        fontWeight: fontWeight(font),
        lineHeight,
        letterSpacing: 0,
        ...(fontItalic(font) ? { italic: true } : {}),
      },
      align: block.align,
      // 每项只有一行的列表和单独一行的字一样按内容定宽：换成我们的字体后稍宽一点也不会折行
      sizing: count > 1 && items < count ? 'fixed' : 'auto',
      fill: solid(fill),
    });
    // 列表：每一项一段，符号由列表生成
    const paragraphs = block.list
      ? normalizeParagraphs(listParagraphs(block.list, itemSpace), block.list.length, plain)
      : undefined;
    if (paragraphs) plain = { ...plain, paragraphs };
    // 和这一段主要样式不同的字（加粗或换色的词、换了字体的字、上标）变成字符级样式
    let node: TextNode = { ...plain, spans: this.characterSpans(plain, block) };
    // 用渐变填的字：换算到文本框里，成为渐变文字
    if (first.gradient) {
      const fillGradient = gradientFill(first.gradient, transform, [width, height]);
      if (fillGradient) node = { ...node, fillGradient };
      else this.issues.gradients++;
    }

    const runs = this.glyphRuns(block, transform, fill);
    if (!runs) {
      // PDF 没有内嵌字体，拿不到字形：只能用我们的字体重排，样子会有出入
      this.issues.fallbackText++;
      return node;
    }
    return { ...node, appearance: { runs, basis: textAppearanceBasis(node), baseline } };
  }

  /**
   * 每个字的字体、字号、颜色 → 字符级样式。同一段样式只换算一次。
   * 空格的样式不可靠（PDF 里常常根本没画空格，是导入时按间距补出来的），所以：
   * 前后的字样式相同时跟着它们（加粗的一句话中间的空格也加粗），不同时用整段的默认样式
   */
  private characterSpans(node: TextNode, block: TextBlock): TextSpan[] | undefined {
    const size = node.style.fontSize;
    const memo = new Map<PdfTextStyleRun, Partial<CharacterStyle>>();
    const per = block.styles.map((run) => {
      let style = memo.get(run);
      if (!style) {
        // 字号只差一点点的是同一个字号，免得浮点误差造出一堆区间
        const runSize = Math.abs(run.size - size) <= size * 0.02 ? size : round(run.size);
        // 比正文小、基线抬高（降低）了一截的是上标（下标）：字号记正文的，画的时候按上标缩小、抬高
        const rise = run.rise ?? 0;
        const script =
          run.size < size * 0.9 && Math.abs(rise) > size * 0.12
            ? rise > 0
              ? ('super' as const)
              : ('sub' as const)
            : null;
        style = {
          fontFamily: this.familyFor(run.font),
          fontWeight: fontWeight(run.font),
          italic: fontItalic(run.font),
          fontSize: script ? size : runSize,
          color: run.fill ?? node.fill?.color ?? null,
          ...(script ? { script } : {}),
        };
        memo.set(run, style);
      }
      return style;
    });
    const text = node.text;
    const styles = per.map((style, i) => {
      if (!/\s/.test(text[i] ?? '')) return style;
      let before: Partial<CharacterStyle> | null = null;
      for (let k = i - 1; k >= 0 && !before; k--) if (!/\s/.test(text[k]!)) before = per[k] ?? null;
      let after: Partial<CharacterStyle> | null = null;
      for (let k = i + 1; k < text.length && !after; k++) if (!/\s/.test(text[k]!)) after = per[k] ?? null;
      return before && before === after ? before : null;
    });
    return spansFromStyles(node, styles);
  }

  /**
   * 把一段文字里每个字形的位置换算到文本框的本地坐标，按字形库和大小方向分组。
   * 只把前后紧挨着的字形分进同一组，组的先后就是原文件里画字的顺序：
   * 导出 PDF 时按这个顺序写，复制出来的文字才不会乱（中英文混排的一行字就是好几组交替出现）。
   */
  private glyphRuns(block: TextBlock, transform: Matrix, fill: Color): GlyphRun[] | null {
    const inverse = invert(transform);
    if (!inverse) return null;
    const runs: {
      key: string;
      library: string;
      matrix: [number, number, number, number];
      glyphs: number[];
      color?: Color;
    }[] = [];
    // 列表符号不是文字的一部分，但改字之前照原样画
    const sources = [...block.lines.map((line) => line.glyphs), block.markerGlyphs ?? []];
    for (const glyphs of sources) {
      for (const glyph of glyphs) {
        const library = this.library(glyph.font);
        let index = library.index.get(glyph.outline);
        if (index === undefined) {
          if (!isGlyphPath(glyph.outline)) continue;
          index = library.outlines.length;
          library.outlines.push(glyph.outline);
          // 和文本内容一样把部首码位换回普通汉字，导出的 PDF 里才搜得到"小""页"这样的字。
          // 不知道是什么字的（猜不出来，见 glyph-guess.ts）记成空的，不把解析库凑的控制字符写进字体的映射表
          library.text.push(glyph.unknown ? '' : plainHanzi(glyph.text).slice(0, 32));
          library.advances.push(Number.isFinite(glyph.advance) ? glyph.advance : 0);
          library.chars.push(glyph.char ?? '');
          library.index.set(glyph.outline, index);
        }
        if (glyph.fontData && !library.fontData) library.fontData = glyph.fontData;
        if (glyph.fontUnicode && !library.fontUnicode) library.fontUnicode = glyph.fontUnicode;
        const local = multiply(inverse, glyph.matrix);
        if (!isFiniteData(local)) continue;
        const matrix: [number, number, number, number] = [
          fine(local[0]),
          fine(local[1]),
          fine(local[2]),
          fine(local[3]),
        ];
        // 和节点填充色不同的字（一行里换了颜色的词）单独成组，记下自己的颜色
        const color = glyph.fill && !sameColor(glyph.fill, fill) ? glyph.fill : undefined;
        const key = `${library.key}|${matrix.join(',')}|${color ? `${color.r},${color.g},${color.b},${color.a}` : ''}`;
        let run = runs[runs.length - 1];
        if (run?.key !== key) runs.push((run = { key, library: library.key, matrix, glyphs: [], color }));
        run.glyphs.push(index, round(local[4]), round(local[5]));
        // 按轮廓画的字每一帧每个点都要算一遍，按点数记进总量；用内嵌字体画的字有字形缓存，不算
        if (!glyph.fontData) this.anchors += pointCount(glyph.outline);
      }
    }
    return runs.length > 0
      ? runs.map(({ library, matrix, glyphs, color }) =>
          color ? { library, matrix, glyphs, color } : { library, matrix, glyphs },
        )
      : null;
  }

  private async imageNode(item: PdfImageItem, parent: NodeId): Promise<Draft | null> {
    const m = item.matrix;
    if (!isFiniteData(m)) return null;
    const width = Math.hypot(m[0], m[1]);
    const height = Math.hypot(m[2], m[3]);
    if (width < 1e-6 || height < 1e-6) return null;
    const xs = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]];
    const ys = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]];
    const bounds: Box = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
    const { clip } = item;
    const verdict = this.clipVerdict(clip, bounds);
    if (verdict === 'outside') return null;

    const assetId = await this.assetFor(item.source, item.tint);
    if (!assetId) {
      this.issues.images++;
      return null;
    }
    const common = {
      parent,
      index: '',
      opacity: Math.min(1, Math.max(0, item.opacity)),
      blendMode: item.blendMode,
      stroke: null,
    };
    const whole: ImageFill = { type: 'image', assetId, fit: 'stretch' };

    if (verdict === 'cut' && clip) {
      // 图片被裁掉了一部分——PDF 里"图片放在框里"就是这么表达的。
      // 我们的图片本来就是形状的填充，可以在形状里缩放和移动，所以能原样还原：
      // 形状是裁剪的范围（矩形，或者圆、圆角矩形等任意形状），图片在里面放大并移到原来的位置。
      // 只处理没有旋转、没有被拉变形的图片。
      const upright = m[0] > 0 && m[3] > 0 && Math.abs(m[1]) < width * 1e-4 && Math.abs(m[2]) < height * 1e-4;
      const scaleX = width / item.source.width;
      const scaleY = height / item.source.height;
      const undistorted = Math.abs(scaleX - scaleY) <= Math.max(scaleX, scaleY) * 0.01;
      if (upright && undistorted && clip.exact) {
        const box = intersectBoxes(bounds, clip);
        if (box.x1 - box.x0 > 1e-3 && box.y1 - box.y0 > 1e-3) {
          return createNode('rect', {
            ...common,
            seq: this.nextSeq('rect'),
            transform: [1, 0, 0, 1, round(box.x0), round(box.y0)],
            size: [round(box.x1 - box.x0), round(box.y1 - box.y0)],
            cornerRadius: 0,
            fill: { ...whole, ...placeInBox(bounds, box) },
          });
        }
      } else if (
        upright &&
        undistorted &&
        clip.shape &&
        boxContains(bounds, clip, 0.01) &&
        isFiniteData(clip.shape.data)
      ) {
        const shape = this.shapeNode(clip.shape.data, clip.shape.fillRule, 'upright', { ...common, fill: whole });
        if (shape && (shape.type === 'rect' || shape.type === 'ellipse' || shape.type === 'path')) {
          const [x, y] = [shape.transform[4], shape.transform[5]];
          const box = { x0: x, y0: y, x1: x + shape.size[0], y1: y + shape.size[1] };
          return { ...shape, opacity: common.opacity, fill: { ...whole, ...placeInBox(bounds, box) } };
        }
      }
      this.cut = clip;
    }

    return createNode('rect', {
      ...common,
      seq: this.nextSeq('rect'),
      transform: [m[0] / width, m[1] / width, m[2] / height, m[3] / height, round(m[4]), round(m[5])],
      size: [round(width), round(height)],
      cornerRadius: 0,
      fill: whole,
    });
  }

  private async groupNode(item: PdfGroupItem, parent: NodeId): Promise<Draft | null> {
    const group = createNode('group', {
      parent,
      index: '',
      seq: this.nextSeq('group'),
      name: item.name?.slice(0, MAX_NAME) || undefined,
      opacity: Math.min(1, Math.max(0, item.opacity)),
      blendMode: item.blendMode,
      ...(item.hidden ? { visible: false } : {}),
    });
    const before = this.objects;
    // 图层里和整页一样认表格（整页的只看最外面一层）
    const added = await this.addItems(item.layer ? detectTables(item.items) : item.items, group.id);
    if (added === 0) {
      this.objects = before;
      return null;
    }
    if (item.cells) this.fitCells(group.id, item.cells);
    return group;
  }

  /**
   * 表格一行里的字：宽度固定成所在格子的宽度（左右留一样的边），改字时在格子里折行，不会伸到旁边的格子里。
   * 保真外观按原来的字形照样画（指纹跟着更新）
   */
  private fitCells(rowId: NodeId, cells: readonly Box[]): void {
    for (const [id, node] of Object.entries(this.nodes)) {
      if (node.parent !== rowId || node.type !== 'text' || node.vertical) continue;
      const [a, b, , , x, y] = node.transform;
      if (Math.abs(b) > 1e-6 || a <= 0) continue;
      const cx = x + node.size[0] / 2;
      const cy = y + node.size[1] / 2;
      const cell = cells.find((c) => cx >= c.x0 && cx <= c.x1 && cy >= c.y0 && cy <= c.y1);
      if (!cell) continue;
      const inset = Math.max(1, x - cell.x0);
      const width = round(cell.x1 - inset - x);
      if (!(width > 1) || width < node.size[0] - 0.5) continue;
      let text: TextNode = { ...node, sizing: 'fixed', size: [width, node.size[1]] };
      if (text.appearance) text = { ...text, appearance: { ...text.appearance, basis: textAppearanceBasis(text) } };
      this.nodes[id] = text;
    }
  }

  /** 把一张图片编码后放进资源库，返回资源 id。同一张图片只处理一次 */
  private assetFor(source: PdfImageSource, tint: Color | null): Promise<string | null> {
    let variants = this.encoded.get(source);
    if (!variants) this.encoded.set(source, (variants = new Map()));
    const key = tint ? `${tint.r},${tint.g},${tint.b}` : '';
    let pending = variants.get(key);
    if (!pending) {
      pending = this.encode(source, tint).catch(() => null);
      variants.set(key, pending);
    }
    return pending;
  }

  private async encode(source: PdfImageSource, tint: Color | null): Promise<string | null> {
    if (!(source.width >= 1 && source.height >= 1) || source.width * source.height > 2 ** 28) return null;
    let image = toPixels(source, tint);
    if (!image) return null;
    const factor = Math.ceil(Math.max(image.width, image.height) / this.maxImageSide);
    if (factor > 1) image = downscale(image, factor);
    const bytes = encodePng(image.width, image.height, image.data, image.channels);
    const meta = await this.assets.add(bytes, { mime: 'image/png', width: image.width, height: image.height });
    return meta.id;
  }
}

/**
 * 两倍宽的描边裁成内侧、外侧的那种写法：裁剪就是这条路径自己时是内侧；裁剪是"一个盖住它的矩形加上这条路径"、
 * 按奇偶规则（矩形减去路径）时是外侧。别的裁剪返回 null
 */
function strokeAlignFromClip(data: PathData, clip: PdfClip | null): 'inside' | 'outside' | null {
  if (!clip || clip.shapes) return null;
  // 矩形的裁剪只记成正好的包围盒（不带 shape）：路径是同一个横平竖直的矩形时也是内侧
  const box = clip.exact && !clip.shape ? asAxisRect(data) : null;
  if (
    box &&
    [box.x0 - clip.x0, box.y0 - clip.y0, box.x1 - clip.x1, box.y1 - clip.y1].every((d) => Math.abs(d) < 1e-3)
  ) {
    return 'inside';
  }
  const shape = clip.shape;
  if (!shape) return null;
  if (sameData(shape.data, data)) return 'inside';
  // 外侧：开头是一个矩形（移动、三条直线、闭合，13 个数），后面正好是这条路径，矩形包住了路径
  const head = 13;
  if (shape.fillRule !== 'evenodd' || shape.data.length !== data.length + head) return null;
  const rect = shape.data.slice(0, head);
  if (rect[0] !== MOVE || rect[3] !== LINE || rect[6] !== LINE || rect[9] !== LINE || rect[12] !== CLOSE) return null;
  if (!sameData(shape.data.slice(head), data)) return null;
  const xs = [rect[1]!, rect[4]!, rect[7]!, rect[10]!];
  const ys = [rect[2]!, rect[5]!, rect[8]!, rect[11]!];
  const bounds = controlBounds(data);
  if (!bounds) return null;
  return Math.min(...xs) <= bounds.x0 &&
    Math.max(...xs) >= bounds.x1 &&
    Math.min(...ys) <= bounds.y0 &&
    Math.max(...ys) >= bounds.y1
    ? 'outside'
    : null;
}

/** 两段路径数据一样（数差不到千分之一） */
function sameData(a: ArrayLike<number>, b: ArrayLike<number>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (Math.abs(a[i]! - b[i]!) > 1e-3) return false;
  return true;
}

/** 只有填充（或者只有描边）、没有特效的矩形：画框的底或者边 */
function plainRect(draft: Draft, part: 'fill' | 'stroke'): boolean {
  if (draft.type !== 'rect' || draft.opacity !== 1 || draft.blendMode !== 'normal') return false;
  if ((draft.effects?.length ?? 0) > 0) return false;
  return part === 'fill' ? draft.fill !== null && draft.stroke === null : draft.fill === null && draft.stroke !== null;
}

/**
 * 画一个对象时生效的裁剪是不是正好是这个轮廓（页面坐标）：范围一样，矩形的轮廓是"正好是这个矩形"的裁剪，
 * 别的形状（圆角、转过角度）是同样的路径。叠了好几层裁剪的不算
 */
function clipIsOutline(clip: PdfClip | null, data: PathData, bounds: Box): boolean {
  if (!clip) return false;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
  if (
    !near(clip.x0, bounds.x0) ||
    !near(clip.y0, bounds.y0) ||
    !near(clip.x1, bounds.x1) ||
    !near(clip.y1, bounds.y1)
  ) {
    return false;
  }
  if (clip.shapes && clip.shapes.length > 1) return false;
  const shape = clip.shape ?? clip.shapes?.[0];
  if (!shape) return clip.exact && asAxisRect(data) !== null;
  return sameData(shape.data, data);
}

/**
 * 后一个是不是前一个的内侧、外侧描边：前一个只有填充、后一个只有内侧或外侧的描边，两个是同一种形状、位置大小和几何都一样
 */
function mergesStroke(previous: Draft, next: Draft): boolean {
  if (previous.type !== next.type) return false;
  const a = previous as Draft & { fill?: unknown; stroke?: Stroke | null };
  const b = next as Draft & { fill?: unknown; stroke?: Stroke | null };
  if (!a.fill || a.stroke || b.fill || !b.stroke?.align || b.stroke.align === 'center') return false;
  const shape = (d: Draft): string =>
    JSON.stringify([
      d.transform,
      d.size,
      (d as { subpaths?: unknown }).subpaths,
      (d as { cornerRadius?: unknown }).cornerRadius,
      (d as { cornerRadii?: unknown }).cornerRadii,
      d.blendMode,
    ]);
  return shape(previous) === shape(next);
}
