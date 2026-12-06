import type { CanvasKit, Image } from 'canvaskit-wasm';
import { arrowPaths } from './arrows';
import type { EffectPart } from './effects';
import {
  isExtraBlendMode,
  gradientDegenerate,
  angularWedges,
  miterLimitOf,
  activeEffects,
  dashPattern,
  gradientGeometry,
  hasShapeStyle,
  strokeAlignOf,
  normalizeStops,
  radialEllipseMatrix,
  invert,
  isSafeLinkUrl,
  maskParts,
  multiply,
  linkRuns,
  transformRect,
  translation,
  worldTransform,
  IDENTITY,
  type ArtboardNode,
  type AssetStore,
  type BlendMode,
  type StandardBlendMode,
  type Color,
  type DocStore,
  type GradientFill,
  type GradientStop,
  type ImageFill,
  type Matrix,
  type NodeId,
  type Rect,
  type SceneNode,
  type Stroke,
  type TextNode,
} from '@shiba/core';
import {
  ContentStream,
  EmbeddedFont,
  OutlineFont,
  PdfString,
  PdfWriter,
  bleedTransparent,
  encodeJpeg,
  formatNumber,
  pdfDate,
  pdfName,
  pdfText,
  srgbProfile,
  xmpMetadata,
  writeAlphaMask,
  writeJpeg,
  writeRgbaImage,
  type PdfDict,
  type PdfRef,
} from '@shiba/io';
import { exportFont } from './text/embed';
import { bakeImage, bakePlan } from './bake';
import type { GeometryCache } from './geometry';
import { placeImage, type ImageCache } from './images';
import { clipsChildren, isPlainShape, type NodeTypeDef, type NodeTypeRegistry, type ShapeParts } from './node-types';
import { toPathData } from './path-data';
import { strokeOutline } from './path-ops';
import type { TextAppearances } from './text/appearance';
import type { FontManager, LoadedFace } from './text/fonts';
import type { TextLayouts } from './text/layout';
import { TextShaper, decorationData, type DecorationLine, type ShapedEmoji, type ShapedText } from './text/shaped';
import { outlineTexts, type TextOutlinePart } from './text/outline';

export { toPathData } from './path-data';

/**
 * 把画板导出成矢量 PDF，每个画板一页。
 * 这个模块单独作为 @shiba/renderer/pdf 导出，不在包的主入口里：只有导出时才用得到，宿主可以按需加载。
 *
 * 做法和屏幕渲染器一样是遍历节点树，只是不往 Skia 画布上画，而是写 PDF 的绘图指令：
 * - 形状写成路径，填充、描边、透明度、16 种混合模式都是 PDF 原生支持的；
 * - 图片原样或解码后放进去，裁剪成形状的轮廓；调色和模糊先在像素上做好；
 * - 文字写成真正的文字：我们排版的文字嵌入子集化的字体，按排版引擎给出的每个字的位置写；
 *   从 PDF 导入、没改过的文字用它的字形轮廓做成 Type3 字体。两种都能被搜索和复制；
 * - 需要先合成再整体透明或混合的（编组、文字）写成透明组，对应渲染器里的离屏层。
 *
 * 1 个文档单位是 PDF 的 1 点，和导入时一致，导入再导出尺寸不变。
 */

export interface PdfExportContext {
  ck: CanvasKit;
  store: DocStore;
  registry: NodeTypeRegistry;
  geometry: GeometryCache;
  layouts: TextLayouts;
  fonts: FontManager;
  appearances: TextAppearances;
  images: ImageCache;
  assets: AssetStore;
  /**
   * 不知道怎么写成矢量的节点（扩展的节点类型、拿不到字体文件的文字）画成图片放进去。
   * 返回 PNG 和它对应的本地坐标范围；不提供或返回 null 时跳过这个节点
   */
  rasterize?(node: SceneNode): { png: Uint8Array; box: Rect } | null;
  /**
   * 把节点的效果画成图片（PDF 里没有模糊）：below 只有投影，above 只有内阴影，all 是带着全部效果的整个节点。
   * 都不含节点自己的不透明度和混合模式。不提供时效果不画
   */
  rasterizeEffects?(node: SceneNode, part: EffectPart): { png: Uint8Array; box: Rect } | null;
  /**
   * 节点画出来的范围里、连同它下面的东西一起画成图片（画到这个节点为止）。Photoshop 独有的混合模式没有写法，
   * 用它把混合以后的样子烤成图片盖在原处。返回 PNG 和它在画布上（世界坐标）的范围；不提供时这些节点按正常模式写
   */
  rasterizeComposite?(node: SceneNode): { png: Uint8Array; box: Rect } | null;
}

/** 一页的书签：标题，以及它属于哪一节（幻灯片的节）；同一节的页挂在节的书签下面 */
export interface PdfBookmark {
  title: string;
  section?: string;
}

/** 印刷条件：目标设备的色彩配置文件（ICC）、几个通道、印刷条件的名字（PDF/X 要） */
export interface PdfOutputIntent {
  profile: Uint8Array;
  components: 3 | 4;
  condition: string;
  info?: string;
}

/** 目标页面尺寸（单位：PDF 点，1 pt = 1/72 英寸，1 mm = 72 / 25.4 pt） */
export interface PdfPageSize {
  width: number;
  height: number;
  /** 适配方式：contain 居中完整适配（留白，默认）；cover 居中铺满（超出裁剪）；center 原尺寸居中不缩放 */
  fit?: 'contain' | 'cover' | 'center';
  /** 四周页边距（单位：点，默认 0） */
  margin?: number;
  /** 按每页内容本身的横竖方向自动旋转目标纸张（宽屏画板用横向、竖版用纵向），默认 false */
  autoOrientation?: boolean;
}

/** 导出 PDF 时的图片压缩和最大分辨率控制（用于减小文件体积） */
export interface PdfImageOptions {
  /** 压缩方式：auto 保持原样（未调整的 JPEG 直出、其余无损，默认）；jpeg 全部按 JPEG 压缩；lossless 全部无损 */
  compression?: 'auto' | 'jpeg' | 'lossless';
  /** JPEG 压缩质量（1–100，默认 85） */
  quality?: number;
  /** 图片最大有效分辨率（DPI，按导出到 PDF 后的显示尺寸计算；省略或 ≤ 0 时不降采样） */
  maxDpi?: number;
}

export interface PdfExportOptions {
  title?: string;
  /** 文件里记的创建时间，默认是现在 */
  date?: Date;
  /** 每一页的书签（和 roots 一一对应，null 的页不出书签） */
  bookmarks?: readonly (PdfBookmark | null)[];
  /** 是否保留链接注释（打开网址、跳页、文字超链接），默认 true */
  includeLinks?: boolean;
  /** 加无障碍标签：文字是段落、图片是插图、别的是装饰，屏幕朗读、重排按它来 */
  tagged?: boolean;
  /** 文档的语言（BCP 47，比如 zh-CN），无障碍标签用 */
  language?: string;
  /** 符合的标准：PDF/A-2b（长期存档）、PDF/X-4（印刷，印刷条件见 outputIntent，要给输出设备类的配置文件；不给时按 sRGB） */
  standard?: 'pdfa-2b' | 'pdfx-4';
  outputIntent?: PdfOutputIntent;
  /** 统一目标页面尺寸（不设时每页按画板或对象自身大小） */
  pageSize?: PdfPageSize;
  /** 四周出血宽度（单位：点，例如 3 mm ≈ 8.504 pt），默认 0 */
  bleed?: number;
  /** 在成品线外绘制裁切标记，默认 false */
  cropMarks?: boolean;
  /** 所有文字转成矢量轮廓（不再嵌入字体，适合印刷防缺字），默认 false */
  outlineText?: boolean;
  /** 图片压缩与分辨率设置 */
  images?: PdfImageOptions;
  /** 投影、模糊等无法写成矢量的内容的光栅化倍率（如 1 / 2 / 3，默认 2；供调用方按需调整清晰度与体积） */
  rasterScale?: number;
  /** 导出 Illustrator 兼容的图层（OCG）：画板里的顶层编组/画框和隐藏图层各自成为一个命名图层 */
  layers?: boolean;
  /** 嵌入原始 .shiba 文档字节，存在 Catalog /PieceInfo /ShibaDesign 下（PDF/A、PDF/X 时忽略），重新在 ShibaDesign 打开可无损继续编辑 */
  shibaSource?: Uint8Array;
}

/** 无障碍标签：一页里的标记内容编号和对应的结构元素 */
/** 一个内容流（页面，或者页面里的一个表单）里标记过的内容：第几个 MCID 对应哪个结构元素 */
interface PageTags {
  page: PdfRef;
  /** 在 ParentTree 里的编号（页面的 StructParents、表单的 StructParents） */
  index: number;
  elems: PdfRef[];
  /** 是表单里的内容时，这个表单对象（结构元素要用 MCR 指过来）；页面上的内容是 null */
  stream: PdfRef | null;
}

/** 结构树里的一个元素（段落、插图、链接），带着它在页面上的位置，最后按阅读顺序排 */
export interface TaggedElem {
  elem: PdfRef;
  /** 第几页（导出的顺序） */
  page: number;
  /** 世界坐标里的范围；没有时排在这一页最后 */
  box: { x: number; y: number; w: number; h: number } | null;
}

/** PDF 阅读器能处理的页面边长上限（200 英寸）；更大的页面整体缩小，再用 UserUnit 告诉阅读器实际大小 */
const MAX_PAGE_SIDE = 14_400;
const MISSING_IMAGE_COLOR: Color = { r: 0.82, g: 0.83, b: 0.85, a: 1 };

/** PDF 的混合模式名字。Photoshop 独有的几种 PDF 里没有，这些对象连同下面的东西烤成图片（见 drawNode） */
const BLEND_NAMES: Record<StandardBlendMode, string> = {
  normal: 'Normal',
  multiply: 'Multiply',
  screen: 'Screen',
  overlay: 'Overlay',
  darken: 'Darken',
  lighten: 'Lighten',
  'color-dodge': 'ColorDodge',
  'color-burn': 'ColorBurn',
  'hard-light': 'HardLight',
  'soft-light': 'SoftLight',
  difference: 'Difference',
  exclusion: 'Exclusion',
  hue: 'Hue',
  saturation: 'Saturation',
  color: 'Color',
  luminosity: 'Luminosity',
};

/** 画一个节点时还要乘上的不透明度和混合模式。已经包进透明组时是 1 和 normal */
interface Paint {
  opacity: number;
  blend: BlendMode;
}

/**
 * 导出一组对象，一个一页，返回 PDF 文件的字节。画板按自己的大小；别的对象按画出来的范围（含描边、阴影、模糊）
 * 开一页，页面透明（阅读器一般显示成白底）
 */
export async function exportPdf(
  context: PdfExportContext,
  roots: readonly NodeId[],
  options: PdfExportOptions = {},
): Promise<Uint8Array> {
  const exporter = new PdfExporter(context);
  try {
    return await exporter.run(roots, options);
  } finally {
    exporter.dispose();
  }
}

class PdfExporter {
  private readonly writer = new PdfWriter();
  private readonly resourcesRef: PdfRef;
  private readonly fontResources: Record<string, PdfRef> = {};
  private readonly xobjects: Record<string, PdfRef> = {};
  private readonly states: Record<string, PdfRef> = {};
  private readonly shadings: Record<string, PdfRef> = {};
  private readonly stateNames = new Map<string, string>();
  private readonly imageNames = new Map<string, string>();
  /** 写过的软蒙版：蒙版资源 id → 引用 */
  private readonly alphaMasks = new Map<string, PdfRef>();
  /** 字体文件 → 嵌入的字体 */
  private readonly embedded = new Map<string, { name: string; ref: PdfRef; font: EmbeddedFont }>();
  /** 彩色表情的看不见的字：表情 → 在 Type3 字体里的序号（见 emojiText） */
  private readonly emojiKeys = new Map<string, number>();
  /** 嵌入字体的加宽变体（见 fontVariant）：字体对象 → 资源名 */
  private readonly variantNames = new Map<PdfRef, string>();
  /** 字形库 → 用它的字形做的 Type3 字体（一个字体只能放 256 个字形，所以可能有好几个） */
  private readonly outlineFonts = new Map<string, { name: string; ref: PdfRef; font: OutlineFont }[]>();
  private readonly shaped = new Map<NodeId, ShapedText>();
  /** 用了不许嵌入的字体的文字（或用户勾选了文字转轮廓）：画成轮廓（按颜色分开的路径，节点本地坐标），见 prepareText */
  private readonly outlined = new Map<NodeId, TextOutlinePart[]>();
  /** 文字转轮廓时剥离出来的彩色表情（单独贴图），见 prepareText */
  private readonly outlinedEmoji = new Map<NodeId, readonly ShapedEmoji[]>();
  /** 文字转轮廓失败时强制走位图回退的节点（包括原本按 frozen 字形显示的文字） */
  private readonly forceRasterText = new Set<NodeId>();
  private readonly shaper: TextShaper;
  private counter = 0;
  /** 当前页面用到了透明度或混合模式 */
  private transparent = false;
  /** 加无障碍标签时：文档的结构元素、每一页的标记 */
  private tagging: {
    root: PdfRef;
    document: PdfRef;
    kids: TaggedElem[];
    /** ParentTree 的每一项：页面、表单的标记内容（数组），链接注释（一个元素） */
    parents: { key: number; value: PdfRef[] | PdfRef }[];
    /** 下一个 ParentTree 编号 */
    nextKey: number;
    /** 现在是第几页 */
    pageNumber: number;
  } | null = null;
  /** 正在画的这一页的标记；画进表单（透明组）里的内容不标 */
  private pageTags: PageTags | null = null;
  private markable: ContentStream | null = null;
  /** 画板 → 它那一页（跳页的链接用） */
  private readonly boardPages = new Map<NodeId, PdfRef>();
  private standard: PdfExportOptions['standard'];
  private layers = false;
  private includeLinks = true;
  private pageSize: PdfPageSize | undefined;
  private bleed = 0;
  private cropMarks = false;
  private outlineText = false;
  private imagesOpt: PdfImageOptions | undefined;
  private jpegQuality = 85;
  /** 当前页从内容源坐标到 PDF 成品坐标的缩放比例（用来计算图片的有效 DPI） */
  private pageScale = 1;
  /** 当前页对应的根画板 id 和向外延伸的出血量（画板本地坐标） */
  private currentRootBoard: NodeId | null = null;
  private currentBoardBleed = 0;
  /** 可选内容组（OCG）：用于导出 Illustrator 图层，资源名 → OCG 引用 */
  private readonly ocgProperties: Record<string, PdfRef> = {};
  private readonly ocgs: { ref: PdfRef; visible: boolean }[] = [];

