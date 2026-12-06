import type { Image } from 'canvaskit-wasm';
import { arrowPaths } from './arrows';
import {
  isExtraBlendMode,
  gradientDegenerate,
  angularWedges,
  miterLimitOf,
  DEFAULT_MITER_LIMIT,
  activeEffects,
  knockoutBoost,
  blurSigma,
  IDENTITY,
  dashPattern,
  gradientGeometry,
  hasShapeStyle,
  strokeAlignOf,
  hasBoxCorners,
  rectNeedsCorners,
  invert,
  isSafeLinkUrl,
  linkRuns,
  maskParts,
  multiply,
  normalizeStops,
  radialEllipseMatrix,
  transformRect,
  translation,
  unionRects,
  worldTransform,
  type ArtboardNode,
  type Color,
  type GradientFill,
  type ImageFill,
  type Matrix,
  type NodeId,
  type Rect,
  type SceneNode,
  type TextNode,
} from '@shiba/core';
import {
  GlyphOutlines,
  WebFonts,
  dataUrl,
  escapeText,
  jpegInfo,
  serializeSvg,
  svgColor,
  svgEl,
  svgMatrix,
  svgNumber,
  svgOpacity,
  svgPath,
  xmlSafe,
  type SfntFont,
  type SvgElement,
} from '@shiba/io';
import { exportFont } from './text/embed';
import { bakeImage, bakePlan } from './bake';
import { placeImage } from './images';
import { clipsChildren, isPlainShape, type NodeTypeDef, type ShapeParts } from './node-types';
import { toPathData } from './path-data';
import type { PdfExportContext } from './pdf';
import type { PaintPart } from './renderer';
import type { LoadedFace } from './text/fonts';
import { appendRunGlyphs } from './text/outline';
import {
  TextShaper,
  decorationData,
  decorationRect,
  type ShapedEmoji,
  type ShapedRun,
  type ShapedText,
} from './text/shaped';

/**
 * 把画板导出成 SVG，每个画板一个文件。和导出 PDF 一样是遍历节点树，只是写的是 SVG 元素：
 * - 形状：矩形、椭圆写成 <rect>、<ellipse>，其余写成路径；填充、描边、不透明度原样写；
 * - 渐变写成 SVG 的线性、径向渐变，几何直接用节点的本地坐标；椭圆的径向渐变用 gradientTransform 压扁；
 * - 混合模式写成 CSS 的 mix-blend-mode，16 种一一对应；不透明度写在元素上就是"先合成再整体透明"，和画布的离屏层一样；
 * - 蒙版组：按轮廓裁剪的写成 <clipPath>，按透明度、亮度遮的写成 <mask>（mask-type 区分两种）；
 * - 图片放在 <defs> 里，用 <use> 摆到形状里，再按形状的轮廓裁剪；调色和模糊先烤进像素；
 * - 文字两种写法（见 SvgTextMode）。
 *
 * 1 个文档单位是 SVG 的 1 个用户单位（CSS 像素）。
 *
 * 这个模块单独作为 @shiba/renderer/svg 导出，只有导出时才用得到，宿主可以按需加载。
 */

export type SvgExportContext = PdfExportContext;

/**
 * 文字怎么写：
 * - text：真正的文字。用到的字体做成子集内嵌在文件里，每个字按排版引擎给出的位置摆放，样子和画布上一致；
 *   可以搜索、选中、复制，在装了同样字体的设计软件里可以直接改字。
 * - outline：转成轮廓。每段字是一条路径，在哪里打开都一样，但不再是文字。
 */
export type SvgTextMode = 'text' | 'outline';

export interface SvgExportOptions {
  text: SvgTextMode;
  /** 写进 <title> 的标题 */
  title?: string;
}

/** 导出一个画板，返回 SVG 文件的内容 */
export async function exportSvg(
  context: SvgExportContext,
  artboard: NodeId,
  options: SvgExportOptions,
): Promise<string> {
  const board = context.store.get(artboard);
  if (board?.type !== 'artboard') throw new Error(`not an artboard: ${artboard}`);
  const exporter = new SvgExporter(context, options.text);
  try {
    await exporter.prepare([board]);
    return exporter.document(board, options.title);
  } finally {
    exporter.dispose();
  }
}

/**
 * 导出选中的几个对象，返回 SVG 文件的内容。画面正好框住这些对象（描边留出余量），
 * 每个对象按它在画布上的位置摆放：父节点的变换算进去，父节点的不透明度、混合模式、蒙版不算。
 * 对象按给的顺序从下到上画，调用方负责排好层序。没有看得见的对象时抛出错误
 */
export async function exportSvgNodes(
  context: SvgExportContext,
  ids: readonly NodeId[],
  options: SvgExportOptions,
): Promise<string> {
  const nodes = ids.map((id) => context.store.get(id)).filter((node): node is SceneNode => !!node?.visible);
  if (nodes.length === 0) throw new Error('nothing to export');
  const exporter = new SvgExporter(context, options.text);
  try {
    await exporter.prepare(nodes);
    return exporter.selection(nodes, options.title);
  } finally {
    exporter.dispose();
  }
}

/** 一个图层的 SVG：box 是它对应的本地坐标范围 */
export interface SvgLayer {
  svg: string;
  box: Rect;
}

/**
 * 把一批节点各自写成一段可以内联进网页的 SVG，给网页播放器当图层用（代替渲染成图片）。
 * 字体不写在每个图层里，而是所有图层共用一份 @font-face（fontCss），由播放器放进网页。
 * 元素 id（渐变、裁剪、蒙版、图片）以 SVG_ID_PLACEHOLDER 开头，播放器每次把图层放进网页时换成一个唯一的前缀：
 * 同一个网页里可能同时有好几份一样的图层（平滑切换时前后两页都在），id 重复的话引用会指到别的那份上。
 * 这样同样的内容得到一模一样的字符串，播放器也靠这一点认出"内容没变"。
 */
export class SvgLayers {
  private constructor(private readonly exporter: SvgExporter) {}

  /** @param mode 文字写成文字（默认）还是轮廓（不要字体，可以当图片画到画布上，导出视频时用） */
  static async create(
    context: SvgExportContext,
    nodes: readonly NodeId[],
    mode: SvgTextMode = 'text',
  ): Promise<SvgLayers> {
    const exporter = new SvgExporter(context, mode);
    const roots = nodes.map((id) => context.store.get(id)).filter((node): node is SceneNode => !!node);
    await exporter.prepare(roots);
    return new SvgLayers(exporter);
  }

  /** 一个节点（不含它自己的变换和混合模式，含不透明度）。节点不存在或什么都不画时返回 null */
  layer(id: NodeId): SvgLayer | null {
    const node = this.exporter.context.store.get(id);
    return node ? this.exporter.layer(node) : null;
  }

  /** 同 layer，写的是给的这个节点（编译演示稿时按关键帧改了宽高、圆角、颜色的样子），box 在它自己的本地坐标里 */
  layerOf(node: SceneNode): SvgLayer | null {
    return this.exporter.layer(node);
  }

  /**
   * 文本动画拆开的一部分：只写这个文本节点里 [start, end) 的字（连同各自的下划线、删除线），viewBox 是 box（节点本地坐标）。
   * 按原文件字形显示的文字、只能画成图片的文字拆不了，返回 null
   */
  textPart(id: NodeId, start: number, end: number, box: Rect): string | null {
    const node = this.exporter.context.store.get(id);
    return node?.type === 'text' ? this.exporter.textPart(node, { start, end }, box) : null;
  }

  /**
   * 一个节点里的一部分（编组、画框里的对象单独加了动画时，演示稿把外面那一层拆成几块）：从这个节点开始写，
   * filter 说每个节点怎么写（同渲染器的 paintFilter），viewBox 是 box（节点本地坐标）。什么都不画时返回 null。
   * overrides 里的节点换成给的样子写（编组里的对象按关键帧改了宽高、颜色时一格格画成胶片，#205）
   */
  piece(
    id: NodeId,
    box: Rect,
    filter: (node: SceneNode) => PaintPart,
    overrides?: ReadonlyMap<NodeId, SceneNode>,
  ): string | null {
    const node = this.exporter.context.store.get(id);
    return node ? this.exporter.piece(node, box, filter, overrides) : null;
  }

  /** 所有图层用到的字体 */
  fontCss(): string {
    return this.exporter.fonts.css();
  }

