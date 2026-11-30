import { Gunzip } from 'fflate';
import {
  AssetStore,
  BLEND_MODES,
  DOCUMENT_VERSION,
  IDENTITY,
  MAX_DASH_SEGMENTS,
  applyToPoint,
  arrowMetrics,
  createId,
  createNode,
  encodedImageSize,
  invert,
  keysBetween,
  multiply,
  normalizeStops,
  solid,
  spansFromStyles,
  toSubpaths,
  translation,
  validateDocument,
  type ArrowHead,
  type Asset,
  type BlendMode,
  type CharacterStyle,
  type Color,
  type DocumentData,
  type Effect,
  type Fill,
  type FrameNode,
  type GradientFill,
  type GroupNode,
  type ImageFill,
  type MaskMode,
  type Matrix,
  type NodeId,
  type RectNode,
  type SceneNode,
  type SolidFill,
  type Stroke,
  type Subpath,
  type TextNode,
} from '@shiba/core';
import { recoverArrows } from '../pdf/arrows';
import { ASCENT, DESCENT, gradientFill } from '../pdf/build';
import {
  familyCategory,
  fontItalic,
  fontWeight,
  isCjkFamily,
  type FontChoices,
  type FontLookup,
  type FontPair,
} from '../pdf/fonts';
import {
  asEllipse,
  asRectangle,
  asRoundedRect,
  asSmoothRoundedRect,
  controlBounds,
  shiftSubpaths,
  tightBounds,
  transformPath,
} from '../pdf/geometry';
import { CLOSE, LINE, MOVE, QUAD, type Box, type PathData, type PdfGradient, type PdfTextFont } from '../pdf/ir';
import { XmlError, parseXml, type XmlElement } from '../xml';
import { parseCssColor } from './color';
import { localName, matchSelector, parseDeclarations, parseStyleSheet, type CssRule, type Declarations } from './css';
import { SvgImportError } from './errors';
import { MAX_SVG_BYTES } from './sniff';
import { applyColorMatrix, type ColorMatrix } from './color-matrix';
import { readFilter } from './filters';
import { markerVertices } from './markers';
import { parseSpreadMethod, spreadGradient, type SpreadMethod } from './spread';
import {
  ellipseData,
  parseAspectRatio,
  parseLength,
  parseLengthList,
  parsePathData,
  parsePoints,
  parseTransform,
  parseViewBox,
  rectData,
  viewBoxTransform,
  type AspectRatio,
} from './geometry';
import {
  DEFAULT_STYLE,
  PRESENTATION_ATTRIBUTES,
  computeStyle,
  parseOpacity,
  urlId,
  type Paint,
  type Style,
} from './style';

/**
 * 打开 SVG：每个图形变成可以编辑的对象。
 *
 * 矩形、圆、椭圆还原成矩形、椭圆（转过角度的照样是，只是带着旋转）；路径、折线、多边形是钢笔路径，
 * 其中正好是矩形、椭圆、圆角矩形（包括有平滑度的）的也还原成对应的形状；<g> 是编组，<use> 引用的东西复制一份；
 * 填充、描边（虚线、端点、拐角）、不透明度、混合模式、线性和径向渐变照原样；clip-path 是按形状遮的蒙版组，
 * <mask> 是按亮度或透明度遮的蒙版组；滤镜里认得出来的投影、内阴影、模糊变成效果；<text> 是可以改的文字；
 * <image> 里内嵌的图片（data: 地址）是填了图片的矩形，内嵌的 SVG 图片也照样拆开。
 *
 * 我们自己导出的 SVG 读回来尽量和原来一样：画框（填充、按画框裁剪的内容、描边三件）认回画框，
 * 箭头（一条描边的线加一个填充的箭头）认回带箭头的线，平滑的圆角认回平滑度，画板的背景认回画板的填充。
 *
 * 坐标：1 个文档单位是 1 个 CSS 像素；viewBox 按 preserveAspectRatio 放进 width × height 里。
 * 变换都乘进去，编组自己不带变换（和打开 PDF 一样），形状的位置、大小是画板上的。
 * 文件是不可信的输入：大小、元素个数、<use> 的层数有上限，不读外部的文件（链接的图片跳过、记在报告里），
 * 不展开文档类型声明里的实体，最后整份文档过一遍校验
 */

export interface SvgImportIssues {
  /** 认不出来的滤镜（已去掉，或者只保留了认得的那部分） */
  filters: number;
  /** 图案填充：太多格、描边和文字上的（已去掉，或者换成后备的颜色） */
  patterns: number;
  /** 链接到外部文件、读不出来的图片（已跳过） */
  images: number;
  /** 近似处理的文字：找不到路径的沿路径文字、只有描边的 */
  text: number;
  /** 不支持的元素：foreignObject、视频这些（已跳过） */
  elements: number;
  /** SMIL 动画（<animate> 这些，已跳过，画的是动画开始前的样子） */
  animations: number;
}

export interface SvgImportReport {
  /** 一共多少个对象（编组不算） */
  objects: number;
  width: number;
  height: number;
  issues: SvgImportIssues;
}

export interface SvgImportResult {
  document: DocumentData;
  assets: Asset[];
  report: SvgImportReport;
  /** 放内容的画板 */
  board: NodeId;
}

export interface SvgImportOptions {
  /** 文字换用的字体，按无衬线、衬线、等宽分类（同打开 PDF）。省略的类别用无衬线那组 */
  fonts?: Partial<FontChoices>;
  /** 我们有的字体家族：SVG 里写的字体正好是其中之一时直接用它（比如自己导出的 Inter） */
  families?: readonly string[];
  /** 宿主看看手里有没有这个字体（本机装的、文档里带的），有就直接用，见 FontLookup */
  findFont?: FontLookup;
  /**
   * 列表里的字体我们都没有时保留原来的名字（宿主显示时换成替代字体，以后装上了这个字体自动换回来）；
   * 省略时按类别换成 fonts 里的替代字体
   */
  keepMissingFonts?: boolean;
  /** 画板的名字（SVG 里没有 <title> 时用，一般是文件名） */
  name?: string;
  /** 用户的语言（<switch> 按 systemLanguage 挑子元素时用），比如 zh-CN。省略是 en */
  language?: string;
}

/** 图案最多铺多少格、一共最多生成多少个对象（太多时换成后备的颜色） */
const MAX_PATTERN_TILES = 400;
const MAX_PATTERN_OBJECTS = 4000;
/** SMIL 动画的元素 */
const ANIMATION_TAGS = new Set(['animate', 'animateTransform', 'animateMotion', 'animateColor', 'set']);

/** 最多生成多少个节点：<use> 一层层引用可以把很小的文件撑得很大 */
const MAX_NODES = 200_000;
/** <use> 最多套几层、内嵌的 SVG 图片最多套几层 */
const MAX_USE_DEPTH = 16;
const MAX_NESTED_SVG = 3;
/** 内嵌图片合计最多多少字节 */
const MAX_IMAGE_BYTES = 256 * 1024 * 1024;
const MAX_NAME = 80;
const MAX_COORDINATE = 1e7;
const DEFAULT_PAIR: FontPair = { latin: 'Inter', cjk: 'Noto Sans SC' };

/** 会画出东西、要转换的元素 */
const RENDERED = new Set([
  'g',
  'a',
  'svg',
  'switch',
  'use',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'path',
  'text',
  'image',
]);
/** 认得、但画不了的元素：跳过并记一笔 */
const UNSUPPORTED = new Set(['foreignObject', 'video', 'audio', 'iframe', 'canvas']);
const SHAPES = new Set(['rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path']);

/** 自动生成、没有意义的 id（不拿来当图层名） */
const GENERATED_ID =
  /^(?:path|rect|circle|ellipse|line|polyline|polygon|g|group|text|tspan|image|use|svg|layer|defs|clip|clippath|mask|lineargradient|radialgradient|gradient|filter|pattern|symbol|a|shape|vector|paint\d*_linear|paint\d*_radial)[-_]?\d+(?:[-_]\d+)*$|^(?:clip|filter|mask|paint|pattern|image)\d+(?:_\w+)?$|^[a-z]?\d+$|^SVGID_\d+_?$/i;

const round = (v: number): number => Math.round(v * 1000) / 1000 || 0;

interface Draft {
  node: SceneNode;
  children?: Draft[];
}

interface Ctx {
  /** 当前元素的用户坐标 → 画板坐标 */
  ctm: Matrix;
  style: Style;
  /** 百分比长度的参照：最近的视口（viewBox）的宽高 */
  viewport: { w: number; h: number };
  /** 正在展开的 <use> 引用（防止自己引用自己） */
  uses: readonly string[];
}

type Geometry =
  | { kind: 'rect'; x: number; y: number; w: number; h: number; rx: number; ry: number }
  | { kind: 'ellipse'; cx: number; cy: number; rx: number; ry: number }
  | { kind: 'path'; data: PathData };

/** 几个 SVG（外面的和内嵌在图片里的）共用的状态 */
interface Shared {
  assets: AssetStore;
  issues: SvgImportIssues;
  options: SvgImportOptions;
  fonts: FontChoices;
  families: Map<string, string>;
  seq: Record<string, number>;
  nodes: number;
  imageBytes: number;
  /** 还没放进资源库的图片：节点里先写占位的 id，最后统一换成真的 */
  pendingImages: Map<string, { bytes: Uint8Array; mime: string; width: number; height: number }>;
}

// ───────────── 入口 ─────────────

/** 把 SVG 文件的内容（文字，或者 .svg / .svgz 的字节）转成一份文档 */
export async function importSvg(input: string | Uint8Array, options: SvgImportOptions = {}): Promise<SvgImportResult> {
  const source = typeof input === 'string' ? input : decodeSvgBytes(input);
  if (source.length > MAX_SVG_BYTES) throw new SvgImportError('tooLarge');
  const sans = options.fonts?.sans ?? DEFAULT_PAIR;
  const shared: Shared = {
    assets: new AssetStore(),
    issues: { filters: 0, patterns: 0, images: 0, text: 0, elements: 0, animations: 0 },
    options,
    fonts: { sans, serif: options.fonts?.serif ?? sans, mono: options.fonts?.mono ?? sans },
    families: new Map((options.families ?? []).map((f) => [f.toLowerCase(), f])),
    seq: {},
    nodes: 0,
    imageBytes: 0,
    pendingImages: new Map(),
  };
  const reader = new SvgReader(parseRoot(source), shared, 0);
  const { drafts, width, height, background, title } = reader.document();
  if (countObjects(drafts) === 0 && !background) throw new SvgImportError('empty');

  // 图片放进资源库，换掉占位的 id
  const ids = new Map<string, string>();
  for (const [key, image] of shared.pendingImages) {
    const meta = await shared.assets.add(image.bytes, {
      mime: image.mime,
      width: image.width,
      height: image.height,
      name: '',
    });
    ids.set(key, meta.id);
  }

  const nodes: Record<NodeId, SceneNode> = {};
  const root = createNode('page', { parent: null, index: 'a0', seq: 1 });
  nodes[root.id] = root;
  const board = createNode('artboard', {
    parent: root.id,
    index: 'a0',
    seq: 1,
    name: (title || options.name || '').slice(0, MAX_NAME) || undefined,
    size: [round(width), round(height)],
    fill: background,
    deck: null,
  });
  nodes[board.id] = board;
  const place = (list: Draft[], parent: NodeId): void => {
    const keys = keysBetween(null, null, list.length);
    list.forEach((draft, i) => {
      let node = { ...draft.node, parent, index: keys[i]! } as SceneNode;
      if ('fill' in node && node.fill?.type === 'image') {
        const fill = node.fill;
        node = { ...node, fill: { ...fill, assetId: ids.get(fill.assetId) ?? fill.assetId } } as SceneNode;
      }
      nodes[node.id] = node;
      if (draft.children) place(draft.children, node.id);
    });
  };
  place(drafts, board.id);

  const document = { version: DOCUMENT_VERSION, rootId: root.id, nodes } as DocumentData;
  let valid: DocumentData;
  try {
    valid = validateDocument(JSON.parse(JSON.stringify(document)));
  } catch (error) {
    throw new SvgImportError('invalid', String(error));
  }
  return {
    document: valid,
    assets: shared.assets.all(),
    report: { objects: countObjects(drafts), width: round(width), height: round(height), issues: shared.issues },
    board: board.id,
  };
}

/** 字节 → 文字：.svgz 先解压（限制解压后的大小），去掉 BOM，认 UTF-16 */
function decodeSvgBytes(bytes: Uint8Array): string {
  let data = bytes;
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    const gunzip = new Gunzip((chunk) => {
      total += chunk.length;
      if (total > MAX_SVG_BYTES) throw new SvgImportError('tooLarge');
      chunks.push(chunk);
    });
    try {
      gunzip.push(bytes, true);
    } catch (error) {
      if (error instanceof SvgImportError) throw error;
      throw new SvgImportError('invalid');
    }
    data = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      data.set(chunk, at);
      at += chunk.length;
    }
  }
  if (data.length > MAX_SVG_BYTES) throw new SvgImportError('tooLarge');
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data.subarray(2));
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data.subarray(2));
  return new TextDecoder().decode(data).replace(/^﻿/, '');
}

function parseRoot(source: string): XmlElement {
  let root: XmlElement;
  try {
    root = parseXml(source);
  } catch (error) {
    if (error instanceof XmlError && error.message === 'too many elements') throw new SvgImportError('tooLarge');
    throw new SvgImportError('invalid');
  }
  if (localName(root.name) !== 'svg') throw new SvgImportError('invalid');
  return root;
}

function countObjects(drafts: readonly Draft[]): number {
  let count = 0;
  for (const d of drafts) count += d.children ? countObjects(d.children) : 1;
  return count;
}