  constructor(private readonly c: PdfExportContext) {
    this.resourcesRef = this.writer.alloc();
    this.shaper = new TextShaper(c.ck, c.layouts, c.fonts, c.appearances);
  }

  async run(roots: readonly NodeId[], options: PdfExportOptions): Promise<Uint8Array> {
    const { writer } = this;
    const nodes = roots
      .map((id) => this.c.store.get(id))
      .filter((node): node is SceneNode => !!node && node.type !== 'page');
    this.layers = Boolean(options.layers);
    this.includeLinks = options.includeLinks !== false;
    this.pageSize = options.pageSize;
    this.bleed = Math.max(0, Number.isFinite(options.bleed) ? options.bleed! : 0);
    this.cropMarks = Boolean(options.cropMarks);
    this.outlineText = Boolean(options.outlineText);
    this.imagesOpt = options.images;
    const rawQuality = options.images?.quality;
    this.jpegQuality =
      typeof rawQuality === 'number' && Number.isFinite(rawQuality)
        ? Math.min(100, Math.max(1, Math.round(rawQuality)))
        : 85;
    await this.prepareText(nodes);
    this.standard = options.standard;
    if (options.tagged) {
      this.tagging = {
        root: writer.alloc(),
        document: writer.alloc(),
        kids: [],
        parents: [],
        nextKey: 0,
        pageNumber: -1,
      };
    }

    const pagesRef = writer.alloc();
    const pageRefs: PdfRef[] = [];
    // 画板的页先占好位置：链接可以跳到后面的页
    for (const node of nodes) if (node.type === 'artboard') this.boardPages.set(node.id, writer.alloc());
    /** 出了页的节点和它的页（书签用） */
    const written: { index: number; ref: PdfRef }[] = [];
    nodes.forEach((node, index) => {
      const ref =
        node.type === 'artboard'
          ? this.page(node, pagesRef, this.boardPages.get(node.id)!)
          : this.objectPage(node, pagesRef);
      if (!ref) return;
      pageRefs.push(ref);
      written.push({ index, ref });
    });

    for (const { ref, font } of this.embedded.values()) font.write(writer, ref);
    for (const fonts of this.outlineFonts.values()) for (const { ref, font } of fonts) font.write(writer, ref);
    // PDF/A、PDF/X：设备 RGB 按 sRGB 解释（DefaultRGB），颜色在哪里都一样
    const srgb = this.standard ? writer.stream({ N: 3, Alternate: pdfName('DeviceRGB') }, srgbProfile()) : null;
    writer.set(this.resourcesRef, {
      Font: this.fontResources,
      Shading: this.shadings,
      XObject: this.xobjects,
      ExtGState: this.states,
      ColorSpace: srgb ? { DefaultRGB: [pdfName('ICCBased'), srgb] } : undefined,
      Properties: Object.keys(this.ocgProperties).length > 0 ? this.ocgProperties : undefined,
    });
    writer.set(pagesRef, { Type: pdfName('Pages'), Kids: pageRefs, Count: pageRefs.length });

    const date = options.date ?? new Date();
    const catalog: PdfDict = { Type: pdfName('Catalog'), Pages: pagesRef };
    if (this.ocgs.length > 0) {
      catalog.OCProperties = {
        OCGs: this.ocgs.map((o) => o.ref),
        D: {
          Name: pdfText('Default'),
          // Illustrator 图层面板从上往下显示，和绘制顺序相反
          Order: [...this.ocgs].reverse().map((o) => o.ref),
          ON: this.ocgs.filter((o) => o.visible).map((o) => o.ref),
          OFF: this.ocgs.filter((o) => !o.visible).map((o) => o.ref),
        },
      };
    }
    const outlines = this.outlines(options.bookmarks ?? [], written);
    if (outlines) {
      catalog.Outlines = outlines;
      catalog.PageMode = pdfName('UseOutlines');
    }
    if (this.tagging) {
      const { root, document, kids, parents, nextKey } = this.tagging;
      writer.set(document, {
        Type: pdfName('StructElem'),
        S: pdfName('Document'),
        P: root,
        K: readingOrder(kids).map((k) => k.elem),
      });
      writer.set(root, {
        Type: pdfName('StructTreeRoot'),
        K: document,
        ParentTree: { Nums: parents.flatMap((p) => [p.key, p.value]) },
        ParentTreeNextKey: nextKey,
      });
      catalog.StructTreeRoot = root;
      catalog.MarkInfo = { Marked: true };
      catalog.ViewerPreferences = { DisplayDocTitle: true };
    }
    if (options.language) catalog.Lang = pdfText(options.language);
    if (this.standard) {
      const intent = this.standard === 'pdfx-4' ? options.outputIntent : undefined;
      const profile = intent ? writer.stream({ N: intent.components }, intent.profile) : srgb!;
      catalog.OutputIntents = [
        {
          Type: pdfName('OutputIntent'),
          S: pdfName(this.standard === 'pdfa-2b' ? 'GTS_PDFA1' : 'GTS_PDFX'),
          OutputConditionIdentifier: pdfText(intent?.condition ?? 'sRGB IEC61966-2.1'),
          RegistryName: pdfText('http://www.color.org'),
          Info: pdfText(intent?.info ?? intent?.condition ?? 'sRGB IEC61966-2.1'),
          DestOutputProfile: profile,
        },
      ];
    }
    // XMP 元数据：和 Info 字典的标题、日期、制作工具一致（PDF/A、PDF/X 要求）；不压缩，别的工具不用解压就能读
    const docIdBytes = crypto.getRandomValues(new Uint8Array(16));
    const id = Array.from(docIdBytes, (b) => b.toString(16).padStart(2, '0')).join('');
    // 可选嵌入原始 .shiba 源数据（ISO 32000-1 §14.5 PieceInfo）：外部 PDF/AI 软件照常忽略，ShibaDesign 打开时无损还原
    if (options.shibaSource && !this.standard) {
      const dataRef = writer.stream(
        { Type: pdfName('EmbeddedFile'), Subtype: pdfName('application/vnd.shibadesign') },
        options.shibaSource,
        { compress: false },
      );
      catalog.PieceInfo = {
        ShibaDesign: {
          LastModified: pdfDate(date),
          Private: {
            Version: 1,
            DocId: new PdfString(docIdBytes),
            Data: dataRef,
          },
        },
      };
    }
    catalog.Metadata = writer.stream(
      { Type: pdfName('Metadata'), Subtype: pdfName('XML') },
      xmpMetadata({
        ...(options.title ? { title: options.title } : {}),
        date,
        producer: 'ShibaDesign',
        ...(options.language ? { language: options.language } : {}),
        ...(this.standard === 'pdfa-2b' ? { pdfa: { part: 2, conformance: 'B' } } : {}),
        ...(this.standard === 'pdfx-4'
          ? { pdfx: { version: 'PDF/X-4', documentId: `uuid:${id}`, instanceId: `uuid:${id}` } }
          : {}),
      }),
      { compress: false },
    );
    const info = writer.add({
      Title: options.title ? pdfText(options.title) : undefined,
      Creator: pdfText('ShibaDesign'),
      Producer: pdfText('ShibaDesign'),
      CreationDate: pdfDate(date),
      ModDate: pdfDate(date),
      ...(this.standard === 'pdfx-4' ? { GTS_PDFXVersion: pdfText('PDF/X-4'), Trapped: pdfName('False') } : {}),
    });
    return writer.finish(writer.add(catalog), info, docIdBytes);
  }

  /**
   * 书签：每一页一个，标题是页面的名字；属于同一节的几页挂在节的书签下面（点节跳到它的第一页）。
   * 没有书签时返回 null
   */
  private outlines(
    bookmarks: readonly (PdfBookmark | null)[],
    written: readonly { index: number; ref: PdfRef }[],
  ): PdfRef | null {
    interface Item {
      title: string;
      page: PdfRef;
      children: Item[];
    }
    const top: Item[] = [];
    let section = null as Item | null;
    for (const { index, ref } of written) {
      const bookmark = bookmarks[index];
      if (!bookmark) continue;
      const item: Item = { title: bookmark.title, page: ref, children: [] };
      if (bookmark.section) {
        if (section?.title !== bookmark.section) {
          section = { title: bookmark.section, page: ref, children: [] };
          top.push(section);
        }
        section.children.push(item);
      } else {
        section = null;
        top.push(item);
      }
    }
    if (top.length === 0) return null;
    const root = this.writer.alloc();
    const count = (items: readonly Item[]): number => items.reduce((n, item) => n + 1 + count(item.children), 0);
    const write = (items: readonly Item[], parent: PdfRef): PdfRef[] => {
      const refs = items.map(() => this.writer.alloc());
      items.forEach((item, i) => {
        const kids = write(item.children, refs[i]!);
        this.writer.set(refs[i]!, {
          Title: pdfText(item.title),
          Parent: parent,
          Prev: refs[i - 1],
          Next: refs[i + 1],
          First: kids[0],
          Last: kids[kids.length - 1],
          // 有子项的书签默认展开
          Count: kids.length > 0 ? count(item.children) : undefined,
          Dest: [item.page, pdfName('Fit')],
        });
      });
      return refs;
    };
    const items = write(top, root);
    this.writer.set(root, {
      Type: pdfName('Outlines'),
      First: items[0],
      Last: items[items.length - 1],
      Count: count(top),
    });
    return root;
  }

  /**
   * 一页上的链接：画板里点击时打开网址、跳到另一页（导出了的画板）的对象，按它在页面上的范围放一个链接注释。
   * 其余的交互（弹窗、悬停、返回）PDF 里没有对应的写法
   */
  private links(board: ArtboardNode, layout: PageLayout, tags: PageTags | null): PdfRef[] {
    const out: PdfRef[] = [];
    const inverse = invert(worldTransform(this.c.store, board.id));
    if (!inverse) return out;
    /** 世界坐标里的一块范围放一个链接注释（加标签时结构树里也放一个 Link 元素） */
    const add = (box: Rect, target: PdfDict, description: string | undefined): void => {
      const corners = [
        [box.x, box.y],
        [box.x + box.w, box.y],
        [box.x, box.y + box.h],
        [box.x + box.w, box.y + box.h],
      ].map(([x, y]) => {
        const bx = inverse[0] * x! + inverse[2] * y! + inverse[4];
        const by = inverse[1] * x! + inverse[3] * y! + inverse[5];
        return [layout.offset + layout.tx + bx * layout.scale, layout.offset + layout.ty + by * layout.scale];
      });
      const xs = corners.map((c) => c[0]!);
      const ys = corners.map((c) => c[1]!);
      // PDF 的 y 向上
      const rect = [
        Math.min(...xs) / layout.unit,
        (layout.mediaH - Math.max(...ys)) / layout.unit,
        Math.max(...xs) / layout.unit,
        (layout.mediaH - Math.min(...ys)) / layout.unit,
      ];
      const annot = this.writer.alloc();
      const key = this.tagging && tags ? this.tagging.nextKey++ : null;
      this.writer.set(annot, {
        Type: pdfName('Annot'),
        Subtype: pdfName('Link'),
        Rect: rect,
        Border: [0, 0, 0],
        // 打印时也算（PDF/A 要求）
        F: 4,
        Contents: description ? pdfText(description) : undefined,
        StructParent: key ?? undefined,
        ...target,
      });
      // 加标签时：结构树里一个链接（Link）元素，指向这个注释
      if (this.tagging && tags && key !== null) {
        const elem = this.writer.add({
          Type: pdfName('StructElem'),
          S: pdfName('Link'),
          P: this.tagging.document,
          Pg: tags.page,
          K: [{ Type: pdfName('OBJR'), Obj: annot, Pg: tags.page }],
          Alt: description ? pdfText(description) : undefined,
        });
        this.tagging.parents.push({ key, value: elem });
        this.tagging.kids.push({ elem, page: this.tagging.pageNumber, box });
      }
      out.push(annot);
    };
    const visit = (node: SceneNode): void => {
      if (!node.visible) return;
      const click = node.interactions?.find((i) => i.trigger === 'click');
      const action = click?.action;
      let target: PdfDict | null = null;
      if (action?.type === 'url' && isSafeLinkUrl(action.url)) {
        target = { A: { S: pdfName('URI'), URI: pdfText(new URL(action.url).href) } };
      } else if (action?.type === 'navigate' && this.boardPages.has(action.target)) {
        target = { Dest: [this.boardPages.get(action.target)!, pdfName('Fit')] };
      }
      if (target && node.id !== board.id) {
        // 链接说的是什么（读屏软件念的、PDF/UA 要的）：替代文字、名字，打开网址时没有就念网址
        const description =
          node.alt || node.name || (action?.type === 'url' ? new URL(action.url).href : undefined) || undefined;
        add(this.c.geometry.worldBounds(node), target, description);
      }
      // 文字里的超链接：链着的那几个字每一行一块，说明是那几个字
      if (node.type === 'text' && !target) {
        const world = worldTransform(this.c.store, node.id);
        for (const run of linkRuns(node)) {
          if (!isSafeLinkUrl(run.link)) continue;
          const uri = { A: { S: pdfName('URI'), URI: pdfText(new URL(run.link).href) } };
          const words = node.text.slice(run.start, run.end).trim() || run.link;
          for (const rect of this.c.layouts.selectionRects(node, run.start, run.end)) {
            add(transformRect(world, rect), uri, words);
          }
        }
      }
      for (const child of this.c.store.children(node.id)) visit(child);
    };
    visit(board);
    return out;
  }