  dispose(): void {
    this.exporter.dispose();
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const XLINK_NS = 'http://www.w3.org/1999/xlink';
const MISSING_IMAGE_COLOR: Color = { r: 0.82, g: 0.83, b: 0.85, a: 1 };
/**
 * 图层 SVG 里元素 id 的前缀占位符，由播放器换成真正的前缀（见 SvgLayers）。
 * 用一个控制字符：文字里的控制字符写出之前都去掉了，不会和内容混淆
 */
export const SVG_ID_PLACEHOLDER = '\u0001';

type Attrs = Record<string, string | number | null | undefined | false>;

/** 准备好的字体文件：文字模式要解析出来做子集，轮廓模式要读字形轮廓 */
interface PreparedFace {
  face: LoadedFace;
  font: SfntFont;
  outlines: GlyphOutlines | null;
}

/** 烤好、编码好的图片，一张图可以被好几个形状用 */
interface ImageData {
  href: string;
  width: number;
  height: number;
  pad: number;
  /** 去背景的蒙版（PNG 的地址）：原图原样放、用 <mask> 遮。省略表示不用遮（烤好了或者没有蒙版） */
  mask?: string;
}

class SvgExporter {
  readonly fonts = new WebFonts();
  private readonly shaper: TextShaper;
  private readonly shaped = new Map<NodeId, ShapedText>();
  /** 字体文件 → 准备好的字体；null 表示取不到或者用不了 */
  private readonly faces = new Map<string, PreparedFace | null>();
  private readonly imageData = new Map<string, ImageData | null>();
  private readonly remapped = new WeakSet<ShapedRun>();
  /** 用到了真正的斜体文件的家族 */
  private readonly italicFamilies = new Set<string>();

  // 以下是正在写的这一份 SVG 的状态
  /** 只写文字里的这一段（文本动画拆开的一部分），null 表示全写 */
  private range: { start: number; end: number } | null = null;
  /** 只写一部分节点（见 piece）；平时是 null，全写 */
  private filter: ((node: SceneNode) => PaintPart) | null = null;
  /** 换成给的样子写的节点（见 piece）；平时是 null */
  private overrides: ReadonlyMap<NodeId, SceneNode> | null = null;
  private prefix = '';
  private counter = 0;
  private defs: SvgElement[] = [];
  /** 图片 → 它在 <defs> 里的 id */
  private imageIds = new Map<string, string>();

  constructor(
    readonly context: SvgExportContext,
    private readonly mode: SvgTextMode,
  ) {
    this.shaper = new TextShaper(context.ck, context.layouts, context.fonts, context.appearances);
  }

  dispose(): void {
    this.shaper.dispose();
  }

  // ───────────── 准备：排版、取字体文件 ─────────────

  async prepare(roots: readonly SceneNode[]): Promise<void> {
    const { store } = this.context;
    const needed = new Map<string, LoadedFace>();
    // 竖排里用到的字体：竖排的标点要按字形画（见 plainText），保留为文字时也要读字形轮廓
    const rotated = new Set<string>();
    const visit = (node: SceneNode): void => {
      if (!node.visible) return;
      if (node.type === 'text' && !this.shaper.frozen(node) && !this.shaped.has(node.id)) {
        const shaped = this.shaper.shape(node);
        this.shaped.set(node.id, shaped);
        if (shaped !== 'raster') {
          for (const run of shaped.runs) {
            needed.set(run.face.key, run.face);
            if (run.angles) rotated.add(run.face.key);
          }
        }
      }
      for (const child of store.children(node.id)) visit(child);
    };
    for (const root of roots) visit(root);

    await Promise.all(
      [...needed.values()]
        .filter((face) => !this.faces.has(face.key))
        .map(async (face) => {
          try {
            const font = await exportFont(face);
            // 字体的许可不让嵌进文件：这些字画成轮廓
            const outlines =
              this.mode === 'outline' || rotated.has(face.key) || font.embeddingRestricted
                ? new GlyphOutlines(font)
                : null;
            this.faces.set(face.key, { face, font, outlines });
          } catch (error) {
            console.warn(`[shiba] 字体无法写进 SVG：${face.key}`, error);
            this.faces.set(face.key, null);
          }
        }),
    );

    for (const [id, shaped] of this.shaped) {
      if (shaped === 'raster') continue;
      // 有字体文件用不了的文字只能画成图片
      if (shaped.runs.some((run) => !this.faces.get(run.face.key))) {
        this.shaped.set(id, 'raster');
        continue;
      }
      for (const run of shaped.runs) {
        // 字形编号按嵌入的字体文件对一遍，见 TextShaper.remapToEmbedded。同一段字只对一次
        if (!this.remapped.has(run)) {
          this.shaper.remapToEmbedded(run, this.faces.get(run.face.key)!.font.bytes);
          this.remapped.add(run);
        }
        if (run.face.italic) this.italicFamilies.add(run.face.family);
      }
    }
    // 先知道哪些家族用到了真正的斜体文件，再记字：这些家族里模拟的斜体要放进单独的字体（见 syntheticItalic）
    if (this.mode === 'text') {
      for (const shaped of this.shaped.values()) {
        if (shaped === 'raster') continue;
        for (const run of shaped.runs) this.registerChars(run);
      }
    }
  }

  /**
   * 这段字是不是"模拟的斜体，可这个家族还用到了真正的斜体文件"：浏览器会拿那个斜体文件来画，
   * 所以这段字用一个单独的家族名（同一个字体文件，只有正体），写 font-style="italic" 时浏览器还是自己斜切，
   * 和别的字留在同一个 <text> 里，复制时不断开
   */
  private syntheticItalic(run: ShapedRun): boolean {
    return run.skew > 0 && !run.face.italic && this.italicFamilies.has(run.face.family);
  }

  /** 记下一段字要用的字，做字体子集时留下它们的字形 */
  /** 这段字画成轮廓：导出时选了转成轮廓，或者字体的许可不让嵌进文件 */
  private asOutline(run: ShapedRun): boolean {
    return this.mode === 'outline' || this.faces.get(run.face.key)?.font.embeddingRestricted === true;
  }

  private registerChars(run: ShapedRun): void {
    const prepared = this.faces.get(run.face.key);
    // 画成轮廓的字不嵌字体
    if (!prepared || !run.color || this.asOutline(run)) return;
    const chars = new Set<number>();
    for (const text of run.text) for (const char of visibleChars(text)) chars.add(char.codePointAt(0)!);
    const glyphs = new Set<number>(run.glyphs);
    // 浏览器按嵌入字体的字符映射表找字形，排版时用的可能是别的字形（连字、变体），所以映射到的字形也要留下
    const typeface = this.shaper.embeddedTypeface(run.face);
    if (typeface && chars.size > 0) {
      for (const glyph of typeface.getGlyphIDs(String.fromCodePoint(...chars))) glyphs.add(glyph);
    }
    const { face } = prepared;
    const synthetic = this.syntheticItalic(run);
    this.fonts.use(
      synthetic ? `${face.key}|synthetic-italic` : face.key,
      {
        family: synthetic ? syntheticItalicFamily(face.family) : face.family,
        weight: face.weight,
        italic: face.italic,
        font: prepared.font,
      },
      chars,
      glyphs,
    );
  }

  // ───────────── 文件 ─────────────

  document(board: ArtboardNode, title?: string): string {
    this.begin('');
    const [width, height] = board.size;
    const body = this.node(board, IDENTITY, { blend: false, root: true });
    return this.file(width, height, body, title);
  }

  /** 选中的几个对象：画面是它们在世界坐标里的范围，原点挪到范围的左上角 */
  selection(nodes: readonly SceneNode[], title?: string): string {
    this.begin('');
    const { store } = this.context;
    const placed = nodes.map((node) => ({ node, world: worldTransform(store, node.id) }));
    const box = unionRects(placed.map(({ node, world }) => transformRect(world, paddedBounds(this.context, node))));
    if (!box || box.w <= 0 || box.h <= 0) throw new Error('nothing to export');
    const shift = translation(-box.x, -box.y);
    const body = placed.flatMap(({ node, world }) =>
      this.node(node, multiply(shift, world), { blend: true, root: false }),
    );
    return this.file(box.w, box.h, body, title);
  }

  /** 一个完整的 SVG 文件：尺寸、标题、<defs>（文字模式下有内嵌字体）和内容 */
  private file(width: number, height: number, body: SvgElement[], title?: string): string {
    const defs: SvgElement[] = [];
    const css = this.mode === 'text' ? this.fonts.css() : '';
    if (css) defs.push(svgEl('style', {}, [escapeText(css)]));
    defs.push(...this.defs);
    const root = svgEl(
      'svg',
      {
        xmlns: SVG_NS,
        'xmlns:xlink': XLINK_NS,
        version: '1.1',
        width,
        height,
        viewBox: `0 0 ${svgNumber(width)} ${svgNumber(height)}`,
      },
      [
        ...(title ? [svgEl('title', {}, [escapeText(xmlSafe(title))])] : []),
        ...(defs.length > 0 ? [svgEl('defs', {}, defs)] : []),
        ...body,
      ],
    );
    return `<?xml version="1.0" encoding="UTF-8"?>\n${serializeSvg(root)}\n`;
  }

  layer(node: SceneNode): SvgLayer | null {
    this.begin(SVG_ID_PLACEHOLDER);
    const body = this.node(node, IDENTITY, { blend: false, root: false });
    if (body.length === 0) return null;
    const box = paddedBounds(this.context, node);
    const root = svgEl(
      'svg',
      {
        xmlns: SVG_NS,
        'xmlns:xlink': XLINK_NS,
        viewBox: [box.x, box.y, box.w, box.h].map(svgNumber).join(' '),
        width: '100%',
        height: '100%',
        preserveAspectRatio: 'none',
        overflow: 'visible',
      },
      [...(this.defs.length > 0 ? [svgEl('defs', {}, this.defs)] : []), ...body],
    );
    return { svg: serializeSvg(root), box };
  }

  piece(
    node: SceneNode,
    box: Rect,
    filter: (node: SceneNode) => PaintPart,
    overrides?: ReadonlyMap<NodeId, SceneNode>,
  ): string | null {
    this.begin(SVG_ID_PLACEHOLDER);
    this.filter = filter;
    this.overrides = overrides && overrides.size > 0 ? overrides : null;
    let body: SvgElement[];
    try {
      body = this.node(node, IDENTITY, { blend: false, root: false });
    } finally {
      this.filter = null;
      this.overrides = null;
    }
    if (body.length === 0) return null;
    const root = svgEl(
      'svg',
      {
        xmlns: SVG_NS,
        'xmlns:xlink': XLINK_NS,
        viewBox: [box.x, box.y, box.w, box.h].map(svgNumber).join(' '),
        width: '100%',
        height: '100%',
        preserveAspectRatio: 'none',
        overflow: 'visible',
      },
      [...(this.defs.length > 0 ? [svgEl('defs', {}, this.defs)] : []), ...body],
    );
    return serializeSvg(root);
  }

  textPart(node: TextNode, range: { start: number; end: number }, box: Rect): string | null {
    const shaped = this.shaped.get(node.id);
    if (this.shaper.frozen(node) || !shaped || shaped === 'raster') return null;
    this.begin(SVG_ID_PLACEHOLDER);
    this.range = range;
    let body: SvgElement[];
    try {
      body = this.node(node, IDENTITY, { blend: false, root: false });
    } finally {
      this.range = null;
    }
    const root = svgEl(
      'svg',
      {
        xmlns: SVG_NS,
        'xmlns:xlink': XLINK_NS,
        viewBox: [box.x, box.y, box.w, box.h].map(svgNumber).join(' '),
        width: '100%',
        height: '100%',
        preserveAspectRatio: 'none',
        overflow: 'visible',
      },
      [...(this.defs.length > 0 ? [svgEl('defs', {}, this.defs)] : []), ...body],
    );
    return serializeSvg(root);
  }

  private begin(prefix: string): void {
    this.prefix = prefix;
    this.counter = 0;
    this.defs = [];
    this.imageIds = new Map();
  }

  private id(kind: string): string {
    return `${this.prefix}${kind}${++this.counter}`;
  }

  // ───────────── 节点 ─────────────

  private node(node: SceneNode, own: Matrix, options: { blend: boolean; root: boolean }): SvgElement[] {
    if (!node.visible) return [];
    const def = this.context.registry.get(node.type);
    if (!def) return [];
    // 只写一部分节点时（见 piece）：跳过的不写，children、open 不写自己、只写里面的东西（open 不裁）
    const part = this.filter ? this.filter(node) : 'all';
    if (part === 'skip') return [];
    const drawSelf = part === 'all';
    // Photoshop 独有的混合模式、背景模糊：SVG 里没有写法（滤镜取不到下面的画面），连同下面的东西烤成图片盖在原处
    // （图片的范围是世界坐标，换回父节点的坐标），和导出 PDF 一样
    const backdrop = activeEffects(node).some((e) => e.type === 'backgroundBlur' && e.radius > 0);
    if (drawSelf && (isExtraBlendMode(node.blendMode) || backdrop)) {
      const patch = this.context.rasterizeComposite?.(node);
      const inverse = patch ? invert(worldTransform(this.context.store, node.id)) : null;
      if (patch && inverse) {
        return [
          svgEl('image', {
            transform: svgMatrix(multiply(own, inverse)),
            x: patch.box.x,
            y: patch.box.y,
            width: patch.box.w,
            height: patch.box.h,
            preserveAspectRatio: 'none',
            'xlink:href': dataUrl('image/png', patch.png),
          }),
        ];
      }
    }
    const content = drawSelf ? this.self(node, def) : [];

    if (def.children === 'clip') {
      const children = this.children(this.context.store.children(node.id));
      // 画板、画框裁剪子节点。导出的就是这个画板时，画面本身就是它的范围，不用再裁；关了裁剪的画框不裁
      if (options.root || !clipsChildren(def, node) || part === 'open') content.push(...children);
      else if (children.length > 0) {
        const clip = this.clipPath(node, null);
        content.push(clip ? svgEl('g', { 'clip-path': `url(#${clip})` }, children) : svgEl('g', {}, children));
      }
    } else if (def.children === 'draw') {
      const { mask, contents } = maskParts(this.context.store, node);
      if (mask?.visible) content.push(...this.masked(node, mask, contents));
      else content.push(...this.children(this.context.store.children(node.id)));
    }
    // 画框的描边画在里面的东西上面
    if (drawSelf && def.strokeOver && !def.draw) content.push(...this.shape(node, 'stroke'));
    if (content.length === 0) return [];

    const attrs: Attrs = {
      transform: svgMatrix(own),
      opacity: node.opacity < 1 ? svgNumber(Math.max(0, node.opacity)) : null,
      style:
        options.blend && node.blendMode !== 'normal' && !isExtraBlendMode(node.blendMode)
          ? `mix-blend-mode:${node.blendMode}`
          : null,
      filter: this.effectFilter(node),
      // 图片的替代文字：读屏软件念的说明
      ...(node.alt && 'fill' in node && node.fill?.type === 'image' ? { role: 'img', 'aria-label': node.alt } : {}),
    };
    return wrap(content, attrs);
  }

  /**
   * 投影、内阴影、图层模糊写成一个 <filter>，返回 url(#id)；没有这些效果时返回 null。
   * 投影：透明度通道（扩展用 feMorphology 先扩或缩）偏移、模糊、上色；内阴影：透明度反过来再偏移、模糊、上色，
   * 只留形状里面的部分；最后按"投影、对象本身、内阴影"的顺序合起来，有图层模糊时整体再模糊一次。
   * 背景模糊在这里不写：滤镜取不到下面的画面，整个节点连同下面的东西烤成图片（见 node）；烤不了时只剩对象本身
   */
  private effectFilter(node: SceneNode): string | null {
    const effects = activeEffects(node).filter((e) => e.type !== 'backgroundBlur');
    if (effects.length === 0) return null;
    const id = this.id('f');
    const steps: SvgElement[] = [];
    const below: string[] = [];
    const above: string[] = [];
    effects.forEach((e, i) => {
      if (e.type !== 'dropShadow' && e.type !== 'innerShadow') return;
      const key = `e${i}`;
      const sigma = blurSigma(e.blur);
      let source = 'SourceAlpha';
      const spread = e.type === 'dropShadow' ? e.spread : Math.max(0, e.spread);
      if (spread !== 0) {
        // 投影的扩展往外扩，内阴影的扩展让形状往里缩（阴影伸得更进去）
        const dilate = e.type === 'dropShadow' && spread > 0;
        steps.push(
          svgEl('feMorphology', {
            in: source,
            operator: dilate ? 'dilate' : 'erode',
            radius: svgNumber(Math.abs(spread)),
            result: `${key}s`,
          }),
        );
        source = `${key}s`;
      }
      if (e.type === 'innerShadow') {
        steps.push(
          svgEl('feComponentTransfer', { in: source, result: `${key}v` }, [
            svgEl('feFuncA', { type: 'table', tableValues: '1 0' }),
          ]),
        );
        source = `${key}v`;
      }
      steps.push(svgEl('feOffset', { in: source, dx: svgNumber(e.x), dy: svgNumber(e.y), result: `${key}o` }));
      source = `${key}o`;
      if (sigma > 0) {
        steps.push(svgEl('feGaussianBlur', { in: source, stdDeviation: svgNumber(sigma), result: `${key}b` }));
        source = `${key}b`;
      }
      steps.push(svgEl('feFlood', { 'flood-color': svgColor(e.color), 'flood-opacity': svgOpacity(e.color.a) ?? 1 }));
      const colored = e.type === 'dropShadow' ? key : `${key}c`;
      steps.push(svgEl('feComposite', { in2: source, operator: 'in', result: colored }));
      if (e.type === 'innerShadow') {
        steps.push(svgEl('feComposite', { in: colored, in2: 'SourceAlpha', operator: 'in', result: key }));
        above.push(key);
      } else if (e.knockout) {
        // 只在对象外面显示：挖掉对象下面的部分；对象的透明度先按填充放大回去（见 core 的 knockoutBoost）
        const boost = knockoutBoost(node);
        let cutter = 'SourceAlpha';
        if (boost > 1) {
          cutter = `${key}m`;
          steps.push(
            svgEl('feComponentTransfer', { in: 'SourceAlpha', result: cutter }, [
              svgEl('feFuncA', { type: 'linear', slope: svgNumber(boost) }),
            ]),
          );
        }
        steps.push(svgEl('feComposite', { in: key, in2: cutter, operator: 'out', result: `${key}k` }));
        below.push(`${key}k`);
      } else below.push(key);
    });
    const merged = [...below, 'SourceGraphic', ...above];
    steps.push(
      svgEl(
        'feMerge',
        { result: 'merged' },
        merged.map((name) => svgEl('feMergeNode', { in: name })),
      ),
    );
    const blur = effects.find((e) => e.type === 'layerBlur');
    if (blur?.type === 'layerBlur' && blur.radius > 0) {
      steps.push(svgEl('feGaussianBlur', { in: 'merged', stdDeviation: svgNumber(blurSigma(blur.radius)) }));
    }
    // 滤镜的范围按画出来的范围（含投影、模糊）写，免得默认的 10% 留边把阴影切掉
    const region = this.context.geometry.drawnBounds(node);
    this.defs.push(
      svgEl(
        'filter',
        {
          id,
          filterUnits: 'userSpaceOnUse',
          x: svgNumber(region.x - 1),
          y: svgNumber(region.y - 1),
          width: svgNumber(region.w + 2),
          height: svgNumber(region.h + 2),
          'color-interpolation-filters': 'sRGB',
        },
        steps,
      ),
    );
    return `url(#${id})`;
  }

  private children(nodes: readonly SceneNode[]): SvgElement[] {
    return nodes.flatMap((child) => {
      const node = this.overrides?.get(child.id) ?? child;
      return this.node(node, node.transform, { blend: true, root: false });
    });
  }

  private self(node: SceneNode, def: NodeTypeDef): SvgElement[] {
    switch (node.type) {
      case 'page':
      case 'group':
        return [];
      case 'artboard': {
        if (!node.fill) return [];
        const [w, h] = node.size;
        return [svgEl('rect', { width: w, height: h, ...this.fillAttrs(node.fill, { x: 0, y: 0, w, h }) })];
      }
      case 'text':
        return this.text(node);
      default:
        return def.draw ? this.raster(node) : this.shape(node, def.strokeOver ? 'fill' : 'all');
    }
  }

  /** 蒙版组：按轮廓裁剪写成 <clipPath>，按透明度或亮度遮写成 <mask> */
  private masked(group: SceneNode, mask: SceneNode, contents: readonly SceneNode[]): SvgElement[] {
    const inner = this.children(contents);
    if (inner.length === 0) return [];
    if (group.type === 'group' && group.mask === 'shape' && isPlainShape(this.context.registry, mask)) {
      const clip = this.clipPath(mask, mask.transform);
      // 蒙版没有轮廓（空路径）时什么都露不出来
      return clip ? [svgEl('g', { 'clip-path': `url(#${clip})` }, inner)] : [];
    }
    const drawn = this.node(mask, mask.transform, { blend: true, root: false });
    if (drawn.length === 0) return [];
    const region = maskRegion(this.context, mask);
    const id = this.id('m');
    const alpha = !(group.type === 'group' && group.mask === 'luminance');
    this.defs.push(
      svgEl(
        'mask',
        {
          id,
          maskUnits: 'userSpaceOnUse',
          x: region.x,
          y: region.y,
          width: region.w,
          height: region.h,
          // 不写时是按亮度遮
          'mask-type': alpha ? 'alpha' : null,
          style: alpha ? 'mask-type:alpha' : null,
        },
        drawn,
      ),
    );
    return [svgEl('g', { mask: `url(#${id})` }, inner)];
  }

  /** 按一个节点的轮廓裁剪的 <clipPath>，返回 id；节点没有轮廓时返回 null */
  private clipPath(node: SceneNode, transform: Matrix | null): string | null {
    const geometry = this.geometry(node);
    if (!geometry) return null;
    const attrs = { ...geometry.attrs };
    if (attrs['fill-rule']) {
      attrs['clip-rule'] = attrs['fill-rule'];
      delete attrs['fill-rule'];
    }
    if (transform) attrs.transform = svgMatrix(transform);
    const id = this.id('c');
    this.defs.push(svgEl('clipPath', { id, clipPathUnits: 'userSpaceOnUse' }, [svgEl(geometry.tag, attrs)]));
    return id;
  }

  /** 外侧描边用的蒙版：一大块白色（盖住整个描边能伸到的范围）上挖掉形状（黑色），返回它的 id */
  private outsideMask(node: SceneNode, geometry: { tag: string; attrs: Attrs }, pad: number): string {
    const box = this.context.geometry.localBounds(node);
    const x = box.x - pad;
    const y = box.y - pad;
    const width = box.w + pad * 2;
    const height = box.h + pad * 2;
    const id = this.id('m');
    this.defs.push(
      svgEl('mask', { id, maskUnits: 'userSpaceOnUse', x, y, width, height }, [
        svgEl('rect', { x, y, width, height, fill: '#ffffff' }),
        svgEl(geometry.tag, { ...geometry.attrs, fill: '#000000' }),
      ]),
    );
    return id;
  }

  // ───────────── 形状 ─────────────

  /**
   * 节点轮廓的写法：矩形、椭圆用对应的元素，在设计软件里打开还是矩形、椭圆；其余写成路径。
   * @param asPath 一律写成路径：虚线从路径的起点开始排，<rect>、<ellipse> 的起点和画布上的不一定一样
   */
  private geometry(node: SceneNode, asPath = false): { tag: string; attrs: Attrs } | null {
    const [w, h] = node.size;
    // 四个角不一样、反向圆角、倒角、有平滑度的矩形写成路径（<rect> 只能表示四个角一样的普通圆角）
    const plainRect = node.type === 'artboard' || (hasBoxCorners(node) && !rectNeedsCorners(node));
    if (plainRect && w > 0 && h > 0 && !asPath) {
      const r = hasBoxCorners(node) ? Math.max(0, Math.min(node.cornerRadius, w / 2, h / 2)) : 0;
      return { tag: 'rect', attrs: { width: w, height: h, rx: r > 0 ? r : null, ry: r > 0 ? r : null } };
    }
    if (node.type === 'ellipse' && w > 0 && h > 0 && !asPath) {
      return { tag: 'ellipse', attrs: { cx: w / 2, cy: h / 2, rx: w / 2, ry: h / 2 } };
    }
    const { ck } = this.context;
    const path = this.context.geometry.outlineOf(node);
    const data = toPathData(ck, path);
    if (data.length === 0) return null;
    const evenOdd = path.getFillType() === ck.FillType.EvenOdd;
    return { tag: 'path', attrs: { d: svgPath(data), 'fill-rule': evenOdd ? 'evenodd' : null } };
  }

  private shape(node: SceneNode, parts: ShapeParts = 'all'): SvgElement[] {
    if (!hasShapeStyle(node)) return [];
    const fill = parts === 'stroke' ? null : node.fill;
    const stroke = parts !== 'fill' && node.stroke && node.stroke.width > 0 ? node.stroke : null;
    if (!fill && !stroke) return [];
    const dash = stroke ? dashPattern(stroke) : null;
    const geometry = this.geometry(node, dash !== null);
    if (!geometry) return [];
    // 渐变描边：SVG 的描边能直接用渐变（几何同样是节点的本地坐标）
    const strokeGradient = stroke?.gradient
      ? this.gradient(stroke.gradient, this.context.geometry.localBounds(node))
      : null;
    const strokePaint: Attrs =
      typeof strokeGradient === 'string'
        ? { stroke: `url(#${strokeGradient})` }
        : strokeGradient
          ? { stroke: svgColor(strokeGradient), 'stroke-opacity': svgOpacity(strokeGradient.a) }
          : stroke
            ? { stroke: svgColor(stroke.color), 'stroke-opacity': svgOpacity(stroke.color.a) }
            : {};
    const strokeAttrs: Attrs = stroke
      ? {
          ...strokePaint,
          'stroke-width': stroke.width,
          'stroke-linecap': stroke.cap && stroke.cap !== 'butt' ? stroke.cap : null,
          'stroke-linejoin': stroke.join && stroke.join !== 'miter' ? stroke.join : null,
          // SVG 的默认斜接限制也是 4，只在尖角、不是默认值时写
          'stroke-miterlimit':
            (stroke.join ?? 'miter') === 'miter' && miterLimitOf(stroke) !== DEFAULT_MITER_LIMIT
              ? miterLimitOf(stroke)
              : null,
          'stroke-dasharray': dash ? dash.map(svgNumber).join(' ') : null,
          'stroke-dashoffset': dash && stroke.dashOffset ? stroke.dashOffset : null,
        }
      : {};

    // 内侧、外侧的描边：SVG 的描边只能居中。和画布上一样描两倍宽，再裁掉不要的那一半：内侧按形状裁（clip-path），
    // 外侧用蒙版挖掉形状里面（mask）。这样在设计软件里打开还是一条描边，不是一块形状。
    // 渐变描边也一样（stroke 是渐变的引用）
    const align = stroke ? strokeAlignOf(node) : 'center';
    if (stroke && align !== 'center') {
      const out: SvgElement[] = [];
      if (fill?.type === 'image') out.push(...this.imageFill(node, fill, geometry));
      else if (fill)
        out.push(
          svgEl(geometry.tag, { ...geometry.attrs, ...this.fillAttrs(fill, this.context.geometry.localBounds(node)) }),
        );
      const doubled = { ...geometry.attrs, fill: 'none', ...strokeAttrs, 'stroke-width': stroke.width * 2 };
      if (align === 'inside') {
        const clip = this.clipPath(node, null);
        if (clip) out.push(svgEl('g', { 'clip-path': `url(#${clip})` }, [svgEl(geometry.tag, doubled)]));
        return out;
      }
      const mask = this.outsideMask(node, geometry, stroke.width * 2);
      out.push(svgEl('g', { mask: `url(#${mask})` }, [svgEl(geometry.tag, doubled)]));
      return out;
    }
    // 开放路径两头有箭头：填充照常，描的是缩短过的线，箭头另画一条按描边颜色填充的路径
    const arrows = stroke ? arrowPaths(this.context.ck, node) : null;
    if (arrows && stroke) {
      const { ck } = this.context;
      const out: SvgElement[] = [];
      if (fill?.type === 'image') out.push(...this.imageFill(node, fill, geometry));
      else if (fill)
        out.push(
          svgEl(geometry.tag, { ...geometry.attrs, ...this.fillAttrs(fill, this.context.geometry.localBounds(node)) }),
        );
      out.push(svgEl('path', { d: svgPath(toPathData(ck, arrows.line)), fill: 'none', ...strokeAttrs }));
      out.push(
        svgEl('path', {
          d: svgPath(toPathData(ck, arrows.heads)),
          fill: svgColor(stroke.color),
          'fill-opacity': svgOpacity(stroke.color.a),
        }),
      );
      arrows.line.delete();
      arrows.heads.delete();
      return out;
    }
    if (fill?.type === 'image') {
      const out = this.imageFill(node, fill, geometry);
      if (stroke) out.push(svgEl(geometry.tag, { ...geometry.attrs, fill: 'none', ...strokeAttrs }));
      return out;
    }
    const bounds = this.context.geometry.localBounds(node);
    const fillAttrs: Attrs = fill ? this.fillAttrs(fill, bounds) : { fill: 'none' };
    return [svgEl(geometry.tag, { ...geometry.attrs, ...fillAttrs, ...strokeAttrs })];
  }

  /** 纯色或渐变填充的属性 */
  private fillAttrs(fill: { type: 'solid'; color: Color } | GradientFill, bounds: Rect): Attrs {
    if (fill.type === 'solid') return { fill: svgColor(fill.color), 'fill-opacity': svgOpacity(fill.color.a) };
    const gradient = this.gradient(fill, bounds);
    if (typeof gradient === 'string') return { fill: `url(#${gradient})` };
    return gradient ? { fill: svgColor(gradient), 'fill-opacity': svgOpacity(gradient.a) } : { fill: 'none' };
  }

  /**
   * 渐变定义，返回它的 id。几何直接写在节点的本地坐标里（userSpaceOnUse），和画布上一样；
   * 色标的颜色和透明度分开写，SVG 也是分开过渡的。起止点重合时没有方向，返回最后一个颜色
   */
  private gradient(fill: GradientFill, bounds: Rect): string | Color | null {
    const stops = normalizeStops(fill.stops);
    if (stops.length === 0) return null;
    const last = stops[stops.length - 1]!.color;
    const g = gradientGeometry(fill, bounds);
    if (stops.length < 2 || gradientDegenerate(fill, bounds)) return last;
    const id = this.id('g');
    if (fill.kind === 'angular') {
      // SVG 没有锥形渐变：一圈楔形（见 core 的 angularWedges）放进一个盖住整个外框的图案里，形状用它填充
      const wedges = angularWedges(fill, bounds);
      const xs = wedges.flatMap((w) => [w.points[2], w.points[4]]);
      const ys = wedges.flatMap((w) => [w.points[3], w.points[5]]);
      const x = Math.min(...xs);
      const y = Math.min(...ys);
      this.defs.push(
        svgEl(
          'pattern',
          { id, patternUnits: 'userSpaceOnUse', x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y },
          [
            // 图案里的内容从图案左上角量起，挪回本地坐标
            svgEl(
              'g',
              { transform: `translate(${svgNumber(-x)} ${svgNumber(-y)})` },
              wedges.map((w) =>
                svgEl('path', {
                  d: `M${svgNumber(w.points[0])} ${svgNumber(w.points[1])}L${svgNumber(w.points[2])} ${svgNumber(w.points[3])}L${svgNumber(w.points[4])} ${svgNumber(w.points[5])}Z`,
                  fill: svgColor(w.color),
                  'fill-opacity': svgOpacity(w.color.a),
                }),
              ),
            ),
          ],
        ),
      );
      return id;
    }
    const children = stops.map((stop) =>
      svgEl('stop', {
        offset: Math.min(1, Math.max(0, stop.offset)),
        'stop-color': svgColor(stop.color),
        'stop-opacity': svgOpacity(stop.color.a),
      }),
    );
    if (fill.kind === 'radial') {
      const ellipse = radialEllipseMatrix(fill, bounds);
      this.defs.push(
        svgEl(
          'radialGradient',
          {
            id,
            gradientUnits: 'userSpaceOnUse',
            cx: g.x0,
            cy: g.y0,
            r: g.radius,
            gradientTransform: ellipse ? svgMatrix(ellipse) : null,
          },
          children,
        ),
      );
    } else {
      this.defs.push(
        svgEl(
          'linearGradient',
          { id, gradientUnits: 'userSpaceOnUse', x1: g.x0, y1: g.y0, x2: g.x1, y2: g.y1 },
          children,
        ),
      );
    }
    return id;
  }

  // ───────────── 图片 ─────────────

  /** 图片填充：图片放在 <defs> 里，按铺放方式摆进形状的外框，再裁成形状的轮廓 */
  private imageFill(node: SceneNode, fill: ImageFill, geometry: { tag: string; attrs: Attrs }): SvgElement[] {
    const image = this.context.images.get(fill.assetId);
    if (!image) {
      // 和画布上一样：图片缺失时画一块浅灰占位
      return [svgEl(geometry.tag, { ...geometry.attrs, fill: svgColor(MISSING_IMAGE_COLOR) })];
    }
    const box = this.context.geometry.localBounds(node);
    const place = placeImage(image.width(), image.height(), box, fill);
    const data = this.image(fill, image, place.sx);
    if (!data) return [];
    const clip = this.clipPath(node, null);
    if (!clip) return [];
    const x = place.tx - data.pad * place.sx;
    const y = place.ty - data.pad * place.sy;
    const use = svgEl('use', {
      'xlink:href': `#${this.imageId(fill, image, place.sx, data)}`,
      transform: `matrix(${[place.sx, 0, 0, place.sy, x, y].map(svgNumber).join(' ')})`,
    });
    return [svgEl('g', { 'clip-path': `url(#${clip})` }, [use])];
  }

  /** 这张图在当前这份 SVG 的 <defs> 里的 id，第一次用到时放进去 */
  private imageId(fill: ImageFill, image: Image, scale: number, data: ImageData): string {
    const { key } = bakePlan(fill, image, scale);
    let id = this.imageIds.get(key);
    if (!id) {
      id = this.id('i');
      this.imageIds.set(key, id);
      let mask: string | null = null;
      if (data.mask) {
        // 蒙版拉伸到图片大小，按亮度遮（白色乘上透明度就是蒙版）
        mask = this.id('m');
        this.defs.push(
          svgEl('mask', { id: mask, maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: data.width, height: data.height }, [
            svgEl('image', {
              width: data.width,
              height: data.height,
              preserveAspectRatio: 'none',
              'xlink:href': data.mask,
            }),
          ]),
        );
      }
      this.defs.push(
        svgEl('image', {
          id,
          width: data.width,
          height: data.height,
          preserveAspectRatio: 'none',
          'xlink:href': data.href,
          ...(mask ? { mask: `url(#${mask})` } : {}),
        }),
      );
    }
    return id;
  }

  /**
   * 图片的内容。没调整过的 PNG、JPEG 原样放（拍摄方向不正、CMYK 的 JPEG 除外）；
   * 其余的（调过色、模糊过、去过背景、GIF、BMP）把调整烤进像素，编码成 PNG
   * @param scale 图片的一个像素在本地坐标里有多大
   */
  private image(fill: ImageFill, image: Image, scale: number): ImageData | null {
    const plan = bakePlan(fill, image, scale);
    if (this.imageData.has(plan.key)) return this.imageData.get(plan.key)!;
    let data: ImageData | null = null;
    if (!plan.matrix && !plan.look && plan.sigma === 0 && !plan.retouch && !plan.hasLocal) {
      const mime = this.context.assets.meta(fill.assetId)?.mime;
      const bytes = this.context.assets.get(fill.assetId);
      const info = mime === 'image/jpeg' && bytes ? jpegInfo(bytes) : null;
      const usable =
        mime === 'image/png' ||
        (info !== null && info.orientation === 1 && (info.components === 1 || info.components === 3));
      // 只去了背景的也原样放，蒙版（白色、透明度是蒙版的 PNG）用 <mask> 遮，比整张烤成 PNG 小得多
      const matte = plan.matte ? this.context.assets.get(plan.matte) : null;
      if (bytes && usable && (!plan.matte || matte)) {
        data = {
          href: dataUrl(mime!, bytes),
          width: image.width(),
          height: image.height(),
          pad: 0,
          ...(matte ? { mask: dataUrl('image/png', matte) } : {}),
        };
      }
    }
    if (!data) {
      const cube = fill.lut ? this.context.images.lut(fill.lut.assetId) : null;
      const matte = plan.matte ? this.context.images.get(plan.matte) : null;
      const retouch = plan.retouch ? this.context.images.get(plan.retouch) : null;
      const baked = bakeImage(this.context.ck, fill, image, scale, cube, matte, retouch, this.context.images);
      const png = baked?.image.encodeToBytes();
      if (baked && png)
        data = { href: dataUrl('image/png', png.slice()), width: baked.width, height: baked.height, pad: baked.pad };
      baked?.dispose();
    }
    this.imageData.set(plan.key, data);
    return data;
  }

  /** 不知道怎么写成矢量的节点画成图片 */
  private raster(node: SceneNode): SvgElement[] {
    const raster = this.context.rasterize?.(node);
    if (!raster) return [];
    const { box, png } = raster;
    return [
      svgEl('image', {
        x: box.x,
        y: box.y,
        width: box.w,
        height: box.h,
        preserveAspectRatio: 'none',
        'xlink:href': dataUrl('image/png', png),
      }),
    ];
  }

  // ───────────── 文字 ─────────────

  private text(node: TextNode): SvgElement[] {
    const out = this.plainText(node);
    // 渐变文字：字、下划线（以及模拟粗体的描边）都改成用渐变填，几何是文本节点的本地坐标，和画布一样按文本框算
    if (!node.fillGradient || out.length === 0) return out;
    const gradient = this.gradient(node.fillGradient, this.context.geometry.localBounds(node));
    if (gradient === null) return out;
    const value = typeof gradient === 'string' ? `url(#${gradient})` : svgColor(gradient);
    const opacity = typeof gradient === 'string' ? null : svgOpacity(gradient.a);
    /** 换掉 fill 或 stroke 的颜色（连同它的透明度）：渐变自己带着透明度，原来的透明度去掉 */
    const paint = (attrs: Record<string, string>, key: 'fill' | 'stroke'): void => {
      attrs[key] = value;
      if (opacity === null || opacity === undefined) delete attrs[`${key}-opacity`];
      else attrs[`${key}-opacity`] = String(opacity);
    };
    const retint = (el: SvgElement): SvgElement => {
      const attrs = { ...el.attrs };
      // 看不见的那层（保真外观上面叠的可复制文字）保持看不见
      if (attrs.fill !== undefined && attrs['fill-opacity'] !== '0') paint(attrs, 'fill');
      if (attrs.stroke !== undefined) paint(attrs, 'stroke');
      return { ...el, attrs, children: el.children.map((c) => (typeof c === 'string' ? c : retint(c))) };
    };
    return out.map(retint);
  }

  private plainText(node: TextNode): SvgElement[] {
    if (this.shaper.frozen(node)) return node.fill ? this.frozenText(node, node.fill.color) : [];
    const shaped = this.shaped.get(node.id);
    if (!shaped) return [];
    if (shaped === 'raster') return this.raster(node);
    const out: SvgElement[] = [];
    /** 写成一个 <text> 的各段字。一个文本节点是一个 <text>：选中、复制、搜索时是连着的一整段，在设计软件里也是一个文本对象 */
    const spans: SvgElement[] = [];
    // 文本动画的一部分：只留这一段里的字
    const range = this.range;
    const runs = range ? shaped.runs.flatMap((run) => clipRun(run, range) ?? []) : shaped.runs;
    // 文字里的超链接：链着的字包在 <a> 里
    const links = linkRuns(node);
    const linkOf = (offset: number): string | undefined =>
      links.find((l) => offset >= l.start && offset < l.end && isSafeLinkUrl(l.link))?.link;
    // 彩色表情是图片：在文字里按先后写一个透明的字，复制、搜索时还在，顺序也对
    const emoji =
      this.mode === 'text'
        ? shaped.emoji
            .filter((item) => !range || (item.at >= range.start && item.at < range.end))
            .sort((a, b) => a.at - b.at)
        : [];
    let nextEmoji = 0;
    const emojiBefore = (offset: number): void => {
      while (nextEmoji < emoji.length && emoji[nextEmoji]!.at < offset) {
        const item = emoji[nextEmoji++]!;
        const degrees = (item.angle * 180) / Math.PI;
        spans.push(
          svgEl(
            'tspan',
            {
              x: svgNumber(item.x),
              y: svgNumber(item.y),
              'font-size': svgNumber(item.square.side),
              'fill-opacity': '0',
              rotate: Math.abs(degrees) > 0.01 ? svgNumber(degrees) : null,
            },
            [item.cluster],
          ),
        );
      }
    };
    runs.forEach((run, index) => {
      emojiBefore(run.start);
      if (!run.color) return;
      if (this.asOutline(run)) {
        const path = this.outlineRun(run, run.color);
        if (path) out.push(path);
        return;
      }
      // 折行处的空格排版引擎不画，也不在任何一段字里；接在这段字的末尾写出来，复制、搜索时词才不会粘在一起。
      // 文本动画拆开的一部分：最后一段字后面紧跟的空白（词与词之间、折行处）不属于任何一部分，也写在这部分的末尾，
      // 导出的网页里跨部分选中复制时词才不会粘在一起
      const next = runs[index + 1];
      const trailing =
        next && next.start > run.stop
          ? visibleChars(node.text.slice(run.stop, next.start))
          : !next && range
            ? visibleChars(/^\s*/.exec(node.text.slice(run.stop))![0])
            : [];
      // 模拟的斜体（字体没有斜体文件，中文字体常见）：写成 font-style="italic"，浏览器同样把字形斜切四分之一，
      // 绕各自的基线，位置不变。这个家族还用到了真正的斜体文件时，浏览器会拿那个文件来画，这段字改用一个
      // 只有正体的家族名（见 syntheticItalic），还在同一个 <text> 里
      // 竖排的标点（，。「」……）是字体按 vert 特性换过的字形，嵌进去的字体子集里按字符找不到它们：
      // 这几个字画成路径，文字里照样写着（透明的），复制、搜索时还在
      const hidden = run.angles ? this.substitutedGlyphs(run) : new Set<number>();
      if (hidden.size > 0) {
        const path = this.outlineRun(
          pickGlyphs(run, (i) => hidden.has(i)),
          run.color,
        );
        if (path) out.push(path);
      }
      spans.push(...this.textRun(run, run.color, trailing, hidden, links.length > 0 ? linkOf : undefined));
    });
    emojiBefore(Infinity);
    if (spans.length > 0) out.unshift(svgEl('text', TEXT_ATTRS, spans));
    // 下划线和删除线画在字的上面，和排版引擎一样
    for (const run of runs) {
      if (!run.color) continue;
      for (const decoration of run.lines) {
        const fill = { fill: svgColor(run.color), 'fill-opacity': svgOpacity(run.color.a) };
        // 沿路径时是沿着路径弯的多边形
        if (decoration.polygon) {
          out.push(svgEl('path', { d: svgPath(decorationData(decoration)), ...fill }));
          continue;
        }
        const line = decorationRect(decoration);
        out.push(svgEl('rect', { x: line.x, y: line.y, width: line.w, height: line.h, ...fill }));
      }
    }
    // 彩色表情：放成图片（同一个表情的 PNG 只在 <defs> 里放一份），位置、转角和画布上一样
    for (const item of shaped.emoji) {
      if (range && (item.at < range.start || item.at >= range.end)) continue;
      out.push(this.emojiImage(item));
    }
    return out;
  }

  /** 一个彩色表情：<defs> 里的图片缩放、转到那个字的位置上 */
  private emojiImage(item: ShapedEmoji): SvgElement {
    const key = `emoji:${item.cluster}`;
    let id = this.imageIds.get(key);
    const size = 1000;
    if (!id) {
      id = this.id('i');
      this.imageIds.set(key, id);
      this.defs.push(
        svgEl('image', {
          id,
          width: size,
          height: size,
          preserveAspectRatio: 'none',
          'xlink:href': dataUrl('image/png', item.png),
        }),
      );
    }
    const cos = Math.cos(item.angle);
    const sin = Math.sin(item.angle);
    const { x, y, side } = item.square;
    const k = side / size;
    // 先缩放、挪到字形坐标里的正方形，再转到那个字的原点和角度上
    const matrix = [cos * k, sin * k, -sin * k, cos * k, item.x + cos * x - sin * y, item.y + sin * x + cos * y];
    return svgEl('use', {
      'xlink:href': `#${id}`,
      transform: `matrix(${matrix.map(svgNumber).join(' ')})`,
      'aria-label': item.cluster,
    });
  }

  /**
   * 一段字写成 <tspan>：每个字按排版结果给的位置摆（x 是一串数），所以不管看的人那边怎么排版，位置都和画布上一样。
   * 字体没有斜体文件时斜切模拟（见 text()），没有粗体文件时用同色描边模拟，和排版引擎一样
   * @param trailing 接在末尾的字（折行处没画出来的空格），放在这段字的终点
   */
  private textRun(
    run: ShapedRun,
    color: Color,
    trailing: readonly string[] = [],
    hidden: ReadonlySet<number> = new Set(),
    linkOf?: (offset: number) => string | undefined,
  ): SvgElement[] {
    const chars: string[] = [];
    const xs: number[] = [];
    const ys: number[] = [];
    /** 每个字在节点文字里的位置（找超链接用） */
    const offsets: number[] = [];
    const count = run.glyphs.length;
    if (run.angles) return this.rotatedTextRun(run, color, trailing, hidden);
    let offset = run.start;
    for (let i = 0; i < count; i++) {
      const raw = run.text[i] ?? '';
      const at = offset;
      offset += raw.length;
      const text = visibleChars(raw);
      if (text.length === 0) continue;
      const x = run.positions[i * 2]!;
      const y = run.positions[i * 2 + 1]!;
      // 一个字形代表好几个字（连字）时，把这几个字平分在这个字形占的宽度里
      const next = i + 1 < count ? run.positions[(i + 1) * 2]! : run.end;
      text.forEach((char, k) => {
        chars.push(char);
        xs.push(x + ((next - x) * k) / text.length);
        ys.push(y);
        offsets.push(at);
      });
    }
    if (chars.length === 0) return [];
    const lastY = ys[ys.length - 1]!;
    for (const char of trailing) {
      chars.push(char);
      xs.push(run.end);
      ys.push(lastY);
      offsets.push(run.stop);
    }
    const prepared = this.faces.get(run.face.key)!;
    const { face } = prepared;
    const attrs: Attrs = {
      'font-family': cssFamily(this.syntheticItalic(run) ? syntheticItalicFamily(face.family) : face.family),
      'font-size': run.size,
      'font-weight': face.weight !== 400 ? Math.round(face.weight) : null,
      'font-style': face.italic || run.skew > 0 ? 'italic' : null,
      fill: svgColor(color),
      'fill-opacity': svgOpacity(color.a),
      ...(run.embolden > 0
        ? { stroke: svgColor(color), 'stroke-opacity': svgOpacity(color.a), 'stroke-width': run.embolden }
        : {}),
    };
    if (!linkOf) return positionedText(chars, xs, ys, attrs);
    // 有超链接：按链没链、链到哪儿分成几组，链着的那组包在 <a> 里（<text> 里可以放 <a>）
    const out: SvgElement[] = [];
    let from = 0;
    for (let i = 1; i <= chars.length; i++) {
      const link = linkOf(offsets[from]!);
      if (i < chars.length && linkOf(offsets[i]!) === link) continue;
      const spans = positionedText(chars.slice(from, i), xs.slice(from, i), ys.slice(from, i), attrs);
      if (link) out.push(svgEl('a', { 'xlink:href': link, href: link }, spans));
      else out.push(...spans);
      from = i;
    }
    return out;
  }

  /**
   * 每个字自己转了角度的一段字（竖排）：每个字照样逐个给位置，再用 rotate 给每个字的转角（绕各自的位置转，单位是度）。
   * 一个字形代表几个字（连字）时这几个字放在同一个位置
   */
  private rotatedTextRun(
    run: ShapedRun,
    color: Color,
    trailing: readonly string[],
    hidden: ReadonlySet<number>,
  ): SvgElement[] {
    const chars: string[] = [];
    const xs: number[] = [];
    const ys: number[] = [];
    const rotates: number[] = [];
    /** 每个字是不是画成了路径（见 plainText），这些字写成透明的 */
    const invisible: boolean[] = [];
    for (let i = 0; i < run.glyphs.length; i++) {
      for (const char of visibleChars(run.text[i] ?? '')) {
        chars.push(char);
        xs.push(run.positions[i * 2]!);
        ys.push(run.positions[i * 2 + 1]!);
        rotates.push(((run.angles![i] ?? 0) * 180) / Math.PI);
        invisible.push(hidden.has(i));
      }
    }
    if (chars.length === 0) return [];
    const end = run.endPoint ?? { x: run.end, y: ys[ys.length - 1]! };
    for (const char of trailing) {
      chars.push(char);
      xs.push(end.x);
      ys.push(end.y);
      rotates.push(rotates[rotates.length - 1]!);
      invisible.push(false);
    }
    const prepared = this.faces.get(run.face.key)!;
    const { face } = prepared;
    const attrs: Attrs = {
      'font-family': cssFamily(face.family),
      'font-size': run.size,
      'font-weight': face.weight !== 400 ? Math.round(face.weight) : null,
      'font-style': face.italic || run.skew > 0 ? 'italic' : null,
      fill: svgColor(color),
      'fill-opacity': svgOpacity(color.a),
      ...(run.embolden > 0
        ? { stroke: svgColor(color), 'stroke-opacity': svgOpacity(color.a), 'stroke-width': run.embolden }
        : {}),
    };
    // 按看得见、看不见分成连着的几组，顺序不变（复制出来的字顺序才对）
    const out: SvgElement[] = [];
    let start = 0;
    for (let i = 1; i <= chars.length; i++) {
      if (i < chars.length && invisible[i] === invisible[start]) continue;
      const slice = <T>(list: T[]) => list.slice(start, i);
      const groupAttrs = invisible[start] ? { ...attrs, 'fill-opacity': 0, stroke: null } : attrs;
      out.push(...positionedText(slice(chars), slice(xs), slice(ys), groupAttrs, slice(rotates)));
      start = i;
    }
    return out;
  }

  /** 竖排里按字符找不到的字形（字体按 vert 特性换过的竖排标点）在这段字里的位置 */
  private substitutedGlyphs(run: ShapedRun): Set<number> {
    const out = new Set<number>();
    const typeface = this.shaper.embeddedTypeface(run.face);
    if (!typeface || !this.faces.get(run.face.key)?.outlines) return out;
    for (let i = 0; i < run.glyphs.length; i++) {
      const text = run.text[i];
      if (!text || [...text].length !== 1) continue;
      if (typeface.getGlyphIDs(text)[0] !== run.glyphs[i]) out.add(i);
    }
    return out;
  }

  /** 一段字转成一条路径：字形轮廓从字体文件里读，按排版结果摆好 */
  private outlineRun(run: ShapedRun, color: Color): SvgElement | null {
    const outlines = this.faces.get(run.face.key)?.outlines;
    if (!outlines) return null;
    // 和画布上的"文字转轮廓"是同一份做法
    const data: number[] = [];
    appendRunGlyphs(run, outlines, data);
    if (data.length === 0) return null;
    return svgEl('path', {
      d: svgPath(data),
      fill: svgColor(color),
      'fill-opacity': svgOpacity(color.a),
      ...(run.embolden > 0
        ? { stroke: svgColor(color), 'stroke-opacity': svgOpacity(color.a), 'stroke-width': run.embolden }
        : {}),
    });
  }

  /**
   * 从 PDF 导入、没改过的文字：按原文件的字形画成路径，样子和原文件一样。
   * 写真正文字的模式下，再在上面叠一层看不见的文字，可以搜索、选中和复制，和扫描件 PDF 的识别层一样
   */
  private frozenText(node: TextNode, color: Color): SvgElement[] {
    const out: SvgElement[] = [];
    const { appearances } = this.context;
    for (const run of node.appearance!.runs) {
      const library = appearances.library(run.library)!;
      const [a, b, c, d] = run.matrix;
      let path = '';
      for (let i = 0; i < run.glyphs.length; i += 3) {
        const outline = library.glyphs[run.glyphs[i]!];
        if (!outline || outline.length === 0) continue;
        const x = run.glyphs[i + 1]!;
        const y = run.glyphs[i + 2]!;
        path += svgPath(outline, (u, v) => [x + a * u + c * v, y + b * u + d * v]);
      }
      if (!path) continue;
      const fill = run.color ?? color;
      out.push(svgEl('path', { d: path, fill: svgColor(fill), 'fill-opacity': svgOpacity(fill.a) }));
    }
    if (this.mode === 'text') out.push(...this.hiddenText(node));
    return out;
  }

  /**
   * 保真外观文字上面那层看不见的文字。每个字形记着它代表的文字；字形之间没画出来的字（多半是空格，
   * PDF 里常常不画空格）从节点的文字里按顺序找回来，放在前一个字形的末尾。
   * 整段字放进一个 <text>（选中、复制时是连着的一整段）：每个字按本地坐标摆，方向不同的几段字用 rotate
   * 让字转到那个方向（以前按方向分成几个 <text>，复制时断开）。斜切这层看不见的字不管
   */
  private hiddenText(node: TextNode): SvgElement[] {
    const spans: SvgElement[] = [];
    const { appearances } = this.context;
    const source = node.text;
    let cursor = 0;
    /** 上一个字形的终点（本地坐标）。跨段保留：两段字之间的空格也要找回来 */
    let previousEnd: [number, number] | null = null;
    for (const run of node.appearance!.runs) {
      const library = appearances.library(run.library)!;
      const [a, b, c, d] = run.matrix;
      // 字号取字形纵向的大小；方向是字形横轴转过的角度
      const size = Math.hypot(c, d) || Math.hypot(a, b) || 1;
      const angle = (Math.atan2(b, a) * 180) / Math.PI;
      const chars: string[] = [];
      const xs: number[] = [];
      const ys: number[] = [];
      const push = (char: string, x: number, y: number): void => {
        chars.push(char);
        xs.push(x);
        ys.push(y);
      };
      for (let i = 0; i < run.glyphs.length; i += 3) {
        const index = run.glyphs[i]!;
        const text = library.text?.[index] ?? '';
        if (!text) continue;
        const x = run.glyphs[i + 1]!;
        const y = run.glyphs[i + 2]!;
        const found = source.indexOf(text, cursor);
        if (found >= 0 && found - cursor <= 8) {
          const at = previousEnd ?? [x, y];
          for (const char of visibleChars(source.slice(cursor, found))) push(char, at[0], at[1]);
          cursor = found + text.length;
        }
        for (const char of visibleChars(text)) push(char, x, y);
        const advance = library.advances?.[index] ?? 0.5;
        previousEnd = [x + a * advance, y + b * advance];
      }
      if (chars.length === 0) continue;
      spans.push(
        ...positionedText(chars, xs, ys, {
          'font-family': `${cssFamily(node.style.fontFamily.latin)}, ${cssFamily(node.style.fontFamily.cjk)}`,
          'font-size': size,
          rotate: Math.abs(angle) > 0.01 ? svgNumber(angle) : null,
        }),
      );
    }
    return spans.length > 0 ? [svgEl('text', { ...TEXT_ATTRS, 'fill-opacity': '0' }, spans)] : [];
  }
}

// ───────────── 小工具 ─────────────

/**
 * 给一组元素加上变换、不透明度、混合模式。只有一个元素、并且它自己没有同名的属性时直接加在它身上，
 * 不另包一层 <g>：一个形状导出来就是一个 <rect> 或 <path>，在设计软件里打开不会多出一层编组。
 * 元素上已有的裁剪、蒙版不妨碍：它们和内容一样在元素自己的坐标里，加上变换后一起变换，先裁剪再整体透明，效果和多包一层相同
 */
function wrap(content: SvgElement[], attrs: Attrs): SvgElement[] {
  const present = Object.entries(attrs).filter(([, value]) => value !== null && value !== undefined && value !== false);
  if (present.length === 0) return content;
  const only = content.length === 1 ? content[0]! : null;
  if (only && !present.some(([key]) => key in only.attrs)) {
    for (const [key, value] of present) only.attrs[key] = String(value);
    return [only];
  }
  return [svgEl('g', attrs, content)];
}

/** 模拟斜体单独用的家族名：同一个字体文件，只有正体，浏览器按 font-style="italic" 自己斜切（见 syntheticItalic） */
function syntheticItalicFamily(family: string): string {
  return `${family} Synthetic Italic`;
}

/** <text> 元素的公共属性：空白原样保留（位置是逐字给的，空格也占一个位置） */
const TEXT_ATTRS: Attrs = { 'xml:space': 'preserve', style: 'white-space:pre' };

/**
 * 一串定好位置的字 → 若干个 <tspan>，每个都带上 attrs（字体、颜色等）。
 * 基本平面以外的字（生僻字、表情）各自单独放一个 <tspan>：不同的浏览器对它们算一个字还是两个字有分歧，
 * 单独放就不会让后面的位置错开
 */
function positionedText(
  chars: string[],
  xs: number[],
  ys: number[],
  attrs: Attrs = {},
  /** 每个字的转角（度，绕各自的位置转），竖排用；省略表示都不转 */
  rotates?: number[],
): SvgElement[] {
  const out: SvgElement[] = [];
  let start = 0;
  const flush = (end: number): void => {
    if (end <= start) return;
    const ySlice = ys.slice(start, end);
    const flat = ySlice.every((y) => Math.abs(y - ySlice[0]!) < 1e-3);
    const turned = rotates?.slice(start, end);
    out.push(
      svgEl(
        'tspan',
        {
          x: xs.slice(start, end).map(svgNumber).join(' '),
          y: flat ? svgNumber(ySlice[0]!) : ySlice.map(svgNumber).join(' '),
          ...(turned?.some((r) => r !== 0) ? { rotate: turned.map(svgNumber).join(' ') } : {}),
          ...attrs,
        },
        [escapeText(chars.slice(start, end).join(''))],
      ),
    );
    start = end;
  };
  for (let i = 0; i < chars.length; i++) {
    if (chars[i]!.length === 1) continue;
    flush(i);
    flush(i + 1);
  }
  flush(chars.length);
  return out;
}

/** 一段文字里要写出来的字，按码点拆开：去掉换行等控制字符和 XML 不允许的字符，制表符换成空格 */
function visibleChars(text: string): string[] {
  const out: string[] = [];
  for (const char of xmlSafe(text.replace(/\t/g, ' '))) {
    if (char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029') continue;
    out.push(char);
  }
  return out;
}

/** 属性里的字体家族名，用单引号（双引号在属性里要转义，不好读）；和 @font-face 里的名字一致 */
function cssFamily(name: string): string {
  // eslint-disable-next-line no-control-regex
  return `'${name.replace(/[\u0000-\u001f<>]/g, '').replace(/['\\]/g, '\\$&')}'`;
}

/** 节点画出来的范围（描边、箭头、投影、模糊都算在内），四周再留一像素。和渲染成图层图片时的范围一致 */
function paddedBounds(context: SvgExportContext, node: SceneNode): Rect {
  const drawn = context.geometry.drawnBounds(node);
  return { x: drawn.x - 1, y: drawn.y - 1, w: drawn.w + 2, h: drawn.h + 2 };
}

/**
 * <mask> 的范围（父节点坐标）：蒙版画出来的东西都要在里面，范围外的内容一律被遮住。
 * 取蒙版的外框，四周再放宽一些，给描边、斜体字伸出外框的部分留余地
 */
function maskRegion(context: SvgExportContext, mask: SceneNode): Rect {
  const own = paddedBounds(context, mask);
  const pad = Math.max(own.w, own.h) * 0.25;
  const local = { x: own.x - pad, y: own.y - pad, w: own.w + pad * 2, h: own.h + pad * 2 };
  return transformRect(mask.transform, local);
}

/**
 * 一段字里落在 [start, end) 里的字（文本动画拆开的一部分）：整段都在里面时原样返回，都不在时返回 null。
 * 每个字形代表从哪个字符开始按 text 的长度往后数（几个字形合起来代表一个字时，后面几个跟着前一个）；
 * 横排时下划线、删除线截到留下的字的范围，竖排、沿路径时只有整段都留下才画
 */
function clipRun(run: ShapedRun, range: { start: number; end: number }): ShapedRun | null {
  if (run.stop <= range.start || run.start >= range.end) return null;
  if (run.start >= range.start && run.stop <= range.end) return run;
  const count = run.glyphs.length;
  const owner: number[] = [];
  let at = run.start;
  for (let i = 0; i < count; i++) {
    const text = run.text[i] ?? '';
    owner.push(text.length === 0 && i > 0 ? owner[i - 1]! : at);
    at += text.length;
  }
  const keep = (i: number): boolean => owner[i]! >= range.start && owner[i]! < range.end;
  const kept = [...run.glyphs.keys()].filter(keep);
  if (kept.length === 0) return null;
  const first = kept[0]!;
  const last = kept[kept.length - 1]!;
  const picked = pickGlyphs(run, keep);
  const x0 = run.positions[first * 2]!;
  const x1 = last + 1 < count ? run.positions[(last + 1) * 2]! : run.end;
  return {
    ...picked,
    start: Math.max(run.start, range.start),
    stop: Math.min(run.stop, range.end),
    end: x1,
    endPoint: undefined,
    lines: run.angles
      ? []
      : run.lines.flatMap((line) => {
          const a = Math.max(line.x0, Math.min(x0, x1));
          const b = Math.min(line.x1, Math.max(x0, x1));
          return b > a ? [{ ...line, x0: a, x1: b }] : [];
        }),
  };
}

/** 一段字里挑出几个字（保留各自的位置和转角），画成路径时用 */
function pickGlyphs(run: ShapedRun, keep: (index: number) => boolean): ShapedRun {
  const indices = [...run.glyphs.keys()].filter(keep);
  return {
    ...run,
    glyphs: Uint16Array.from(indices.map((i) => run.glyphs[i]!)),
    positions: Float32Array.from(indices.flatMap((i) => [run.positions[i * 2]!, run.positions[i * 2 + 1]!])),
    ...(run.angles ? { angles: Float32Array.from(indices.map((i) => run.angles![i]!)) } : {}),
    text: indices.map((i) => run.text[i] ?? ''),
    lines: [],
  };
}