function linear(m: Matrix): { sx: number; sy: number; orthogonal: boolean; det: number } {
  const [a, b, c, d] = m;
  const sx = Math.hypot(a, b);
  const sy = Math.hypot(c, d);
  const det = a * d - b * c;
  return { sx, sy, det, orthogonal: sx > 1e-12 && sy > 1e-12 && Math.abs(a * c + b * d) <= 1e-6 * sx * sy };
}

/** 去掉缩放、留下旋转（和翻转）的变换：形状的缩放乘进大小里 */
function placement(m: Matrix, sx: number, sy: number, x: number, y: number): Matrix {
  const [ox, oy] = applyToPoint(m, x, y);
  return [m[0] / sx, m[1] / sx, m[2] / sy, m[3] / sy, round(ox), round(oy)];
}

function finite(...values: number[]): boolean {
  return values.every((v) => Number.isFinite(v) && Math.abs(v) < MAX_COORDINATE);
}

// ───────────── 读一份 SVG ─────────────

class SvgReader {
  private readonly byId = new Map<string, XmlElement>();
  private readonly parents = new Map<XmlElement, XmlElement>();
  private readonly rules: CssRule[] = [];
  private readonly declaredCache = new Map<XmlElement, Declarations>();

  constructor(
    private readonly root: XmlElement,
    private readonly shared: Shared,
    private readonly depth: number,
  ) {
    let order = 0;
    // @media 的宽高条件按 SVG 的大小比
    const box = parseViewBox(root.attrs.viewBox);
    const media = {
      width: parseLength(root.attrs.width, NaN) ?? box?.[2] ?? 300,
      height: parseLength(root.attrs.height, NaN) ?? box?.[3] ?? 150,
    };
    const visit = (element: XmlElement): void => {
      const id = element.attrs.id;
      if (id && !this.byId.has(id)) this.byId.set(id, element);
      if (ANIMATION_TAGS.has(localName(element.name))) this.shared.issues.animations++;
      if (localName(element.name) === 'style') {
        const rules = parseStyleSheet(element.text, order, media);
        order += rules.length;
        this.rules.push(...rules);
      }
      for (const child of element.children) {
        this.parents.set(child, element);
        visit(child);
      }
    };
    visit(root);
    this.rules.sort((a, b) => a.selector.specificity - b.selector.specificity || a.order - b.order);
  }

  private get issues(): SvgImportIssues {
    return this.shared.issues;
  }

  // ───────────── 整份文件 ─────────────

  /** 根元素：视口大小、内容、画板背景、标题 */
  document(): {
    drafts: Draft[];
    width: number;
    height: number;
    background: SolidFill | GradientFill | null;
    title: string;
  } {
    const root = this.root;
    const viewBox = parseViewBox(root.attrs.viewBox);
    let width = parseLength(root.attrs.width, NaN);
    let height = parseLength(root.attrs.height, NaN);
    if (width !== null && !(width > 0)) width = null;
    if (height !== null && !(height > 0)) height = null;
    if (viewBox) {
      if (width === null && height === null) [width, height] = [viewBox[2], viewBox[3]];
      else if (width === null) width = (height! * viewBox[2]) / viewBox[3];
      else if (height === null) height = (width * viewBox[3]) / viewBox[2];
    }
    const known = width !== null && height !== null;
    const w = width ?? 300;
    const h = height ?? 150;
    const ratio = parseAspectRatio(root.attrs.preserveAspectRatio);
    const ctm = viewBoxTransform(viewBox, w, h, ratio);
    const viewport = viewBox ? { w: viewBox[2], h: viewBox[3] } : { w, h };
    const declared = this.declared(root);
    const style = computeStyle(DEFAULT_STYLE, declared, viewport);
    const ctx: Ctx = { ctm, style, viewport, uses: [] };
    let drafts = this.tidy(this.rootContent(root, declared, ctx));

    // 画板的背景：最下面一个铺满整个画板、只有填充的矩形（我们自己导出时画板的填充就这样写）
    let background: SolidFill | GradientFill | null = null;
    const first = drafts[0];
    if (known && first && first.node.type === 'rect' && this.coversBoard(first.node, w, h)) {
      const fill = first.node.fill;
      if (fill && fill.type !== 'image') {
        background = fill;
        drafts = drafts.slice(1);
      }
    }

    let boardW = w;
    let boardH = h;
    if (!known) {
      // 没写大小也没有 viewBox：画板按内容的范围
      const box = this.boundsOf(drafts);
      if (box) {
        boardW = Math.max(1, Math.ceil(box.x1));
        boardH = Math.max(1, Math.ceil(box.y1));
      }
    }
    const titleElement = root.children.find((c) => localName(c.name) === 'title');
    const title = titleElement ? titleElement.text.replace(/\s+/g, ' ').trim() : '';
    return { drafts, width: boardW, height: boardH, background, title };
  }

  private coversBoard(node: RectNode, w: number, h: number): boolean {
    const t = node.transform;
    const tolerance = 0.5;
    return (
      !node.stroke &&
      node.opacity === 1 &&
      node.blendMode === 'normal' &&
      !node.effects &&
      node.cornerRadius === 0 &&
      Math.abs(t[0] - 1) < 1e-6 &&
      Math.abs(t[3] - 1) < 1e-6 &&
      Math.abs(t[1]) < 1e-6 &&
      Math.abs(t[2]) < 1e-6 &&
      Math.abs(t[4]) <= tolerance &&
      Math.abs(t[5]) <= tolerance &&
      Math.abs(node.size[0] - w) <= tolerance &&
      Math.abs(node.size[1] - h) <= tolerance
    );
  }

  /** 内嵌在 <image> 里的 SVG：内容放进 x、y、w、h 的框里（按 preserveAspectRatio） */
  nested(ctm: Matrix, box: { x: number; y: number; w: number; h: number }, ratio: AspectRatio): Draft[] {
    const root = this.root;
    const viewBox = parseViewBox(root.attrs.viewBox);
    const width = parseLength(root.attrs.width, NaN) ?? viewBox?.[2] ?? box.w;
    const height = parseLength(root.attrs.height, NaN) ?? viewBox?.[3] ?? box.h;
    const own: [number, number, number, number] = viewBox ?? [0, 0, width, height];
    const fit = viewBoxTransform(own, box.w, box.h, ratio);
    const viewport = { w: own[2], h: own[3] };
    const declared = this.declared(root);
    const style = computeStyle(DEFAULT_STYLE, declared, viewport);
    const inner = multiply(ctm, multiply(translation(box.x, box.y), fit));
    const ctx: Ctx = { ctm: inner, style, viewport, uses: [] };
    return this.tidy(this.rootContent(root, declared, ctx));
  }

  /** 根元素里的东西：根元素自己设了不透明度、滤镜、裁剪、蒙版时才包一层编组 */
  private rootContent(root: XmlElement, declared: Declarations, ctx: Ctx): Draft[] {
    const content = this.children(root, ctx);
    const decorated = ['opacity', 'filter', 'clip-path', 'mask', 'mix-blend-mode'].some((key) => declared[key]);
    return decorated ? this.decorate(root, declared, ctx, content, null) : content;
  }

  // ───────────── 样式 ─────────────

  /** 一个元素声明的样式：属性 < 样式表（按优先级） < style 属性 */
  private declared(element: XmlElement): Declarations {
    const cached = this.declaredCache.get(element);
    if (cached) return cached;
    const out: Declarations = {};
    for (const name of PRESENTATION_ATTRIBUTES) {
      const value = element.attrs[name];
      if (value !== undefined) out[name] = value;
    }
    if (element.attrs['xml:space']) out['xml:space'] = element.attrs['xml:space'];
    if (this.rules.length > 0) {
      const ancestors: XmlElement[] = [];
      for (let p = this.parents.get(element); p; p = this.parents.get(p)) ancestors.push(p);
      for (const rule of this.rules) {
        if (matchSelector(rule.selector, element, ancestors)) Object.assign(out, rule.declarations);
      }
    }
    if (element.attrs.style) Object.assign(out, parseDeclarations(element.attrs.style));
    this.declaredCache.set(element, out);
    return out;
  }

  private count(n = 1): void {
    this.shared.nodes += n;
    if (this.shared.nodes > MAX_NODES) throw new SvgImportError('tooLarge');
  }

  private nextSeq(type: string): number {
    const next = (this.shared.seq[type] ?? 0) + 1;
    this.shared.seq[type] = next;
    return next;
  }