  dispose(): void {
    this.shaper.dispose();
    for (const parts of this.outlined.values()) for (const part of parts) part.path.delete();
    this.outlined.clear();
  }

  // ───────────── 页面与节点 ─────────────

  private page(board: ArtboardNode, parent: PdfRef, ref: PdfRef): PdfRef {
    const [width, height] = board.size;
    const layout = computePageLayout(width, height, this.pageSize, this.bleed, this.cropMarks, true);
    const content = new ContentStream();
    this.transparent = false;
    this.pageScale = layout.scale;
    this.currentRootBoard = board.id;
    this.currentBoardBleed = layout.boardBleed;
    const tags = this.beginPage(content, ref);
    // PDF 的 y 轴向上，原点在左下角；翻过来以后就和文档坐标一样了
    content.transform([1 / layout.unit, 0, 0, -1 / layout.unit, 0, layout.mediaH / layout.unit]);
    const pageRect: [number, number, number, number] = [
      (-layout.bleed - layout.tx) / layout.scale,
      (-layout.bleed - layout.ty) / layout.scale,
      (layout.trimW + layout.bleed - layout.tx) / layout.scale,
      (layout.trimH + layout.bleed - layout.ty) / layout.scale,
    ];
    content.save();
    if (layout.clipToBleed) {
      const bleedRect: Rect = {
        x: layout.offset - layout.bleed,
        y: layout.offset - layout.bleed,
        w: layout.trimW + layout.bleed * 2,
        h: layout.trimH + layout.bleed * 2,
      };
      this.clipTo(content, { data: boxData(bleedRect, 0), evenOdd: false });
    }
    if (layout.scale !== 1 || layout.offset !== 0 || layout.tx !== 0 || layout.ty !== 0) {
      content.transform([layout.scale, 0, 0, layout.scale, layout.offset + layout.tx, layout.offset + layout.ty]);
    }
    this.drawNode(content, board, [1, 0, 0, 1, 0, 0], pageRect, [1, 0, 0, 1, 0, 0]);
    content.restore();
    if (this.cropMarks) drawCropMarks(content, layout, Boolean(this.tagging));
    this.currentRootBoard = null;
    this.currentBoardBleed = 0;
    const contents = this.writer.stream({}, content.toBytes());
    const annots = this.includeLinks ? this.links(board, layout, tags) : [];
    const mediaBox = [0, 0, layout.mediaW / layout.unit, layout.mediaH / layout.unit];
    const trimBox = [
      layout.offset / layout.unit,
      layout.offset / layout.unit,
      (layout.offset + layout.trimW) / layout.unit,
      (layout.offset + layout.trimH) / layout.unit,
    ];
    const bleedBox = [
      (layout.offset - layout.bleed) / layout.unit,
      (layout.offset - layout.bleed) / layout.unit,
      (layout.offset + layout.trimW + layout.bleed) / layout.unit,
      (layout.offset + layout.trimH + layout.bleed) / layout.unit,
    ];
    this.writer.set(ref, {
      Type: pdfName('Page'),
      Parent: parent,
      MediaBox: mediaBox,
      // 成品框：PDF/X 或带出血/裁切标记时写出
      TrimBox: this.standard === 'pdfx-4' || layout.bleed > 0 || this.cropMarks ? trimBox : undefined,
      BleedBox: layout.bleed > 0 ? bleedBox : undefined,
      UserUnit: layout.unit > 1 ? layout.unit : undefined,
      Resources: this.resourcesRef,
      Contents: contents,
      Annots: annots.length > 0 ? annots : undefined,
      StructParents: tags?.index,
      Tabs: tags ? pdfName('S') : undefined,
      Group: this.transparent
        ? { Type: pdfName('Group'), S: pdfName('Transparency'), CS: pdfName('DeviceRGB') }
        : undefined,
    });
    this.pageTags = null;
    this.markable = null;
    return ref;
  }

  /** 加标签时开始一页：这一页的内容流里的对象要标记 */
  private beginPage(content: ContentStream, ref: PdfRef): PageTags | null {
    if (!this.tagging) return null;
    const tags: PageTags = { page: ref, index: this.tagging.nextKey++, elems: [], stream: null };
    this.tagging.parents.push({ key: tags.index, value: tags.elems });
    this.tagging.pageNumber++;
    this.pageTags = tags;
    this.markable = content;
    return tags;
  }

  /**
   * 一个对象在无障碍标签里是什么：文字是段落（P），图片是插图（Figure，替代文字是对象的名字），
   * 别的形状、背景是装饰（Artifact，朗读时跳过）。容器自己不标（里面的东西各标各的）
   */
  private roleOf(node: SceneNode, isContainer: boolean): 'P' | 'Figure' | 'Artifact' | null {
    if (node.type === 'text') return 'P';
    if (isContainer) return null;
    if ('fill' in node && node.fill?.type === 'image') return 'Figure';
    return 'Artifact';
  }

  /** 开始标记一段内容；返回要不要在后面补 EMC */
  private beginMark(content: ContentStream, role: 'P' | 'Figure' | 'Artifact', node: SceneNode): void {
    if (role === 'Artifact' || !this.pageTags || !this.tagging) {
      content.raw('/Artifact BMC');
      return;
    }
    const tags = this.pageTags;
    const mcid = tags.elems.length;
    content.raw(`/${role} <</MCID ${mcid}>> BDC`);
    const elem = this.writer.add({
      Type: pdfName('StructElem'),
      S: pdfName(role),
      P: this.tagging.document,
      Pg: tags.page,
      // 表单里的内容用 MCR 指过去（表单对象加 MCID）
      K: tags.stream ? { Type: pdfName('MCR'), Stm: tags.stream, MCID: mcid, Pg: tags.page } : mcid,
      Alt: role === 'Figure' && (node.alt || node.name) ? pdfText(node.alt || node.name!) : undefined,
    });
    tags.elems.push(elem);
    this.tagging.kids.push({ elem, page: this.tagging.pageNumber, box: this.c.geometry.worldBounds(node) });
  }

  /**
   * 不是画板的对象单独一页：页面是它画出来的范围（世界坐标的外接框，含描边、阴影、模糊），
   * 它的世界变换挪到页面左上角，页面上其余的地方透明。范围是空的（看不见的、什么都没画的）不出页
   */
  private objectPage(node: SceneNode, parent: PdfRef): PdfRef | null {
    const ref = this.writer.alloc();
    const world = worldTransform(this.c.store, node.id);
    const parentWorld = node.parent ? worldTransform(this.c.store, node.parent) : IDENTITY;
    const bounds = transformRect(world, this.c.geometry.drawnBounds(node));
    if (!(bounds.w > 0 && bounds.h > 0)) return null;
    const { w: width, h: height } = bounds;
    const layout = computePageLayout(width, height, this.pageSize, this.bleed, this.cropMarks, false);
    const content = new ContentStream();
    this.transparent = false;
    this.pageScale = layout.scale;
    this.currentRootBoard = null;
    this.currentBoardBleed = 0;
    const tags = this.beginPage(content, ref);
    content.transform([1 / layout.unit, 0, 0, -1 / layout.unit, 0, layout.mediaH / layout.unit]);
    const pageRect: [number, number, number, number] = [
      (-layout.bleed - layout.tx) / layout.scale,
      (-layout.bleed - layout.ty) / layout.scale,
      (layout.trimW + layout.bleed - layout.tx) / layout.scale,
      (layout.trimH + layout.bleed - layout.ty) / layout.scale,
    ];
    // 父节点坐标 → 页面坐标：先按父节点的世界变换换到世界坐标，再把范围的左上角挪到原点
    const parentToPage = multiply(translation(-bounds.x, -bounds.y), parentWorld);
    content.save();
    if (layout.clipToBleed) {
      const bleedRect: Rect = {
        x: layout.offset - layout.bleed,
        y: layout.offset - layout.bleed,
        w: layout.trimW + layout.bleed * 2,
        h: layout.trimH + layout.bleed * 2,
      };
      this.clipTo(content, { data: boxData(bleedRect, 0), evenOdd: false });
    }
    if (layout.scale !== 1 || layout.offset !== 0 || layout.tx !== 0 || layout.ty !== 0) {
      content.transform([layout.scale, 0, 0, layout.scale, layout.offset + layout.tx, layout.offset + layout.ty]);
    }
    content.transform(parentToPage);
    this.drawNode(content, node, node.transform, pageRect, parentToPage);
    content.restore();
    if (this.cropMarks) drawCropMarks(content, layout, Boolean(this.tagging));
    const contents = this.writer.stream({}, content.toBytes());
    const mediaBox = [0, 0, layout.mediaW / layout.unit, layout.mediaH / layout.unit];
    const trimBox = [
      layout.offset / layout.unit,
      layout.offset / layout.unit,
      (layout.offset + layout.trimW) / layout.unit,
      (layout.offset + layout.trimH) / layout.unit,
    ];
    const bleedBox = [
      (layout.offset - layout.bleed) / layout.unit,
      (layout.offset - layout.bleed) / layout.unit,
      (layout.offset + layout.trimW + layout.bleed) / layout.unit,
      (layout.offset + layout.trimH + layout.bleed) / layout.unit,
    ];
    this.writer.set(ref, {
      Type: pdfName('Page'),
      Parent: parent,
      MediaBox: mediaBox,
      TrimBox: this.standard === 'pdfx-4' || layout.bleed > 0 || this.cropMarks ? trimBox : undefined,
      BleedBox: layout.bleed > 0 ? bleedBox : undefined,
      UserUnit: layout.unit > 1 ? layout.unit : undefined,
      Resources: this.resourcesRef,
      Contents: contents,
      StructParents: tags?.index,
      Tabs: tags ? pdfName('S') : undefined,
      Group: this.transparent
        ? { Type: pdfName('Group'), S: pdfName('Transparency'), CS: pdfName('DeviceRGB') }
        : undefined,
    });
    this.pageTags = null;
    this.markable = null;
    return ref;
  }

  /**
   * @param own 节点自己的变换（画板作为页面时是单位矩阵）
   * @param page 页面在画板坐标里的范围，透明组的范围由它推出来
   * @param parentToPage 父节点坐标 → 页面坐标
   */
  private drawNode(
    content: ContentStream,
    node: SceneNode,
    own: Matrix,
    page: readonly [number, number, number, number],
    parentToPage: Matrix,
    forceVisible = false,
  ): void {
    if (!node.visible && !forceVisible) return;
    const def = this.c.registry.get(node.type);
    if (!def) return;
    // 无障碍标签：只标在页面的内容流里（画进透明组的东西整个标成一段）
    const role =
      this.markable === content ? this.roleOf(node, def.children === 'draw' || def.children === 'clip') : null;
    if (role) this.beginMark(content, role, node);
    this.drawNodeInner(content, node, def, own, page, parentToPage);
    if (role) content.raw('EMC');
  }

  /** 开始一个可选内容组（OCG），用于 Illustrator 图层导出 */
  private beginLayer(content: ContentStream, name: string, visible: boolean): void {
    const ref = this.writer.add({ Type: pdfName('OCG'), Name: pdfText(name), Intent: pdfName('Design') });
    const key = `OC${++this.counter}`;
    this.ocgProperties[key] = ref;
    this.ocgs.push({ ref, visible });
    content.raw(`/OC /${key} BDC`);
  }

  /** 结束当前可选内容组 */
  private endLayer(content: ContentStream): void {
    content.raw('EMC');
  }

  private drawNodeInner(
    content: ContentStream,
    node: SceneNode,
    def: NodeTypeDef,
    own: Matrix,
    page: readonly [number, number, number, number],
    parentToPage: Matrix,
  ): void {
    const toPage = multiply(parentToPage, own);
    const isContainer = def.children === 'draw' || def.children === 'clip';
    const effects = activeEffects(node);
    // Photoshop 独有的混合模式、背景模糊：PDF 里没有写法，连同下面的东西烤成图片，盖在原处
    // （图片的范围是世界坐标，换回父节点的坐标）。背景模糊这样才模糊得到下面的画面
    const backdrop = effects.some((e) => e.type === 'backgroundBlur' && e.radius > 0);
    if (isExtraBlendMode(node.blendMode) || backdrop) {
      const patch = this.c.rasterizeComposite?.(node);
      const inverse = patch ? invert(worldTransform(this.c.store, node.id)) : null;
      if (patch && inverse) {
        content.save();
        content.transform(multiply(own, inverse));
        this.placePng(content, patch.png, patch.box);
        content.restore();
        return;
      }
    }
    const special = node.opacity < 1 || node.blendMode !== 'normal';
    // 图层模糊、背景模糊没法写成矢量：整个节点连同效果画成图片（烤不了下面的东西时，背景模糊只剩对象本身）
    if (effects.some((e) => e.type === 'layerBlur' || e.type === 'backgroundBlur')) {
      content.save();
      content.transform(own);
      this.drawEffectImage(content, node, 'all', { opacity: node.opacity, blend: node.blendMode });
      content.restore();
      return;
    }
    // 和渲染器的离屏层条件一致：要先合成再整体透明或混合的，写成透明组
    const { mask } = maskParts(this.c.store, node);
    const masked = mask?.visible ? mask : null;
    // 和渲染器一样：按透明度或亮度遮的蒙版组要先合成成一个整体
    const maskLayer = masked !== null && !this.clipsByOutline(node, masked);
    // 有阴影时阴影和对象先合成再整体透明，和画布上一样
    const layered =
      (special && (isContainer || def.draw !== undefined || paintCount(node) > 1 || effects.length > 0)) || maskLayer;

    content.save();
    content.transform(own);
    if (layered) {
      const form = new ContentStream();
      // 透明的编组、画框整个画在一个表单里：加标签时表单里的东西照样一个个标（表单带 StructParents，
      // 结构元素用 MCR 指进表单），读屏软件念得到里面的字和图
      const formTags = this.markable === content && isContainer ? this.beginFormTags() : null;
      const outer = { markable: this.markable, tags: this.pageTags };
      if (formTags) {
        this.markable = form;
        this.pageTags = formTags;
      }
      this.drawSelf(form, node, def, { opacity: 1, blend: 'normal' }, page, toPage);
      this.markable = outer.markable;
      this.pageTags = outer.tags;
      if (!form.empty) {
        const name = this.form(form, toPage, page, formTags);
        const state = this.state(node.opacity, node.opacity, node.blendMode);
        if (state) content.graphicsState(state);
        content.xobject(name);
      }
    } else {
      this.drawSelf(content, node, def, { opacity: node.opacity, blend: node.blendMode }, page, toPage);
    }
    content.restore();
  }

  private drawSelf(
    content: ContentStream,
    node: SceneNode,
    def: NodeTypeDef,
    paint: Paint,
    page: readonly [number, number, number, number],
    toPage: Matrix,
  ): void {
    const effects = activeEffects(node);
    // 容器自己画的东西（画板背景、画框的填充和描边、阴影）在标签里算装饰
    const decor = this.markable === content && (def.children === 'draw' || def.children === 'clip');
    if (decor) content.raw('/Artifact BMC');
    // 投影烤成图片垫在矢量内容下面，内阴影烤成图片盖在上面
    if (effects.some((e) => e.type === 'dropShadow')) this.drawEffectImage(content, node, 'below', paint);
    const boardBleed = node.type === 'artboard' && node.id === this.currentRootBoard ? this.currentBoardBleed : 0;
    const boardOutline =
      boardBleed > 0 && node.type === 'artboard'
        ? { data: boxData({ x: 0, y: 0, w: node.size[0], h: node.size[1] }, boardBleed), evenOdd: false }
        : null;
    switch (node.type) {
      case 'page':
      case 'group':
        break;
      case 'artboard':
        if (node.fill?.type === 'gradient') {
          this.fillGradient(
            content,
            boardOutline ?? this.outline(node),
            node.fill,
            this.c.geometry.localBounds(node),
            paint,
          );
        } else if (node.fill) {
          this.fillPath(content, boardOutline ?? this.outline(node), node.fill.color, paint);
        }
        break;
      case 'text':
        this.drawText(content, node, paint);
        break;
      default:
        if (def.draw) this.drawRaster(content, node);
        else this.drawShape(content, node, paint, def.strokeOver ? 'fill' : 'all', toPage);
    }
    if (decor) content.raw('EMC');

    if (def.children === 'clip') {
      content.save();
      if (clipsChildren(def, node)) this.clipTo(content, boardOutline ?? this.outline(node));
      if (this.layers && node.type === 'artboard') {
        this.drawArtboardLayers(content, node, page, toPage);
      } else {
        for (const child of this.c.store.children(node.id))
          this.drawNode(content, child, child.transform, page, toPage);
      }
      content.restore();
    } else if (def.children === 'draw') {
      const { mask, contents } = maskParts(this.c.store, node);
      if (mask?.visible) this.drawMasked(content, node, mask, contents, page, toPage);
      else
        for (const child of this.c.store.children(node.id))
          this.drawNode(content, child, child.transform, page, toPage);
    }
    // 画框的描边画在里面的东西上面
    if (decor) content.raw('/Artifact BMC');
    if (def.strokeOver && !def.draw) this.drawShape(content, node, paint, 'stroke', toPage);
    if (effects.some((e) => e.type === 'innerShadow')) this.drawEffectImage(content, node, 'above', paint);
    if (decor) content.raw('EMC');
  }

  /** 按顶层编组/画框和隐藏对象把画板里的直接子节点分成 Illustrator 图层（OCG）写出 */
  private drawArtboardLayers(
    content: ContentStream,
    board: ArtboardNode,
    page: readonly [number, number, number, number],
    toPage: Matrix,
  ): void {
    let layerIndex = 0;
    let looseOpen = false;
    const closeLoose = (): void => {
      if (!looseOpen) return;
      this.endLayer(content);
      looseOpen = false;
    };
    for (const child of this.c.store.children(board.id)) {
      const isLayerContainer = child.type === 'group' || child.type === 'frame';
      if (isLayerContainer || !child.visible) {
        closeLoose();
        const name = child.name?.trim() || `Layer ${++layerIndex}`;
        this.beginLayer(content, name, child.visible);
        this.drawNode(content, child, child.transform, page, toPage, true);
        this.endLayer(content);
      } else {
        if (!looseOpen) {
          this.beginLayer(content, `Layer ${++layerIndex}`, true);
          looseOpen = true;
        }
        this.drawNode(content, child, child.transform, page, toPage);
      }
    }
    closeLoose();
  }

  /** 把节点的效果（或者带着效果的整个节点）画成图片放进去，按 paint 的不透明度和混合模式 */
  private drawEffectImage(content: ContentStream, node: SceneNode, part: EffectPart, paint: Paint): void {
    const raster = this.c.rasterizeEffects?.(node, part);
    if (!raster) return;
    content.save();
    const state = this.state(paint.opacity, paint.opacity, paint.blend);
    if (state) content.graphicsState(state);
    this.placePng(content, raster.png, raster.box);
    content.restore();
  }

  /** 加标签时：一个要标记里面内容的表单（先占好对象编号，结构元素要指向它） */
  private beginFormTags(): PageTags | null {
    if (!this.tagging || !this.pageTags) return null;
    const tags: PageTags = {
      page: this.pageTags.page,
      index: this.tagging.nextKey++,
      elems: [],
      stream: this.writer.alloc(),
    };
    this.tagging.parents.push({ key: tags.index, value: tags.elems });
    return tags;
  }

  /** 一段内容写成透明组，返回它的资源名；tags 是表单里标记过的内容（见 beginFormTags） */
  private form(
    form: ContentStream,
    toPage: Matrix,
    page: readonly [number, number, number, number],
    tags: PageTags | null = null,
  ): string {
    const ref = this.formRef(form, toPage, page, tags);
    const name = `X${++this.counter}`;
    this.xobjects[name] = ref;
    this.transparent = true;
    return name;
  }

  /** 一段内容写成透明组（表单），返回它的引用 */
  private formRef(
    form: ContentStream,
    toPage: Matrix,
    page: readonly [number, number, number, number],
    tags: PageTags | null = null,
  ): PdfRef {
    // 范围取页面在节点本地坐标里的外框：页面外的东西反正看不见
    const inverse = invert(toPage);
    let bbox = [-1e6, -1e6, 1e6, 1e6];
    if (inverse) {
      const [x0, y0, x1, y1] = page;
      const corners = [
        [x0, y0],
        [x1, y0],
        [x0, y1],
        [x1, y1],
      ].map(([x, y]) => [
        inverse[0] * x! + inverse[2] * y! + inverse[4],
        inverse[1] * x! + inverse[3] * y! + inverse[5],
      ]);
      const xs = corners.map((p) => p[0]!);
      const ys = corners.map((p) => p[1]!);
      bbox = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }
    const dict = {
      Type: pdfName('XObject'),
      Subtype: pdfName('Form'),
      BBox: bbox,
      Resources: this.resourcesRef,
      // 隔离的透明组：先在透明的底上合成，再整体和下面混合，和渲染器的离屏层一样
      Group: { Type: pdfName('Group'), S: pdfName('Transparency'), I: true, CS: pdfName('DeviceRGB') },
      StructParents: tags?.stream ? tags.index : undefined,
    };
    if (tags?.stream) {
      this.writer.setStream(tags.stream, dict, form.toBytes());
      return tags.stream;
    }
    return this.writer.stream(dict, form.toBytes());
  }

  /** 蒙版组能不能直接按蒙版的轮廓裁剪，和渲染器的判断一样 */
  private clipsByOutline(group: SceneNode, mask: SceneNode): boolean {
    return group.type === 'group' && group.mask === 'shape' && isPlainShape(this.c.registry, mask);
  }

  /**
   * 蒙版组。按轮廓裁剪时写成裁剪路径，纯矢量；按透明度或亮度遮时，蒙版画进一个表单当软蒙版，
   * 内容先合成成一个透明组再整体套上蒙版（软蒙版作用于每一次绘制，不先合成的话重叠处会和画布上不一样）
   */
  private drawMasked(
    content: ContentStream,
    group: SceneNode,
    mask: SceneNode,
    contents: readonly SceneNode[],
    page: readonly [number, number, number, number],
    toPage: Matrix,
  ): void {
    if (this.clipsByOutline(group, mask)) {
      content.save();
      content.transform(mask.transform);
      this.clipTo(content, this.outline(mask));
      const inverse = invert(mask.transform);
      if (inverse) content.transform(inverse);
      for (const child of contents) this.drawNode(content, child, child.transform, page, toPage);
      content.restore();
      return;
    }
    const inner = new ContentStream();
    for (const child of contents) this.drawNode(inner, child, child.transform, page, toPage);
    if (inner.empty) return;
    const maskForm = new ContentStream();
    this.drawNode(maskForm, mask, mask.transform, page, toPage);
    const subtype = group.type === 'group' && group.mask === 'luminance' ? 'Luminosity' : 'Alpha';
    const state = this.state(1, 1, 'normal', false, { ref: this.formRef(maskForm, toPage, page), subtype });
    const name = this.form(inner, toPage, page);
    content.save();
    if (state) content.graphicsState(state);
    content.xobject(name);
    content.restore();
  }

  /**
   * 一组透明度和混合模式的资源名；都是默认值时返回 null。
   * @param always 默认值也要一个名字：同一段文字里前面设过半透明，后面要换回不透明时用
   */
  private state(
    fillAlpha: number,
    strokeAlpha: number,
    blend: BlendMode,
    always = false,
    mask?: { ref: PdfRef; subtype: 'Luminosity' | 'Alpha' },
  ): string | null {
    const ca = Math.round(Math.max(0, Math.min(1, fillAlpha)) * 1000) / 1000;
    const CA = Math.round(Math.max(0, Math.min(1, strokeAlpha)) * 1000) / 1000;
    const plain = ca === 1 && CA === 1 && blend === 'normal' && !mask;
    if (plain && !always) return null;
    if (!plain) this.transparent = true;
    const key = `${ca}|${CA}|${blend}|${mask ? `${mask.ref.id}${mask.subtype}` : ''}`;
    let name = this.stateNames.get(key);
    if (!name) {
      name = `G${this.stateNames.size + 1}`;
      this.stateNames.set(key, name);
      this.states[name] = this.writer.add({
        Type: pdfName('ExtGState'),
        ca,
        CA,
        BM: pdfName(BLEND_NAMES[isExtraBlendMode(blend) ? 'normal' : blend]),
        SMask: mask ? { Type: pdfName('Mask'), S: pdfName(mask.subtype), G: mask.ref } : undefined,
      });
    }
    return name;
  }