  private nameOf(element: XmlElement): string | undefined {
    const raw =
      element.attrs['inkscape:label'] ?? element.attrs['data-name'] ?? element.attrs['aria-label'] ?? element.attrs.id;
    if (!raw) return undefined;
    if (raw === element.attrs.id && GENERATED_ID.test(raw)) return undefined;
    // Illustrator 把 id 里不能写的字写成 _x31_ 这样
    const name = raw.replace(/_x([0-9a-f]{2,4})_/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))).trim();
    return name.slice(0, MAX_NAME) || undefined;
  }

  // ───────────── 遍历 ─────────────

  private children(element: XmlElement, ctx: Ctx): Draft[] {
    const out: Draft[] = [];
    for (const child of element.children) out.push(...this.element(child, ctx));
    return out;
  }

  private element(element: XmlElement, parent: Ctx, inherited?: Style): Draft[] {
    const tag = localName(element.name);
    if (UNSUPPORTED.has(tag)) {
      this.issues.elements++;
      return [];
    }
    if (!RENDERED.has(tag)) return [];
    const declared = this.declared(element);
    if (declared.display?.trim() === 'none') return [];
    const style = computeStyle(inherited ?? parent.style, declared, parent.viewport);
    // 写错的 transform 当成没写
    const own = tag === 'svg' ? IDENTITY : (parseTransform(element.attrs.transform) ?? IDENTITY);
    const ctx: Ctx = { ...parent, ctm: multiply(parent.ctm, own), style };
    let drafts: Draft[];
    let bbox: Box | null = null;
    switch (tag) {
      case 'g':
      case 'a':
        drafts = this.group(this.children(element, ctx));
        break;
      case 'switch': {
        // 第一个条件成立的、能画的子元素（systemLanguage 按用户的语言，requiredExtensions 一律不成立）
        const first = element.children.find((c) => RENDERED.has(localName(c.name)) && this.conditionsPass(c));
        drafts = first ? this.group(this.element(first, ctx)) : [];
        break;
      }
      case 'svg':
        drafts = this.nestedSvg(element, ctx, null);
        break;
      case 'use':
        drafts = this.use(element, ctx);
        break;
      case 'text':
        drafts = this.text(element, ctx);
        break;
      case 'image':
        drafts = this.image(element, ctx);
        break;
      default: {
        const geometry = this.geometry(element, tag, ctx);
        if (!geometry) return [];
        bbox = controlBounds(geometryData(geometry));
        drafts = this.shape(element, tag, geometry, ctx);
      }
    }
    return this.decorate(element, declared, ctx, drafts, bbox);
  }

  /**
   * <switch> 的条件（#200）：requiredExtensions 写了就不成立（我们不认任何扩展）；systemLanguage 里有一个和用户的语言
   * 主语言相同（zh-CN 和 zh、zh-TW 都算）就成立；requiredFeatures 在 SVG 2 里一律成立
   */
  private conditionsPass(element: XmlElement): boolean {
    if ((element.attrs.requiredExtensions ?? '').trim() !== '') return false;
    const languages = element.attrs.systemLanguage;
    if (languages === undefined) return true;
    const primary = (tag: string): string => tag.trim().toLowerCase().split('-')[0]!;
    const wanted = primary(this.shared.options.language ?? 'en');
    return languages.split(',').some((tag) => tag.trim() !== '' && primary(tag) === wanted);
  }

  private group(children: Draft[]): Draft[] {
    if (children.length === 0) return [];
    this.count();
    return [{ node: createNode('group', { parent: '', index: '', seq: this.nextSeq('group') }), children }];
  }

  /** 名字、效果、裁剪、蒙版、不透明度、混合模式：加在元素转换出来的东西上 */
  private decorate(element: XmlElement, declared: Declarations, ctx: Ctx, drafts: Draft[], bbox: Box | null): Draft[] {
    if (drafts.length === 0) return [];
    let inner: Draft;
    if (drafts.length === 1) inner = drafts[0]!;
    else inner = this.group(drafts)[0]!;
    const name = this.nameOf(element);
    if (name && !inner.node.name) inner.node = { ...inner.node, name };

    const filterId = urlId(declared.filter);
    if (filterId) {
      const filter = this.byId.get(filterId);
      if (filter && localName(filter.name) === 'filter') {
        const { effects, complete, colorMatrix } = readFilter(filter);
        if (!complete) this.issues.filters++;
        if (effects.length > 0) inner.node = { ...inner.node, effects } as SceneNode;
        // 调色（feColorMatrix）：颜色都是常数，直接按矩阵算好写进去；图片调不了，记一笔
        if (colorMatrix && !this.bakeColors(inner, colorMatrix.matrix, colorMatrix.linear)) this.issues.filters++;
      }
    }

    // 裁剪、蒙版要用到这个元素在用户坐标里的范围（objectBoundingBox）：形状有精确的，别的按画出来的范围算
    const box = (): Box | null => bbox ?? this.userBounds(drafts, ctx.ctm);
    let outer = inner;
    // <g> 自己什么都没设、只是被裁剪时，里面的东西直接放进蒙版组，不多包一层（名字给蒙版组）
    const wrap = (mode: MaskMode, mask: Draft): void => {
      const plain =
        outer === inner && inner.node.type === 'group' && !inner.node.mask && !inner.node.effects && inner.children;
      if (plain) {
        outer = this.maskGroup(mode, inner.children!, mask);
        if (inner.node.name) outer.node = { ...outer.node, name: inner.node.name };
      } else outer = this.maskGroup(mode, [outer], mask);
    };
    const clipId = urlId(declared['clip-path']);
    if (clipId) {
      const clip = this.byId.get(clipId);
      if (clip && localName(clip.name) === 'clipPath') {
        const mask = this.clipNode(clip, ctx, box());
        if (mask === 'empty') return [];
        if (mask) wrap(mask.mode, mask.draft);
      }
    }
    const maskId = urlId(declared.mask);
    if (maskId) {
      const maskElement = this.byId.get(maskId);
      if (maskElement && localName(maskElement.name) === 'mask') {
        const mask = this.maskNode(maskElement, ctx, box());
        if (mask) wrap(mask.mode, mask.draft);
        else return [];
      }
    }
    const opacity = parseOpacity(declared.opacity);
    const blend = declared['mix-blend-mode']?.trim() as BlendMode | undefined;
    if (opacity < 1 || (blend && blend !== 'normal' && (BLEND_MODES as readonly string[]).includes(blend))) {
      outer.node = {
        ...outer.node,
        opacity: round(outer.node.opacity * opacity),
        ...(blend && (BLEND_MODES as readonly string[]).includes(blend) ? { blendMode: blend } : {}),
      } as SceneNode;
    }
    return [outer];
  }

  /**
   * 把一个调色矩阵算进这一组里所有的颜色：纯色和渐变的填充、描边、文字（连同单独设了颜色的字、渐变字）。
   * 里面有图片时返回 false（图片的像素调不了，原样留着）
   */
  private bakeColors(draft: Draft, matrix: ColorMatrix, linear: boolean): boolean {
    const color = (c: Color): Color => applyColorMatrix(matrix, c, linear);
    const gradient = (g: GradientFill): GradientFill => ({
      ...g,
      stops: g.stops.map((s) => ({ ...s, color: color(s.color) })),
    });
    const fill = (f: Fill | null): Fill | null => {
      if (!f) return f;
      if (f.type === 'solid') return { ...f, color: color(f.color) };
      if (f.type === 'gradient') return gradient(f);
      return f;
    };
    let ok = true;
    const visit = (d: Draft): void => {
      const node = d.node as SceneNode & { fill?: Fill | null; stroke?: Stroke | null };
      let next: SceneNode = node;
      if ('fill' in node && node.fill) {
        if (node.fill.type === 'image') ok = false;
        next = { ...next, fill: fill(node.fill) } as SceneNode;
      }
      if ('stroke' in node && node.stroke) {
        const s = node.stroke;
        next = {
          ...next,
          stroke: { ...s, color: color(s.color), ...(s.gradient ? { gradient: gradient(s.gradient) } : {}) },
        } as SceneNode;
      }
      if (next.type === 'text') {
        const text = next;
        next = {
          ...text,
          ...(text.fillGradient ? { fillGradient: gradient(text.fillGradient) } : {}),
          ...(text.spans
            ? {
                spans: text.spans.map((span) =>
                  span.style.color ? { ...span, style: { ...span.style, color: color(span.style.color) } } : span,
                ),
              }
            : {}),
        };
      }
      d.node = next;
      for (const child of d.children ?? []) visit(child);
    };
    visit(draft);
    return ok;
  }

  private maskGroup(mode: MaskMode, content: Draft[], mask: Draft): Draft {
    this.count();
    const node = createNode('group', { parent: '', index: '', seq: this.nextSeq('group'), mask: mode });
    return { node, children: [...content, mask] };
  }

  // ───────────── 裁剪和蒙版 ─────────────

  /**
   * clip-path 引用的 <clipPath>：里面的形状（连同 <use> 引用的形状和文字）按裁剪规则合起来。
   * 只有一个形状时是按形状遮的蒙版；几个形状时放进一个编组、按透明度遮（形状都是实心的，效果一样）。
   * 什么都没有时整个元素被裁掉（返回 'empty'）
   */
  private clipNode(clip: XmlElement, ctx: Ctx, bbox: Box | null): { mode: MaskMode; draft: Draft } | 'empty' | null {
    const own = parseTransform(clip.attrs.transform) ?? IDENTITY;
    let base = multiply(ctx.ctm, own);
    if (clip.attrs.clipPathUnits === 'objectBoundingBox') {
      if (!bbox || bbox.x1 - bbox.x0 <= 0 || bbox.y1 - bbox.y0 <= 0) return 'empty';
      base = multiply(base, [bbox.x1 - bbox.x0, 0, 0, bbox.y1 - bbox.y0, bbox.x0, bbox.y0]);
    }
    const black = solid({ r: 0, g: 0, b: 0, a: 1 });
    const parts: Draft[] = [];
    let hasText = false;
    const add = (element: XmlElement, ctm: Matrix, depth: number): void => {
      const tag = localName(element.name);
      const declared = this.declared(element);
      if (declared.display?.trim() === 'none' || declared.visibility?.trim() === 'hidden') return;
      const m = multiply(ctm, parseTransform(element.attrs.transform) ?? IDENTITY);
      const style = computeStyle(DEFAULT_STYLE, declared, ctx.viewport);
      if (tag === 'use' && depth < MAX_USE_DEPTH) {
        const target = this.byId.get((element.attrs.href ?? element.attrs['xlink:href'] ?? '').replace(/^#/, ''));
        const x = parseLength(element.attrs.x, ctx.viewport.w) ?? 0;
        const y = parseLength(element.attrs.y, ctx.viewport.h) ?? 0;
        if (target) add(target, multiply(m, translation(x, y)), depth + 1);
        return;
      }
      if (tag === 'text') {
        const drafts = this.text(element, {
          ...ctx,
          ctm: m,
          style: { ...style, fill: { kind: 'color', color: black.color } },
        });
        if (drafts.length > 0) hasText = true;
        parts.push(...drafts);
        return;
      }
      if (!SHAPES.has(tag)) return;
      const geometry = this.geometry(element, tag, { ...ctx, ctm: m, style });
      if (!geometry) return;
      const node = this.shapeNode(geometry, m, { fill: black, stroke: null, fillRule: style.clipRule });
      if (node) parts.push({ node });
    };
    for (const child of clip.children) add(child, base, 0);
    if (parts.length === 0) return 'empty';
    if (parts.length === 1 && !hasText) return { mode: 'shape', draft: parts[0]! };
    return { mode: 'alpha', draft: this.group(parts)[0]! };
  }

  /** mask 引用的 <mask>：里面画的东西按亮度（默认）或透明度（mask-type: alpha）遮 */
  private maskNode(mask: XmlElement, ctx: Ctx, bbox: Box | null): { mode: MaskMode; draft: Draft } | null {
    let ctm = ctx.ctm;
    if (mask.attrs.maskContentUnits === 'objectBoundingBox') {
      if (!bbox || bbox.x1 - bbox.x0 <= 0 || bbox.y1 - bbox.y0 <= 0) return null;
      ctm = multiply(ctm, [bbox.x1 - bbox.x0, 0, 0, bbox.y1 - bbox.y0, bbox.x0, bbox.y0]);
    }
    const declared = this.declared(mask);
    const style = computeStyle(DEFAULT_STYLE, declared, ctx.viewport);
    const drafts = this.children(mask, { ...ctx, ctm, style });
    if (drafts.length === 0) return null;
    const mode: MaskMode = declared['mask-type']?.trim() === 'alpha' ? 'alpha' : 'luminance';
    return { mode, draft: drafts.length === 1 ? drafts[0]! : this.group(drafts)[0]! };
  }

  // ───────────── 嵌套的 <svg>、<use> ─────────────

  /**
   * 伸出 (0, 0)–(w, h) 这个范围（在 m 的坐标里）的才裁：放进一个按这个矩形遮的蒙版组。
   * 图案的格子、标记的视口都是这样（overflow 默认是 hidden）；没伸出去的原样返回，省一层编组
   */
  private clipOverflow(drafts: Draft[], w: number, h: number, m: Matrix): Draft[] {
    const drawn = this.boundsOf(drafts);
    const box = transformBox({ x0: 0, y0: 0, x1: w, y1: h }, m);
    const over =
      !drawn ||
      drawn.x0 < box.x0 - 0.5 ||
      drawn.y0 < box.y0 - 0.5 ||
      drawn.x1 > box.x1 + 0.5 ||
      drawn.y1 > box.y1 + 0.5;
    if (!over) return drafts;
    const rect = this.shapeNode({ kind: 'rect', x: 0, y: 0, w, h, rx: 0, ry: 0 }, m, {
      fill: solid({ r: 0, g: 0, b: 0, a: 1 }),
      stroke: null,
      fillRule: 'nonzero',
    });
    return rect ? [this.maskGroup('shape', drafts, { node: rect })] : drafts;
  }

  /** 嵌套的 <svg>：自己的视口和 viewBox，默认裁掉视口外面的东西 */
  private nestedSvg(element: XmlElement, ctx: Ctx, size: { w: number; h: number } | null): Draft[] {
    const x = parseLength(element.attrs.x, ctx.viewport.w) ?? 0;
    const y = parseLength(element.attrs.y, ctx.viewport.h) ?? 0;
    const w = size?.w ?? parseLength(element.attrs.width ?? '100%', ctx.viewport.w) ?? ctx.viewport.w;
    const h = size?.h ?? parseLength(element.attrs.height ?? '100%', ctx.viewport.h) ?? ctx.viewport.h;
    if (!(w > 0) || !(h > 0)) return [];
    const viewBox = parseViewBox(element.attrs.viewBox);
    const fit = viewBoxTransform(viewBox, w, h, parseAspectRatio(element.attrs.preserveAspectRatio));
    const inner: Ctx = {
      ...ctx,
      ctm: multiply(ctx.ctm, multiply(translation(x, y), fit)),
      viewport: viewBox ? { w: viewBox[2], h: viewBox[3] } : { w, h },
    };
    const content = this.children(element, inner);
    if (content.length === 0) return [];
    const overflow = this.declared(element).overflow?.trim();
    if (overflow === 'visible' || overflow === 'auto') return this.group(content);
    const clip = this.shapeNode({ kind: 'rect', x, y, w, h, rx: 0, ry: 0 }, ctx.ctm, {
      fill: solid({ r: 0, g: 0, b: 0, a: 1 }),
      stroke: null,
      fillRule: 'nonzero',
    });
    if (!clip) return this.group(content);
    this.count();
    return [this.maskGroup('shape', content, { node: clip })];
  }

  /** <use>：引用的东西照它自己的样子再画一份（样式从 <use> 继承），x、y 是平移；<symbol> 按 viewBox 放进 width × height */
  private use(element: XmlElement, ctx: Ctx): Draft[] {
    const href = element.attrs.href ?? element.attrs['xlink:href'] ?? '';
    const id = href.startsWith('#') ? href.slice(1) : null;
    const target = id ? this.byId.get(id) : undefined;
    if (!id || !target || ctx.uses.includes(id) || ctx.uses.length >= MAX_USE_DEPTH) return [];
    const x = parseLength(element.attrs.x, ctx.viewport.w) ?? 0;
    const y = parseLength(element.attrs.y, ctx.viewport.h) ?? 0;
    const at: Ctx = { ...ctx, ctm: multiply(ctx.ctm, translation(x, y)), uses: [...ctx.uses, id] };
    const tag = localName(target.name);
    const width = parseLength(element.attrs.width, ctx.viewport.w);
    const height = parseLength(element.attrs.height, ctx.viewport.h);
    if (tag === 'symbol') {
      const declared = this.declared(target);
      if (declared.display?.trim() === 'none') return [];
      const style = computeStyle(ctx.style, declared, ctx.viewport);
      const viewBox = parseViewBox(target.attrs.viewBox);
      const w = width ?? parseLength(target.attrs.width ?? '100%', ctx.viewport.w) ?? ctx.viewport.w;
      const h = height ?? parseLength(target.attrs.height ?? '100%', ctx.viewport.h) ?? ctx.viewport.h;
      const fit = viewBoxTransform(viewBox, w, h, parseAspectRatio(target.attrs.preserveAspectRatio));
      const inner: Ctx = {
        ...at,
        ctm: multiply(at.ctm, fit),
        style,
        viewport: viewBox ? { w: viewBox[2], h: viewBox[3] } : { w, h },
      };
      return this.decorate(target, declared, inner, this.group(this.children(target, inner)), null);
    }
    if (tag === 'svg') return this.nestedSvg(target, at, width && height ? { w: width, h: height } : null);
    return this.element(target, at, ctx.style);
  }

  // ───────────── 形状 ─────────────

  private geometry(element: XmlElement, tag: string, ctx: Ctx): Geometry | null {
    const { w: vw, h: vh } = ctx.viewport;
    const em = ctx.style.fontSize;
    const len = (name: string, ref: number, fallback = 0): number =>
      parseLength(element.attrs[name], ref, em) ?? fallback;
    const diagonal = Math.sqrt((vw * vw + vh * vh) / 2);
    switch (tag) {
      case 'rect': {
        const x = len('x', vw);
        const y = len('y', vh);
        const w = len('width', vw);
        const h = len('height', vh);
        if (!(w > 0) || !(h > 0) || !finite(x, y, w, h)) return null;
        const rxRaw = parseLength(element.attrs.rx, vw, em);
        const ryRaw = parseLength(element.attrs.ry, vh, em);
        let rx = rxRaw !== null && rxRaw > 0 ? rxRaw : 0;
        let ry = ryRaw !== null && ryRaw > 0 ? ryRaw : 0;
        // 只写了一个时另一个跟它一样
        if (rxRaw === null && ryRaw !== null) rx = ry;
        if (ryRaw === null && rxRaw !== null) ry = rx;
        return { kind: 'rect', x, y, w, h, rx: Math.min(rx, w / 2), ry: Math.min(ry, h / 2) };
      }
      case 'circle': {
        const r = len('r', diagonal);
        const cx = len('cx', vw);
        const cy = len('cy', vh);
        return r > 0 && finite(cx, cy, r) ? { kind: 'ellipse', cx, cy, rx: r, ry: r } : null;
      }
      case 'ellipse': {
        const rxRaw = parseLength(element.attrs.rx, vw, em);
        const ryRaw = parseLength(element.attrs.ry, vh, em);
        const rx = rxRaw ?? ryRaw ?? 0;
        const ry = ryRaw ?? rxRaw ?? 0;
        const cx = len('cx', vw);
        const cy = len('cy', vh);
        return rx > 0 && ry > 0 && finite(cx, cy, rx, ry) ? { kind: 'ellipse', cx, cy, rx, ry } : null;
      }
      case 'line': {
        const data = [MOVE, len('x1', vw), len('y1', vh), LINE, len('x2', vw), len('y2', vh)];
        return finite(...data) ? { kind: 'path', data } : null;
      }
      case 'polyline':
      case 'polygon': {
        const points = parsePoints(element.attrs.points ?? '');
        if (points.length < 2) return null;
        const data: PathData = [];
        points.forEach(([x, y], i) => data.push(i === 0 ? MOVE : LINE, x, y));
        if (tag === 'polygon') data.push(CLOSE);
        return { kind: 'path', data };
      }
      default: {
        const data = parsePathData(element.attrs.d ?? '');
        return data.length > 3 ? { kind: 'path', data } : null;
      }
    }
  }

  private shape(element: XmlElement, tag: string, geometry: Geometry, ctx: Ctx): Draft[] {
    const { style } = ctx;
    if (!style.visible) return [];
    const bbox = controlBounds(geometryData(geometry));
    const nonScaling = this.declared(element)['vector-effect']?.trim() === 'non-scaling-stroke';
    const fillPaint = this.solidPaint(style.fill, style.fillOpacity, style);
    const stroke = this.strokeOf(style, ctx.ctm, nonScaling);
    const fillRef = style.fill.kind === 'url' ? style.fill : null;
    if (!fillPaint && !fillRef && !stroke) return [];
    // 先按纯色建形状（渐变要等形状的位置和大小定下来才能换算），再换上渐变
    let node = this.shapeNode(geometry, ctx.ctm, {
      fill: fillPaint,
      stroke: stroke?.stroke ?? null,
      fillRule: style.fillRule,
    });
    if (!node || !('fill' in node)) return [];
    /** 图案填充：铺成一格格的、按形状裁剪的编组（形状自己只留描边） */
    let patterned: Draft | null = null;
    if (fillRef) {
      const server = this.byId.get(fillRef.id);
      if (server && localName(server.name) === 'pattern' && bbox) {
        patterned = this.pattern(server, ctx, bbox, style.fillOpacity, node);
        if (patterned) node = { ...node, fill: null } as SceneNode;
      }
      if (!patterned) {
        const fill = this.urlFill(fillRef, style.fillOpacity, style, bbox, ctx, node);
        node = { ...node, fill } as SceneNode;
      }
    }
    if (stroke?.ref && 'stroke' in node && node.stroke) {
      const gradient = this.urlFill(stroke.ref, style.strokeOpacity, style, bbox, ctx, node);
      if (gradient?.type === 'gradient') {
        node = { ...node, stroke: { ...node.stroke, gradient, color: averageColor(gradient) } } as SceneNode;
      } else if (gradient?.type === 'solid') {
        node = { ...node, stroke: { ...node.stroke, color: gradient.color } } as SceneNode;
      } else node = { ...node, stroke: null } as SceneNode;
    }
    const empty = 'fill' in node && !node.fill && 'stroke' in node && !node.stroke;
    if (empty && !patterned) return [];
    // 标记（marker-start、marker-end）变成线两头的箭头；箭头的大小按标记画出来的大小
    let arrows = false;
    if (node.type === 'path' && node.stroke && (style.markerStart || style.markerEnd)) {
      const sub = node.subpaths;
      if (sub.length === 1 && !sub[0]!.closed && (tag === 'path' || tag === 'line' || tag === 'polyline')) {
        const start = style.markerStart ? this.arrowHead(style.markerStart) : null;
        const end = style.markerEnd ? this.arrowHead(style.markerEnd) : null;
        const sized = style.markerEnd ?? style.markerStart;
        const scale =
          sized && (start || end) ? this.arrowScale(sized, start ?? end!, node.stroke.width, ctx.ctm, style) : 1;
        node = {
          ...node,
          stroke: {
            ...node.stroke,
            ...(start ? { arrowStart: start } : {}),
            ...(end ? { arrowEnd: end } : {}),
            ...(Math.abs(scale - 1) > 0.05 ? { arrowScale: scale } : {}),
          },
        };
        arrows = true;
      }
    }
    const out: Draft[] = [];
    if (patterned) out.push(patterned);
    if (!empty) out.push({ node });
    // 别的标记（中间的 marker-mid，闭合的路径、多边形上的标记）：照标记里画的东西放到每个顶点上
    out.push(...this.markers(geometry, style, ctx, arrows));
    return out;
  }

  /**
   * 箭头的大小（Stroke.arrowScale）：标记里那个形状画出来有多长，和我们按线宽的默认长度（arrowMetrics）比。
   * 标记的大小按 markerUnits（默认是线宽的倍数）、markerWidth、viewBox 算；算不出来时是 1
   */
  private arrowScale(id: string, head: ArrowHead, width: number, ctm: Matrix, style: Style): number {
    const marker = this.byId.get(id);
    if (!marker) return 1;
    const scale = Math.sqrt(Math.abs(linear(ctm).det));
    const unit = marker.attrs.markerUnits === 'userSpaceOnUse' ? scale : style.strokeWidth * scale;
    const mw = parseLength(marker.attrs.markerWidth ?? '3', 3) ?? 3;
    const viewBox = parseViewBox(marker.attrs.viewBox);
    // 形状在标记内容里有多长（没有 viewBox 时就是标记的宽）
    let extent = mw;
    if (viewBox) {
      const shape = marker.children.find((c) => SHAPES.has(localName(c.name)));
      const geometry = shape
        ? this.geometry(shape, localName(shape.name), {
            ctm: IDENTITY,
            style,
            viewport: { w: viewBox[2], h: viewBox[3] },
            uses: [],
          })
        : null;
      const bounds = geometry ? controlBounds(geometryData(geometry)) : null;
      const w = bounds ? bounds.x1 - bounds.x0 : viewBox[2];
      extent = (w * mw) / viewBox[2];
    }
    const target = extent * unit;
    const base = arrowMetrics(head, width).length;
    if (!(target > 0) || !(base > 0)) return 1;
    return Math.round(Math.min(5, Math.max(0.25, target / base)) * 100) / 100;
  }

  /**
   * 标记（#200）：marker-mid，和没能变成箭头的 marker-start、marker-end（闭合的路径、多边形、矩形上的）。
   * 标记里画的东西照原样放到每个顶点上：按 orient 转（auto 是路径的方向，auto-start-reverse 起点反过来，数是固定的角度），
   * 按 markerUnits 缩放（默认是线宽的倍数），viewBox 放进 markerWidth × markerHeight，refX、refY 对准顶点。
   * 标记里的东西继承标记自己的样式，不继承用标记的那个形状的。超出标记范围的不裁
   */
  private markers(geometry: Geometry, style: Style, ctx: Ctx, arrows: boolean): Draft[] {
    if (!style.markerMid && (arrows || (!style.markerStart && !style.markerEnd))) return [];
    const vertices = markerVertices(geometryData(geometry));
    const out: Draft[] = [];
    for (const vertex of vertices) {
      const id =
        vertex.kind === 'start'
          ? arrows
            ? null
            : style.markerStart
          : vertex.kind === 'end'
            ? arrows
              ? null
              : style.markerEnd
            : style.markerMid;
      if (!id) continue;
      const marker = this.byId.get(id);
      if (!marker || localName(marker.name) !== 'marker') continue;
      const orient = (marker.attrs.orient ?? '0').trim();
      let angle = 0;
      if (orient === 'auto') angle = vertex.angle;
      else if (orient === 'auto-start-reverse') angle = vertex.kind === 'start' ? vertex.angle + 180 : vertex.angle;
      else angle = parseFloat(orient) || 0;
      const units = marker.attrs.markerUnits === 'userSpaceOnUse' ? 1 : style.strokeWidth;
      const mw = parseLength(marker.attrs.markerWidth ?? '3', 3) ?? 3;
      const mh = parseLength(marker.attrs.markerHeight ?? '3', 3) ?? 3;
      const viewBox = parseViewBox(marker.attrs.viewBox);
      const fit = viewBoxTransform(viewBox, mw, mh, parseAspectRatio(marker.attrs.preserveAspectRatio));
      const refX = parseLength(marker.attrs.refX ?? '0', viewBox ? viewBox[2] : mw) ?? 0;
      const refY = parseLength(marker.attrs.refY ?? '0', viewBox ? viewBox[3] : mh) ?? 0;
      const [rx, ry] = applyToPoint(fit, refX, refY);
      const radians = (angle * Math.PI) / 180;
      let m = multiply(ctx.ctm, translation(vertex.x, vertex.y));
      m = multiply(m, [Math.cos(radians), Math.sin(radians), -Math.sin(radians), Math.cos(radians), 0, 0]);
      m = multiply(m, [units, 0, 0, units, 0, 0]);
      m = multiply(m, translation(-rx, -ry));
      // 标记的视口：markerWidth × markerHeight，在缩放、对准顶点以后、套 viewBox 之前的坐标里
      const port = m;
      m = multiply(m, fit);
      const markerStyle = computeStyle(DEFAULT_STYLE, this.declared(marker), ctx.viewport);
      const drafts = this.children(marker, {
        ...ctx,
        ctm: m,
        style: markerStyle,
        viewport: viewBox ? { w: viewBox[2], h: viewBox[3] } : { w: mw, h: mh },
      });
      if (drafts.length === 0) continue;
      // 伸出视口的部分默认裁掉（overflow: hidden），写了 visible、auto 的不裁
      const overflow = (this.declared(marker).overflow ?? marker.attrs.overflow ?? 'hidden').trim();
      out.push(...(overflow === 'visible' || overflow === 'auto' ? drafts : this.clipOverflow(drafts, mw, mh, port)));
    }
    return out;
  }

  /**
   * 图案填充（#200）：图案里画的东西一格格铺满形状的范围，放进一个按形状裁剪的蒙版组（格子在图案的坐标里排，
   * patternTransform 转过、斜过的也一样）。patternUnits、patternContentUnits、viewBox、x、y 和 href 继承照 SVG 的规则；
   * 格子里的东西伸出格子时每格单独裁（overflow: visible 时不裁）。图案里的东西继承图案自己的样式。
   * 格子太多（MAX_PATTERN_TILES）、对象太多时返回 null，调用方换成后备的颜色
   */
  private pattern(server: XmlElement, ctx: Ctx, bbox: Box, opacity: number, shape: SceneNode): Draft | null {
    const chain: XmlElement[] = [];
    for (let el: XmlElement | undefined = server; el && chain.length < 8 && !chain.includes(el);) {
      chain.push(el);
      const href: string | undefined = el.attrs.href ?? el.attrs['xlink:href'];
      const next: XmlElement | undefined = href?.startsWith('#') ? this.byId.get(href.slice(1)) : undefined;
      el = next && localName(next.name) === 'pattern' ? next : undefined;
    }
    const attr = (name: string): string | undefined => chain.find((el) => el.attrs[name] !== undefined)?.attrs[name];
    const owner = chain.find((el) => el.children.some((c) => RENDERED.has(localName(c.name))));
    if (!owner) return null;
    const bw = bbox.x1 - bbox.x0;
    const bh = bbox.y1 - bbox.y0;
    const { w: vw, h: vh } = ctx.viewport;
    const userUnits = attr('patternUnits') === 'userSpaceOnUse';
    const fraction = (raw: string | undefined): number => {
      const t = (raw ?? '0').trim();
      const n = t.endsWith('%') ? Number(t.slice(0, -1)) / 100 : Number(t);
      return Number.isFinite(n) ? n : 0;
    };
    const x = userUnits ? (parseLength(attr('x'), vw) ?? 0) : bbox.x0 + fraction(attr('x')) * bw;
    const y = userUnits ? (parseLength(attr('y'), vh) ?? 0) : bbox.y0 + fraction(attr('y')) * bh;
    const w = userUnits ? (parseLength(attr('width'), vw) ?? 0) : fraction(attr('width')) * bw;
    const h = userUnits ? (parseLength(attr('height'), vh) ?? 0) : fraction(attr('height')) * bh;
    if (!(w > 1e-6 && h > 1e-6) || !finite(x, y, w, h)) return null;
    const transform = parseTransform(attr('patternTransform')) ?? IDENTITY;
    const viewBox = parseViewBox(attr('viewBox'));
    const inner: Matrix = viewBox
      ? viewBoxTransform(viewBox, w, h, parseAspectRatio(attr('preserveAspectRatio')))
      : attr('patternContentUnits') === 'objectBoundingBox'
        ? [bw, 0, 0, bh, 0, 0]
        : IDENTITY;
    const back = invert(transform);
    if (!back) return null;
    const corners = [
      [bbox.x0, bbox.y0],
      [bbox.x1, bbox.y0],
      [bbox.x1, bbox.y1],
      [bbox.x0, bbox.y1],
    ].map(([px, py]) => applyToPoint(back, px!, py!));
    const us = corners.map((c) => c[0]);
    const vs = corners.map((c) => c[1]);
    const i0 = Math.floor((Math.min(...us) - x) / w);
    const i1 = Math.ceil((Math.max(...us) - x) / w);
    const j0 = Math.floor((Math.min(...vs) - y) / h);
    const j1 = Math.ceil((Math.max(...vs) - y) / h);
    const tiles = (i1 - i0) * (j1 - j0);
    let elements = 0;
    const countElements = (el: XmlElement): void => {
      for (const c of el.children) {
        elements++;
        countElements(c);
      }
    };
    countElements(owner);
    if (tiles <= 0 || tiles > MAX_PATTERN_TILES || tiles * Math.max(1, elements) > MAX_PATTERN_OBJECTS) return null;
    const style = computeStyle(DEFAULT_STYLE, this.declared(owner), ctx.viewport);
    const viewport = viewBox ? { w: viewBox[2], h: viewBox[3] } : ctx.viewport;
    const clip = (this.declared(server).overflow ?? attr('overflow') ?? 'hidden').trim() !== 'visible';
    const black = solid({ r: 0, g: 0, b: 0, a: 1 });
    const content: Draft[] = [];
    for (let j = j0; j < j1; j++) {
      for (let i = i0; i < i1; i++) {
        const tile = multiply(multiply(ctx.ctm, transform), translation(x + i * w, y + j * h));
        const drafts = this.children(owner, { ...ctx, ctm: multiply(tile, inner), style, viewport });
        if (drafts.length === 0) continue;
        content.push(...(clip ? this.clipOverflow(drafts, w, h, tile) : drafts));
      }
    }
    if (content.length === 0) return null;
    this.count();
    const mask = { ...shape, id: createId(), lineageId: createId(), fill: black, stroke: null } as SceneNode;
    const group = this.maskGroup('shape', content, { node: mask });
    // 填充的不透明度（fill-opacity）落在整个铺好的编组上
    if (opacity < 1) group.node = { ...group.node, opacity: round(opacity) } as SceneNode;
    return group;
  }

  /**
   * 用几何建一个形状节点：没有斜切的矩形、椭圆直接是矩形、椭圆（缩放乘进大小、旋转留在变换里）；
   * 别的换算成画板坐标里的路径，能认出来的还原成矩形、椭圆、圆角矩形
   */
  private shapeNode(
    geometry: Geometry,
    ctm: Matrix,
    common: { fill: Fill | null; stroke: Stroke | null; fillRule: 'nonzero' | 'evenodd' },
  ): SceneNode | null {
    const { sx, sy, orthogonal } = linear(ctm);
    const base = { parent: '', index: '', fill: common.fill, stroke: common.stroke };
    if (geometry.kind === 'rect' && orthogonal) {
      const rx = geometry.rx * sx;
      const ry = geometry.ry * sy;
      if (Math.abs(rx - ry) <= Math.max(0.01, 0.001 * Math.max(rx, ry))) {
        const transform = placement(ctm, sx, sy, geometry.x, geometry.y);
        const size: [number, number] = [round(geometry.w * sx), round(geometry.h * sy)];
        if (!finite(...transform, ...size)) return null;
        this.count();
        return createNode('rect', {
          ...base,
          seq: this.nextSeq('rect'),
          transform,
          size,
          cornerRadius: round((rx + ry) / 2),
        });
      }
    }
    if (geometry.kind === 'ellipse' && orthogonal) {
      const transform = placement(ctm, sx, sy, geometry.cx - geometry.rx, geometry.cy - geometry.ry);
      const size: [number, number] = [round(geometry.rx * 2 * sx), round(geometry.ry * 2 * sy)];
      if (!finite(...transform, ...size)) return null;
      this.count();
      return createNode('ellipse', { ...base, seq: this.nextSeq('ellipse'), transform, size });
    }
    const data = transformPath(geometryData(geometry), ctm);
    if (!finite(...data)) return null;
    return this.pathNode(data, common);
  }

  /** 画板坐标里的一条路径 → 形状节点（和打开 PDF 一样的识别） */
  private pathNode(
    data: PathData,
    common: { fill: Fill | null; stroke: Stroke | null; fillRule: 'nonzero' | 'evenodd' },
  ): SceneNode | null {
    const base = { parent: '', index: '', fill: common.fill, stroke: common.stroke };
    // 只有填充时，没闭合的子路径和闭合的填出来一样：闭合上，好认出椭圆这些（两段圆弧画的圆常常不写 Z）
    if (!common.stroke) data = closeSubpaths(data);
    const frame = asRectangle(data, common.stroke !== null);
    if (frame) {
      const t = frame.transform;
      this.count();
      return createNode('rect', {
        ...base,
        seq: this.nextSeq('rect'),
        transform: [t[0], t[1], t[2], t[3], round(t[4]), round(t[5])],
        size: [round(frame.width), round(frame.height)],
        cornerRadius: 0,
      });
    }
    const subpaths = toSubpaths(data);
    const bounds = tightBounds(subpaths);
    if (!bounds) return null;
    const size: [number, number] = [round(bounds.x1 - bounds.x0), round(bounds.y1 - bounds.y0)];
    const transform: Matrix = [1, 0, 0, 1, round(bounds.x0), round(bounds.y0)];
    this.count();
    if (asEllipse(subpaths)) return createNode('ellipse', { ...base, seq: this.nextSeq('ellipse'), transform, size });
    const rounded = asRoundedRect(subpaths);
    if (rounded) {
      const radii = rounded.radii.map(round) as [number, number, number, number];
      const uniform = radii.every((r) => r === radii[0]);
      return createNode('rect', {
        ...base,
        seq: this.nextSeq('rect'),
        transform,
        size,
        cornerRadius: radii[0],
        ...(uniform ? {} : { cornerRadii: radii }),
      });
    }
    const smooth = asSmoothRoundedRect(subpaths);
    if (smooth) {
      const radii = smooth.radii;
      const uniform = radii.every((r) => r === radii[0]);
      return createNode('rect', {
        ...base,
        seq: this.nextSeq('rect'),
        transform,
        size,
        cornerRadius: radii[0],
        ...(uniform ? {} : { cornerRadii: radii }),
        cornerSmoothing: smooth.smoothing,
      });
    }
    return createNode('path', {
      ...base,
      seq: this.nextSeq('path'),
      transform,
      size,
      subpaths: shiftSubpaths(subpaths, -transform[4], -transform[5]),
      fillRule: common.fillRule,
    });
  }

  // ───────────── 填充和描边 ─────────────

  /** 纯色的画法（url 引用的另外算）；不画时返回 null */
  private solidPaint(paint: Paint, opacity: number, style: Style): Fill | null {
    if (paint.kind === 'none' || paint.kind === 'url') return null;
    const color = paint.kind === 'current' ? style.color : paint.color;
    const a = color.a * opacity;
    return a > 0 ? solid({ ...color, a: round(a) }) : null;
  }

  /** url(#…) 引用的渐变（图案只能去掉）。引用不到时用后备的颜色 */
  private urlFill(
    paint: Extract<Paint, { kind: 'url' }>,
    opacity: number,
    style: Style,
    bbox: Box | null,
    ctx: Ctx,
    node: SceneNode,
  ): Fill | null {
    const server = this.byId.get(paint.id);
    const tag = server ? localName(server.name) : '';
    const fallback = (): Fill | null => (paint.fallback ? this.solidPaint(paint.fallback, opacity, style) : null);
    if (tag === 'pattern') {
      this.issues.patterns++;
      return fallback();
    }
    if (!server || (tag !== 'linearGradient' && tag !== 'radialGradient')) return fallback();
    const gradient = this.gradient(server, opacity, bbox, ctx);
    if (!gradient) return fallback();
    if ('r' in gradient) return gradient.a > 0 ? solid(gradient) : null;
    const fill = gradientFill(gradient, node.transform, node.size);
    if (fill) return fill;
    // 换算不了（形状没有面积）：用平均色
    const stops = gradient.stops;
    return stops.length > 0 ? solid(stops[stops.length - 1]!.color) : null;
  }

  /** 渐变 → 画板坐标里的渐变（交给 PDF 那边同样的换算）。只有一个色标、范围是零时返回那个颜色 */
  private gradient(server: XmlElement, opacity: number, bbox: Box | null, ctx: Ctx): PdfGradient | Color | null {
    // 沿着 href 往上找：没写的属性、没有色标时用被引用的那个渐变的
    const chain: XmlElement[] = [];
    for (let el: XmlElement | undefined = server; el && chain.length < 8 && !chain.includes(el);) {
      chain.push(el);
      const href: string | undefined = el.attrs.href ?? el.attrs['xlink:href'];
      el = href?.startsWith('#') ? this.byId.get(href.slice(1)) : undefined;
    }
    const kind = localName(server.name) === 'radialGradient' ? 'radial' : 'linear';
    const attr = (name: string, sameKind = true): string | undefined => {
      for (const el of chain) {
        if (sameKind && localName(el.name) !== localName(server.name)) continue;
        if (el.attrs[name] !== undefined) return el.attrs[name];
      }
      return undefined;
    };
    const stopsOwner = chain.find((el) => el.children.some((c) => localName(c.name) === 'stop'));
    const stops: { offset: number; color: Color }[] = [];
    let last = 0;
    for (const stop of stopsOwner?.children ?? []) {
      if (localName(stop.name) !== 'stop') continue;
      const declared = this.declared(stop);
      const raw = (stop.attrs.offset ?? '0').trim();
      let offset = raw.endsWith('%') ? Number(raw.slice(0, -1)) / 100 : Number(raw);
      offset = Number.isFinite(offset) ? Math.min(1, Math.max(last, offset)) : last;
      last = offset;
      const colorText = declared['stop-color']?.trim() ?? 'black';
      const base = /^currentcolor$/i.test(colorText)
        ? ctx.style.color
        : (parseCssColor(colorText) ?? { r: 0, g: 0, b: 0, a: 1 });
      const a = base.a * parseOpacity(declared['stop-opacity']) * opacity;
      stops.push({ offset: round(offset), color: { ...base, a: round(a) } });
    }
    if (stops.length === 0) return null;
    if (stops.length === 1) return stops[0]!.color;

    const userSpace = attr('gradientUnits', false) === 'userSpaceOnUse';
    const own = parseTransform(attr('gradientTransform', false)) ?? IDENTITY;
    let matrix = ctx.ctm;
    if (!userSpace) {
      if (!bbox || bbox.x1 - bbox.x0 <= 1e-9 || bbox.y1 - bbox.y0 <= 1e-9) return stops[stops.length - 1]!.color;
      matrix = multiply(matrix, [bbox.x1 - bbox.x0, 0, 0, bbox.y1 - bbox.y0, bbox.x0, bbox.y0]);
    }
    matrix = multiply(matrix, own);
    const { w: vw, h: vh } = ctx.viewport;
    const diagonal = Math.sqrt((vw * vw + vh * vh) / 2);
    // 按包围盒算时百分比是 0～1，按用户坐标算时是视口的百分比
    const coord = (name: string, fallback: string, ref: number): number => {
      const raw = attr(name) ?? fallback;
      if (!userSpace) {
        const t = raw.trim();
        const n = t.endsWith('%') ? Number(t.slice(0, -1)) / 100 : Number(t);
        return Number.isFinite(n) ? n : 0;
      }
      return parseLength(raw, ref) ?? 0;
    };
    if (kind === 'linear') {
      return this.spread(
        {
          kind: 'linear',
          stops: normalizeStops(stops),
          x0: coord('x1', '0%', vw),
          y0: coord('y1', '0%', vh),
          x1: coord('x2', '100%', vw),
          y1: coord('y2', '0%', vh),
          r0: 0,
          r1: 0,
          matrix,
        },
        parseSpreadMethod(attr('spreadMethod', false)),
        bbox,
        ctx,
      );
    }
    const cx = coord('cx', '50%', vw);
    const cy = coord('cy', '50%', vh);
    return this.spread(
      {
        kind: 'radial',
        stops: normalizeStops(stops),
        x0: attr('fx') !== undefined ? coord('fx', '50%', vw) : cx,
        y0: attr('fy') !== undefined ? coord('fy', '50%', vh) : cy,
        r0: coord('fr', '0%', diagonal),
        x1: cx,
        y1: cy,
        r1: coord('r', '50%', diagonal),
        matrix,
      },
      parseSpreadMethod(attr('spreadMethod', false)),
      bbox,
      ctx,
    );
  }

  /** 重复、反射的渐变展开成一条更长的（按形状的包围盒在画板上的四个角算要铺多远，见 spread.ts） */
  private spread(gradient: PdfGradient, method: SpreadMethod, bbox: Box | null, ctx: Ctx): PdfGradient {
    if (method === 'pad' || !bbox) return gradient;
    const corners = [
      [bbox.x0, bbox.y0],
      [bbox.x1, bbox.y0],
      [bbox.x1, bbox.y1],
      [bbox.x0, bbox.y1],
    ].map(([x, y]) => {
      const [px, py] = applyToPoint(ctx.ctm, x!, y!);
      return { x: px, y: py };
    });
    return spreadGradient(gradient, method, corners);
  }

  /** 描边：宽度跟着变换缩放（non-scaling-stroke 除外），虚线一样；渐变描边的引用另外返回 */
  private strokeOf(
    style: Style,
    ctm: Matrix,
    nonScaling: boolean,
  ): { stroke: Stroke; ref: Extract<Paint, { kind: 'url' }> | null } | null {
    const paint = style.stroke;
    if (paint.kind === 'none' || !(style.strokeWidth > 0)) return null;
    const ref = paint.kind === 'url' ? paint : null;
    let color: Color;
    if (paint.kind === 'url') color = { r: 0, g: 0, b: 0, a: style.strokeOpacity };
    else {
      const base = paint.kind === 'current' ? style.color : paint.color;
      color = { ...base, a: round(base.a * style.strokeOpacity) };
      if (color.a <= 0) return null;
    }
    const scale = nonScaling ? 1 : Math.sqrt(Math.abs(linear(ctm).det));
    const width = round(style.strokeWidth * scale);
    if (!(width > 0)) return null;
    const dash = style.dashArray?.slice(0, MAX_DASH_SEGMENTS).map((v) => round(v * scale));
    const stroke: Stroke = {
      color,
      width,
      ...(dash && dash.length >= 2 && dash.some((v) => v > 0) ? { dash } : {}),
      ...(dash && style.dashOffset ? { dashOffset: round(style.dashOffset * scale) } : {}),
      ...(style.lineCap !== 'butt' ? { cap: style.lineCap } : {}),
      ...(style.lineJoin !== 'miter' ? { join: style.lineJoin } : {}),
      ...(style.lineJoin === 'miter' && style.miterLimit !== 4 ? { miterLimit: Math.min(100, style.miterLimit) } : {}),
    };
    return { stroke, ref };
  }

  /** <marker> 的样子 → 最接近的箭头：圆、方块、三角、菱形、开口的箭头、横杠 */
  private arrowHead(id: string): ArrowHead | null {
    const marker = this.byId.get(id);
    if (!marker || localName(marker.name) !== 'marker') return null;
    const find = (element: XmlElement): XmlElement | null => {
      for (const child of element.children) {
        const tag = localName(child.name);
        if (SHAPES.has(tag)) return child;
        if (tag === 'g' || tag === 'use') {
          const target =
            tag === 'use' ? this.byId.get((child.attrs.href ?? child.attrs['xlink:href'] ?? '').slice(1)) : child;
          const found = target ? (SHAPES.has(localName(target.name)) ? target : find(target)) : null;
          if (found) return found;
        }
      }
      return null;
    };
    const shape = find(marker);
    if (!shape) return 'triangle';
    const tag = localName(shape.name);
    const declared = this.declared(shape);
    const hollow = declared.fill?.trim() === 'none';
    if (tag === 'circle' || tag === 'ellipse') return hollow ? 'circleOpen' : 'circle';
    if (tag === 'rect') return 'square';
    if (tag === 'line') return 'bar';
    const data = tag === 'path' ? parsePathData(shape.attrs.d ?? '') : null;
    const subpaths = data ? toSubpaths(data) : null;
    const points = tag === 'path' ? (subpaths?.[0]?.anchors.length ?? 0) : parsePoints(shape.attrs.points ?? '').length;
    const closed = tag === 'polygon' || (subpaths?.[0]?.closed ?? false);
    if (!closed) return points <= 2 ? 'bar' : 'arrow';
    if (hollow) return 'triangleOpen';
    if (points === 4) return 'diamond';
    if (points > 6) return 'circle';
    return 'triangle';
  }

  // ───────────── 图片 ─────────────

  /** <image>：内嵌的位图是填了图片的矩形，内嵌的 SVG 拆开放进框里；链接到外面的不读 */
  private image(element: XmlElement, ctx: Ctx): Draft[] {
    if (!ctx.style.visible) return [];
    const href = (element.attrs.href ?? element.attrs['xlink:href'] ?? '').trim();
    const data = parseDataUrl(href);
    if (!data) {
      if (href) this.issues.images++;
      return [];
    }
    const { w: vw, h: vh } = ctx.viewport;
    const x = parseLength(element.attrs.x, vw) ?? 0;
    const y = parseLength(element.attrs.y, vh) ?? 0;
    let w = parseLength(element.attrs.width, vw);
    let h = parseLength(element.attrs.height, vh);
    const ratio = parseAspectRatio(element.attrs.preserveAspectRatio);
    this.shared.imageBytes += data.bytes.length;
    if (this.shared.imageBytes > MAX_IMAGE_BYTES) throw new SvgImportError('tooLarge');

    const svg =
      data.mime === 'image/svg+xml' || /^\s*(<\?xml|<svg)/.test(new TextDecoder().decode(data.bytes.subarray(0, 64)));
    if (svg) {
      if (this.depth >= MAX_NESTED_SVG) return [];
      let root: XmlElement;
      try {
        root = parseRoot(decodeSvgBytes(data.bytes));
      } catch {
        this.issues.images++;
        return [];
      }
      const nested = new SvgReader(root, this.shared, this.depth + 1);
      const viewBox = parseViewBox(root.attrs.viewBox);
      w ??= parseLength(root.attrs.width, NaN) ?? viewBox?.[2] ?? 100;
      h ??= parseLength(root.attrs.height, NaN) ?? viewBox?.[3] ?? 100;
      if (!(w > 0) || !(h > 0)) return [];
      return this.group(nested.nested(ctx.ctm, { x, y, w, h }, ratio));
    }

    const size = encodedImageSize(data.bytes);
    const mime = sniffImageMime(data.bytes);
    if (!size || !mime) {
      this.issues.images++;
      return [];
    }
    w ??= size.width;
    h ??= size.height;
    if (!(w > 0) || !(h > 0)) return [];
    const key = `svg-image-${this.shared.pendingImages.size + 1}`;
    this.shared.pendingImages.set(key, { bytes: data.bytes, mime, width: size.width, height: size.height });
    const fit: ImageFill['fit'] = ratio.align === 'none' ? 'stretch' : ratio.slice ? 'cover' : 'contain';
    const xAlign = ratio.align.slice(1, 4);
    const yAlign = ratio.align.slice(5, 8);
    const pan = (align: string): number => (align === 'Min' ? -1 : align === 'Max' ? 1 : 0);
    const fill: ImageFill = {
      type: 'image',
      assetId: key,
      fit,
      ...(fit !== 'stretch' && pan(xAlign) !== 0 ? { panX: pan(xAlign) } : {}),
      ...(fit !== 'stretch' && pan(yAlign) !== 0 ? { panY: pan(yAlign) } : {}),
    };
    const { sx, sy } = linear(ctx.ctm);
    if (!(sx > 0) || !(sy > 0)) return [];
    const transform = placement(ctx.ctm, sx, sy, x, y);
    const node = createNode('rect', {
      parent: '',
      index: '',
      seq: this.nextSeq('rect'),
      transform,
      size: [round(w * sx), round(h * sy)],
      cornerRadius: 0,
      fill,
      stroke: null,
    });
    this.count();
    return [{ node }];
  }

  // ───────────── 文字 ─────────────

  /**
   * <text>：按 x、y 分成一段段（tspan 写了新位置就是新的一段），同一条基线上的几段拼成一行，
   * 左边对齐、行距一样的几行拼成一个多行的文本。每段字的字体、字号、粗细、颜色不一样时变成字符级样式。
   * 我们手里没有字体的度量，只能估计：文本框的顶边按平均的上沿退回去；居中、右对齐的字用固定宽度的文本框
   * （宽度留足），对齐点正好在原来的位置上
   */
  private text(element: XmlElement, ctx: Ctx): Draft[] {
    // 沿路径排的字（<textPath>）：变成沿路径排列的文本
    const textPath = element.children.find((c) => localName(c.name) === 'textPath');
    if (textPath) {
      const onPath = this.pathText(element, textPath, ctx);
      if (onPath) return onPath;
      this.issues.text++;
    }
    interface Piece {
      text: string;
      style: Style;
    }
    interface Chunk {
      x: number | null;
      y: number | null;
      dy: number;
      pieces: Piece[];
    }
    const chunks: Chunk[] = [];
    const { w: vw, h: vh } = ctx.viewport;
    const first = (el: XmlElement, name: string, ref: number, em: number): number | null => {
      const list = parseLengthList(el.attrs[name], ref, em);
      return list && list.length > 0 ? list[0]! : null;
    };
    const start = (el: XmlElement, style: Style): void => {
      const x = first(el, 'x', vw, style.fontSize);
      const y = first(el, 'y', vh, style.fontSize);
      const dx = first(el, 'dx', vw, style.fontSize) ?? 0;
      const dy = first(el, 'dy', vh, style.fontSize) ?? 0;
      // 只挪了一点点（上标、下标那样）、没写 x 的接着前面那段
      if (x === null && y === null && Math.abs(dy) < style.fontSize * 0.6) return;
      chunks.push({ x: x === null ? null : x + dx, y, dy, pieces: [] });
    };
    const walk = (el: XmlElement, style: Style): void => {
      for (const item of el.content) {
        if (typeof item === 'string') {
          if (chunks.length === 0) chunks.push({ x: 0, y: 0, dy: 0, pieces: [] });
          chunks[chunks.length - 1]!.pieces.push({ text: item, style });
          continue;
        }
        const tag = localName(item.name);
        if (tag !== 'tspan' && tag !== 'a' && tag !== 'textPath') continue;
        const declared = this.declared(item);
        if (declared.display?.trim() === 'none') continue;
        const childStyle = computeStyle(style, declared, ctx.viewport);
        start(item, childStyle);
        walk(item, childStyle);
      }
    };
    const own = ctx.style;
    chunks.push({
      x: first(element, 'x', vw, own.fontSize) ?? 0,
      y: first(element, 'y', vh, own.fontSize) ?? 0,
      dy: first(element, 'dy', vh, own.fontSize) ?? 0,
      pieces: [],
    });
    chunks[0]!.x! += first(element, 'dx', vw, own.fontSize) ?? 0;
    walk(element, own);

    // 空白：没有要求保留时，换行、制表都当空格，连着的空格只留一个，整段开头结尾的去掉
    const pieces = chunks.flatMap((c) => c.pieces);
    let previousSpace = true;
    for (const piece of pieces) {
      let text = piece.text.replace(/[\n\r\t]/g, ' ');
      if (!piece.style.preserveSpace) {
        text = text.replace(/ {2,}/g, ' ');
        if (previousSpace) text = text.replace(/^ /, '');
        if (text) previousSpace = text.endsWith(' ');
      } else if (text) previousSpace = false;
      piece.text = text;
    }
    for (let i = pieces.length - 1; i >= 0; i--) {
      const piece = pieces[i]!;
      if (piece.style.preserveSpace) break;
      piece.text = piece.text.replace(/ +$/, '');
      if (piece.text) break;
    }

    // 一行一行：每段算出自己的起点，同一条基线上的拼在一起
    interface Line {
      x: number;
      y: number;
      anchor: Style['textAnchor'];
      pieces: Piece[];
    }
    const lines: Line[] = [];
    let cy = 0;
    let lineX = 0;
    for (const chunk of chunks) {
      const visible = chunk.pieces.filter((p) => p.text);
      const y = chunk.y ?? cy + chunk.dy;
      const fontSize = (visible[0] ?? chunk.pieces[0])?.style.fontSize ?? own.fontSize;
      const current = lines[lines.length - 1];
      const sameLine = current && Math.abs(y - current.y) < fontSize * 0.3;
      if (chunk.x === null && current && (sameLine || chunk.y === null)) {
        // 没写 x：接在这一行后面（换了行的从这一行的起点开始）
        if (sameLine) current.pieces.push(...visible);
        else if (visible.length > 0) lines.push({ x: lineX, y, anchor: current.anchor, pieces: visible });
      } else if (sameLine && chunk.x !== null && chunk.x >= current.x) {
        current.pieces.push(...visible);
      } else if (visible.length > 0) {
        lineX = chunk.x ?? lineX;
        lines.push({ x: lineX, y, anchor: visible[0]!.style.textAnchor, pieces: visible });
      }
      cy = y;
    }
    // 不保留空白时，每行开头结尾的空格不要（换行处多出来的空格浏览器画了也看不见）
    for (const line of lines) {
      const visible = line.pieces.filter((p) => p.text);
      const head = visible[0];
      const tail = visible[visible.length - 1];
      if (head && !head.style.preserveSpace) head.text = head.text.replace(/^ +/, '');
      if (tail && !tail.style.preserveSpace) tail.text = tail.text.replace(/ +$/, '');
    }
    const filled = lines.filter((l) => l.pieces.some((p) => p.text));
    if (filled.length === 0) return [];
    // 竖排（writing-mode: vertical-rl、tb 这些）：每段写了 x 的是新的一列，变成一个竖排的文本
    if (own.vertical) {
      const columns: Line[] = [];
      // 没有字的段（<text> 自己、空的 tspan）写的位置也算数：<text y="20"><tspan x="…">…</tspan> 的第一列从 20 开始
      let lastX: number | null = null;
      let lastY: number | null = null;
      for (const chunk of chunks) {
        const visible = chunk.pieces.filter((p) => p.text);
        if (visible.length === 0) {
          lastX = chunk.x ?? lastX;
          lastY = chunk.y ?? lastY;
          continue;
        }
        const current = columns[columns.length - 1];
        if (current && (chunk.x === null || Math.abs(chunk.x - current.x) < 0.5)) current.pieces.push(...visible);
        else
          columns.push({
            x: chunk.x ?? current?.x ?? lastX ?? 0,
            y: chunk.y ?? current?.y ?? lastY ?? 0,
            anchor: visible[0]!.style.textAnchor,
            pieces: visible,
          });
      }
      for (const column of columns) {
        const head = column.pieces[0];
        if (head && !head.style.preserveSpace) head.text = head.text.replace(/^ +/, '');
      }
      // vertical-lr 的几列从左往右排，我们的竖排文本只会从右往左：每列单独一个竖排文本，位置都对
      if (own.leftToRight && columns.length > 1) {
        return columns.flatMap((column) => {
          const node = this.textNode([column], ctx, { vertical: true });
          return node ? [{ node }] : [];
        });
      }
      const node = columns.length > 0 ? this.textNode(columns, ctx, { vertical: true }) : null;
      return node ? [{ node }] : [];
    }

    // 左边对齐、行距一样、字号差不多的几行拼成一个文本
    const blocks: Line[][] = [];
    for (const line of filled) {
      const block = blocks[blocks.length - 1];
      const prev = block?.[block.length - 1];
      const size = line.pieces[0]!.style.fontSize;
      if (block && prev && Math.abs(line.x - prev.x) < 0.5 && line.anchor === prev.anchor && line.y > prev.y) {
        const step = line.y - prev.y;
        const spacing = block.length > 1 ? block[1]!.y - block[0]!.y : step;
        const sizeOk = Math.abs(prev.pieces[0]!.style.fontSize - size) <= size * 0.25;
        if (sizeOk && step < size * 3 && Math.abs(step - spacing) <= Math.max(0.5, spacing * 0.1)) {
          block.push(line);
          continue;
        }
      }
      blocks.push([line]);
    }
    const out: Draft[] = [];
    for (const block of blocks) {
      const node = this.textNode(block, ctx);
      if (node) out.push({ node });
    }
    return out;
  }

  /**
   * <textPath>（#200）：引用的路径（href 指的形状，或者 SVG 2 的 path 属性）换到画板坐标里，成为沿路径排列的文本。
   * startOffset（长度或者路径长度的百分比）是起点；居中、右对齐的往前挪估计的字宽的一半、一整个；side="right" 是翻到另一侧
   * （从终点往回读）。<textPath> 外面的字不要。找不到路径时返回 null，调用方按普通文字处理
   */
  private pathText(element: XmlElement, textPath: XmlElement, ctx: Ctx): Draft[] | null {
    let data: PathData | null = null;
    let ctm = ctx.ctm;
    if (textPath.attrs.path) data = parsePathData(textPath.attrs.path);
    else {
      const href = textPath.attrs.href ?? textPath.attrs['xlink:href'];
      const target = href?.startsWith('#') ? this.byId.get(href.slice(1)) : undefined;
      const tag = target ? localName(target.name) : '';
      if (target && SHAPES.has(tag)) {
        // 被引用的路径在文字的用户坐标里，自己的 transform 照样算
        ctm = multiply(ctx.ctm, parseTransform(target.attrs.transform) ?? IDENTITY);
        const geometry = this.geometry(target, tag, { ...ctx, ctm });
        data = geometry ? geometryData(geometry) : null;
      }
    }
    if (!data || data.length === 0) return null;
    const subpaths = toSubpaths(transformPath(data, ctm)).slice(0, 1);
    if (subpaths.length === 0 || subpaths[0]!.anchors.length < 2) return null;
    // 路径上的字：<textPath> 里面的文字和 <tspan>，空白照普通文字的规则收
    const pieces: { text: string; style: Style }[] = [];
    const declared = this.declared(textPath);
    const pathStyle = computeStyle(ctx.style, declared, ctx.viewport);
    const walk = (el: XmlElement, style: Style): void => {
      for (const item of el.content) {
        if (typeof item === 'string') {
          pieces.push({ text: item, style });
          continue;
        }
        const tag = localName(item.name);
        if (tag !== 'tspan' && tag !== 'a') continue;
        const childDeclared = this.declared(item);
        if (childDeclared.display?.trim() === 'none') continue;
        walk(item, computeStyle(style, childDeclared, ctx.viewport));
      }
    };
    walk(textPath, pathStyle);
    let previousSpace = true;
    for (const piece of pieces) {
      let text = piece.text.replace(/[\n\r\t]/g, ' ');
      if (!piece.style.preserveSpace) {
        text = text.replace(/ {2,}/g, ' ');
        if (previousSpace) text = text.replace(/^ /, '');
        if (text) previousSpace = text.endsWith(' ');
      }
      piece.text = text;
    }
    const tail = [...pieces].reverse().find((p) => p.text);
    if (tail && !tail.style.preserveSpace) tail.text = tail.text.replace(/ +$/, '');
    if (!pieces.some((p) => p.text.trim())) return [];
    const scale = Math.sqrt(Math.abs(linear(ctx.ctm).det));
    const length = subpathLength(subpaths[0]!);
    const rawOffset = (textPath.attrs.startOffset ?? '0').trim();
    let offset = rawOffset.endsWith('%')
      ? (Number(rawOffset.slice(0, -1)) / 100) * length
      : (parseLength(rawOffset, length) ?? 0) * scale;
    if (!Number.isFinite(offset)) offset = 0;
    const anchor = pathStyle.textAnchor;
    if (anchor !== 'start') {
      const size = pathStyle.fontSize * scale;
      const width = estimateWidth(pieces.map((p) => p.text).join('')) * size;
      offset -= anchor === 'middle' ? width / 2 : width;
    }
    const flip = textPath.attrs.side?.trim() === 'right';
    const node = this.textNode([{ x: 0, y: 0, anchor: 'start', pieces }], ctx, {
      onPath: {
        subpaths,
        ...(Math.abs(offset) > 1e-3 ? { offset: round(offset) } : {}),
        ...(flip ? { flip: true } : {}),
      },
    });
    return node ? [{ node }] : [];
  }

  private textNode(
    lines: { x: number; y: number; anchor: Style['textAnchor']; pieces: { text: string; style: Style }[] }[],
    ctx: Ctx,
    mode: { vertical?: boolean; onPath?: TextNode['onPath'] } = {},
  ): SceneNode | null {
    const { det } = linear(ctx.ctm);
    const scale = Math.sqrt(Math.abs(det));
    if (!(scale > 0)) return null;
    const firstPiece = lines[0]!.pieces.find((p) => p.text) ?? lines[0]!.pieces[0]!;
    const base = firstPiece.style;
    const size = round(base.fontSize * scale);
    if (!(size > 0)) return null;
    const family = this.familyFor(base.fontFamily, null);
    const weightOf = (s: Style): number =>
      s.fontWeightSet ? s.fontWeight : fontWeight({ name: firstFamily(s.fontFamily), bold: false } as PdfTextFont);
    const italicOf = (s: Style): boolean =>
      s.italic || fontItalic({ name: firstFamily(s.fontFamily), italic: false } as PdfTextFont);
    const colorOf = (s: Style): Color | null => {
      const paint = s.fill.kind === 'none' && s.stroke.kind !== 'none' ? s.stroke : s.fill;
      if (paint.kind === 'none') return null;
      if (paint.kind === 'url') return this.urlColor(paint.id) ?? { r: 0, g: 0, b: 0, a: 1 };
      const c = paint.kind === 'current' ? s.color : paint.color;
      return { ...c, a: round(c.a * (s.fill.kind === 'none' ? s.strokeOpacity : s.fillOpacity)) };
    };
    if (base.fill.kind === 'none' && base.stroke.kind !== 'none') this.issues.text++;
    const text = lines.map((l) => l.pieces.map((p) => p.text).join('')).join('\n');
    if (!text.trim()) return null;
    const count = lines.length;
    // 竖排时行距是列和列的距离（x 方向，往左排）
    const spacing =
      count > 1
        ? mode.vertical
          ? Math.abs(lines[count - 1]!.x - lines[0]!.x) / (count - 1)
          : (lines[count - 1]!.y - lines[0]!.y) / (count - 1)
        : 0;
    const lineHeight = count > 1 ? Math.min(4, Math.max(0.8, round(spacing / base.fontSize))) : 1.2;
    const baseline = size * ((lineHeight - (ASCENT + DESCENT)) / 2 + ASCENT);
    const anchor = lines[0]!.anchor;
    // 估计宽度：中日韩的字一个字宽，别的大约半个多
    const estimate = Math.max(...lines.map((l) => estimateWidth(l.pieces.map((p) => p.text).join(''))));
    const fixed = anchor !== 'start' && !mode.vertical && !mode.onPath;
    const width = round(Math.max(size, fixed ? estimate * size * 1.4 + size * 2 : estimate * size));
    const height = round(lineHeight * size * count);
    // 基线起点（或者居中、右对齐的那个点）在画板上的位置，和文字的方向
    const [px, py] = applyToPoint(ctx.ctm, lines[0]!.x, lines[0]!.y);
    const length = Math.hypot(ctx.ctm[0], ctx.ctm[1]);
    const ux = ctx.ctm[0] / length;
    const uy = ctx.ctm[1] / length;
    const vx = -uy;
    const vy = ux;
    const ax = anchor === 'middle' ? width / 2 : anchor === 'end' ? width : 0;
    let transform: Matrix = [
      round(ux),
      round(uy),
      round(vx),
      round(vy),
      round(px - ux * ax - vx * baseline),
      round(py - uy * ax - vy * baseline),
    ];
    if (mode.vertical) {
      // 竖排：本地坐标的原点在文本框的右上角，第一列的中线在 x 上；字从 y 往下排（居中、靠下的往上挪估计的长度）
      const along = estimate * size;
      const shift = anchor === 'middle' ? along / 2 : anchor === 'end' ? along : 0;
      const half = (lineHeight * size) / 2;
      transform = [
        round(ux),
        round(uy),
        round(vx),
        round(vy),
        round(px + ux * half - vx * shift),
        round(py + uy * half - vy * shift),
      ];
    }
    if (mode.onPath) transform = IDENTITY;
    if (!finite(...transform, width, height)) return null;
    const fill = colorOf(base);
    const plain: TextNode = createNode('text', {
      parent: '',
      index: '',
      seq: this.nextSeq('text'),
      transform,
      size: [width, height],
      text,
      style: {
        fontFamily: family,
        fontSize: size,
        fontWeight: weightOf(base),
        lineHeight,
        letterSpacing: round(base.letterSpacing * scale),
        ...(italicOf(base) ? { italic: true } : {}),
        ...(base.underline ? { underline: true } : {}),
        ...(base.strikethrough ? { strikethrough: true } : {}),
      },
      align:
        mode.vertical || mode.onPath ? 'left' : anchor === 'middle' ? 'center' : anchor === 'end' ? 'right' : 'left',
      sizing: fixed ? 'fixed' : 'auto',
      fill: fill ? solid(fill) : null,
      ...(mode.vertical ? { vertical: true } : {}),
      ...(mode.onPath ? { onPath: mode.onPath } : {}),
    });
    this.count();
    // 每个字的样式（换行符跟着前一个字），和默认不同的变成字符级样式
    const styles: (Partial<CharacterStyle> | null)[] = [];
    lines.forEach((line, li) => {
      if (li > 0) styles.push(null);
      for (const piece of line.pieces) {
        const s = piece.style;
        const color = colorOf(s);
        const style: Partial<CharacterStyle> = {
          fontFamily: this.familyFor(s.fontFamily, family),
          fontSize: round(s.fontSize * scale),
          fontWeight: weightOf(s),
          italic: italicOf(s),
          underline: s.underline,
          strikethrough: s.strikethrough,
          letterSpacing: round(s.letterSpacing * scale),
          color,
        };
        for (let i = 0; i < piece.text.length; i++) styles.push(style);
      }
    });
    let node: TextNode = { ...plain, spans: spansFromStyles(plain, styles) };
    if (!node.spans) delete (node as { spans?: unknown }).spans;
    // 渐变的字
    if (base.fill.kind === 'url') {
      const server = this.byId.get(base.fill.id);
      if (server && /Gradient$/.test(localName(server.name))) {
        const bbox: Box = {
          x0: lines[0]!.x - ax / scale,
          y0: lines[0]!.y - baseline / scale,
          x1: lines[0]!.x - ax / scale + width / scale,
          y1: lines[0]!.y - baseline / scale + height / scale,
        };
        const gradient = this.gradient(server, base.fillOpacity, bbox, ctx);
        if (gradient && !('r' in gradient)) {
          const fillGradient = gradientFill(gradient, transform, [width, height]);
          if (fillGradient) node = { ...node, fillGradient, fill: solid(averageColor(fillGradient)) };
        }
      }
    }
    return node;
  }

  /** 渐变当纯色用时的颜色（字的颜色、描边的退路）：色标的平均 */
  private urlColor(id: string): Color | null {
    const server = this.byId.get(id);
    if (!server) return null;
    const stops = server.children.filter((c) => localName(c.name) === 'stop');
    if (stops.length === 0) return null;
    const colors = stops.map(
      (s) => parseCssColor(this.declared(s)['stop-color'] ?? 'black') ?? { r: 0, g: 0, b: 0, a: 1 },
    );
    const n = colors.length;
    return {
      r: colors.reduce((t, c) => t + c.r, 0) / n,
      g: colors.reduce((t, c) => t + c.g, 0) / n,
      b: colors.reduce((t, c) => t + c.b, 0) / n,
      a: 1,
    };
  }

  /**
   * font-family 的列表 → 我们的西文、中文字体：列表里有我们正好有的字体就用它；
   * 否则按第一个字体名猜它是无衬线、衬线还是等宽，换成那一类的字体（同打开 PDF）。
   * 写的是中文字体时西文跟着 base（整段的默认）走，免得每个中文字都多出一份字符级样式
   */
  private familyFor(raw: string, base: FontPair | null): FontPair {
    const names = raw
      .split(',')
      .map((n) => n.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
    const generic = (name: string): FontPair | null => {
      const n = name.toLowerCase();
      if (n === 'serif' || n === 'ui-serif') return this.shared.fonts.serif;
      if (n === 'monospace' || n === 'ui-monospace') return this.shared.fonts.mono;
      if (/^(sans-serif|system-ui|ui-sans-serif|-apple-system|blinkmacsystemfont)$/.test(n))
        return this.shared.fonts.sans;
      return null;
    };
    const own = (name: string): FontPair => {
      const category = this.shared.fonts[familyCategory(name)];
      if (isCjkFamily(name)) return { latin: base?.latin ?? category.latin, cjk: name };
      return { latin: name, cjk: base?.cjk ?? category.cjk };
    };
    for (const name of names) {
      if (generic(name)) break;
      const known = this.shared.families.get(name.toLowerCase()) ?? this.shared.options.findFont?.(name) ?? null;
      if (known) return own(known);
    }
    const first = names[0] ?? 'serif';
    const pair = generic(first) ?? this.shared.fonts[familyCategory(first)];
    // 写的字体我们都没有：保留原来的名字（不是 sans-serif 这种通用的名字时）
    if (this.shared.options.keepMissingFonts && !generic(first)) return own(first);
    if (base && isCjkFamily(first)) return { latin: base.latin, cjk: pair.cjk };
    return pair;
  }

  // ───────────── 范围 ─────────────

  /** 一组节点在画板上画出来的大致范围（形状按外框，编组按里面的东西） */
  private boundsOf(drafts: readonly Draft[]): Box | null {
    let box: Box | null = null;
    const grow = (b: Box | null): void => {
      if (!b) return;
      box = box
        ? {
            x0: Math.min(box.x0, b.x0),
            y0: Math.min(box.y0, b.y0),
            x1: Math.max(box.x1, b.x1),
            y1: Math.max(box.y1, b.y1),
          }
        : b;
    };
    const visit = (draft: Draft, m: Matrix): void => {
      const own = multiply(m, draft.node.transform);
      if (draft.children) {
        // 蒙版组只算蒙版的范围
        const list = (draft.node as GroupNode).mask ? draft.children.slice(-1) : draft.children;
        for (const child of list) visit(child, own);
        return;
      }
      const [w, h] = draft.node.size;
      const corners = [
        applyToPoint(own, 0, 0),
        applyToPoint(own, w, 0),
        applyToPoint(own, 0, h),
        applyToPoint(own, w, h),
      ];
      grow({
        x0: Math.min(...corners.map((c) => c[0])),
        y0: Math.min(...corners.map((c) => c[1])),
        x1: Math.max(...corners.map((c) => c[0])),
        y1: Math.max(...corners.map((c) => c[1])),
      });
    };
    for (const d of drafts) visit(d, IDENTITY);
    return box;
  }

  /** 节点在某个元素的用户坐标里的范围（裁剪、蒙版的 objectBoundingBox 用） */
  private userBounds(drafts: readonly Draft[], ctm: Matrix): Box | null {
    const box = this.boundsOf(drafts);
    const inverse = invert(ctm);
    if (!box || !inverse) return null;
    const corners = [
      applyToPoint(inverse, box.x0, box.y0),
      applyToPoint(inverse, box.x1, box.y0),
      applyToPoint(inverse, box.x0, box.y1),
      applyToPoint(inverse, box.x1, box.y1),
    ];
    return {
      x0: Math.min(...corners.map((c) => c[0])),
      y0: Math.min(...corners.map((c) => c[1])),
      x1: Math.max(...corners.map((c) => c[0])),
      y1: Math.max(...corners.map((c) => c[1])),
    };
  }

  // ───────────── 整理 ─────────────

  /**
   * 转换完以后整理一遍（从里往外）：认回箭头和画框，去掉只包着一个东西、自己什么都没设的编组
   * （名字、不透明度、效果挪到那个东西上，效果一样）
   */
  private tidy(list: Draft[]): Draft[] {
    for (const draft of list) if (draft.children) draft.children = this.tidy(draft.children);
    let out = this.mergeArrows(list);
    out = this.recoverFrames(out);
    return out.flatMap((draft) => this.collapse(draft));
  }

  /** 我们导出的箭头：一条描边的线紧跟着一个按描边颜色填充的箭头（见 pdf/arrows.ts） */
  private mergeArrows(list: Draft[]): Draft[] {
    const out: Draft[] = [];
    for (let i = 0; i < list.length; i++) {
      const line = list[i]!;
      const heads = list[i + 1];
      const merged = heads && !line.children && !heads.children ? recoverArrows(line.node, heads.node) : null;
      if (merged) {
        out.push({ node: merged });
        i++;
      } else out.push(line);
    }
    return out;
  }

  /**
   * 画框：我们导出时写成"只有填充的矩形、按同一个矩形裁剪的内容、只有描边的同样的矩形"三件（填充、描边可以没有）；
   * Figma 的"裁剪内容"的画框也是按一个矩形裁剪的编组。按矩形（圆角矩形）裁剪的蒙版组都认成画框，
   * 前后紧挨着的同样大小的填充、描边矩形合进去；里面的东西换到画框的坐标里
   */
  private recoverFrames(list: Draft[]): Draft[] {
    const out: Draft[] = [];
    for (let i = 0; i < list.length; i++) {
      const draft = list[i]!;
      const group = draft.node;
      const clip = draft.children?.[draft.children.length - 1];
      if (
        group.type !== 'group' ||
        group.mask !== 'shape' ||
        !clip ||
        clip.node.type !== 'rect' ||
        draft.children!.length < 2
      ) {
        out.push(draft);
        continue;
      }
      const shape = clip.node;
      const inverse = invert(shape.transform);
      if (!inverse) {
        out.push(draft);
        continue;
      }
      const previous = out[out.length - 1];
      const fillRect =
        previous &&
        previous.node.type === 'rect' &&
        !previous.children &&
        sameRect(previous.node, shape) &&
        previous.node.fill &&
        !previous.node.stroke
          ? previous.node
          : null;
      const next = list[i + 1];
      const strokeRect =
        next &&
        next.node.type === 'rect' &&
        !next.children &&
        sameRect(next.node, shape) &&
        !next.node.fill &&
        next.node.stroke
          ? next.node
          : null;
      if (fillRect && (fillRect.opacity !== 1 || fillRect.blendMode !== 'normal' || fillRect.effects)) {
        out.push(draft);
        continue;
      }
      if (fillRect) out.pop();
      if (strokeRect) i++;
      // Figma 把画框的背景画在裁剪的里面、作为第一个东西，描边画成最后一个：也合进画框
      const content = draft.children!.slice(0, -1);
      const plainRect = (d: Draft | undefined, part: 'fill' | 'stroke'): RectNode | null => {
        const n = d?.node;
        if (!d || d.children || n?.type !== 'rect' || !sameRect(n, shape) || n.opacity !== 1) return null;
        if (n.blendMode !== 'normal' || n.effects || n.name) return null;
        return part === 'fill' ? (n.fill && !n.stroke ? n : null) : !n.fill && n.stroke ? n : null;
      };
      const innerFill = fillRect ? null : plainRect(content[0], 'fill');
      if (innerFill) content.shift();
      const innerStroke = strokeRect ? null : plainRect(content[content.length - 1], 'stroke');
      if (innerStroke) content.pop();
      const frame: FrameNode = createNode('frame', {
        parent: '',
        index: '',
        seq: this.nextSeq('frame'),
        name: group.name ?? fillRect?.name,
        transform: shape.transform,
        size: shape.size,
        opacity: group.opacity,
        blendMode: group.blendMode,
        ...(group.effects ? { effects: group.effects } : {}),
        fill: fillRect?.fill ?? innerFill?.fill ?? null,
        stroke: strokeRect?.stroke ?? innerStroke?.stroke ?? null,
        cornerRadius: shape.cornerRadius,
        ...(shape.cornerRadii ? { cornerRadii: shape.cornerRadii } : {}),
        ...(shape.cornerSmoothing ? { cornerSmoothing: shape.cornerSmoothing } : {}),
        clip: true,
      });
      const children = content.map((child) => ({
        ...child,
        node: { ...child.node, transform: multiply(inverse, child.node.transform) } as SceneNode,
      }));
      out.push({ node: frame, children });
    }
    return out;
  }

  private collapse(draft: Draft): Draft[] {
    const group = draft.node;
    if (group.type !== 'group' || !draft.children) return [draft];
    if (draft.children.length === 0) return [];
    if (group.mask || draft.children.length !== 1) return [draft];
    const only = draft.children[0]!;
    const child = only.node;
    if (group.name && child.name) return [draft];
    if (group.effects && child.effects) return [draft];
    if (group.blendMode !== 'normal' && child.blendMode !== 'normal') return [draft];
    const node = {
      ...child,
      transform: multiply(group.transform, child.transform),
      opacity: round(group.opacity * child.opacity),
      blendMode: child.blendMode !== 'normal' ? child.blendMode : group.blendMode,
      ...(group.name && !child.name ? { name: group.name } : {}),
      ...(group.effects && !child.effects ? { effects: group.effects as readonly Effect[] } : {}),
    } as SceneNode;
    return [{ ...only, node }];
  }
}

// ───────────── 小工具 ─────────────

function geometryData(geometry: Geometry): PathData {
  if (geometry.kind === 'rect')
    return rectData(geometry.x, geometry.y, geometry.w, geometry.h, geometry.rx, geometry.ry);
  if (geometry.kind === 'ellipse') return ellipseData(geometry.cx, geometry.cy, geometry.rx, geometry.ry);
  return geometry.data;
}

/** 每个没闭合的子路径补上闭合 */
/** 估计一段字有多少个字宽：中日韩的字一个字宽，别的大约半个多（没有字体度量时用） */
function estimateWidth(text: string): number {
  return [...text].reduce((sum, ch) => sum + (/[⺀-鿿가-힯豈-﫿＀-￯]/.test(ch) ? 1 : 0.62), 0);
}

/** 一条子路径的长度（曲线按 16 段折线近似） */
function subpathLength(sub: Subpath): number {
  const anchors = sub.anchors;
  const n = anchors.length;
  let total = 0;
  const segments = sub.closed ? n : n - 1;
  for (let i = 0; i < segments; i++) {
    const a = anchors[i]!;
    const b = anchors[(i + 1) % n]!;
    let px = a.x;
    let py = a.y;
    for (let k = 1; k <= 16; k++) {
      const t = k / 16;
      const u = 1 - t;
      const x = u * u * u * a.x + 3 * u * u * t * a.outX + 3 * u * t * t * b.inX + t * t * t * b.x;
      const y = u * u * u * a.y + 3 * u * u * t * a.outY + 3 * u * t * t * b.inY + t * t * t * b.y;
      total += Math.hypot(x - px, y - py);
      px = x;
      py = y;
    }
  }
  return total;
}

/** 本地坐标里的包围盒经过变换以后在画板上的包围盒 */
function transformBox(box: Box, m: Matrix): Box {
  const pts = [
    [box.x0, box.y0],
    [box.x1, box.y0],
    [box.x1, box.y1],
    [box.x0, box.y1],
  ].map(([x, y]) => applyToPoint(m, x!, y!));
  return {
    x0: Math.min(...pts.map((p) => p[0])),
    y0: Math.min(...pts.map((p) => p[1])),
    x1: Math.max(...pts.map((p) => p[0])),
    y1: Math.max(...pts.map((p) => p[1])),
  };
}

function closeSubpaths(data: PathData): PathData {
  const out: PathData = [];
  let open = false;
  for (let i = 0; i < data.length;) {
    const command = data[i]!;
    const arity = command === MOVE || command === LINE ? 2 : command === CLOSE ? 0 : command === QUAD ? 4 : 6;
    if (command === MOVE && open) out.push(CLOSE);
    for (let k = 0; k <= arity; k++) out.push(data[i + k]!);
    open = command !== CLOSE;
    i += arity + 1;
  }
  if (open) out.push(CLOSE);
  return out;
}

function sameRect(a: RectNode, b: RectNode): boolean {
  const close = (x: number, y: number) => Math.abs(x - y) <= 0.01;
  const radii = (n: RectNode) => n.cornerRadii ?? [n.cornerRadius, n.cornerRadius, n.cornerRadius, n.cornerRadius];
  return (
    a.transform.every((v, i) => close(v, b.transform[i]!)) &&
    close(a.size[0], b.size[0]) &&
    close(a.size[1], b.size[1]) &&
    radii(a).every((r, i) => close(r, radii(b)[i]!)) &&
    (a.cornerSmoothing ?? 0) === (b.cornerSmoothing ?? 0)
  );
}

function averageColor(fill: { stops: readonly { color: Color }[] }): Color {
  const n = fill.stops.length;
  return {
    r: round(fill.stops.reduce((t, s) => t + s.color.r, 0) / n),
    g: round(fill.stops.reduce((t, s) => t + s.color.g, 0) / n),
    b: round(fill.stops.reduce((t, s) => t + s.color.b, 0) / n),
    a: round(fill.stops.reduce((t, s) => t + s.color.a, 0) / n),
  };
}

function firstFamily(raw: string): string {
  return (raw.split(',')[0] ?? '').trim().replace(/^['"]|['"]$/g, '');
}

/** data: 地址 → 内容和类型；不是 data: 地址时返回 null */
function parseDataUrl(href: string): { mime: string; bytes: Uint8Array } | null {
  const match = /^data:([^;,]*)((?:;[^;,]*)*?),([\s\S]*)$/i.exec(href);
  if (!match) return null;
  const mime = (match[1] || 'text/plain').trim().toLowerCase();
  const base64 = /;base64/i.test(match[2]!);
  const payload = match[3]!;
  try {
    if (base64) {
      const binary = atob(payload.replace(/\s+/g, ''));
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return { mime, bytes };
    }
    return { mime, bytes: new TextEncoder().encode(decodeURIComponent(payload)) };
  } catch {
    return null;
  }
}

function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57)
    return 'image/webp';
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  return null;
}