  // ───────────── 形状 ─────────────

  private outline(node: SceneNode): { data: number[]; evenOdd: boolean } {
    const path = this.c.geometry.outlineOf(node);
    return { data: toPathData(this.c.ck, path), evenOdd: path.getFillType() === this.c.ck.FillType.EvenOdd };
  }

  private clipTo(content: ContentStream, outline: { data: number[]; evenOdd: boolean }): void {
    content.path(outline.data).clip(outline.evenOdd);
  }

  private fillPath(content: ContentStream, outline: { data: number[]; evenOdd: boolean }, color: Color, paint: Paint) {
    if (outline.data.length === 0) return;
    content.save();
    const state = this.state(color.a * paint.opacity, 1, paint.blend);
    if (state) content.graphicsState(state);
    content.fillColor(color).path(outline.data).fill(outline.evenOdd);
    content.restore();
  }

  private drawShape(
    content: ContentStream,
    node: SceneNode,
    paint: Paint,
    parts: ShapeParts = 'all',
    toPage: Matrix = IDENTITY,
  ): void {
    if (!hasShapeStyle(node)) return;
    const outline = this.outline(node);
    if (outline.data.length === 0) return;
    const fill = parts === 'stroke' ? null : node.fill;
    const stroke = parts !== 'fill' && node.stroke && node.stroke.width > 0 ? node.stroke : null;
    const arrows = stroke ? arrowPaths(this.c.ck, node) : null;
    const align = stroke ? strokeAlignOf(node) : 'center';

    // 纯色填充加不透明的描边：用一条"填充并描边"指令，读回来还是一个对象，文件也小。
    // 描边半透明时不能这样合：PDF 规定这条指令的描边不叠在填充上，而是直接盖掉它，和画布上不一样。
    // 有箭头时描的是缩短过的线，内侧、外侧的描边写成填色的形状，也不能合
    if (
      fill?.type === 'solid' &&
      stroke &&
      !stroke.gradient &&
      !arrows &&
      align === 'center' &&
      stroke.color.a >= 1 &&
      paint.opacity >= 1
    ) {
      content.save();
      const state = this.state(fill.color.a, 1, paint.blend);
      if (state) content.graphicsState(state);
      content.fillColor(fill.color).strokeColor(stroke.color);
      strokeStyle(content, stroke);
      content.path(outline.data).raw(outline.evenOdd ? 'B*' : 'B');
      content.restore();
      return;
    }
    if (fill?.type === 'solid') this.fillPath(content, outline, fill.color, paint);
    else if (fill?.type === 'gradient') {
      this.fillGradient(content, outline, fill, this.c.geometry.localBounds(node), paint);
    } else if (fill?.type === 'image') this.drawImageFill(content, node, fill, outline, paint, toPage);
    if (stroke?.gradient) {
      // 渐变描边：PDF 的描边只能用一种颜色（或者图案），把描边算成形状再用渐变填（相对位置还是按节点的外框）
      const { ck } = this.c;
      const bounds = this.c.geometry.localBounds(node);
      const region = strokeOutline(ck, arrows?.line ?? this.c.geometry.outlineOf(node), stroke, align);
      if (region) {
        const evenOdd = region.getFillType() === ck.FillType.EvenOdd;
        this.fillGradient(content, { data: toPathData(ck, region), evenOdd }, stroke.gradient, bounds, paint);
        region.delete();
      }
      if (arrows) {
        this.fillGradient(
          content,
          { data: toPathData(ck, arrows.heads), evenOdd: false },
          stroke.gradient,
          bounds,
          paint,
        );
      }
    } else if (stroke && align !== 'center') {
      // 内侧、外侧的描边：PDF 的描边只能居中。和画布上一样描两倍宽，再裁掉不要的那一半：内侧按形状裁，
      // 外侧按"一大块减去形状"（奇偶规则）裁。读回来还是一条描边（导入时认得这种写法，见 io 的 build.ts）
      const box = this.c.geometry.localBounds(node);
      const pad = stroke.width * 2 + 1;
      const big = [
        0,
        box.x - pad,
        box.y - pad,
        1,
        box.x + box.w + pad,
        box.y - pad,
        1,
        box.x + box.w + pad,
        box.y + box.h + pad,
        1,
        box.x - pad,
        box.y + box.h + pad,
        4,
      ];
      content.save();
      this.clipTo(content, align === 'inside' ? outline : { data: [...big, ...outline.data], evenOdd: true });
      const state = this.state(1, stroke.color.a * paint.opacity, paint.blend);
      if (state) content.graphicsState(state);
      content.strokeColor(stroke.color);
      strokeStyle(content, { ...stroke, width: stroke.width * 2 });
      content.path(outline.data).stroke();
      content.restore();
    } else if (stroke) {
      content.save();
      const state = this.state(1, stroke.color.a * paint.opacity, paint.blend);
      if (state) content.graphicsState(state);
      content.strokeColor(stroke.color);
      strokeStyle(content, stroke);
      content.path(arrows ? toPathData(this.c.ck, arrows.line) : outline.data).stroke();
      content.restore();
    }
    if (stroke && arrows && !stroke.gradient) {
      const heads = { data: toPathData(this.c.ck, arrows.heads), evenOdd: false };
      this.fillPath(content, heads, stroke.color, paint);
    }
    arrows?.line.delete();
    arrows?.heads.delete();
  }

  // ───────────── 渐变 ─────────────

  /**
   * 用渐变填充轮廓：裁成轮廓的形状，再用 PDF 的渐变（axial / radial shading）铺满。
   * 渐变的几何直接写在节点的本地坐标里，和画布上一样。色标有透明度时，透明度另做一个同样的灰度渐变当软蒙版
   */
  private fillGradient(
    content: ContentStream,
    outline: { data: number[]; evenOdd: boolean },
    fill: GradientFill,
    bounds: Rect,
    paint: Paint,
  ): void {
    if (outline.data.length === 0) return;
    const stops = normalizeStops(fill.stops);
    if (stops.length < 2) return;
    if (fill.kind === 'angular' && !gradientDegenerate(fill, bounds)) {
      this.fillAngular(content, outline, fill, bounds, paint);
      return;
    }
    const g = gradientGeometry(fill, bounds);
    const coords =
      fill.kind === 'radial' ? [g.x0, g.y0, 0, g.x0, g.y0, Math.max(g.radius, 1e-4)] : [g.x0, g.y0, g.x1, g.y1];
    if (gradientDegenerate(fill, bounds)) {
      this.fillPath(content, outline, stops[stops.length - 1]!.color, paint);
      return;
    }
    const shading = (gray: boolean): PdfRef =>
      this.writer.add({
        ShadingType: fill.kind === 'radial' ? 3 : 2,
        ColorSpace: pdfName(gray ? 'DeviceGray' : 'DeviceRGB'),
        Coords: coords,
        Function: stopFunction(stops, gray ? (c) => [c.a] : (c) => [c.r, c.g, c.b]),
        Extend: [true, true],
      });
    const name = `Sh${++this.counter}`;
    this.shadings[name] = shading(false);

    let mask: PdfRef | undefined;
    if (stops.some((s) => s.color.a < 1)) {
      // 软蒙版：亮度就是透明度。蒙版在设置它那一刻的坐标系里画，也就是节点的本地坐标
      const pad = Math.max(bounds.w, bounds.h, 1);
      const alphaName = `Sh${++this.counter}`;
      mask = this.writer.stream(
        {
          Type: pdfName('XObject'),
          Subtype: pdfName('Form'),
          BBox: [bounds.x - pad, bounds.y - pad, bounds.x + bounds.w + pad, bounds.y + bounds.h + pad],
          Group: { Type: pdfName('Group'), S: pdfName('Transparency'), CS: pdfName('DeviceGray') },
          Resources: { Shading: { [alphaName]: shading(true) } },
        },
        new ContentStream().raw(`/${alphaName} sh`).toBytes(),
      );
    }

    content.save();
    this.clipTo(content, outline);
    const state = this.state(paint.opacity, 1, paint.blend, false, mask && { ref: mask, subtype: 'Luminosity' });
    if (state) content.graphicsState(state);
    // 椭圆的径向渐变：先裁好形状，再把坐标压扁，正圆的渐变画出来就是椭圆
    const ellipse = radialEllipseMatrix(fill, bounds);
    if (ellipse) content.transform(ellipse);
    content.raw(`/${name} sh`);
    content.restore();
  }

  /**
   * 渐变文字：字用"只当裁剪"的模式写（7 Tr，字还在，能复制、能搜索），写完以后裁剪区就是字的形状，再用渐变铺满。
   * 下划线、删除线另外用渐变填。模拟粗体的那一圈描边在这种模式下没有
   */
  private gradientText(
    content: ContentStream,
    node: TextNode,
    gradient: GradientFill,
    paint: Paint,
    writeText: () => void,
    lines: readonly DecorationLine[],
  ): void {
    const bounds = this.c.geometry.localBounds(node);
    const big = { data: boxData(bounds, Math.max(bounds.w, bounds.h)), evenOdd: false };
    content.save();
    content.beginText().raw('7 Tr');
    writeText();
    content.endText();
    // 裁剪已经是字的形状：再"裁"一个够大的方块就是原样铺满
    this.fillGradient(content, big, gradient, bounds, paint);
    content.restore();
    for (const line of lines) {
      this.fillGradient(content, { data: decorationData(line), evenOdd: false }, gradient, bounds, paint);
    }
  }

  /**
   * 角度（锥形）渐变：PDF 没有这种渐变，裁成轮廓的形状以后画一圈楔形（每块 2°，用它中间那个角度的颜色，见 core 的
   * angularWedges）。色标有透明度时每块带自己的透明度
   */
  private fillAngular(
    content: ContentStream,
    outline: { data: number[]; evenOdd: boolean },
    fill: GradientFill,
    bounds: Rect,
    paint: Paint,
  ): void {
    content.save();
    this.clipTo(content, outline);
    for (const wedge of angularWedges(fill, bounds)) {
      const [cx, cy, x1, y1, x2, y2] = wedge.points;
      const state = this.state(paint.opacity, wedge.color.a, paint.blend, false);
      content.save();
      if (state) content.graphicsState(state);
      // 路径数据：0 移动、1 直线、4 闭合
      content.fillColor(wedge.color).path([0, cx, cy, 1, x1, y1, 1, x2, y2, 4]).fill();
      content.restore();
    }
    content.restore();
  }

  // ───────────── 图片 ─────────────

  private drawImageFill(
    content: ContentStream,
    node: SceneNode,
    fill: ImageFill,
    outline: { data: number[]; evenOdd: boolean },
    paint: Paint,
    toPage: Matrix,
  ): void {
    const image = this.c.images.get(fill.assetId);
    if (!image) {
      // 和画布上一样：图片缺失时画一块浅灰占位
      this.fillPath(content, outline, MISSING_IMAGE_COLOR, paint);
      return;
    }
    const box = this.c.geometry.localBounds(node);
    const place = placeImage(image.width(), image.height(), box, fill);
    const pageScaleX = Math.hypot(toPage[0], toPage[1]) * this.pageScale;
    const pageScaleY = Math.hypot(toPage[2], toPage[3]) * this.pageScale;
    const placed = this.imageObject(fill, image, place.sx, place.sy, pageScaleX, pageScaleY);
    if (!placed) return;
    content.save();
    this.clipTo(content, outline);
    const state = this.state(paint.opacity, 1, paint.blend);
    if (state) content.graphicsState(state);
    // 图片占据单位正方形、第一行在上面；我们的 y 轴向下，所以要再翻一次
    const w = placed.width * place.sx;
    const h = placed.height * place.sy;
    const x = place.tx - placed.pad * place.sx;
    const y = place.ty - placed.pad * place.sy;
    content.transform([w, 0, 0, -h, x, y + h]).xobject(placed.name);
    content.restore();
  }

  /**
   * 图片资源。没调整过（也没去背景）的 JPEG 原样放；其余的取像素，调色、蒙版和模糊先在像素上做好。
   * 设了 maxDpi 或压缩方式时按在 PDF 页面上的显示尺寸降采样、按需转 JPEG（带透明时分离成 JPEG + SMask）。
   * 返回的 width/height 始终是原图坐标系下的逻辑尺寸（含模糊 pad），由 PDF 的单位正方形矩阵自动缩放铺满。
   */
  private imageObject(
    fill: ImageFill,
    image: Image,
    sx: number,
    sy: number,
    pageScaleX: number,
    pageScaleY: number,
  ): { name: string; width: number; height: number; pad: number } | null {
    const { ck } = this.c;
    const plan = bakePlan(fill, image, sx);
    const baseW = image.width() + plan.pad * 2;
    const baseH = image.height() + plan.pad * 2;
    const compression = this.imagesOpt?.compression ?? 'auto';
    const maxDpi = this.imagesOpt?.maxDpi ?? 0;

    let outW = baseW;
    let outH = baseH;
    if (maxDpi > 0) {
      const dispW = baseW * sx * pageScaleX;
      const dispH = baseH * sy * pageScaleY;
      const limitW = Math.max(1, Math.ceil((dispW / 72) * maxDpi));
      const limitH = Math.max(1, Math.ceil((dispH / 72) * maxDpi));
      const down = Math.min(1, limitW / baseW, limitH / baseH);
      // 只有明显高于目标 DPI 时才重采样，避免为差一两个像素损失清晰度
      if (down < 0.95) {
        outW = Math.max(1, Math.round(baseW * down));
        outH = Math.max(1, Math.round(baseH * down));
      }
    }
    const downsampled = outW !== baseW || outH !== baseH;
    const cacheKey = `${plan.key}|${compression}|${compression === 'lossless' ? '' : this.jpegQuality}|${outW}x${outH}`;
    const cached = this.imageNames.get(cacheKey);
    if (cached) return { name: cached, width: baseW, height: baseH, pad: plan.pad };

    let ref: PdfRef | null = null;
    const isJpegAsset = this.c.assets.meta(fill.assetId)?.mime === 'image/jpeg';
    // 没调过色、没模糊、没锐化且不需要降采样/重压缩的 JPEG 原样放；只去了背景的也原样放，蒙版另外写成软蒙版（SMask）
    const untouched = !plan.matrix && !plan.look && plan.sigma === 0 && !plan.retouch && !plan.hasLocal;
    if (untouched && isJpegAsset && !downsampled && compression === 'auto') {
      const bytes = this.c.assets.get(fill.assetId);
      const smask = plan.matte ? this.alphaMask(plan.matte) : undefined;
      if (bytes && smask !== null) ref = writeJpeg(this.writer, bytes, smask);
    }
    if (!ref) {
      const cube = fill.lut ? this.c.images.lut(fill.lut.assetId) : null;
      const matte = plan.matte ? this.c.images.get(plan.matte) : null;
      const retouch = plan.retouch ? this.c.images.get(plan.retouch) : null;
      const baked = bakeImage(ck, fill, image, sx, cube, matte, retouch, this.c.images);
      if (!baked) return null;
      let target = baked.image;
      let resized: Image | null = null;
      if (downsampled) {
        resized = this.resizeSkImage(baked.image, outW, outH);
        if (resized) target = resized;
      }
      // auto 模式下：原本是 JPEG 的照片降采样后仍按 JPEG 写出，避免变成无损 RGB 反而比原图更大
      const preferJpeg = compression === 'jpeg' || (compression === 'auto' && isJpegAsset && downsampled);
      ref = this.writeSkImage(target, preferJpeg);
      if (resized) resized.delete();
      baked.dispose();
      if (!ref) return null;
    }
    const name = `I${this.imageNames.size + 1}`;
    this.imageNames.set(cacheKey, name);
    this.xobjects[name] = ref;
    return { name, width: baseW, height: baseH, pad: plan.pad };
  }

  /** 把一张 SkImage 缩放到目标像素尺寸（调用方负责 delete 返回值） */
  private resizeSkImage(image: Image, width: number, height: number): Image | null {
    const { ck } = this.c;
    const surface = ck.MakeSurface(width, height);
    if (!surface) return null;
    const paint = new ck.Paint();
    try {
      const canvas = surface.getCanvas();
      canvas.drawImageRectOptions(
        image,
        ck.LTRBRect(0, 0, image.width(), image.height()),
        ck.LTRBRect(0, 0, width, height),
        ck.FilterMode.Linear,
        ck.MipmapMode.Linear,
        paint,
      );
      return surface.makeImageSnapshot();
    } finally {
      paint.delete();
      surface.delete();
    }
  }

  /** 把一张 SkImage 写入 PDF：preferJpeg 为真时编成 JPEG（带透明时拆出 SMask，并做边缘颜色扩散防暗边），否则无损写出 */
  private writeSkImage(image: Image, preferJpeg: boolean): PdfRef | null {
    const { ck } = this.c;
    const width = image.width();
    const height = image.height();
    const pixels = image.readPixels(0, 0, {
      width,
      height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    });
    if (!pixels) return null;
    const rgba = pixels as Uint8Array;
    if (preferJpeg) {
      const count = width * height;
      let opaque = true;
      let clear = false;
      for (let i = 0; i < count; i++) {
        const a = rgba[i * 4 + 3]!;
        if (a !== 255) opaque = false;
        if (a === 0) {
          clear = true;
          break;
        }
      }
      if (opaque) {
        const encoded = encodeRgbaToJpeg(rgba, width, height, this.jpegQuality);
        const ref = writeJpeg(this.writer, encoded);
        if (ref) return ref;
      } else {
        const bled = clear ? bleedTransparent(rgba, width, height) : rgba;
        const opaqueRgba = new Uint8Array(count * 4);
        const alpha = new Uint8Array(count);
        for (let i = 0; i < count; i++) {
          const at = i * 4;
          opaqueRgba[at] = bled[at]!;
          opaqueRgba[at + 1] = bled[at + 1]!;
          opaqueRgba[at + 2] = bled[at + 2]!;
          opaqueRgba[at + 3] = 255;
          alpha[i] = bled[at + 3]!;
        }
        const encoded = encodeRgbaToJpeg(opaqueRgba, width, height, this.jpegQuality);
        const smask = writeAlphaMask(this.writer, alpha, width, height);
        const ref = writeJpeg(this.writer, encoded, smask);
        if (ref) return ref;
      }
    }
    return writeRgbaImage(this.writer, { width, height, pixels: rgba });
  }

  /** 去背景的蒙版写成软蒙版（只要它的透明度）；同一张蒙版只写一次。蒙版还没解码好时是 null */
  private alphaMask(matteId: string): PdfRef | null {
    const cached = this.alphaMasks.get(matteId);
    if (cached) return cached;
    const { ck } = this.c;
    const matte = this.c.images.get(matteId);
    if (!matte) return null;
    const width = matte.width();
    const height = matte.height();
    const pixels = matte.readPixels(0, 0, {
      width,
      height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    });
    if (!pixels) return null;
    const alpha = new Uint8Array(width * height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = (pixels as Uint8Array)[i * 4 + 3]!;
    const ref = writeAlphaMask(this.writer, alpha, width, height);
    this.alphaMasks.set(matteId, ref);
    return ref;
  }

  /** 画成图片放进去 */
  private drawRaster(content: ContentStream, node: SceneNode): void {
    const raster = this.c.rasterize?.(node);
    if (!raster) return;
    this.placePng(content, raster.png, raster.box);
  }

  /** 一张 PNG 放在本地坐标的 box 里 */
  private placePng(content: ContentStream, png: Uint8Array, box: Rect): void {
    const { ck } = this.c;
    const image = ck.MakeImageFromEncoded(png);
    if (!image) return;
    const ref = this.writeSkImage(image, this.imagesOpt?.compression === 'jpeg');
    image.delete();
    if (!ref) return;
    const name = `I${this.imageNames.size + 1}`;
    this.imageNames.set(`raster:${name}`, name);
    this.xobjects[name] = ref;
    content
      .save()
      .transform([box.w, 0, 0, -box.h, box.x, box.y + box.h])
      .xobject(name)
      .restore();
  }

  // ───────────── 文字 ─────────────

  /**
   * 先把要写的文字都排好版，认出每段字用的是哪个字体文件，再把这些字体文件的可嵌入版本取来。
   * 取字体文件是异步的，所以放在写页面之前一次做完。
   */
  private async prepareText(boards: readonly SceneNode[]): Promise<void> {
    if (this.outlineText) {
      const toOutline: TextNode[] = [];
      const visitOutline = (node: SceneNode, forceVisible = false): void => {
        if (!node.visible && !forceVisible) return;
        if (node.type === 'text') toOutline.push(node);
        const forceChildren = this.layers && node.type === 'artboard';
        for (const child of this.c.store.children(node.id)) visitOutline(child, forceChildren);
      };
      for (const board of boards) visitOutline(board);
      if (toOutline.length > 0) {
        const parts = await outlineTexts(this.c, toOutline, this.outlinedEmoji);
        for (const node of toOutline) {
          const outline = parts.get(node.id);
          if (outline) this.outlined.set(node.id, outline);
          else this.forceRasterText.add(node.id);
        }
      }
      return;
    }

    const needed = new Map<string, LoadedFace>();
    const visit = (node: SceneNode, forceVisible = false): void => {
      if (!node.visible && !forceVisible) return;
      // 按保真外观显示的文字用原文件的字形，不需要排版
      if (node.type === 'text' && !this.shaper.frozen(node)) {
        const shaped = this.shaper.shape(node);
        this.shaped.set(node.id, shaped);
        if (shaped !== 'raster') for (const run of shaped.runs) needed.set(run.face.key, run.face);
      }
      const forceChildren = this.layers && node.type === 'artboard';
      for (const child of this.c.store.children(node.id)) visit(child, forceChildren);
    };
    for (const board of boards) visit(board);

    const failed = new Set<string>();
    const restricted = new Set<string>();
    await Promise.all(
      [...needed.values()].map(async (face) => {
        try {
          const font = await exportFont(face);
          // 字体的许可不让嵌进文件：这些字画成轮廓
          if (font.embeddingRestricted) {
            restricted.add(face.key);
            return;
          }
          const name = `F${++this.counter}`;
          const ref = this.writer.alloc();
          this.embedded.set(face.key, { name, ref, font: new EmbeddedFont(font, face.key) });
          this.fontResources[name] = ref;
        } catch (error) {
          console.warn(`[shiba] 字体无法嵌入 PDF：${face.key}`, error);
          failed.add(face.key);
        }
      }),
    );
    const toOutline: TextNode[] = [];
    for (const [id, shaped] of this.shaped) {
      if (shaped === 'raster') continue;
      // 有字体文件取不到的文字只能画成图片
      if (shaped.runs.some((run) => failed.has(run.face.key))) {
        this.shaped.set(id, 'raster');
        continue;
      }
      // 用了不许嵌入的字体：整段字画成轮廓（渐变文字、带彩色表情的画成图片）
      if (shaped.runs.some((run) => restricted.has(run.face.key))) {
        const node = this.c.store.get(id);
        if (node?.type === 'text' && !node.fillGradient && shaped.emoji.length === 0) toOutline.push(node);
        else this.shaped.set(id, 'raster');
        continue;
      }
      // 字形编号按嵌入的字体文件对一遍，见 TextShaper.remapToEmbedded
      for (const run of shaped.runs) this.shaper.remapToEmbedded(run, this.embedded.get(run.face.key)!.font.font.bytes);
    }
    if (toOutline.length > 0) {
      const parts = await outlineTexts(this.c, toOutline);
      for (const node of toOutline) {
        const outline = parts.get(node.id);
        if (outline) this.outlined.set(node.id, outline);
        else this.shaped.set(node.id, 'raster');
      }
    }
  }

  private drawText(content: ContentStream, node: TextNode, paint: Paint): void {
    if (this.forceRasterText.has(node.id)) {
      this.drawRaster(content, node);
      return;
    }
    const outlined = this.outlined.get(node.id);
    if (outlined) {
      if (node.fillGradient) {
        const bounds = this.c.geometry.localBounds(node);
        for (const part of outlined) {
          const evenOdd = part.path.getFillType() === this.c.ck.FillType.EvenOdd;
          this.fillGradient(
            content,
            { data: toPathData(this.c.ck, part.path), evenOdd },
            node.fillGradient,
            bounds,
            paint,
          );
        }
      } else {
        for (const part of outlined) {
          const evenOdd = part.path.getFillType() === this.c.ck.FillType.EvenOdd;
          this.fillPath(content, { data: toPathData(this.c.ck, part.path), evenOdd }, part.color, paint);
        }
      }
      const emoji = this.outlinedEmoji.get(node.id);
      if (emoji && emoji.length > 0) this.drawEmoji(content, emoji, paint);
      return;
    }
    if (this.shaper.frozen(node)) {
      if (node.fill) this.drawFrozenText(content, node, node.fill.color, paint);
      return;
    }
    const shaped = this.shaped.get(node.id);
    if (!shaped) return;
    if (shaped === 'raster') {
      this.drawRaster(content, node);
      return;
    }
    const gradient = node.fillGradient;
    /** 写字：渐变文字时只写字形（裁剪模式，颜色不用设） */
    const writeRuns = (setColor: ((color: Color) => void) | null): void => {
      // 字距、颜色等状态在 q / Q 之间有效，restore 之后自动回到默认值
      const textState: TextState = { spacing: 0 };
      const gapsByLine = lineGaps(shaped.runs, (r, glyph) => {
        const embedded = this.embedded.get(shaped.runs[r]!.face.key);
        return embedded ? embedded.font.width(glyph) : 0;
      });
      // 彩色表情是图片，复制、搜索时没有字：按文字里的先后在它的位置写一个看不见的字（渲染模式 3），
      // 夹在前后的字中间，复制出来的顺序才对。渐变文字（裁剪模式）里不写
      const emoji = setColor ? [...shaped.emoji].sort((a, b) => a.at - b.at) : [];
      let nextEmoji = 0;
      const writeEmojiBefore = (offset: number): void => {
        while (nextEmoji < emoji.length && emoji[nextEmoji]!.at < offset) {
          this.emojiText(content, emoji[nextEmoji]!);
          nextEmoji++;
          textState.font = undefined;
          textState.spacing = 0;
        }
      };
      for (const run of shaped.runs) {
        writeEmojiBefore(run.start);
        const embedded = this.embedded.get(run.face.key);
        if (!embedded || !run.color) continue;
        setColor?.(run.color);
        const { font } = embedded;
        const { size, glyphs, positions, skew } = run;
        content.font(embedded.name, size);
        textState.font = embedded.name;
        const fonts: WriterFonts = {
          base: embedded.name,
          variant: (extra, codes) => this.fontVariant(embedded, extra, codes),
          lineGap: (y) => gapsByLine.get(Math.round(y * 100)) ?? 0,
        };
        // 模拟的粗体：填充之后再用同样的颜色描一圈边
        if (run.embolden > 0 && setColor) content.raw('2 Tr').strokeColor(run.color).lineWidth(run.embolden);
        // 字号写在 Tf 里，文字矩阵只负责位置、把 y 轴翻回来，以及模拟斜体的斜切；
        // 竖排时每个字还绕自己的原点转（见 ShapedRun.angles），转角相同的连着几个字共用一个文字矩阵
        let writer: GlyphWriter | null = null;
        let linear: [number, number, number, number] = [1, 0, skew, -1];
        let current = NaN;
        for (let i = 0; i < glyphs.length; i++) {
          const glyph = glyphs[i]!;
          const x = positions[i * 2]!;
          const y = positions[i * 2 + 1]!;
          const angle = run.angles?.[i] ?? 0;
          if (!writer || angle !== current) {
            writer?.flush();
            const cos = Math.cos(angle);
            const sin = Math.sin(angle);
            linear = [cos, sin, cos * skew + sin, sin * skew - cos];
            writer = new GlyphWriter(content, size, textState, linear, fonts);
            current = angle;
          }
          const m = linear;
          writer.glyph(font.use(glyph, run.text[i]!), x, y, font.width(glyph) / 1000, () => [...m, x, y]);
        }
        writer?.flush();
        if (run.embolden > 0 && setColor) content.raw('0 Tr');
      }
      writeEmojiBefore(Infinity);
    };
    if (gradient) {
      const lines = shaped.runs.flatMap((run) => (run.color ? run.lines : []));
      this.gradientText(content, node, gradient, paint, () => writeRuns(null), lines);
      this.drawEmoji(content, shaped.emoji, paint);
      return;
    }
    content.save();
    content.beginText();
    const setColor = this.colorSetter(content, paint);
    writeRuns(setColor);
    content.endText();
    // 下划线和删除线画在字的上面，和排版引擎一样
    for (const run of shaped.runs) {
      if (!run.color || run.lines.length === 0) continue;
      setColor(run.color);
      for (const line of run.lines) content.path(decorationData(line)).fill();
    }
    content.restore();
    this.drawEmoji(content, shaped.emoji, paint);
  }

  /** 彩色表情：PNG 做成图片资源（同一个表情只放一份），放在那个字的位置、转角上，和画布上一样 */
  private drawEmoji(content: ContentStream, emoji: readonly ShapedEmoji[], paint: Paint): void {
    for (const item of emoji) {
      const key = `emoji:${item.cluster}`;
      let name = this.imageNames.get(key);
      if (!name) {
        const { ck } = this.c;
        const image = ck.MakeImageFromEncoded(item.png);
        if (!image) continue;
        const width = image.width();
        const height = image.height();
        const pixels = image.readPixels(0, 0, {
          width,
          height,
          colorType: ck.ColorType.RGBA_8888,
          alphaType: ck.AlphaType.Unpremul,
          colorSpace: ck.ColorSpace.SRGB,
        });
        image.delete();
        if (!pixels) continue;
        name = `I${this.imageNames.size + 1}`;
        this.imageNames.set(key, name);
        this.xobjects[name] = writeRgbaImage(this.writer, { width, height, pixels: pixels as Uint8Array });
      }
      const cos = Math.cos(item.angle);
      const sin = Math.sin(item.angle);
      const { x, y, side } = item.square;
      content.save();
      const state = this.state(paint.opacity, 1, paint.blend);
      if (state) content.graphicsState(state);
      // 转到那个字的原点和角度上，再把图片（单位正方形，第一行在上面）铺到正方形里
      content
        .transform([cos, sin, -sin, cos, item.x, item.y])
        .transform([side, 0, 0, -side, x, y + side])
        .xobject(name);
      content.restore();
    }
  }

  /**
   * 彩色表情的看不见的字（在 BT / ET 之间）：一个只有宽度、没有轮廓的 Type3 字形，ToUnicode 是这个表情，
   * 字号是表情的边长，放在那个字的原点和角度上，渲染模式 3（不画）。写完 Tc 回到 0
   */
  private emojiText(content: ContentStream, item: ShapedEmoji): void {
    let key = this.emojiKeys.get(item.cluster);
    if (key === undefined) this.emojiKeys.set(item.cluster, (key = this.emojiKeys.size));
    const target = this.outlineFont('emoji', key);
    const code = target.font.use(key, { outline: [], advance: 1, text: item.cluster });
    const cos = Math.cos(item.angle);
    const sin = Math.sin(item.angle);
    content.raw('3 Tr 0 Tc');
    content.font(target.name, item.square.side);
    content.textMatrix([cos, sin, sin, -cos, item.x, item.y]);
    content.showText([code]);
    content.raw('0 Tr');
  }

  /** 设置填充色和它的透明度；和上一次一样时不重复写 */
  private colorSetter(content: ContentStream, paint: Paint): (color: Color) => void {
    let current: Color | null = null;
    /** 前面设过不是默认值的透明度：换回不透明时要明确写一次 */
    let changed = false;
    return (color) => {
      if (current && current.r === color.r && current.g === color.g && current.b === color.b && current.a === color.a) {
        return;
      }
      current = color;
      let state = this.state(color.a * paint.opacity, 1, paint.blend);
      if (state) changed = true;
      else if (changed) state = this.state(1, 1, 'normal', true);
      if (state) content.graphicsState(state);
      content.fillColor(color);
    };
  }

  /** 按原文件的字形写字：字形做成 Type3 字体，每个字放在原来的位置 */
  private drawFrozenText(content: ContentStream, node: TextNode, color: Color, paint: Paint): void {
    if (node.fillGradient) {
      this.gradientText(
        content,
        node,
        node.fillGradient,
        paint,
        () => this.writeFrozenRuns(content, node, null, color),
        [],
      );
      return;
    }
    content.save();
    content.beginText();
    this.writeFrozenRuns(content, node, this.colorSetter(content, paint), color);
    content.endText().restore();
  }

  /** 按原文件字形写的那些字（在 BT / ET 之间）；setColor 为 null 时不设颜色（渐变文字的裁剪模式） */
  private writeFrozenRuns(
    content: ContentStream,
    node: TextNode,
    setColor: ((color: Color) => void) | null,
    color: Color,
  ): void {
    const textState: TextState = { spacing: 0 };
    for (const run of node.appearance!.runs) {
      setColor?.(run.color ?? color);
      const library = this.c.appearances.library(run.library)!;
      const [a, b, c, d] = run.matrix;
      let current: { name: string; font: OutlineFont } | null = null;
      // Type3 字体的字号写 1，大小和方向全在文字矩阵里
      let writer: GlyphWriter | null = null;
      for (let i = 0; i < run.glyphs.length; i += 3) {
        const index = run.glyphs[i]!;
        const outline = library.glyphs[index];
        if (!outline) continue;
        const x = run.glyphs[i + 1]!;
        const y = run.glyphs[i + 2]!;
        const target = this.outlineFont(run.library, index);
        if (target !== current) {
          writer?.flush();
          current = target;
          content.font(target.name, 1);
          writer = new GlyphWriter(content, 1, textState, [a, b, c, d]);
        }
        const glyph = { outline, advance: library.advances?.[index] ?? null, text: library.text?.[index] ?? '' };
        const code = current.font.use(index, glyph);
        writer!.glyph(code, x, y, current.font.advance(parseInt(code, 16)), () => [a, b, c, d, x, y]);
      }
      writer?.flush();
    }
  }

  /** 嵌入字体加宽 extra 的变体的资源名（第一次用到时起名、登记进资源） */
  private fontVariant(embedded: { name: string; font: EmbeddedFont }, extra: number, codes: readonly string[]): string {
    const ref = embedded.font.variant(extra, codes, () => this.writer.alloc());
    let name = this.variantNames.get(ref);
    if (!name) {
      name = `${embedded.name}v${this.variantNames.size + 1}`;
      this.variantNames.set(ref, name);
      this.fontResources[name] = ref;
    }
    return name;
  }

  /** 放得下这个字形的 Type3 字体：已经有它的、或者还没满的；都没有就新建一个 */
  private outlineFont(library: string, index: number): { name: string; font: OutlineFont } {
    let fonts = this.outlineFonts.get(library);
    if (!fonts) this.outlineFonts.set(library, (fonts = []));
    const existing = fonts.find((f) => f.font.has(index));
    if (existing) return existing;
    const last = fonts[fonts.length - 1];
    if (last && !last.font.full) return last;
    const name = `T${++this.counter}`;
    const ref = this.writer.alloc();
    const entry = { name, ref, font: new OutlineFont() };
    fonts.push(entry);
    this.fontResources[name] = ref;
    return entry;
  }
}

/** 一个文字对象（BT 到 ET）里当前的字距设置（Tc）和字体，几个 GlyphWriter 共用 */
interface TextState {
  /** 当前的字距，用 TJ 调整量的单位（千分之一字号，正数往回退）表示 */
  spacing: number;
  /** 当前 Tf 设的字体资源名（加宽的变体和原来的字体之间换时用） */
  font?: string;
}

/** 嵌入的字体和它的加宽变体（见 EmbeddedFont.variant）：GlyphWriter 用它把统一多出来的距离写进字体的宽度里 */
interface WriterFonts {
  base: string;
  /** 每个字加宽 extra（千分之一字号）的变体的资源名；codes 是这一段用到的字 */
  variant(extra: number, codes: readonly string[]): string;
  /**
   * 基线在 y（本地坐标）的那一行字统一多出来的距离（TJ 的单位）：一行字常常分成好几段写（中文字体分片、换颜色），
   * 只有一个字的段自己算不出来，按整行的算，段的最后一个字也加宽，和下一段接上
   */
  lineGap(y: number): number;
}

/** 一段文字里每一行统一多出来的字距（TJ 的单位），按基线的 y（乘 100 取整）分 */
function lineGaps(
  runs: readonly {
    glyphs: ArrayLike<number>;
    positions: ArrayLike<number>;
    size: number;
    angles?: ArrayLike<number>;
  }[],
  advance: (run: number, glyph: number) => number,
): Map<number, number> {
  const lines = new Map<number, { x: number; end: number; size: number }[]>();
  runs.forEach((run, r) => {
    for (let i = 0; i < run.glyphs.length; i++) {
      // 竖排转过角度的字不算
      if (run.angles?.[i]) continue;
      const x = run.positions[i * 2]!;
      const key = Math.round(run.positions[i * 2 + 1]! * 100);
      let list = lines.get(key);
      if (!list) lines.set(key, (list = []));
      list.push({ x, end: x + (advance(r, run.glyphs[i]!) / 1000) * run.size, size: run.size });
    }
  });
  const out = new Map<number, number>();
  for (const [key, list] of lines) {
    list.sort((a, b) => a.x - b.x);
    const gaps: number[] = [];
    for (let i = 1; i < list.length; i++) gaps.push((-(list[i]!.x - list[i - 1]!.end) / list[i - 1]!.size) * 1000);
    out.set(key, commonGap(gaps));
  }
  return out;
}

/**
 * 把一串定好位置的字写成尽量少的文字指令：同一条基线上的字放进一个 TJ，
 * 字与字之间和默认宽度不一样的距离写成调整量；换行或者方向不对时重设文字矩阵。
 *
 * 大多数字之间都多出来的那一份距离（字距、中文两端对齐时每个字之间拉开的距离）不写成一个个调整量：
 * 阅读器复制文字时会把较大的间隔当成词与词的间隔，在每个字之间都补上空格，复制出来的中文就成了"导 出 文 字"，
 * 也搜不到。字距指令 Tc 也不行（pdf.js 照样把超过约 0.1 个字的字距当成空格）。有嵌入的字体时换成这个字体
 * 每个字都加宽这么多的变体（字体文件共用，只是宽度表不一样），阅读器看来字是紧挨着的；
 * 按原文件字形写的 Type3 字体没有变体，照旧用 Tc
 */
class GlyphWriter {
  private codes: string[] = [];
  /** 第 i 个字前面的调整量（TJ 的单位）；第一个字没有 */
  private gaps: number[] = [];
  /** 当前文字矩阵的线性部分的逆，用来把本地坐标的位移换算到文字空间 */
  private readonly inverse: [number, number, number, number];
  private origin: [number, number] | null = null;
  /** 下一个字按默认宽度会落在文字空间的哪里 */
  private pen = 0;

  constructor(
    private readonly content: ContentStream,
    /** Tf 里写的字号 */
    private readonly size: number,
    private readonly state: TextState,
    linear: readonly [number, number, number, number] = [1, 0, 0, -1],
    private readonly fonts: WriterFonts | null = null,
  ) {
    const [a, b, c, d] = linear;
    const det = a * d - b * c || 1;
    this.inverse = [d / det, -b / det, -c / det, a / det];
  }

  /**
   * @param code 字形代码（十六进制）
   * @param x 字的原点，本地坐标
   * @param advance 字的默认宽度，以字号为 1 个单位
   * @param matrix 需要重设文字矩阵时用的矩阵
   */
  glyph(code: string, x: number, y: number, advance: number, matrix: () => Matrix): void {
    let restart = this.origin === null;
    let shift = 0;
    if (this.origin) {
      const dx = x - this.origin[0];
      const dy = y - this.origin[1];
      // 位移换算到文字空间，再除以字号就是以字号为单位
      const u = (this.inverse[0] * dx + this.inverse[2] * dy) / this.size;
      const v = (this.inverse[1] * dx + this.inverse[3] * dy) / this.size;
      if (Math.abs(v) > 1e-3) restart = true;
      else shift = u - this.pen;
      if (Math.abs(shift) > 50) restart = true;
    }
    if (restart) {
      this.flush();
      this.content.textMatrix(matrix());
      this.origin = [x, y];
      this.pen = 0;
      shift = 0;
    }
    // TJ 里的数是千分之一字号，正数往回退
    if (this.codes.length > 0) this.gaps.push(Math.round(-shift * 1000 * 100) / 100);
    this.codes.push(code);
    this.pen += shift + advance;
  }

  flush(): void {
    if (this.codes.length === 0) return;
    // 只有一个字的一段算不出自己的字距，按整行的
    const spacing =
      this.fonts && this.gaps.length === 0 && this.origin ? this.fonts.lineGap(this.origin[1]) : commonGap(this.gaps);
    if (this.fonts) {
      const name = spacing !== 0 ? this.fonts.variant(-spacing, this.codes) : this.fonts.base;
      if (this.state.font !== name) {
        this.content.font(name, this.size);
        this.state.font = name;
      }
      if (this.state.spacing !== 0) {
        this.content.raw('0 Tc');
        this.state.spacing = 0;
      }
    } else if (spacing !== this.state.spacing) {
      this.content.raw(`${formatNumber((-spacing / 1000) * this.size)} Tc`);
      this.state.spacing = spacing;
    }
    const items: (string | number)[] = [this.codes[0]!];
    for (let i = 1; i < this.codes.length; i++) {
      const rest = Math.round((this.gaps[i - 1]! - spacing) * 100) / 100;
      if (Math.abs(rest) >= 0.05) items.push(rest);
      const last = items[items.length - 1];
      if (typeof last === 'string') items[items.length - 1] = last + this.codes[i]!;
      else items.push(this.codes[i]!);
    }
    this.content.showText(items);
    this.codes = [];
    this.gaps = [];
  }
}

/**
 * 结构树里的元素按阅读顺序排：一页一页地排（导出的顺序），一页里从上往下、同一行里从左往右。
 * 两个元素上下有一半以上重叠（较矮的那个）算同一行，比如并排的两张图、标题旁边的图标。
 * 没有位置的排在这一页最后，顺序不变
 */
export function readingOrder<T extends TaggedElem>(kids: readonly T[]): T[] {
  const pages = new Map<number, T[]>();
  for (const kid of kids) {
    let list = pages.get(kid.page);
    if (!list) pages.set(kid.page, (list = []));
    list.push(kid);
  }
  const out: T[] = [];
  for (const page of [...pages.keys()].sort((a, b) => a - b)) {
    const list = pages.get(page)!;
    const placed = list.filter((k) => k.box).sort((a, b) => a.box!.y - b.box!.y);
    const rows: T[][] = [];
    for (const kid of placed) {
      const box = kid.box!;
      const row = rows.find((r) =>
        r.some((other) => {
          const o = other.box!;
          const overlap = Math.min(box.y + box.h, o.y + o.h) - Math.max(box.y, o.y);
          return overlap > 0.5 * Math.min(box.h, o.h);
        }),
      );
      if (row) row.push(kid);
      else rows.push([kid]);
    }
    for (const row of rows) out.push(...row.sort((a, b) => a.box!.x - b.box!.x));
    out.push(...list.filter((k) => !k.box));
  }
  return out;
}

/**
 * 一串调整量里占多数的那个值，当作统一的字距；没有占到一半的、或者大到不像字距的（超过半个字）返回 0
 */
function commonGap(gaps: readonly number[]): number {
  if (gaps.length === 0) return 0;
  const counts = new Map<number, number>();
  let best = 0;
  let bestCount = 0;
  for (const gap of gaps) {
    // 排版结果有浮点误差，按十分之一个单位归并
    const key = Math.round(gap * 10) / 10;
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    if (count > bestCount) {
      best = key;
      bestCount = count;
    }
  }
  if (bestCount * 2 < gaps.length || Math.abs(best) > 500 || Math.abs(best) < 0.05) return 0;
  return best;
}

/**
 * 色标 → PDF 的函数：相邻两个色标之间是一段直线过渡（指数为 1 的插值函数），几段拼起来（拼接函数）。
 * 第一个色标之前、最后一个之后延续首尾的颜色；两个色标在同一位置（硬过渡）就是两段的分界
 */
function stopFunction(stops: readonly GradientStop[], channels: (color: Color) => number[]): PdfDict {
  const segment = (a: Color, b: Color): PdfDict => ({
    FunctionType: 2,
    Domain: [0, 1],
    C0: channels(a),
    C1: channels(b),
    N: 1,
  });
  const pieces: { from: number; to: number; fn: PdfDict }[] = [];
  const first = stops[0]!;
  const last = stops[stops.length - 1]!;
  if (first.offset > 0) pieces.push({ from: 0, to: first.offset, fn: segment(first.color, first.color) });
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1]!;
    const b = stops[i]!;
    if (b.offset > a.offset) pieces.push({ from: a.offset, to: b.offset, fn: segment(a.color, b.color) });
  }
  if (last.offset < 1) pieces.push({ from: last.offset, to: 1, fn: segment(last.color, last.color) });
  if (pieces.length === 0) return segment(last.color, last.color);
  if (pieces.length === 1) return pieces[0]!.fn;
  return {
    FunctionType: 3,
    Domain: [0, 1],
    Functions: pieces.map((p) => p.fn),
    Bounds: pieces.slice(1).map((p) => p.from),
    Encode: pieces.flatMap(() => [0, 1]),
  };
}

/** 描边的线宽、斜接限制、端点、拐角、虚线。斜接限制总是写（我们的默认是 4，PDF 的默认是 10）；平头、尖角、实线不写 */
function strokeStyle(content: ContentStream, stroke: Stroke): void {
  content.lineWidth(stroke.width).miterLimit(miterLimitOf(stroke));
  if (stroke.cap === 'round' || stroke.cap === 'square') content.lineCap(stroke.cap === 'round' ? 1 : 2);
  if (stroke.join === 'round' || stroke.join === 'bevel') content.lineJoin(stroke.join === 'round' ? 1 : 2);
  const dash = dashPattern(stroke);
  if (dash) content.dash(dash, stroke.dashOffset ?? 0);
}

function paintCount(node: SceneNode): number {
  if (!hasShapeStyle(node)) return 0;
  return (node.fill ? 1 : 0) + (node.stroke && node.stroke.width > 0 ? 1 : 0);
}

/** 一个矩形（四周各放大 pad）写成路径数据：0 移动、1 直线、4 闭合 */
function boxData(r: Rect, pad: number): number[] {
  const x0 = r.x - pad;
  const y0 = r.y - pad;
  const x1 = r.x + r.w + pad;
  const y1 = r.y + r.h + pad;
  return [0, x0, y0, 1, x1, y0, 1, x1, y1, 1, x0, y1, 4];
}

interface PageLayout {
  trimW: number;
  trimH: number;
  bleed: number;
  offset: number;
  mediaW: number;
  mediaH: number;
  unit: number;
  scale: number;
  tx: number;
  ty: number;
  clipToBleed: boolean;
  boardBleed: number;
}

/** 裁切标记占用的外扩空间（pt）：足够在出血线外留出空隙并画 12 pt 裁切线 */
const CROP_MARK_PAD = 20;
const CROP_MARK_LENGTH = 12;

function computePageLayout(
  srcW: number,
  srcH: number,
  pageSize: PdfPageSize | undefined,
  bleed: number,
  cropMarks: boolean,
  isArtboard: boolean,
): PageLayout {
  const safeBleed = Math.max(0, Number.isFinite(bleed) ? bleed : 0);
  const offset = safeBleed + (cropMarks ? CROP_MARK_PAD : 0);
  let trimW = srcW;
  let trimH = srcH;
  let scale = 1;
  let tx = 0;
  let ty = 0;
  let clipToBleed = safeBleed > 0 || cropMarks;
  let boardBleed = isArtboard ? safeBleed : 0;

  if (pageSize && pageSize.width > 0 && pageSize.height > 0) {
    trimW = Math.max(1, pageSize.width);
    trimH = Math.max(1, pageSize.height);
    if (pageSize.autoOrientation && srcW > srcH !== trimW > trimH) {
      [trimW, trimH] = [trimH, trimW];
    }
    const maxMargin = Math.max(0, Math.min(trimW, trimH) / 2 - 0.5);
    const margin = Math.max(0, Math.min(pageSize.margin ?? 0, maxMargin));
    const availW = Math.max(1, trimW - margin * 2);
    const availH = Math.max(1, trimH - margin * 2);
    const fit = pageSize.fit ?? 'contain';
    scale =
      fit === 'center'
        ? 1
        : fit === 'cover'
          ? Math.max(availW / srcW, availH / srcH)
          : Math.min(availW / srcW, availH / srcH);
    tx = (trimW - srcW * scale) / 2;
    ty = (trimH - srcH * scale) / 2;
    clipToBleed = true;
    const fillsTrim =
      margin === 0 &&
      (fit === 'cover' || (Math.abs(srcW * scale - trimW) < 0.5 && Math.abs(srcH * scale - trimH) < 0.5));
    boardBleed = isArtboard && safeBleed > 0 && fillsTrim ? safeBleed / scale : 0;
  }

  const mediaW = trimW + offset * 2;
  const mediaH = trimH + offset * 2;
  const unit = Math.max(1, Math.max(mediaW, mediaH) / MAX_PAGE_SIDE);
  return { trimW, trimH, bleed: safeBleed, offset, mediaW, mediaH, unit, scale, tx, ty, clipToBleed, boardBleed };
}

/** 在成品线四角外侧绘制印刷裁切标记（y 向下的 Media 坐标系） */
function drawCropMarks(content: ContentStream, layout: PageLayout, tagged: boolean): void {
  const { offset, trimW, trimH, bleed } = layout;
  const left = offset;
  const top = offset;
  const right = offset + trimW;
  const bottom = offset + trimH;
  const gap = Math.max(bleed + 3, 6);
  const len = CROP_MARK_LENGTH;
  const lines = [
    // 左上
    [left - gap - len, top, left - gap, top],
    [left, top - gap - len, left, top - gap],
    // 右上
    [right + gap, top, right + gap + len, top],
    [right, top - gap - len, right, top - gap],
    // 左下
    [left - gap - len, bottom, left - gap, bottom],
    [left, bottom + gap, left, bottom + gap + len],
    // 右下
    [right + gap, bottom, right + gap + len, bottom],
    [right, bottom + gap, right, bottom + gap + len],
  ];
  content.save();
  if (tagged) content.raw('/Artifact BMC');
  content.strokeColor({ r: 0, g: 0, b: 0, a: 1 }).lineWidth(0.25);
  const data: number[] = [];
  for (const [x1, y1, x2, y2] of lines) data.push(0, x1!, y1!, 1, x2!, y2!);
  content.path(data).stroke();
  if (tagged) content.raw('EMC');
  content.restore();
}

/**
 * 把不透明 RGBA 像素编成 Baseline JPEG：
 * 浏览器里走原生 Canvas 2D（硬件/libjpeg 编码，速度快、压缩率高），
 * Node 单元测试或无 DOM 环境走 @shiba/io 的纯 TypeScript Baseline JPEG 编码器。
 */
function encodeRgbaToJpeg(rgba: Uint8Array, width: number, height: number, quality: number): Uint8Array {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const imageData = ctx.createImageData(width, height);
        imageData.data.set(rgba);
        ctx.putImageData(imageData, 0, 0);
        const url = canvas.toDataURL('image/jpeg', quality / 100);
        if (url.startsWith('data:image/jpeg;base64,')) {
          const binary = atob(url.slice(23));
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          return bytes;
        }
      }
    } catch {
      // 回退到纯 TS 编码器
    }
  }
  return encodeJpeg(rgba, width, height, quality);
}
