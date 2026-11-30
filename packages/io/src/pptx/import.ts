import { unzipSync } from 'fflate';
import {
  AssetStore,
  IDENTITY,
  MAX_LIST_LEVEL,
  PATH_CLOSE,
  PATH_CUBIC,
  PATH_LINE,
  PATH_MOVE,
  PATH_QUAD,
  applyToPoint,
  createNode,
  encodedImageSize,
  invert,
  keyBetween,
  multiply,
  rgba,
  solid,
  spansFromStyles,
  toSubpaths,
  translation,
  validateDocument,
  type ArtboardNode,
  type Asset,
  type CharacterStyle,
  type Color,
  type DocumentData,
  type Effect,
  type Fill,
  type GradientFill,
  type Matrix,
  type NodeId,
  type ParagraphOverride,
  type SceneNode,
  type SlideTransition,
  type Stroke,
  type TextNode,
  type TextStyle,
} from '@shiba/core';
import { familyCategory, isCjkFamily, type FontChoices, type FontLookup, type FontPair } from '../pdf/fonts';
import type { PdfTextFont } from '../pdf/ir';
import { readTiming, toSlideAnimation } from './animation';
import { layoutChart, localPath, textWidth, type ChartMark } from './chart';
import { isEmf, readEmf, type EmfDrawing } from './emf';
import { PptxImportError } from './errors';
import { allText, child, children, intAttr, parseXml, path, type XmlElement } from '../xml';

/**
 * 打开 PPTX（#69）：每一页幻灯片一个画板，形状、图片、文本框、表格、编组变成可以编辑的对象。
 *
 * PPTX 是一个 ZIP，里面是 XML（Office Open XML）：presentation.xml 列出幻灯片和尺寸；每页幻灯片引用一个版式（layout），
 * 版式引用一个母版（master），母版引用主题（theme：配色、字体）。幻灯片上的占位框（标题、正文）常常不写位置、字号，
 * 要到版式、母版里同类型的占位框去找，文字的样式还要再往上找母版的 txStyles。母版、版式上不是占位框的东西
 * （装饰、徽标）每页都画（除非这一页说不画）。
 *
 * 单位：EMU，914400 一英寸、12700 一磅；文档单位是像素（96 dpi），一像素 9525 EMU，一磅 4/3 像素。
 * 做不到的（图表、SmartArt、视频、少见的预设形状、EMF 这类图片）跳过或者近似，数目记在报告里。
 * 文件是不可信的输入：解压的总大小、页数有上限，XML 坏了的部件跳过，最后整份文档过一遍校验
 */

export interface PptxImportIssues {
  /** 图表 */
  charts: number;
  /** SmartArt */
  diagrams: number;
  /** 视频、音频（只留了封面图） */
  media: number;
  /** 没有对应形状的预设形状（画成了矩形） */
  shapes: number;
  /** 读不了的图片格式（EMF、WMF、TIFF……） */
  images: number;
  /** 动画：没有导入的（触发器、认不出的）和换成了相近效果的 */
  animations: number;
  /** 认不了的效果（发光、柔化边缘、倒影这些；投影、内阴影能认） */
  effects: number;
}

export interface PptxImportReport {
  slides: number;
  objects: number;
  issues: PptxImportIssues;
}

export interface PptxImportResult {
  document: DocumentData;
  assets: Asset[];
  report: PptxImportReport;
}

export interface PptxImportOptions {
  /** 文字换用的字体，按无衬线、衬线、等宽分类（同打开 PDF）。省略的类别用无衬线那组 */
  fonts?: Partial<FontChoices>;
  /** 宿主看看手里有没有原文件用的字体（本机装的、文档里带的），有就直接用，见 FontLookup */
  findFont?: FontLookup;
  /**
   * 原文件的字体我们没有时保留原来的名字（宿主显示时换成替代字体，以后装上了这个字体自动换回来）；
   * 省略时按类别换成 fonts 里的替代字体
   */
  keepMissingFonts?: boolean;
  /** 画板之间的间距 */
  gap?: number;
}

const EMU_PER_PX = 9525;
const PX_PER_PT = 4 / 3;
const MAX_UNPACKED = 1024 * 1024 * 1024;
const MAX_XML = 64 * 1024 * 1024;
const MAX_SLIDES = 2000;
const DEFAULT_PAIR: FontPair = { latin: 'Inter', cjk: 'Noto Sans SC' };

const px = (emu: number): number => emu / EMU_PER_PX;
const round = (n: number): number => Math.round(n * 100) / 100;

interface Rel {
  type: string;
  target: string;
}

interface Part {
  path: string;
  xml: XmlElement;
  rels: Map<string, Rel>;
}

interface Theme {
  colors: Record<string, Color>;
  fonts: { major: { latin: string; ea: string }; minor: { latin: string; ea: string } };
  /** 效果样式（fmtScheme 的 effectStyleLst），形状的 effectRef idx 从 1 数 */
  effects: XmlElement[];
}

/**
 * 编组的填充（#197，形状写 grpFill 时用）：填充本身，渐变时两端在当前这一层坐标里的位置（像素）。
 * PowerPoint 的编组渐变铺满整个编组，里面每个形状露出它那一块，所以两端按编组算、到形状上再换成形状自己的比例
 */
interface GroupPaint {
  fill: Fill | null;
  start?: { x: number; y: number };
  end?: { x: number; y: number };
}

/** 一层：母版或版式（占位框、非占位框的形状） */
interface Level {
  part: Part;
  placeholders: XmlElement[];
}

interface Scope {
  theme: Theme;
  /** bg1 → lt1 这样的配色映射（母版的 clrMap，版式可以覆盖） */
  clrMap: Record<string, string>;
  master: Level | null;
  layout: Level | null;
  /** 母版的 txStyles */
  txStyles: XmlElement | null;
  /** presentation.xml 的 defaultTextStyle */
  defaultText: XmlElement | null;
  /** 正在读的部件（找图片的关系用） */
  part: Part;
}

export async function importPptx(bytes: Uint8Array, options: PptxImportOptions = {}): Promise<PptxImportResult> {
  // 有密码的 Office 文件是 OLE 复合文档（不是 ZIP）：D0 CF 11 E0
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    throw new PptxImportError('encrypted');
  }
  let files: Record<string, Uint8Array>;
  let total = 0;
  let oversized = false;
  try {
    files = unzipSync(bytes, {
      filter(entry) {
        total += entry.originalSize;
        if (total > MAX_UNPACKED) oversized = true;
        return !oversized;
      },
    });
  } catch {
    throw new PptxImportError('invalid');
  }
  if (oversized) throw new PptxImportError('tooLarge');
  return new PptxReader(files, options).read();
}

class PptxReader {
  private readonly parts = new Map<string, Part | null>();
  private readonly assets = new AssetStore();
  private readonly images = new Map<string, Promise<{ id: string; width: number; height: number } | null>>();
  private readonly nodes: Record<NodeId, SceneNode> = {};
  private readonly fonts: FontChoices;
  private readonly issues: PptxImportIssues = {
    charts: 0,
    diagrams: 0,
    media: 0,
    shapes: 0,
    images: 0,
    animations: 0,
    effects: 0,
  };
  /**
   * 正在读的这一页的背景（"用背景填充"的形状用，#197）：颜色、渐变，或者垫在最下面的那张图片；还有这一页的大小
   */
  private backdrop: { fill: ArtboardNode['fill']; image: { id: string } | null; size: [number, number] } | null = null;
  private objects = 0;
  /** 画板，按页的先后 */
  private readonly boards: NodeId[] = [];
  private readonly seq: Record<string, number> = {};
  private defaultText: XmlElement | null = null;

  constructor(
    private readonly files: Record<string, Uint8Array>,
    private readonly options: PptxImportOptions,
  ) {
    const sans = options.fonts?.sans ?? DEFAULT_PAIR;
    this.fonts = { sans, serif: options.fonts?.serif ?? sans, mono: options.fonts?.mono ?? sans };
  }

  async read(): Promise<PptxImportResult> {
    const presentation = this.part('ppt/presentation.xml');
    if (!presentation) throw new PptxImportError('invalid');
    this.defaultText = child(presentation.xml, 'p:defaultTextStyle');
    const size = child(presentation.xml, 'p:sldSz');
    const width = Math.max(1, round(px(intAttr(size, 'cx', 12192000))));
    const height = Math.max(1, round(px(intAttr(size, 'cy', 6858000))));
    const slidePaths = children(child(presentation.xml, 'p:sldIdLst'), 'p:sldId')
      .map((id) => presentation.rels.get(id.attrs['r:id'] ?? '')?.target)
      .filter((p): p is string => !!p)
      .slice(0, MAX_SLIDES);
    if (slidePaths.length === 0) throw new PptxImportError('empty');

    const root = createNode('page', { parent: null, index: 'a0', seq: 1 });
    this.nodes[root.id] = root;
    const gap = this.options.gap ?? 80;
    let index: string | null = null;
    let order: string | null = null;
    let slides = 0;
    for (const slidePath of slidePaths) {
      const slide = this.part(slidePath);
      if (!slide) continue;
      index = keyBetween(index, null);
      order = keyBetween(order, null);
      await this.addSlide(slide, root.id, index, order, slides * (width + gap), width, height);
      slides++;
    }
    if (slides === 0) throw new PptxImportError('empty');
    this.pairMorphs();

    const document: DocumentData = { version: 1, rootId: root.id, nodes: this.nodes } as DocumentData;
    let valid: DocumentData;
    try {
      valid = validateDocument(JSON.parse(JSON.stringify(document)));
    } catch (error) {
      throw new PptxImportError('invalid', String(error));
    }
    return {
      document: valid,
      assets: this.assets.all(),
      report: { slides, objects: this.objects, issues: this.issues },
    };
  }

  // ───────────── 包里的部件 ─────────────

  /** 读一个 XML 部件和它的关系；没有、读不懂时返回 null */
  private part(partPath: string): Part | null {
    if (this.parts.has(partPath)) return this.parts.get(partPath)!;
    let result: Part | null = null;
    const data = this.files[partPath];
    if (data && data.length <= MAX_XML) {
      try {
        const xml = parseXml(new TextDecoder().decode(data));
        result = { path: partPath, xml, rels: this.rels(partPath) };
      } catch {
        result = null;
      }
    }
    this.parts.set(partPath, result);
    return result;
  }

  /** 部件的关系（_rels/xxx.rels）：rId → 类型、目标（换成包里的完整路径） */
  private rels(partPath: string): Map<string, Rel> {
    const out = new Map<string, Rel>();
    const slash = partPath.lastIndexOf('/');
    const dir = partPath.slice(0, slash + 1);
    const data = this.files[`${dir}_rels/${partPath.slice(slash + 1)}.rels`];
    if (!data || data.length > MAX_XML) return out;
    let xml: XmlElement;
    try {
      xml = parseXml(new TextDecoder().decode(data));
    } catch {
      return out;
    }
    for (const rel of children(xml, 'Relationship')) {
      const id = rel.attrs.Id;
      const target = rel.attrs.Target;
      if (!id || !target || rel.attrs.TargetMode === 'External') continue;
      out.set(id, { type: rel.attrs.Type ?? '', target: resolvePath(dir, target) });
    }
    return out;
  }

  /** 关系里某一类的第一个目标 */
  private relOfType(part: Part, suffix: string): string | null {
    for (const rel of part.rels.values()) if (rel.type.endsWith(`/${suffix}`)) return rel.target;
    return null;
  }

  private theme(master: Part | null): Theme {
    const themePath = master ? this.relOfType(master, 'theme') : null;
    const xml = themePath ? this.part(themePath)?.xml : null;
    const scheme = path(xml, 'a:themeElements', 'a:clrScheme');
    const colors: Record<string, Color> = {};
    for (const entry of scheme?.children ?? []) {
      const key = entry.name.replace(/^a:/, '');
      const color = this.baseColor(entry.children[0]);
      if (color) colors[key] = color;
    }
    const fontScheme = path(xml, 'a:themeElements', 'a:fontScheme');
    const face = (which: string, script: string): string => path(fontScheme, which, script)?.attrs.typeface ?? '';
    return {
      colors,
      fonts: {
        major: { latin: face('a:majorFont', 'a:latin'), ea: face('a:majorFont', 'a:ea') },
        minor: { latin: face('a:minorFont', 'a:latin'), ea: face('a:minorFont', 'a:ea') },
      },
      effects: children(path(xml, 'a:themeElements', 'a:fmtScheme', 'a:effectStyleLst'), 'a:effectStyle'),
    };
  }

  // ───────────── 幻灯片 ─────────────

  private async addSlide(
    slide: Part,
    rootId: NodeId,
    index: string,
    order: string,
    x: number,
    width: number,
    height: number,
  ): Promise<void> {
    const layoutPart = this.relOfType(slide, 'slideLayout');
    const layout = layoutPart ? this.part(layoutPart) : null;
    const masterPart = layout ? this.relOfType(layout, 'slideMaster') : null;
    const master = masterPart ? this.part(masterPart) : null;
    const clrMap: Record<string, string> = { ...(child(master?.xml, 'p:clrMap')?.attrs ?? {}) };
    const override = path(layout?.xml, 'p:clrMapOvr', 'a:overrideClrMapping');
    if (override) Object.assign(clrMap, override.attrs);
    const level = (part: Part | null): Level | null =>
      part ? { part, placeholders: placeholderShapes(path(part.xml, 'p:cSld', 'p:spTree')) } : null;
    const scope: Scope = {
      theme: this.theme(master),
      clrMap,
      master: level(master),
      layout: level(layout),
      txStyles: child(master?.xml, 'p:txStyles'),
      defaultText: this.defaultText,
      part: slide,
    };

    const notes = this.notesOf(slide);
    const background = await this.background(slide, layout, master, scope);
    this.backdrop = { fill: background.fill, image: background.image, size: [width, height] };
    const transition = this.transitionOf(slide.xml);
    const timing = readTiming(child(slide.xml, 'p:timing'), { width, height });
    this.issues.animations += timing.approximated + timing.skipped;
    const board = createNode('artboard', {
      parent: rootId,
      index,
      seq: this.next('artboard'),
      transform: translation(round(x), 0),
      size: [width, height],
      fill: background.fill,
      deck: {
        order,
        notes,
        ...(slide.xml.attrs.show === '0' ? { skip: true } : {}),
        ...(transition ? { transition } : {}),
      },
    });
    this.nodes[board.id] = board;

    // 母版、版式上不是占位框的东西先画（这一页说不画母版上的形状时不画）
    const showMaster = slide.xml.attrs.showMasterSp !== '0';
    const layers: { tree: XmlElement | null; scope: Scope }[] = [];
    if (showMaster && master && layout?.xml.attrs.showMasterSp !== '0') {
      layers.push({ tree: path(master.xml, 'p:cSld', 'p:spTree'), scope: { ...scope, part: master } });
    }
    if (showMaster && layout)
      layers.push({ tree: path(layout.xml, 'p:cSld', 'p:spTree'), scope: { ...scope, part: layout } });
    const out: SceneNode[] = [];
    if (background.image) {
      out.push(
        createNode('rect', {
          parent: null,
          index: '',
          seq: this.next('rect'),
          size: [width, height],
          cornerRadius: 0,
          fill: { type: 'image', assetId: background.image.id, fit: 'cover' },
          stroke: null,
          locked: true,
        }),
      );
    }
    for (const { tree, scope: s } of layers) {
      for (const item of tree?.children ?? []) {
        if (isPlaceholder(item)) continue;
        out.push(...(await this.item(item, s, IDENTITY)));
      }
    }
    // 这一页自己的对象：记下每个对象（cNvPr 的 id）变成了哪几个节点，动画按它找目标
    const bySpid = new Map<string, SceneNode[]>();
    for (const item of path(slide.xml, 'p:cSld', 'p:spTree')?.children ?? []) {
      const nodes = await this.item(item, scope, IDENTITY);
      const spid = spidOf(item);
      if (spid && nodes.length > 0) bySpid.set(spid, nodes);
      out.push(...nodes);
    }
    // 动画：一个形状变成了形状加文字两个节点的，动画要一起动，先编成一组
    const animations = [];
    const wrapped = new Map<string, SceneNode>();
    for (const a of timing.animations) {
      const nodes = bySpid.get(a.spid);
      if (!nodes) {
        this.issues.animations++;
        continue;
      }
      let target = nodes.length === 1 ? nodes[0]! : wrapped.get(a.spid);
      if (!target) {
        const group = createNode('group', { parent: null, index: '', seq: this.next('group') });
        const at = out.indexOf(nodes[0]!);
        out.splice(at, 0, group);
        for (const n of nodes) out.splice(out.indexOf(n), 1);
        this.place(nodes, group.id);
        wrapped.set(a.spid, group);
        target = group;
      }
      animations.push(toSlideAnimation(a, target.id));
    }
    this.place(out, board.id);
    if (animations.length > 0 && board.deck) {
      this.nodes[board.id] = { ...board, deck: { ...board.deck, animations } };
    }
    this.boards.push(board.id);
    this.backdrop = null;
  }

  /** 把一串节点（第一层的）挂到 parent 下，按先后排层序；里面的子孙已经挂好了 */
  private place(nodes: readonly SceneNode[], parent: NodeId): void {
    let index: string | null = null;
    for (const node of nodes) {
      index = keyBetween(index, null);
      this.nodes[node.id] = { ...node, parent, index } as SceneNode;
    }
  }

  /**
   * 平滑切换（PowerPoint 的"平滑"，#197）：我们按 lineageId 给前后两页的对象配对，PowerPoint 按内容配对（一样的字、
   * 一样的形状；名字以 !! 开头、两页上一样的强制配上）。名字不能当依据：复制幻灯片做出来的稿子，同一个对象在两页上的名字
   * 常常不一样（"形状 4"、"形状 18"），不同的对象倒可能同名（两页上各有一个"编组 1"）。所以设了平滑的那一页，
   * 第一层的对象和上一页的这样配：先配 !! 开头、名字一样的；再配内容一样的（编组、文字按里面的字，形状按种类、轮廓和大小，
   * 图片按图片）。两边都只有一个的才配，配上的用上一页的 lineageId
   */
  private pairMorphs(): void {
    const kids = new Map<NodeId, SceneNode[]>();
    for (const node of Object.values(this.nodes)) {
      if (!node.parent) continue;
      const list = kids.get(node.parent);
      if (list) list.push(node);
      else kids.set(node.parent, [node]);
    }
    const textOf = (node: SceneNode): string =>
      node.type === 'text'
        ? node.text
        : (kids.get(node.id) ?? [])
            .slice()
            .sort((a, b) => (a.index < b.index ? -1 : 1))
            .map(textOf)
            .join('\u0001');
    const signature = (node: SceneNode): string => {
      const text = textOf(node);
      const size = 'size' in node ? node.size.map((v) => Math.round(v)).join('x') : '';
      if (node.type === 'group') return `group|${(kids.get(node.id) ?? []).length}|${text}`;
      if (node.type === 'text') return `text|${text}`;
      if (node.type === 'path') {
        const outline = node.subpaths
          .map((s) => s.anchors.map((a) => `${Math.round(a.x)},${Math.round(a.y)}`).join(' '))
          .join('|');
        return `path|${size}|${outline}`;
      }
      const fill = 'fill' in node && node.fill?.type === 'image' ? node.fill.assetId : '';
      return `${node.type}|${size}|${fill}`;
    };
    for (let i = 1; i < this.boards.length; i++) {
      const board = this.nodes[this.boards[i]!];
      if (board?.type !== 'artboard' || board.deck?.transition?.effect !== 'smooth') continue;
      const before = (kids.get(this.boards[i - 1]!) ?? []).slice();
      const after = (kids.get(board.id) ?? []).slice();
      const paired = new Set<NodeId>();
      const used = new Set<NodeId>();
      const match = (key: (node: SceneNode) => string | null): void => {
        const count = (list: SceneNode[]): Map<string, SceneNode[]> => {
          const out = new Map<string, SceneNode[]>();
          for (const node of list) {
            const k = key(node);
            if (k === null) continue;
            out.set(k, [...(out.get(k) ?? []), node]);
          }
          return out;
        };
        const left = count(before.filter((n) => !used.has(n.id)));
        const right = count(after.filter((n) => !paired.has(n.id)));
        for (const [k, nodes] of right) {
          const from = left.get(k);
          if (nodes.length !== 1 || from?.length !== 1) continue;
          const target = nodes[0]!;
          const source = from[0]!;
          this.nodes[target.id] = { ...this.nodes[target.id]!, lineageId: source.lineageId } as SceneNode;
          paired.add(target.id);
          used.add(source.id);
        }
      };
      match((node) => (node.name?.startsWith('!!') ? `${node.type}|${node.name}` : null));
      match(signature);
      // 后面的页接着配，用的是配好以后的 lineageId
      kids.set(
        board.id,
        after.map((node) => this.nodes[node.id]!),
      );
    }
  }

  private next(type: string): number {
    this.seq[type] = (this.seq[type] ?? 0) + 1;
    return this.seq[type]!;
  }

  private notesOf(slide: Part): string {
    const notesPath = this.relOfType(slide, 'notesSlide');
    const notes = notesPath ? this.part(notesPath) : null;
    if (!notes) return '';
    for (const sp of children(path(notes.xml, 'p:cSld', 'p:spTree'), 'p:sp')) {
      const ph = path(sp, 'p:nvSpPr', 'p:nvPr', 'p:ph');
      if (ph?.attrs.type !== 'body') continue;
      return children(child(sp, 'p:txBody'), 'a:p')
        .map((p) => paragraphText(p))
        .join('\n')
        .trim()
        .slice(0, 100_000);
    }
    return '';
  }

  private transitionOf(slide: XmlElement): SlideTransition | null {
    const node = child(slide, 'p:transition') ?? path(slide, 'mc:AlternateContent', 'mc:Fallback', 'p:transition');
    const choice = path(slide, 'mc:AlternateContent', 'mc:Choice', 'p:transition');
    const source = choice ?? node;
    if (!source) return null;
    const speed: Record<string, number> = { slow: 1000, med: 750, fast: 500 };
    const duration = Math.min(
      10_000,
      Math.max(0, intAttr(source, 'p14:dur', speed[source.attrs.spd ?? 'fast'] ?? 500)),
    );
    const kind = source.children[0]?.name ?? '';
    if (/morph/.test(kind)) return { effect: 'smooth', duration };
    if (kind === 'p:push') {
      const dir: Record<string, SlideTransition['direction']> = { l: 'left', r: 'right', u: 'top', d: 'bottom' };
      return { effect: 'push', duration, direction: dir[source.children[0]!.attrs.dir ?? 'l'] ?? 'left' };
    }
    if (kind === 'p:zoom') return { effect: 'zoom', duration };
    if (kind) return { effect: 'fade', duration };
    return null;
  }

  /**
   * 这一页的背景：自己的、版式的、母版的（第一个写了的），都没有时白色。背景是图片时画板是白的，
   * 另外返回这张图片（垫在这一页最下面）
   */
  private async background(
    slide: Part,
    layout: Part | null,
    master: Part | null,
    scope: Scope,
  ): Promise<{ fill: ArtboardNode['fill']; image: { id: string } | null }> {
    for (const part of [slide, layout, master]) {
      const bg = path(part?.xml, 'p:cSld', 'p:bg');
      if (!bg) continue;
      const pr = child(bg, 'p:bgPr');
      if (pr) {
        const blip = path(pr, 'a:blipFill', 'a:blip');
        if (blip) {
          const image = await this.blip(blip, { ...scope, part: part! });
          if (image) return { fill: solid(rgba(1, 1, 1)), image };
        }
        const fill = this.fill(pr, { ...scope, part: part! }, [1, 1]);
        if (fill !== undefined) return { fill: fill?.type === 'image' ? solid(rgba(1, 1, 1)) : fill, image: null };
      }
      const ref = child(bg, 'p:bgRef');
      if (ref) {
        const color = this.color(ref.children[0], scope);
        if (color) return { fill: solid(color), image: null };
      }
    }
    return { fill: solid(rgba(1, 1, 1)), image: null };
  }

  // ───────────── 形状 ─────────────

  /** 形状树里的一项变成节点（编组带着子孙）。outer 是外面几层编组的变换（这一层的坐标 → 这一页的坐标） */
  private async item(item: XmlElement, scope: Scope, outer: Matrix, paint?: GroupPaint): Promise<SceneNode[]> {
    switch (item.name) {
      case 'p:sp':
      case 'p:cxnSp':
        return this.shape(item, scope, outer, paint);
      case 'p:pic':
        return this.picture(item, scope);
      case 'p:grpSp':
        return this.group(item, scope, outer, paint);
      case 'p:graphicFrame':
        return this.graphicFrame(item, scope);
      case 'mc:AlternateContent': {
        const choice = child(item, 'mc:Choice') ?? child(item, 'mc:Fallback');
        const out: SceneNode[] = [];
        for (const c of choice?.children ?? []) out.push(...(await this.item(c, scope, outer, paint)));
        return out;
      }
      default:
        return [];
    }
  }

  /** 占位框在版式、母版里对应的那个（类型和编号对得上的；只有类型时按类型） */
  private inherited(sp: XmlElement, scope: Scope): XmlElement[] {
    const ph = placeholderOf(sp);
    if (!ph) return [];
    const type = ph.attrs.type ?? 'body';
    const idx = ph.attrs.idx;
    const match = (level: Level | null): XmlElement | null => {
      if (!level) return null;
      const list = level.placeholders;
      const byIdx = idx !== undefined ? list.find((p) => placeholderOf(p)?.attrs.idx === idx) : undefined;
      if (byIdx) return byIdx;
      const sameType = (p: XmlElement): string => placeholderOf(p)?.attrs.type ?? 'body';
      const loose = (t: string): string => (t === 'ctrTitle' ? 'title' : t === 'subTitle' || t === 'obj' ? 'body' : t);
      return list.find((p) => sameType(p) === type) ?? list.find((p) => loose(sameType(p)) === loose(type)) ?? null;
    };
    const fromLayout = match(scope.layout);
    const fromMaster = match(scope.master);
    return [fromLayout, fromMaster].filter((x): x is XmlElement => !!x && x !== sp);
  }

  /** 形状的位置和大小（自己没写时用版式、母版里对应占位框的） */
  private frame(sp: XmlElement, prName: string, scope: Scope): { matrix: Matrix; w: number; h: number } | null {
    const sources = [sp, ...this.inherited(sp, scope)];
    for (const source of sources) {
      const xfrm = path(source, prName, 'a:xfrm');
      if (xfrm) return frameOf(xfrm);
    }
    return null;
  }

  private async shape(sp: XmlElement, scope: Scope, outer: Matrix, paint?: GroupPaint): Promise<SceneNode[]> {
    const box = this.frame(sp, 'p:spPr', scope);
    if (!box) return [];
    const { matrix, w, h } = box;
    const spPr = child(sp, 'p:spPr');
    const style = child(sp, 'p:style');
    const name = path(sp, 'p:nvSpPr', 'p:cNvPr')?.attrs.name ?? path(sp, 'p:nvCxnSpPr', 'p:cNvPr')?.attrs.name;
    const out: SceneNode[] = [];
    const effects = this.effects(spPr, style, scope, matrix, w, h);
    // 用背景填充（useBgFill，#197）：形状里露出这一页的背景，背景按页摆着，不跟着形状转、缩放
    const useBackground = truthy(sp.attrs.useBgFill) && sp.name === 'p:sp';

    // 填充、描边：自己写的，没写时用 p:style 里引用主题的
    let fill = useBackground
      ? (this.backdrop?.fill ?? null)
      : child(spPr, 'a:grpFill')
        ? groupFillOn(paint, matrix, w, h)
        : this.fill(spPr, scope, [w, h]);
    if (fill === undefined) {
      const ref = child(style, 'a:fillRef');
      fill = ref && intAttr(ref, 'idx', 0) > 0 ? solidOrNull(this.color(ref.children[0], scope)) : null;
    }
    if (sp.name === 'p:cxnSp') fill = null;
    // 形状里填的是图片
    const blipFill = useBackground ? null : child(spPr, 'a:blipFill');
    if (blipFill) {
      const image = await this.blip(child(blipFill, 'a:blip'), scope);
      if (image) fill = { type: 'image', assetId: image.id, fit: 'cover' };
    }
    const stroke = this.stroke(child(spPr, 'a:ln'), child(style, 'a:lnRef'), scope, [w, h]);
    const geometry = this.geometry(spPr, w, h);
    const backdropImage = useBackground ? (this.backdrop?.image ?? null) : null;
    if (backdropImage && geometry) {
      // 背景是图片：按形状遮的蒙版组，里面是按页摆着的一份背景图（外面几层编组的变换倒回去），效果放在蒙版组上
      const masked = this.backdropShape(geometry, matrix, w, h, outer, backdropImage, name, effects);
      if (masked) {
        out.push(masked);
        this.objects++;
      }
      if (stroke) {
        const outline = this.geometryNode(geometry, matrix, w, h, null, stroke, name);
        if (outline) out.push(outline);
      }
    } else if ((fill || stroke) && geometry) {
      const node = this.geometryNode(geometry, matrix, w, h, fill, stroke, name);
      if (node) {
        out.push(effects ? ({ ...node, effects } as SceneNode) : node);
        this.objects++;
      }
    }
    const text = await this.textBody(sp, scope, matrix, w, h, name);
    if (text) {
      // 没有填充、描边的文本框，效果（投影）落在字上（和 PowerPoint 一样）
      out.push(effects && out.length === 0 ? ({ ...text, effects } as SceneNode) : text);
      this.objects++;
    }
    return out;
  }

  /**
   * 用背景填充、背景是图片的形状：一个按形状遮的蒙版组（PowerPoint 里这种形状露出的是按页摆着的背景，
   * 常用来做"透过去看"的镜片，再加一圈投影）。蒙版是形状本身（白色），里面是一份和这一页一样大的背景图，
   * 位置是这一页的坐标换到形状自己的坐标里（外面几层编组和形状自己的变换倒回去）。形状的变换放在蒙版组上：
   * 平滑切换按第一层的对象补间，形状在两页上转的角度不一样时（转盘式的切换）蒙版组跟着转
   */
  private backdropShape(
    geometry: NonNullable<ReturnType<PptxReader['geometry']>>,
    matrix: Matrix,
    w: number,
    h: number,
    outer: Matrix,
    image: { id: string },
    name: string | undefined,
    effects: Effect[] | undefined,
  ): SceneNode | null {
    const mask = this.geometryNode(geometry, IDENTITY, w, h, solid(rgba(1, 1, 1)), null, undefined);
    if (!mask) return null;
    const [width, height] = this.backdrop?.size ?? [w, h];
    const back = createNode('rect', {
      parent: null,
      index: '',
      seq: this.next('rect'),
      transform: invert(multiply(outer, matrix)) ?? IDENTITY,
      size: [width, height],
      cornerRadius: 0,
      fill: { type: 'image', assetId: image.id, fit: 'cover' },
      stroke: null,
    });
    const group = createNode('group', {
      parent: null,
      index: '',
      seq: this.next('group'),
      mask: 'shape',
      transform: matrix,
      ...(name ? { name: tidyName(name) } : {}),
      ...(effects ? { effects } : {}),
    });
    // 蒙版是最上面的那个子节点
    this.place([back, mask], group.id);
    return group;
  }

  /**
   * 形状的效果（#197）：自己写的 effectLst（空的就是没有），没写时用 p:style 的 effectRef 引用主题的效果样式。
   * 投影（outerShdw）、内阴影（innerShdw）换成我们的；投影的缩放（sx、sy）换成扩展，按对齐点缩放带来的偏移加到位移上；
   * rotWithShape="0" 时位移按页的方向（形状转了的话反着转回来）。发光、柔化边缘、倒影这些认不了，记一笔
   */
  private effects(
    spPr: XmlElement | null,
    style: XmlElement | null,
    scope: Scope,
    matrix: Matrix,
    w: number,
    h: number,
  ): Effect[] | undefined {
    let list = child(spPr, 'a:effectLst');
    let placeholder: Color | null = null;
    if (!list) {
      const ref = child(style, 'a:effectRef');
      const idx = intAttr(ref, 'idx', 0);
      if (idx > 0) {
        list = child(scope.theme.effects[idx - 1], 'a:effectLst');
        placeholder = this.color(ref?.children[0], scope);
      }
    }
    if (!list) return undefined;
    const colorOf = (el: XmlElement | undefined): Color | null =>
      el?.name === 'a:schemeClr' && el.attrs.val === 'phClr' && placeholder
        ? applyModifiers(placeholder, el.children)
        : this.color(el, scope);
    // 形状转了多少（rotWithShape="0" 时阴影的方向按页算）
    const angle = Math.atan2(matrix[1], matrix[0]);
    const out: Effect[] = [];
    for (const el of list.children) {
      if (el.name === 'a:glow') {
        // 发光（#197）：一圈不偏移的投影，扩展加模糊正好是发光的半径（模糊六成、扩展四成，看上去离边近的地方实一些）
        const color = colorOf(el.children[0]);
        const rad = px(intAttr(el, 'rad', 0));
        if (color && rad > 0) {
          out.push({ type: 'dropShadow', color, x: 0, y: 0, blur: round(rad * 0.6), spread: round(rad * 0.4) });
        }
        continue;
      }
      if (el.name !== 'a:outerShdw' && el.name !== 'a:innerShdw') {
        if (el.name.startsWith('a:')) this.issues.effects++;
        continue;
      }
      const color = colorOf(el.children[0]);
      if (!color) continue;
      const dist = px(intAttr(el, 'dist', 0));
      const dir = (intAttr(el, 'dir', 0) / 60000) * (Math.PI / 180);
      let x = dist * Math.cos(dir);
      let y = dist * Math.sin(dir);
      let spread = 0;
      if (el.name === 'a:outerShdw') {
        const sx = intAttr(el, 'sx', 100000) / 100000;
        const sy = intAttr(el, 'sy', 100000) / 100000;
        spread = (((sx + sy) / 2 - 1) * (w + h)) / 4;
        // 不按中心缩放时，阴影的中心跟着挪
        const [ax, ay] = ALIGN_POINT[el.attrs.algn ?? 'b'] ?? [0.5, 1];
        x += (sx - 1) * (0.5 - ax) * w;
        y += (sy - 1) * (0.5 - ay) * h;
      }
      if (el.attrs.rotWithShape === '0' && angle !== 0) {
        const c = Math.cos(-angle);
        const s = Math.sin(-angle);
        [x, y] = [x * c - y * s, x * s + y * c];
      }
      out.push({
        type: el.name === 'a:outerShdw' ? 'dropShadow' : 'innerShadow',
        color,
        x: round(x),
        y: round(y),
        blur: round(px(intAttr(el, 'blurRad', 0))),
        spread: round(spread),
      });
    }
    return out.length > 0 ? out : undefined;
  }

  private async picture(pic: XmlElement, scope: Scope): Promise<SceneNode[]> {
    const box = this.frame(pic, 'p:spPr', scope);
    if (!box) return [];
    const pictureEffects = this.effects(child(pic, 'p:spPr'), child(pic, 'p:style'), scope, box.matrix, box.w, box.h);
    const nodes = await this.pictureNodes(pic, scope, box);
    if (!pictureEffects || nodes.length === 0) return nodes;
    return nodes.map((node, i) => (i === 0 ? ({ ...node, effects: pictureEffects } as SceneNode) : node));
  }

  private async pictureNodes(
    pic: XmlElement,
    scope: Scope,
    box: { matrix: Matrix; w: number; h: number },
  ): Promise<SceneNode[]> {
    const nvPr = path(pic, 'p:nvPicPr', 'p:nvPr');
    if (child(nvPr, 'a:videoFile') || child(nvPr, 'a:audioFile') || child(nvPr, 'a:quickTimeFile')) this.issues.media++;
    const blipFill = child(pic, 'p:blipFill');
    const name = path(pic, 'p:nvPicPr', 'p:cNvPr')?.attrs.name;
    // EMF（#197）：换成一组能改的形状、字和位图
    const blipId = child(blipFill, 'a:blip')?.attrs['r:embed'];
    const blipTarget = blipId ? scope.part.rels.get(blipId)?.target : undefined;
    const blipBytes = blipTarget ? this.files[blipTarget] : undefined;
    if (blipBytes && isEmf(blipBytes)) {
      const drawing = readEmf(blipBytes);
      const group = drawing ? await this.emfGroup(drawing, box, name) : null;
      if (!group) {
        this.issues.images++;
        return [];
      }
      this.objects++;
      return [group];
    }
    const image = await this.blip(child(blipFill, 'a:blip'), scope);
    if (!image) return [];
    const { matrix, w, h } = box;
    const crop = child(blipFill, 'a:srcRect');
    const l = intAttr(crop, 'l', 0) / 100000;
    const t = intAttr(crop, 't', 0) / 100000;
    const r = intAttr(crop, 'r', 0) / 100000;
    const b = intAttr(crop, 'b', 0) / 100000;
    const fill: Fill = { type: 'image', assetId: image.id, fit: 'stretch' };
    const stroke = this.stroke(child(child(pic, 'p:spPr'), 'a:ln'), null, scope);
    this.objects++;
    if (Math.abs(l) + Math.abs(t) + Math.abs(r) + Math.abs(b) < 1e-4 || 1 - l - r <= 0.01 || 1 - t - b <= 0.01) {
      return [
        createNode('rect', {
          parent: null,
          index: '',
          seq: this.next('rect'),
          ...(name ? { name: tidyName(name) } : {}),
          transform: matrix,
          size: [round(w), round(h)],
          cornerRadius: 0,
          fill,
          stroke,
        }),
      ];
    }
    // 裁过的图片：一个裁剪的画框，里面是整张图，按裁掉的比例放大、挪过去
    const fullW = w / (1 - l - r);
    const fullH = h / (1 - t - b);
    const frame = createNode('frame', {
      parent: null,
      index: 'a0',
      seq: this.next('frame'),
      ...(name ? { name: tidyName(name) } : {}),
      transform: matrix,
      size: [round(w), round(h)],
      cornerRadius: 0,
      clip: true,
      fill: null,
      stroke,
    });
    const inner = createNode('rect', {
      parent: frame.id,
      index: 'a0',
      seq: this.next('rect'),
      transform: translation(round(-l * fullW), round(-t * fullH)),
      size: [round(fullW), round(fullH)],
      cornerRadius: 0,
      fill,
      stroke: null,
    });
    this.nodes[inner.id] = inner;
    return [frame];
  }

  /**
   * EMF 画出来的东西放进一个编组：文件里显示的那一块（frame）缩放到图片框里。路径的线宽跟着缩放，
   * 字按 EMF 的字体名找字体（找不到时按类别换），位图存成资源文件
   */
  private async emfGroup(
    drawing: EmfDrawing,
    box: { matrix: Matrix; w: number; h: number },
    name: string | undefined,
  ): Promise<SceneNode | null> {
    const { frame } = drawing;
    const sx = box.w / frame.w;
    const sy = box.h / frame.h;
    const avg = (Math.abs(sx) + Math.abs(sy)) / 2;
    const color = (c: { r: number; g: number; b: number; a: number }): Color => rgba(c.r, c.g, c.b, c.a);
    const kids: SceneNode[] = [];
    for (const shape of drawing.shapes.slice(0, 20_000)) {
      if (shape.kind === 'path') {
        const data = shape.data.slice();
        for (let i = 0; i < data.length;) {
          const cmd = data[i]!;
          const n = cmd === PATH_MOVE || cmd === PATH_LINE ? 2 : cmd === PATH_CUBIC ? 6 : cmd === PATH_CLOSE ? 0 : 4;
          for (let j = 0; j < n; j += 2) {
            data[i + 1 + j] = (data[i + 1 + j]! - frame.x) * sx;
            data[i + 2 + j] = (data[i + 2 + j]! - frame.y) * sy;
          }
          i += 1 + n;
        }
        const local = localPath(data, !shape.fill);
        const node = this.geometryNode(
          local.geometry,
          translation(round(local.box.x), round(local.box.y)),
          local.box.w,
          local.box.h,
          shape.fill ? solid(color(shape.fill)) : null,
          shape.stroke
            ? { color: color(shape.stroke.color), width: round(Math.max(0.1, shape.stroke.width * avg)) }
            : null,
          undefined,
        );
        if (node)
          kids.push(shape.evenOdd && node.type === 'path' ? ({ ...node, fillRule: 'evenodd' } as SceneNode) : node);
      } else if (shape.kind === 'text') {
        const size = Math.max(1, shape.size * avg);
        const width = textWidth(shape.text, size);
        const x =
          (shape.x - frame.x) * sx - (shape.align === 'center' ? width / 2 : shape.align === 'right' ? width : 0);
        const y =
          (shape.y - frame.y) * sy -
          (shape.vertical === 'baseline' ? size * 0.95 : shape.vertical === 'bottom' ? size * 1.2 : 0);
        kids.push(
          createNode('text', {
            parent: null,
            index: '',
            seq: this.next('text'),
            transform: translation(round(x), round(y)),
            text: shape.text.slice(0, 100_000),
            style: {
              fontFamily: this.pair(shape.font, ''),
              fontSize: round(size),
              fontWeight: Math.max(100, Math.min(900, Math.round(shape.weight / 100) * 100)),
              lineHeight: 1.2,
              letterSpacing: 0,
              ...(shape.italic ? { italic: true } : {}),
            },
            align: shape.align,
            sizing: 'auto',
            size: [round(width), round(size * 1.2)],
            fill: solid(color(shape.color)),
          }),
        );
      } else {
        const meta = await this.assets.add(shape.bytes, {
          mime: shape.mime,
          width: shape.width,
          height: shape.height,
          name: 'emf-image',
        });
        kids.push(
          createNode('rect', {
            parent: null,
            index: '',
            seq: this.next('rect'),
            transform: translation(round((shape.x - frame.x) * sx), round((shape.y - frame.y) * sy)),
            size: [round(Math.max(1, shape.w * Math.abs(sx))), round(Math.max(1, shape.h * Math.abs(sy)))],
            cornerRadius: 0,
            fill: { type: 'image', assetId: meta.id, fit: 'stretch' },
            stroke: null,
          }),
        );
      }
    }
    if (kids.length === 0) return null;
    const group = createNode('group', {
      parent: null,
      index: '',
      seq: this.next('group'),
      ...(name ? { name: tidyName(name) } : {}),
      transform: box.matrix,
    });
    this.place(kids, group.id);
    return group;
  }

  private async group(grp: XmlElement, scope: Scope, outer: Matrix, inherited?: GroupPaint): Promise<SceneNode[]> {
    const xfrm = path(grp, 'p:grpSpPr', 'a:xfrm');
    const name = path(grp, 'p:nvGrpSpPr', 'p:cNvPr')?.attrs.name;
    // 编组的变换：子坐标（chOff、chExt）→ 编组在父坐标里的位置（off、ext），再加上旋转、翻转
    let transform: Matrix = IDENTITY;
    let box: [number, number] = [0, 0];
    if (xfrm) {
      const { matrix, w, h } = frameOf(xfrm);
      const chOff = child(xfrm, 'a:chOff');
      const chExt = child(xfrm, 'a:chExt');
      const cw = px(intAttr(chExt, 'cx', w * EMU_PER_PX));
      const ch = px(intAttr(chExt, 'cy', h * EMU_PER_PX));
      const sx = cw > 0 ? w / cw : 1;
      const sy = ch > 0 ? h / ch : 1;
      transform = multiply(matrix, [sx, 0, 0, sy, -px(intAttr(chOff, 'x', 0)) * sx, -px(intAttr(chOff, 'y', 0)) * sy]);
      box = [w, h];
    }
    // 编组的填充（里面写 grpFill 的形状用）：自己写的，写 grpFill 或者没写时接着用外面那一层的。
    // 外面传进来的两端在父坐标里，换到这一层的子坐标；自己的按编组的外框（子坐标里就是 chOff、chExt）
    const grpSpPr = child(grp, 'p:grpSpPr');
    const back = invert(transform);
    let paint: GroupPaint | undefined =
      inherited && back
        ? {
            fill: inherited.fill,
            ...(inherited.start && inherited.end
              ? { start: point(back, inherited.start), end: point(back, inherited.end) }
              : {}),
          }
        : undefined;
    const own = child(grpSpPr, 'a:grpFill') ? undefined : this.fill(grpSpPr, scope, box);
    if (own !== undefined) {
      paint = { fill: own };
      if (own?.type === 'gradient' && back) {
        // 渐变两端：编组外框里的比例 → 父坐标 → 子坐标
        const frame = xfrm ? frameOf(xfrm) : null;
        const at = (rel: { x: number; y: number }) =>
          frame ? point(back, applyPoint(frame.matrix, rel.x * frame.w, rel.y * frame.h)) : rel;
        paint = { fill: own, start: at(own.start), end: at(own.end) };
      }
    }
    const kids: SceneNode[] = [];
    for (const item of grp.children) kids.push(...(await this.item(item, scope, multiply(outer, transform), paint)));
    if (kids.length === 0) return [];
    const effects = this.effects(child(grp, 'p:grpSpPr'), null, scope, transform, box[0], box[1]);
    const group = createNode('group', {
      parent: null,
      index: '',
      seq: this.next('group'),
      ...(name ? { name: tidyName(name) } : {}),
      transform,
      ...(effects ? { effects } : {}),
    });
    this.place(kids, group.id);
    return [group];
  }

  private async graphicFrame(frame: XmlElement, scope: Scope): Promise<SceneNode[]> {
    const data = path(frame, 'a:graphic', 'a:graphicData');
    const uri = data?.attrs.uri ?? '';
    const xfrm = child(frame, 'p:xfrm');
    const name = path(frame, 'p:nvGraphicFramePr', 'p:cNvPr')?.attrs.name;
    if (uri.endsWith('/chart')) {
      const nodes = xfrm ? await this.chart(data, frameOf(xfrm), scope, name) : [];
      if (nodes === null) {
        this.issues.charts++;
        return [];
      }
      return nodes;
    }
    if (uri.endsWith('/diagram')) {
      const nodes = xfrm ? await this.diagram(data, frameOf(xfrm), scope, name) : null;
      if (!nodes) {
        this.issues.diagrams++;
        return [];
      }
      return nodes;
    }
    const table = child(data, 'a:tbl');
    if (!table || !xfrm) return [];
    return this.table(table, frameOf(xfrm).matrix, scope, name);
  }

  /**
   * 图表（#197）：按图表的 XML 排成一组形状和文字（见 chart.ts），放在一个编组里。读不了、全是画不了的类型时返回 null；
   * 一部分画不了（几种图叠在一起，其中有散点图这些）时画能画的，记一笔
   */
  private async chart(
    data: XmlElement | null,
    frame: { matrix: Matrix; w: number; h: number },
    scope: Scope,
    name: string | undefined,
  ): Promise<SceneNode[] | null> {
    const rId = child(data, 'c:chart')?.attrs['r:id'];
    const target = rId ? scope.part.rels.get(rId)?.target : undefined;
    const part = target ? this.part(target) : null;
    if (!part || part.xml.name !== 'c:chartSpace') return null;
    const layout = layoutChart(part.xml, frame.w, frame.h);
    if (layout.marks.length === 0) return null;
    if (layout.unsupported) this.issues.charts++;
    const kids: SceneNode[] = [];
    for (const mark of layout.marks) {
      const node = await this.chartMark(mark, scope);
      if (node) kids.push(node);
    }
    if (kids.length === 0) return null;
    const group = createNode('group', {
      parent: null,
      index: '',
      seq: this.next('group'),
      ...(name ? { name: tidyName(name) } : {}),
      transform: frame.matrix,
    });
    this.place(kids, group.id);
    this.objects++;
    return [group];
  }

  /** 图表里的一个形状或者一段字 */
  private async chartMark(mark: ChartMark, scope: Scope): Promise<SceneNode | null> {
    const { box } = mark;
    const matrix = translation(round(box.x), round(box.y));
    if (mark.kind === 'shape') {
      const size: [number, number] = [box.w, box.h];
      let fill = this.fill(mark.spPr, scope, size);
      if (fill === undefined) fill = mark.autoFill ? solidOrNull(this.color(mark.autoFill, scope)) : null;
      const ln = child(mark.spPr, 'a:ln');
      let stroke: Stroke | null = null;
      const hasLineFill = !!ln && ln.children.some((c) => c.name.endsWith('Fill') && c.name !== 'a:noFill');
      if (!(ln && child(ln, 'a:noFill')) && (hasLineFill || mark.autoLine)) {
        const withWidth: XmlElement =
          ln?.attrs.w !== undefined || mark.lineWidth === undefined
            ? (ln ?? xmlElement('a:ln'))
            : { ...(ln ?? xmlElement('a:ln')), attrs: { ...(ln?.attrs ?? {}), w: String(mark.lineWidth) } };
        const ref = mark.autoLine ? xmlElement('a:lnRef', { idx: '1' }, [mark.autoLine]) : null;
        stroke = this.stroke(withWidth, ref, scope, size);
        if (stroke && mark.geometry.kind === 'path' && mark.geometry.open) stroke = { ...stroke, join: 'round' };
      }
      if (!fill && !stroke) return null;
      return this.geometryNode(mark.geometry, matrix, box.w, box.h, fill, stroke, mark.name);
    }
    // 字：拼一个文本框（没有内边距、不折行，除非要折），字的格式按图表里写的，没写的字号、粗细用排版给的
    const defRPr = path(mark.txPr, 'a:p', 'a:pPr', 'a:defRPr');
    const fallback = xmlElement(
      'a:defRPr',
      {
        ...(defRPr?.attrs ?? {}),
        sz: defRPr?.attrs.sz ?? String(Math.round(mark.size)),
        b: defRPr?.attrs.b ?? (mark.bold ? '1' : '0'),
      },
      defRPr?.children ?? [],
    );
    const bodyPr = xmlElement('a:bodyPr', {
      lIns: '0',
      tIns: '0',
      rIns: '0',
      bIns: '0',
      anchor: mark.anchor,
      wrap: mark.wrap ? 'square' : 'none',
    });
    const lstStyle = xmlElement('a:lstStyle', {}, [xmlElement('a:lvl1pPr', { algn: mark.align }, [fallback])]);
    const paragraphs = mark.rich
      ? children(mark.rich, 'a:p')
      : mark.text
          .split('\n')
          .map((line) =>
            xmlElement('a:p', {}, [
              xmlElement('a:pPr', { algn: mark.align }),
              xmlElement('a:r', {}, [xmlElement('a:rPr'), { ...xmlElement('a:t'), text: line }]),
            ]),
          );
    const sp = xmlElement('p:sp', {}, [xmlElement('p:txBody', {}, [bodyPr, lstStyle, ...paragraphs])]);
    return this.textBody(sp, { ...scope, txStyles: null }, matrix, Math.max(1, box.w), Math.max(1, box.h));
  }

  /**
   * SmartArt（#197）：PowerPoint 存文件时把排好的样子另存成一份绘图（diagrams/drawingN.xml，dsp: 开头的形状），
   * 照普通形状导入，放在一个编组里（位置相对图形框）。文字单独排在 txXfrm 那一块里的，字另起一个文本框。
   * 没有这份绘图（别的软件存的）时返回 null
   */
  private async diagram(
    data: XmlElement | null,
    frame: { matrix: Matrix; w: number; h: number },
    scope: Scope,
    name: string | undefined,
  ): Promise<SceneNode[] | null> {
    const relIds = child(data, 'dgm:relIds');
    const dataPath = relIds?.attrs['r:dm'] ? scope.part.rels.get(relIds.attrs['r:dm'])?.target : undefined;
    const model = dataPath ? this.part(dataPath) : null;
    // 数据模型的扩展里写着绘图的关系 id（关系在幻灯片上）
    let drawingId: string | undefined;
    for (const ext of children(path(model?.xml, 'dgm:extLst'), 'a:ext')) {
      const found = child(ext, 'dsp:dataModelExt')?.attrs.relId;
      if (found) drawingId = found;
    }
    let drawingPath = drawingId ? scope.part.rels.get(drawingId)?.target : undefined;
    if (!drawingPath) {
      const drawings = [...scope.part.rels.values()].filter((r) => r.type.endsWith('/diagramDrawing'));
      if (drawings.length === 1) drawingPath = drawings[0]!.target;
    }
    const drawing = drawingPath ? this.part(drawingPath) : null;
    const tree = child(drawing?.xml, 'dsp:spTree');
    if (!drawing || !tree) return null;
    const own: Scope = { ...scope, part: drawing };
    const kids: SceneNode[] = [];
    for (const raw of tree.children) {
      const item = renamePrefix(raw, 'dsp:', 'p:');
      if (item.name !== 'p:sp' && item.name !== 'p:grpSp') continue;
      const txXfrm = child(item, 'p:txXfrm');
      if (item.name === 'p:sp' && txXfrm && child(item, 'p:txBody')) {
        // 形状和字分开：字排在 txXfrm 那一块里
        const shape = { ...item, children: item.children.filter((c) => c.name !== 'p:txBody') };
        const spPr = xmlElement('p:spPr', {}, [{ ...txXfrm, name: 'a:xfrm' }]);
        const text = xmlElement('p:sp', {}, [
          ...item.children.filter((c) => c.name === 'p:nvSpPr' || c.name === 'p:style'),
          spPr,
          child(item, 'p:txBody')!,
        ]);
        kids.push(...(await this.item(shape, own, frame.matrix)), ...(await this.item(text, own, frame.matrix)));
      } else kids.push(...(await this.item(item, own, frame.matrix)));
    }
    if (kids.length === 0) return null;
    const group = createNode('group', {
      parent: null,
      index: '',
      seq: this.next('group'),
      ...(name ? { name: tidyName(name) } : {}),
      transform: frame.matrix,
    });
    this.place(kids, group.id);
    return [group];
  }

  /**
   * 表格：一个编组，每个格子一个矩形（填充）、边框的线，加格子里的字。合并的格子按跨几行几列算大小。
   * 表格样式（#197）：tableStyles.xml 里按 tableStyleId 找到样式，每个格子按它在哪几块里（整个表、隔行隔列、
   * 首行末行、首列末列，后面的盖前面的）取填充、四条边的线、字的颜色和粗细；格子自己写的盖过样式。
   * 文件里没有这个样式时，表格要首行和隔行变色的按 PowerPoint 默认的样式近似（首行强调色 1、白字，隔行强调色 1 的浅色）
   */
  private async table(table: XmlElement, matrix: Matrix, scope: Scope, name?: string): Promise<SceneNode[]> {
    const cols = children(child(table, 'a:tblGrid'), 'a:gridCol').map((c) => px(intAttr(c, 'w', 0)));
    const rows = children(table, 'a:tr');
    const tblPr = child(table, 'a:tblPr');
    const flag = (key: string): boolean => truthy(tblPr?.attrs[key]);
    const firstRow = flag('firstRow');
    const lastRow = flag('lastRow');
    const firstCol = flag('firstCol');
    const lastCol = flag('lastCol');
    const bandRow = flag('bandRow');
    const bandCol = flag('bandCol');
    const style = this.tableStyle(child(tblPr, 'a:tableStyleId')?.text.trim());
    const accent = this.color(themeColorElement('accent1'), scope) ?? rgba(0.27, 0.45, 0.77);
    const group = createNode('group', {
      parent: null,
      index: '',
      seq: this.next('group'),
      ...(name ? { name: tidyName(name) } : {}),
      transform: matrix,
    });
    const kids: SceneNode[] = [];
    const lines: SceneNode[] = [];
    type Edges = Record<'left' | 'right' | 'top' | 'bottom', Stroke | null>;
    interface CellInfo {
      x: number;
      y: number;
      w: number;
      h: number;
      ri: number;
      ci: number;
      lastR: number;
      lastC: number;
      edges: Edges;
    }
    /** 每个格子位置上是哪个格子（合并的格子占好几格），找相邻的格子用 */
    const grid: CellInfo[][] = [];
    const cellInfos: CellInfo[] = [];
    const heights = rows.map((r) => px(intAttr(r, 'h', 0)));
    const rowCount = rows.length;
    const colCount = cols.length;

    /** 格子 (ri, ci) 在样式的哪几块里，从低到高；每块带着它覆盖的行列范围（边框的 top、insideH 这些按它算） */
    const partsOf = (ri: number, ci: number): { el: XmlElement; r0: number; r1: number; c0: number; c1: number }[] => {
      if (!style) return [];
      const all = { r0: 0, r1: rowCount - 1, c0: 0, c1: colCount - 1 };
      const row = { r0: ri, r1: ri, c0: 0, c1: colCount - 1 };
      const col = { r0: 0, r1: rowCount - 1, c0: ci, c1: ci };
      const out: { name: string; region: typeof all }[] = [{ name: 'a:wholeTbl', region: all }];
      const headerRow = firstRow && ri === 0;
      const footerRow = lastRow && ri === rowCount - 1;
      const headerCol = firstCol && ci === 0;
      const footerCol = lastCol && ci === colCount - 1;
      if (bandCol && !headerCol && !footerCol) {
        out.push({ name: (ci - (firstCol ? 1 : 0)) % 2 === 0 ? 'a:band1V' : 'a:band2V', region: col });
      }
      if (bandRow && !headerRow && !footerRow) {
        out.push({ name: (ri - (firstRow ? 1 : 0)) % 2 === 0 ? 'a:band1H' : 'a:band2H', region: row });
      }
      if (footerCol) out.push({ name: 'a:lastCol', region: col });
      if (headerCol) out.push({ name: 'a:firstCol', region: col });
      if (footerRow) out.push({ name: 'a:lastRow', region: row });
      if (headerRow) out.push({ name: 'a:firstRow', region: row });
      return out.map(({ name: part, region }) => ({ el: child(style, part)!, ...region })).filter((p) => !!p.el);
    };

    let y = 0;
    for (let ri = 0; ri < rowCount; ri++) {
      let x = 0;
      const cells = children(rows[ri]!, 'a:tc');
      for (let ci = 0; ci < cells.length && ci < colCount; ci++) {
        const tc = cells[ci]!;
        const w0 = cols[ci]!;
        if (tc.attrs.hMerge === '1' || tc.attrs.vMerge === '1') {
          x += w0;
          continue;
        }
        const spanC = Math.max(1, intAttr(tc, 'gridSpan', 1));
        const spanR = Math.max(1, intAttr(tc, 'rowSpan', 1));
        const w = cols.slice(ci, ci + spanC).reduce((s, v) => s + v, 0);
        const h = heights.slice(ri, ri + spanR).reduce((s, v) => s + v, 0);
        const tcPr = child(tc, 'a:tcPr');
        const parts = partsOf(ri, ci);
        const header = firstRow && ri === 0;

        // 填充：格子自己写的，不然是样式里最后一块写了的
        let fill = this.fill(tcPr, scope, [w, h]);
        if (fill === undefined && style) {
          fill = null;
          for (const part of parts) {
            const tcStyle = child(part.el, 'a:tcStyle');
            const own = this.fill(child(tcStyle, 'a:fill'), scope, [w, h]);
            const ref = child(tcStyle, 'a:fillRef');
            if (own !== undefined) fill = own;
            else if (ref) fill = solidOrNull(this.color(ref.children[0], scope));
          }
        }
        if (fill === undefined) {
          if (header) fill = solid(accent);
          else if (bandRow) fill = solid(mix(accent, rgba(1, 1, 1), (ri - (firstRow ? 1 : 0)) % 2 === 0 ? 0.8 : 0.9));
          else fill = null;
        }

        // 四条边：格子自己写的（lnL 这些），不然是样式里最后一块写了这条边的
        const side = (own: string, region: (p: { r0: number; r1: number; c0: number; c1: number }) => string) => {
          const ln = child(tcPr, own);
          if (ln) return this.stroke(ln, null, scope);
          let out: Stroke | null = null;
          for (const part of parts) {
            const border = child(path(part.el, 'a:tcStyle', 'a:tcBdr'), region(part));
            if (!border) continue;
            const ln2 = child(border, 'a:ln');
            const ref = child(border, 'a:lnRef');
            if (ln2) out = this.stroke(ln2, null, scope);
            else if (ref) out = this.stroke(null, ref, scope);
          }
          return out;
        };
        const lastC = ci + spanC - 1;
        const lastR = ri + spanR - 1;
        const edges = {
          left: side('a:lnL', (p) => (ci === p.c0 ? 'a:left' : 'a:insideV')),
          right: side('a:lnR', (p) => (lastC === p.c1 ? 'a:right' : 'a:insideV')),
          top: side('a:lnT', (p) => (ri === p.r0 ? 'a:top' : 'a:insideH')),
          bottom: side('a:lnB', (p) => (lastR === p.r1 ? 'a:bottom' : 'a:insideH')),
        };
        let rectStroke: Stroke | null = null;
        if (!style) {
          // 没有样式：和以前一样，一条边写了线就整个格子描这条线；有填充没写线的描白线
          rectStroke =
            edges.bottom ??
            edges.top ??
            edges.left ??
            edges.right ??
            (fill ? { color: rgba(1, 1, 1), width: 1 } : null);
        }
        const cellMatrix = translation(round(x), round(y));
        if (fill || rectStroke) {
          kids.push(
            createNode('rect', {
              parent: null,
              index: '',
              seq: this.next('rect'),
              transform: cellMatrix,
              size: [round(w), round(h)],
              cornerRadius: 0,
              fill: fill ?? null,
              stroke: rectStroke,
            }),
          );
        }
        if (style) {
          const info = { x, y, w, h, ri, ci, lastR, lastC, edges };
          for (let r = ri; r <= lastR; r++) for (let c = ci; c <= lastC; c++) (grid[r] ??= [])[c] = info;
          cellInfos.push(info);
        }

        // 字：样式里最后一块写了的颜色、粗细、斜体、字体（格子里的字自己写了的照自己的）
        let textList: XmlElement | null = null;
        if (style) {
          let color: XmlElement | null = null;
          let bold: string | undefined;
          let italic: string | undefined;
          let font: string | undefined;
          for (const part of parts) {
            const tx = child(part.el, 'a:tcTxStyle');
            if (!tx) continue;
            const c = tx.children.find((k) => k.name.endsWith('Clr') && k.name !== 'a:prstClr');
            if (c) color = c;
            if (tx.attrs.b) bold = tx.attrs.b === 'on' ? '1' : '0';
            if (tx.attrs.i) italic = tx.attrs.i === 'on' ? '1' : '0';
            const ref = child(tx, 'a:fontRef')?.attrs.idx;
            if (ref) font = ref === 'major' ? '+mj-lt' : '+mn-lt';
          }
          const defRPr = xmlElement('a:defRPr', { ...(bold ? { b: bold } : {}), ...(italic ? { i: italic } : {}) }, [
            ...(color ? [xmlElement('a:solidFill', {}, [color])] : []),
            ...(font ? [xmlElement('a:latin', { typeface: font })] : []),
          ]);
          textList = xmlElement(
            'a:lstStyle',
            {},
            Array.from({ length: 9 }, (_, i) => xmlElement(`a:lvl${i + 1}pPr`, {}, [defRPr])),
          );
        } else if (header) {
          textList = xmlElement('a:lstStyle', {}, [
            xmlElement('a:lvl1pPr', {}, [
              xmlElement('a:defRPr', {}, [xmlElement('a:solidFill', {}, [xmlElement('a:srgbClr', { val: 'FFFFFF' })])]),
            ]),
          ]);
        }
        const text = await this.textBody(tc, scope, cellMatrix, w, h, undefined, textList, tcPr);
        if (text) kids.push(text);
        x += w0;
      }
      y += heights[ri]!;
    }
    // 有样式时边框按边画：每个格子画上边、左边（和上面、左边的格子共用的那条，粗的那个算数），
    // 表格最右、最下的格子再画右边、下边
    const wider = (a: Stroke | null, b: Stroke | null | undefined): Stroke | null =>
      !a ? (b ?? null) : !b ? a : b.width > a.width ? b : a;
    for (const cell of cellInfos) {
      const { w, h, edges } = cell;
      const segments: [Stroke | null, number, number, number, number][] = [
        [wider(edges.top, grid[cell.ri - 1]?.[cell.ci]?.edges.bottom), 0, 0, w, 0],
        [wider(edges.left, grid[cell.ri]?.[cell.ci - 1]?.edges.right), 0, 0, 0, h],
      ];
      if (cell.lastC === colCount - 1) segments.push([edges.right, w, 0, w, h]);
      if (cell.lastR === rowCount - 1) segments.push([edges.bottom, 0, h, w, h]);
      for (const [stroke, x1, y1, x2, y2] of segments) {
        if (!stroke) continue;
        // 线的路径以它左上的端点为原点
        const ox = Math.min(x1, x2);
        const oy = Math.min(y1, y2);
        const node = this.geometryNode(
          { kind: 'path', data: [PATH_MOVE, x1 - ox, y1 - oy, PATH_LINE, x2 - ox, y2 - oy], open: true },
          translation(round(cell.x + ox), round(cell.y + oy)),
          Math.abs(x2 - x1),
          Math.abs(y2 - y1),
          null,
          stroke,
          undefined,
        );
        if (node) lines.push(node);
      }
    }
    kids.push(...lines);
    if (kids.length === 0) return [];
    this.objects++;
    this.place(kids, group.id);
    return [group];
  }

  /** 表格样式（tableStyles.xml 里 styleId 对得上的那个）；没有时 null */
  private tableStyle(id: string | undefined): XmlElement | null {
    if (!id) return null;
    const list = this.part('ppt/tableStyles.xml')?.xml;
    return children(list, 'a:tblStyle').find((s) => s.attrs.styleId === id) ?? null;
  }

  // ───────────── 几何 ─────────────

  /** 形状的轮廓：路径数据（形状自己的坐标，0..w、0..h）；矩形、椭圆单独说 */
  private geometry(
    spPr: XmlElement | null,
    w: number,
    h: number,
  ): { kind: 'rect'; radius: number } | { kind: 'ellipse' } | { kind: 'path'; data: number[]; open: boolean } | null {
    const prst = child(spPr, 'a:prstGeom');
    if (prst) {
      const kind = prst.attrs.prst ?? 'rect';
      const adj = (n: number, fallback: number): number => {
        const gd = children(child(prst, 'a:avLst'), 'a:gd').find(
          (g) => g.attrs.name === (n === 1 ? 'adj' : `adj${n}`) || (n === 1 && g.attrs.name === 'adj1'),
        );
        const value = /val\s+(-?\d+)/.exec(gd?.attrs.fmla ?? '');
        return value ? Number(value[1]) : fallback;
      };
      const shape = presetPath(kind, w, h, adj);
      if (shape) return shape;
      this.issues.shapes++;
      return { kind: 'rect', radius: 0 };
    }
    const cust = child(spPr, 'a:custGeom');
    if (cust) {
      const data: number[] = [];
      let open = true;
      for (const p of children(child(cust, 'a:pathLst'), 'a:path')) {
        const pw = intAttr(p, 'w', 0);
        const ph = intAttr(p, 'h', 0);
        const sx = pw > 0 ? w / pw : 1 / EMU_PER_PX;
        const sy = ph > 0 ? h / ph : 1 / EMU_PER_PX;
        const pt = (e: XmlElement | null | undefined): [number, number] => [
          intAttr(e, 'x', 0) * sx,
          intAttr(e, 'y', 0) * sy,
        ];
        let cx = 0;
        let cy = 0;
        for (const cmd of p.children) {
          const pts = children(cmd, 'a:pt').map(pt);
          switch (cmd.name) {
            case 'a:moveTo':
              if (pts[0]) data.push(PATH_MOVE, ...pts[0]);
              [cx, cy] = pts[0] ?? [cx, cy];
              break;
            case 'a:lnTo':
              if (pts[0]) data.push(PATH_LINE, ...pts[0]);
              [cx, cy] = pts[0] ?? [cx, cy];
              break;
            case 'a:cubicBezTo':
              if (pts.length === 3) data.push(PATH_CUBIC, ...pts[0]!, ...pts[1]!, ...pts[2]!);
              [cx, cy] = pts[2] ?? [cx, cy];
              break;
            case 'a:quadBezTo':
              if (pts.length === 2) data.push(PATH_QUAD, ...pts[0]!, ...pts[1]!);
              [cx, cy] = pts[1] ?? [cx, cy];
              break;
            case 'a:arcTo': {
              const end = arcTo(
                data,
                cx,
                cy,
                intAttr(cmd, 'wR', 0) * sx,
                intAttr(cmd, 'hR', 0) * sy,
                intAttr(cmd, 'stAng', 0),
                intAttr(cmd, 'swAng', 0),
              );
              [cx, cy] = end;
              break;
            }
            case 'a:close':
              data.push(PATH_CLOSE);
              open = false;
              break;
          }
        }
      }
      return data.length > 0 ? { kind: 'path', data, open } : null;
    }
    return { kind: 'rect', radius: 0 };
  }

  private geometryNode(
    geometry: NonNullable<ReturnType<PptxReader['geometry']>>,
    matrix: Matrix,
    w: number,
    h: number,
    fill: Fill | null,
    stroke: Stroke | null,
    name: string | undefined,
  ): SceneNode | null {
    const base = {
      parent: null,
      index: '',
      ...(name ? { name: tidyName(name) } : {}),
      transform: matrix,
      size: [round(Math.max(w, 0)), round(Math.max(h, 0))] as [number, number],
      fill,
      stroke,
    };
    if (geometry.kind === 'rect') {
      return createNode('rect', { ...base, seq: this.next('rect'), cornerRadius: round(geometry.radius) });
    }
    if (geometry.kind === 'ellipse') return createNode('ellipse', { ...base, seq: this.next('ellipse') });
    const subpaths = toSubpaths(geometry.data);
    if (subpaths.length === 0) return null;
    return createNode('path', {
      ...base,
      seq: this.next('path'),
      subpaths,
      fillRule: 'nonzero',
      fill: geometry.open && subpaths.every((s) => !s.closed) ? null : fill,
    });
  }

  // ───────────── 颜色、填充、描边 ─────────────

  /** 颜色元素本身的颜色（不管调整） */
  private baseColor(el: XmlElement | undefined): Color | null {
    if (!el) return null;
    switch (el.name) {
      case 'a:srgbClr':
        return hexColor(el.attrs.val);
      case 'a:sysClr':
        return hexColor(el.attrs.lastClr) ?? (el.attrs.val === 'window' ? rgba(1, 1, 1) : rgba(0, 0, 0));
      case 'a:scrgbClr':
        return rgba(
          clamp01(intAttr(el, 'r', 0) / 100000),
          clamp01(intAttr(el, 'g', 0) / 100000),
          clamp01(intAttr(el, 'b', 0) / 100000),
        );
      case 'a:prstClr':
        return PRESET_COLORS[el.attrs.val ?? ''] ?? null;
      default:
        return null;
    }
  }

  /** 颜色元素（srgbClr、schemeClr……）加上它的调整（亮度、透明度……） */
  private color(el: XmlElement | null | undefined, scope: Scope): Color | null {
    if (!el) return null;
    let color: Color | null;
    if (el.name === 'a:schemeClr') {
      const key = el.attrs.val ?? '';
      const mapped = scope.clrMap[key] ?? DEFAULT_CLR_MAP[key] ?? key;
      color = scope.theme.colors[mapped] ?? null;
      if (!color && key === 'phClr') color = rgba(0, 0, 0);
    } else color = this.baseColor(el);
    if (!color) return null;
    return applyModifiers(color, el.children);
  }

  /**
   * 填充：undefined 表示这里没说（交给样式、上一层），null 表示不填充。图片填充（blipFill）要异步读图片，
   * 这里先当成没说（形状上的图片填充少见）
   */
  private fill(pr: XmlElement | null, scope: Scope, size: [number, number]): Fill | null | undefined {
    if (!pr) return undefined;
    for (const el of pr.children) {
      switch (el.name) {
        case 'a:noFill':
          return null;
        case 'a:solidFill':
          return solidOrNull(this.color(el.children[0], scope));
        case 'a:gradFill':
          return this.gradient(el, scope, size);
        case 'a:pattFill':
          return solidOrNull(this.color(child(el, 'a:fgClr')?.children[0], scope));
      }
    }
    return undefined;
  }

  private gradient(el: XmlElement, scope: Scope, size: [number, number]): Fill | null {
    const stops = children(child(el, 'a:gsLst'), 'a:gs')
      .map((gs) => ({ offset: clamp01(intAttr(gs, 'pos', 0) / 100000), color: this.color(gs.children[0], scope) }))
      .filter((s): s is { offset: number; color: Color } => !!s.color)
      .sort((a, b) => a.offset - b.offset);
    if (stops.length === 0) return null;
    if (stops.length === 1) return solid(stops[0]!.color);
    const path = child(el, 'a:path');
    if (path) {
      return {
        type: 'gradient',
        kind: 'radial',
        start: { x: 0.5, y: 0.5 },
        end: { x: 1, y: 0.5 },
        stops,
      } as GradientFill;
    }
    // 线性：角度（六万分之一度），顺时针，0 是从左到右；按外框的比例换成两端的相对位置
    const angle = (intAttr(child(el, 'a:lin'), 'ang', 0) / 60000) * (Math.PI / 180);
    const [w, h] = size;
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    // 沿这个方向，外框四个角投影的范围是渐变的长度
    const half = (Math.abs(dx) * w + Math.abs(dy) * h) / 2;
    const cx = w / 2;
    const cy = h / 2;
    const rel = (x: number, y: number) => ({ x: w > 0 ? x / w : 0.5, y: h > 0 ? y / h : 0.5 });
    return {
      type: 'gradient',
      kind: 'linear',
      start: rel(cx - dx * half, cy - dy * half),
      end: rel(cx + dx * half, cy + dy * half),
      stops,
    } as GradientFill;
  }

  /** 描边：自己写的线（a:ln），没写时用 p:style 的 lnRef（主题的线，粗细按 1 磅） */
  private stroke(
    ln: XmlElement | null,
    ref: XmlElement | null,
    scope: Scope,
    size: [number, number] = [0, 0],
  ): Stroke | null {
    if (ln && child(ln, 'a:noFill')) return null;
    const width = ln?.attrs.w !== undefined ? px(intAttr(ln, 'w', 12700)) : PX_PER_PT * 0.75;
    let color: Color | null = null;
    const fill = child(ln, 'a:solidFill');
    if (fill) color = this.color(fill.children[0], scope);
    // 渐变的线（#197）：照样是渐变描边，颜色留第一个色标当退路
    const gradientEl = child(ln, 'a:gradFill');
    let gradient: GradientFill | null = null;
    if (!color && gradientEl) {
      const first = child(child(gradientEl, 'a:gsLst'), 'a:gs');
      color = this.color(first?.children[0], scope);
      const g = this.gradient(gradientEl, scope, size);
      if (g?.type === 'gradient') gradient = g;
    }
    if (!color && ref && intAttr(ref, 'idx', 0) > 0) color = this.color(ref.children[0], scope);
    if (!color) return null;
    const cap = CAPS[ln?.attrs.cap ?? ''];
    const join = child(ln, 'a:round') ? 'round' : child(ln, 'a:bevel') ? 'bevel' : undefined;
    const stroke: Stroke = {
      color,
      width: round(Math.max(0.1, width)),
      ...(gradient ? { gradient } : {}),
      ...(cap ? { cap } : {}),
      ...(join ? { join } : {}),
    };
    const dash = child(ln, 'a:prstDash')?.attrs.val;
    const pattern = dash ? DASHES[dash] : undefined;
    const out: Stroke = pattern ? { ...stroke, dash: pattern.map((d) => round(d * stroke.width)) } : stroke;
    const head = ARROWS[child(ln, 'a:headEnd')?.attrs.type ?? ''];
    const tail = ARROWS[child(ln, 'a:tailEnd')?.attrs.type ?? ''];
    return { ...out, ...(head ? { arrowStart: head } : {}), ...(tail ? { arrowEnd: tail } : {}) };
  }

  // ───────────── 图片 ─────────────

  private async blip(
    blip: XmlElement | null,
    scope: Scope,
  ): Promise<{ id: string; width: number; height: number } | null> {
    const id = blip?.attrs['r:embed'];
    const target = id ? scope.part.rels.get(id)?.target : undefined;
    if (!target) return null;
    let pending = this.images.get(target);
    if (!pending) {
      pending = (async () => {
        const bytes = this.files[target];
        if (!bytes) return null;
        const size = encodedImageSize(bytes);
        const mime = sniffImageMime(bytes);
        if (!size || !mime) {
          this.issues.images++;
          return null;
        }
        const meta = await this.assets.add(bytes, {
          mime,
          width: size.width,
          height: size.height,
          name: target.split('/').pop() ?? '',
        });
        return { id: meta.id, width: size.width, height: size.height };
      })();
      this.images.set(target, pending);
    }
    return pending;
  }

  // ───────────── 文字 ─────────────

  /**
   * 文本框（形状、表格格子里的 txBody）→ 一个文本节点：每一段（a:p）一个段落，每一段字（a:r）按自己的样式。
   * 样式一层层往上找：字自己的、段落的默认、文本框自己的列表样式、版式和母版里对应占位框的、母版的 txStyles、
   * presentation.xml 的默认文字样式。文本框的边距、自动缩小（normAutofit 的 fontScale）、竖排都算上。
   * 垂直居中、靠下：我们的文本框没有这一项，按估出来的文字高度往下挪
   */
  private async textBody(
    sp: XmlElement,
    scope: Scope,
    matrix: Matrix,
    w: number,
    h: number,
    name?: string,
    tableText?: XmlElement | null,
    cellPr?: XmlElement | null,
  ): Promise<TextNode | null> {
    const body = child(sp, 'p:txBody') ?? child(sp, 'a:txBody');
    if (!body) return null;
    const paragraphs = children(body, 'a:p');
    if (!paragraphs.some((p) => paragraphText(p).trim().length > 0)) return null;
    const inherited = this.inherited(sp, scope);
    const bodyPr = [child(body, 'a:bodyPr'), ...inherited.map((s) => path(s, 'p:txBody', 'a:bodyPr'))];
    const bodyAttr = (key: string): string | undefined => {
      for (const pr of bodyPr) if (pr?.attrs[key] !== undefined) return pr.attrs[key];
      return undefined;
    };
    const inset = (key: string, fallback: number): number => {
      const raw = cellPr
        ? cellPr.attrs[key.replace('Ins', '').replace(/^[ltrb]/, (c) => `mar${c.toUpperCase()}`)]
        : bodyAttr(key);
      return px(raw !== undefined && Number.isFinite(Number(raw)) ? Number(raw) : fallback);
    };
    const left = inset('lIns', 91440);
    const top = inset('tIns', 45720);
    const right = inset('rIns', 91440);
    const bottom = inset('bIns', 45720);
    const autofit = bodyPr.map((pr) => child(pr, 'a:normAutofit')).find((x) => x);
    const scale = autofit ? intAttr(autofit, 'fontScale', 100000) / 100000 : 1;
    const spacingReduction = autofit ? intAttr(autofit, 'lnSpcReduction', 0) / 100000 : 0;
    const wrap = bodyAttr('wrap') !== 'none';
    const vert = bodyAttr('vert');
    const vertical = vert === 'eaVert' || vert === 'vert' || vert === 'wordArtVertRtl' || vert === 'mongolianVert';
    const anchor = cellPr?.attrs.anchor ?? bodyAttr('anchor') ?? 't';

    // 文字样式的来源，从近到远（每一层取 lvlNpPr）
    const phType = placeholderOf(sp)?.attrs.type ?? (inherited.length > 0 ? 'body' : null);
    const master =
      phType === 'title' || phType === 'ctrTitle' ? 'p:titleStyle' : phType ? 'p:bodyStyle' : 'p:otherStyle';
    const lists = [
      child(body, 'a:lstStyle'),
      ...inherited.map((s) => path(s, 'p:txBody', 'a:lstStyle')),
      // 表格样式的字（颜色、粗细）：比母版、演示文稿的默认样式近，比格子里自己写的远
      tableText ?? null,
      child(scope.txStyles, master),
      scope.defaultText,
    ];
    const levelPr = (lvl: number): (XmlElement | null)[] => lists.map((l) => child(l, `a:lvl${lvl + 1}pPr`));

    let text = '';
    // 艺术字（#197）：每段字的渐变、效果（投影、发光），整段一样时用在整个文本上
    const runGradients = new Set<string>();
    const runEffects = new Set<string>();
    let gradientEl: XmlElement | null = null;
    let effectsEl: XmlElement | null = null;
    let outlined = false;
    const charStyles: (Partial<CharacterStyle> | null)[] = [];
    const paraOverrides: (ParagraphOverride | null)[] = [];
    let base: TextStyle | null = null;
    let baseColor: Color = rgba(0, 0, 0);
    let align: TextNode['align'] = 'left';
    let estimate = 0;
    /** 最长的一个断不开的词（西文、数字）按替代字体估出来有多宽 */
    let longestWord = 0;
    const contentWidth = Math.max(1, vertical ? h - top - bottom : w - left - right);

    for (const [pi, p] of paragraphs.entries()) {
      const pPr = child(p, 'a:pPr');
      const lvl = Math.min(MAX_LIST_LEVEL, Math.max(0, intAttr(pPr, 'lvl', 0)));
      const levels = [pPr, ...levelPr(lvl)];
      const pAttr = (key: string): string | undefined => {
        for (const l of levels) if (l?.attrs[key] !== undefined) return l.attrs[key];
        return undefined;
      };
      const pChild = (key: string): XmlElement | null => {
        for (const l of levels) {
          const c = child(l, key);
          if (c) return c;
        }
        return null;
      };
      const defaults = levels.map((l) => child(l, 'a:defRPr'));
      const runStyle = (
        rPr: XmlElement | null,
      ): {
        style: TextStyle;
        color: Color;
        gradient: XmlElement | null;
        effects: XmlElement | null;
        outline: boolean;
      } => {
        const chain = [rPr, ...defaults];
        const attr = (key: string): string | undefined => {
          for (const c of chain) if (c?.attrs[key] !== undefined) return c.attrs[key];
          return undefined;
        };
        const sub = (key: string): XmlElement | null => {
          for (const c of chain) {
            const found = child(c, key);
            if (found) return found;
          }
          return null;
        };
        const size = (Number(attr('sz') ?? 1800) / 100) * PX_PER_PT * scale;
        const latinSpec = sub('a:latin')?.attrs.typeface;
        // 中文字体没写时跟着西文字体是标题字体还是正文字体
        const eaSpec = sub('a:ea')?.attrs.typeface ?? (latinSpec === '+mj-lt' ? '+mj-ea' : undefined);
        const latin = this.typeface(latinSpec, scope, 'latin');
        const ea = this.typeface(eaSpec, scope, 'ea');
        const pair = this.pair(latin, ea);
        // 字的填充：纯色，或者渐变（艺术字，#197：整段字一样的渐变时整段用渐变，颜色取第一个色标）；
        // 不填充、只有轮廓的字用轮廓的颜色（我们画不了字的轮廓）
        let fillEl: XmlElement | null = null;
        let gradient: XmlElement | null = null;
        let hollow = false;
        for (const c of chain) {
          const f = c?.children.find(
            (k) => k.name === 'a:solidFill' || k.name === 'a:gradFill' || k.name === 'a:noFill',
          );
          if (!f) continue;
          if (f.name === 'a:solidFill') fillEl = f;
          else if (f.name === 'a:gradFill') gradient = f;
          else hollow = true;
          break;
        }
        const outlineEl = sub('a:ln');
        const outline =
          !!outlineEl && !child(outlineEl, 'a:noFill') && outlineEl.children.some((k) => k.name.endsWith('Fill'));
        let color = fillEl
          ? this.color(fillEl.children[0], scope)
          : gradient
            ? this.color(path(gradient, 'a:gsLst', 'a:gs')?.children[0], scope)
            : hollow && outline
              ? this.color(child(outlineEl, 'a:solidFill')?.children[0], scope)
              : null;
        if (!color) {
          const fontRef = path(sp, 'p:style', 'a:fontRef');
          color =
            this.color(fontRef?.children[0], scope) ?? this.color(themeColorElement('tx1'), scope) ?? rgba(0, 0, 0);
        }
        const u = attr('u');
        const strike = attr('strike');
        const baseline = Number(attr('baseline') ?? 0);
        const spc = Number(attr('spc') ?? 0);
        const style: TextStyle = {
          fontFamily: pair,
          fontSize: round(Math.max(1, size)),
          fontWeight: truthy(attr('b')) ? 700 : 400,
          lineHeight: 1.2,
          letterSpacing: round((spc / 100) * PX_PER_PT),
          ...(truthy(attr('i')) ? { italic: true } : {}),
          ...(u && u !== 'none' ? { underline: true } : {}),
          ...(strike && strike !== 'noStrike' ? { strikethrough: true } : {}),
          ...(baseline > 0 ? { script: 'super' as const } : baseline < 0 ? { script: 'sub' as const } : {}),
        };
        return { style, color, gradient, effects: sub('a:effectLst'), outline };
      };

      // 这一段的字：a:r、a:fld 是字，a:br 换行（我们的一段里不能换行，按另起一段算）
      const pieces: { text: string; rPr: XmlElement | null }[] = [];
      for (const r of p.children) {
        if (r.name === 'a:r' || r.name === 'a:fld')
          pieces.push({ text: child(r, 'a:t')?.text ?? '', rPr: child(r, 'a:rPr') });
        else if (r.name === 'a:br') pieces.push({ text: '\v', rPr: child(r, 'a:rPr') });
      }
      if (pi > 0) {
        text += '\n';
        charStyles.push(null);
      }
      const endStyle = runStyle(child(p, 'a:endParaRPr'));
      if (!base) {
        const first = pieces.find((x) => x.text.length > 0);
        const resolved = first ? runStyle(first.rPr) : endStyle;
        base = resolved.style;
        baseColor = resolved.color;
      }
      let paraChars = 0;
      let paraWidth = 0;
      let maxSize = 0;
      let word = 0;
      for (const piece of pieces) {
        const { style, color, gradient, effects, outline } = runStyle(piece.rPr);
        if (piece.text.trim()) {
          runGradients.add(gradient ? JSON.stringify(gradient) : '');
          runEffects.add(effects ? JSON.stringify(effects) : '');
          if (gradient) gradientEl = gradient;
          if (effects) effectsEl = effects;
          if (outline) outlined = true;
        }
        maxSize = Math.max(maxSize, style.fontSize);
        const diff = styleDiff(base, baseColor, style, color);
        for (const ch of piece.text) {
          const chars = ch === '\v' ? '\n' : ch;
          text += chars;
          for (let k = 0; k < chars.length; k++) charStyles.push(diff);
          paraChars++;
          paraWidth += (isWide(ch) ? 1 : 0.55) * style.fontSize + style.letterSpacing;
          // 断不开的词：空白、中日韩的字（哪里都能断）之间的一串
          if (/\s/.test(ch) || isWide(ch)) word = 0;
          else {
            word += latinWidth(ch) * style.fontSize + style.letterSpacing;
            longestWord = Math.max(longestWord, word);
          }
        }
      }
      if (maxSize === 0) maxSize = endStyle.style.fontSize;

      // 段落样式
      const override: ParagraphOverride = {};
      const algn = pAttr('algn');
      const alignment =
        algn === 'ctr' ? 'center' : algn === 'r' ? 'right' : algn === 'just' || algn === 'dist' ? 'justify' : 'left';
      if (pi === 0) align = alignment;
      else if (alignment !== align) override.align = alignment;
      const lnSpc = pChild('a:lnSpc');
      let lineHeight = 1.2;
      if (lnSpc) {
        const pct = child(lnSpc, 'a:spcPct');
        const pts = child(lnSpc, 'a:spcPts');
        if (pct) lineHeight = 1.2 * (intAttr(pct, 'val', 100000) / 100000);
        else if (pts && maxSize > 0) lineHeight = ((intAttr(pts, 'val', 0) / 100) * PX_PER_PT) / maxSize;
      }
      lineHeight = Math.max(0.5, Math.min(10, lineHeight * (1 - spacingReduction)));
      if (Math.abs(lineHeight - 1.2) > 1e-3) override.lineHeight = round(lineHeight);
      const spacing = (key: string): number => {
        const el = pChild(key);
        const pts = child(el, 'a:spcPts');
        if (pts) return round((intAttr(pts, 'val', 0) / 100) * PX_PER_PT);
        const pct = child(el, 'a:spcPct');
        if (pct) return round((intAttr(pct, 'val', 0) / 100000) * maxSize * 1.2);
        return 0;
      };
      const before = spacing('a:spcBef');
      const after = spacing('a:spcAft');
      if (before > 0) override.spaceBefore = before;
      if (after > 0) override.spaceAfter = after;
      const marL = px(Number(pAttr('marL') ?? 0));
      const indent = px(Number(pAttr('indent') ?? 0));
      const bullet =
        pChild('a:buNone') && !child(pPr, 'a:buChar') && !child(pPr, 'a:buAutoNum')
          ? null
          : (pChild('a:buChar') ?? pChild('a:buAutoNum'));
      const listItem = bullet && paraChars > 0;
      if (listItem && bullet!.name === 'a:buChar') {
        override.list = 'bullet';
        const char = bullet!.attrs.char;
        if (char && char !== '•') override.bullet = char.slice(0, 4);
      } else if (listItem) override.list = 'number';
      if (listItem && lvl > 0) override.level = lvl;
      if (!listItem && marL > 0) override.indent = round(marL);
      if (!listItem && indent !== 0) override.firstLine = round(indent);
      paraOverrides.push(Object.keys(override).length > 0 ? override : null);

      const lines = wrap ? Math.max(1, Math.ceil(paraWidth / contentWidth)) : 1;
      estimate += lines * maxSize * lineHeight + before + after;
    }
    if (!base) return null;

    let box = vertical ? h - top - bottom : w - left - right;
    // 原文件的字体我们没有（常见的是窄的标题字体，比如 Bahnschrift SemiBold Condensed）：换成的字体更宽，
    // 一个词在原来正好放得下的框里放不下，会从中间断开（"01"断成"0"和看不见的"1"）。折行的框里最长的那个词
    // 按替代字体估出来比框宽时，按对齐方式往两边（居中）、往左（靠右）或者往右（靠左）放宽到放得下（#197）
    let shift = 0;
    if (wrap && !vertical && longestWord > box) {
      const extra = Math.ceil(longestWord - box) + 1;
      shift = align === 'center' ? -extra / 2 : align === 'right' ? -extra : 0;
      box += extra;
    }
    let dy = top;
    if (!vertical && anchor !== 't') {
      const room = h - top - bottom - estimate;
      if (room > 0) dy = top + (anchor === 'ctr' ? room / 2 : anchor === 'b' ? room : 0);
    }
    const nodeBase = { style: base, fill: solid(baseColor) } as Pick<TextNode, 'style' | 'fill'>;
    const textBox: [number, number] = [Math.max(1, box), Math.max(1, estimate)];
    const fillGradient = runGradients.size === 1 && gradientEl ? this.gradient(gradientEl, scope, textBox) : null;
    const textEffects =
      runEffects.size === 1 && effectsEl
        ? this.effects(xmlElement('p:spPr', {}, [effectsEl]), null, scope, matrix, textBox[0], textBox[1])
        : undefined;
    // 字的轮廓、变形（arch、wave 这些）画不了
    if (outlined) this.issues.effects++;
    if (bodyPr.some((pr) => child(pr, 'a:prstTxWarp') && child(pr, 'a:prstTxWarp')?.attrs.prst !== 'textNoShape')) {
      this.issues.effects++;
    }
    const spans = spansFromStyles(nodeBase, charStyles);
    const transform = vertical
      ? multiply(matrix, translation(round(w - right), round(top)))
      : multiply(matrix, translation(round(left + shift), round(dy)));
    return createNode('text', {
      parent: null,
      index: '',
      seq: this.next('text'),
      ...(name ? { name: tidyName(name) } : {}),
      transform,
      text: text.slice(0, 1_000_000),
      style: base,
      align,
      sizing: wrap || vertical ? 'fixed' : 'auto',
      size: [
        round(Math.max(1, vertical ? w - left - right : box)),
        round(Math.max(1, vertical ? box : h - top - bottom)),
      ],
      fill: solid(baseColor),
      ...(fillGradient?.type === 'gradient' ? { fillGradient } : {}),
      ...(textEffects ? { effects: textEffects } : {}),
      ...(spans ? { spans } : {}),
      ...(paraOverrides.some((o) => o) ? { paragraphs: paraOverrides } : {}),
      ...(vertical ? { vertical: true } : {}),
    });
  }

  /** "+mj-lt" 这种指向主题字体的名字换成真的字体名 */
  private typeface(name: string | undefined, scope: Scope, script: 'latin' | 'ea'): string {
    if (!name) return script === 'latin' ? scope.theme.fonts.minor.latin : scope.theme.fonts.minor.ea;
    const theme: Record<string, string> = {
      '+mj-lt': scope.theme.fonts.major.latin,
      '+mn-lt': scope.theme.fonts.minor.latin,
      '+mj-ea': scope.theme.fonts.major.ea,
      '+mn-ea': scope.theme.fonts.minor.ea,
    };
    return theme[name] ?? name;
  }

  /**
   * 原文件的字体名 → 文本样式的西文、中文字体：宿主手里有的直接用；没有的保留原名（keepMissingFonts）
   * 或者换成我们有的字体（按无衬线、衬线、等宽分类，同打开 PDF）。中文字体没写、西文字体是中文字体
   * （中文的演示文稿常常只写一个"微软雅黑"）时中文也用它
   */
  private pair(latin: string, ea: string): FontPair {
    const latinPair = this.fonts[latin ? familyCategory(latin) : 'sans'];
    const cjkPair = this.fonts[ea ? familyCategory(ea) : latin ? familyCategory(latin) : 'sans'];
    const pick = (name: string, fallback: string): string => {
      if (!name) return fallback;
      return this.options.findFont?.(name) ?? (this.options.keepMissingFonts ? name : fallback);
    };
    const cjkName = ea || (isCjkFamily(latin) ? latin : '');
    return { latin: pick(latin, latinPair.latin), cjk: pick(cjkName, cjkPair.cjk) };
  }
}

// ───────────── 小工具 ─────────────

/** 对象在幻灯片上的 id（cNvPr 的 id，动画用它指对象） */
function spidOf(item: XmlElement): string | null {
  if (item.name === 'mc:AlternateContent') {
    const choice = child(item, 'mc:Choice') ?? child(item, 'mc:Fallback');
    return choice?.children[0] ? spidOf(choice.children[0]) : null;
  }
  const nv = item.children.find((c) => c.name.startsWith('p:nv'));
  return child(nv, 'p:cNvPr')?.attrs.id ?? null;
}

/** 拼一个 XML 元素（图表的字、SmartArt 的形状要拼成文本框、形状交给同一套代码） */
function xmlElement(name: string, attrs: Record<string, string> = {}, kids: XmlElement[] = []): XmlElement {
  return { name, attrs, children: kids, text: '', content: kids };
}

/** 元素和子孙里 from 开头的名字换成 to 开头的（SmartArt 绘图的 dsp: 换成幻灯片的 p:） */
function renamePrefix(element: XmlElement, from: string, to: string): XmlElement {
  const kids = element.children.map((c) => renamePrefix(c, from, to));
  return {
    ...element,
    name: element.name.startsWith(from) ? to + element.name.slice(from.length) : element.name,
    children: kids,
    content: element.content.map((c) => (typeof c === 'string' ? c : (kids[element.children.indexOf(c)] ?? c))),
  };
}

/** 关系里的目标（相对部件所在的文件夹）换成包里的完整路径 */
function resolvePath(dir: string, target: string): string {
  const parts = (target.startsWith('/') ? target.slice(1) : dir + target).split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '..') out.pop();
    else if (part && part !== '.') out.push(part);
  }
  return out.join('/');
}

function placeholderOf(sp: XmlElement): XmlElement | null {
  return (
    path(sp, 'p:nvSpPr', 'p:nvPr', 'p:ph') ??
    path(sp, 'p:nvPicPr', 'p:nvPr', 'p:ph') ??
    path(sp, 'p:nvGraphicFramePr', 'p:nvPr', 'p:ph')
  );
}

function isPlaceholder(item: XmlElement): boolean {
  return placeholderOf(item) !== null;
}

function placeholderShapes(tree: XmlElement | null): XmlElement[] {
  return (tree?.children ?? []).filter((c) => (c.name === 'p:sp' || c.name === 'p:pic') && isPlaceholder(c));
}

/** a:xfrm → 形状自己坐标（0..w、0..h）到父坐标的变换：平移到位置，绕中心旋转、翻转 */
function frameOf(xfrm: XmlElement): { matrix: Matrix; w: number; h: number } {
  const off = child(xfrm, 'a:off');
  const ext = child(xfrm, 'a:ext');
  const x = px(intAttr(off, 'x', 0));
  const y = px(intAttr(off, 'y', 0));
  const w = px(intAttr(ext, 'cx', 0));
  const h = px(intAttr(ext, 'cy', 0));
  const angle = (intAttr(xfrm, 'rot', 0) / 60000) * (Math.PI / 180);
  const fx = xfrm.attrs.flipH === '1' ? -1 : 1;
  const fy = xfrm.attrs.flipV === '1' ? -1 : 1;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  // T(中心) · R · S(翻转) · T(-w/2, -h/2)
  const a = cos * fx;
  const b = sin * fx;
  const c = -sin * fy;
  const d = cos * fy;
  const cx = x + w / 2;
  const cy = y + h / 2;
  const m: Matrix = [a, b, c, d, cx - (a * w) / 2 - (c * h) / 2, cy - (b * w) / 2 - (d * h) / 2];
  return { matrix: m.map((v) => Math.round(v * 1e6) / 1e6) as unknown as Matrix, w, h };
}

/** 一段的纯文字 */
function paragraphText(p: XmlElement): string {
  return p.children
    .map((r) =>
      r.name === 'a:r' || r.name === 'a:fld' ? (child(r, 'a:t')?.text ?? '') : r.name === 'a:br' ? '\n' : '',
    )
    .join('');
}

function truthy(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

function hexColor(value: string | undefined): Color | null {
  if (!value || !/^[0-9a-fA-F]{6}$/.test(value)) return null;
  const n = parseInt(value, 16);
  return rgba(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

function solidOrNull(color: Color | null): Fill | null {
  return color ? solid(color) : null;
}

function mix(a: Color, b: Color, t: number): Color {
  return rgba(a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t, a.a);
}

/** 一个指向主题颜色的 schemeClr 元素 */
function themeColorElement(val: string): XmlElement {
  return { name: 'a:schemeClr', attrs: { val }, children: [], text: '', content: [] };
}

const DEFAULT_CLR_MAP: Record<string, string> = { bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' };

const PRESET_COLORS: Record<string, Color> = {
  black: rgba(0, 0, 0),
  white: rgba(1, 1, 1),
  red: rgba(1, 0, 0),
  green: rgba(0, 0.5, 0),
  blue: rgba(0, 0, 1),
  yellow: rgba(1, 1, 0),
  gray: rgba(0.5, 0.5, 0.5),
  grey: rgba(0.5, 0.5, 0.5),
};

/** 颜色的调整：亮度乘、加（HSL 里），浅一点、深一点，透明度 */
function applyModifiers(color: Color, modifiers: readonly XmlElement[]): Color {
  let { r, g, b } = color;
  let a = color.a;
  const value = (m: XmlElement): number => intAttr(m, 'val', 100000) / 100000;
  for (const m of modifiers) {
    switch (m.name) {
      case 'a:lumMod':
      case 'a:lumOff': {
        const [h, s, l] = toHsl(r, g, b);
        const next = m.name === 'a:lumMod' ? l * value(m) : l + value(m);
        [r, g, b] = fromHsl(h, s, clamp01(next));
        break;
      }
      case 'a:satMod': {
        const [h, s, l] = toHsl(r, g, b);
        [r, g, b] = fromHsl(h, clamp01(s * value(m)), l);
        break;
      }
      case 'a:tint': {
        const t = value(m);
        r = 1 - (1 - r) * t;
        g = 1 - (1 - g) * t;
        b = 1 - (1 - b) * t;
        break;
      }
      case 'a:shade': {
        const t = value(m);
        r *= t;
        g *= t;
        b *= t;
        break;
      }
      case 'a:alpha':
        a = clamp01(value(m));
        break;
    }
  }
  return rgba(clamp01(r), clamp01(g), clamp01(b), a);
}

function toHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h /= 6;
  return [h, s, l];
}

function fromHsl(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue = (t: number): number => {
    let x = t;
    if (x < 0) x += 1;
    if (x > 1) x -= 1;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  return [hue(h + 1 / 3), hue(h), hue(h - 1 / 3)];
}

/** 和这个文本框的默认样式不同的几项（相同时返回 null，同样的样式复用同一个对象由 spansFromStyles 合并） */
function styleDiff(base: TextStyle, baseColor: Color, style: TextStyle, color: Color): Partial<CharacterStyle> | null {
  const out: Partial<CharacterStyle> = {};
  if (style.fontFamily.latin !== base.fontFamily.latin || style.fontFamily.cjk !== base.fontFamily.cjk) {
    out.fontFamily = style.fontFamily;
  }
  if (style.fontSize !== base.fontSize) out.fontSize = style.fontSize;
  if (style.fontWeight !== base.fontWeight) out.fontWeight = style.fontWeight;
  if (!!style.italic !== !!base.italic) out.italic = !!style.italic;
  if (!!style.underline !== !!base.underline) out.underline = !!style.underline;
  if (!!style.strikethrough !== !!base.strikethrough) out.strikethrough = !!style.strikethrough;
  if (style.letterSpacing !== base.letterSpacing) out.letterSpacing = style.letterSpacing;
  if (style.script !== base.script) out.script = style.script;
  if (color.r !== baseColor.r || color.g !== baseColor.g || color.b !== baseColor.b || color.a !== baseColor.a) {
    out.color = color;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** 汉字、假名、全角符号：估宽度时按一个字宽 */
function isWide(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return code >= 0x2e80;
}

function tidyName(name: string): string {
  return name.slice(0, 80);
}

function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57)
    return 'image/webp';
  return null;
}

/** 虚线：实线段、空白的长度（按线宽的倍数） */
const DASHES: Record<string, number[]> = {
  dash: [4, 3],
  sysDash: [3, 1],
  dot: [1, 3],
  sysDot: [1, 1],
  dashDot: [4, 3, 1, 3],
  lgDash: [8, 3],
  lgDashDot: [8, 3, 1, 3],
  sysDashDot: [3, 1, 1, 1],
};

const ARROWS: Record<string, Stroke['arrowEnd']> = {
  triangle: 'triangle',
  stealth: 'arrow',
  arrow: 'arrow',
  oval: 'circle',
  diamond: 'diamond',
};

/**
 * 预设形状的轮廓：常用的几十种里挑了一些。adj 取调整值（十万分之一，按短边的比例），没写时用默认值。
 * 认不出的返回 null（调用方画成矩形、记一笔）
 */
function presetPath(
  kind: string,
  w: number,
  h: number,
  adj: (n: number, fallback: number) => number,
): { kind: 'rect'; radius: number } | { kind: 'ellipse' } | { kind: 'path'; data: number[]; open: boolean } | null {
  const ss = Math.min(w, h);
  const poly = (pts: [number, number][]): { kind: 'path'; data: number[]; open: boolean } => {
    const data: number[] = [];
    pts.forEach(([x, y], i) => data.push(i === 0 ? PATH_MOVE : PATH_LINE, x, y));
    data.push(PATH_CLOSE);
    return { kind: 'path', data, open: false };
  };
  switch (kind) {
    case 'rect':
    case 'flowChartProcess':
    case 'snip1Rect':
      return { kind: 'rect', radius: 0 };
    case 'roundRect':
    case 'flowChartAlternateProcess':
      return { kind: 'rect', radius: (ss * adj(1, 16667)) / 100000 };
    case 'ellipse':
    case 'flowChartConnector':
      return { kind: 'ellipse' };
    case 'arc': {
      // 弧：只描边的一段椭圆弧（adj1、adj2 是起止角，六万分之一度，顺时针，默认 270° 到 0°）
      const st = adj(1, 16200000);
      const en = adj(2, 0);
      let sweep = en - st;
      if (sweep <= 0) sweep += 21600000;
      const rx = w / 2;
      const ry = h / 2;
      const a = (st / 60000) * (Math.PI / 180);
      const data: number[] = [PATH_MOVE, rx + rx * Math.cos(a), ry + ry * Math.sin(a)];
      arcTo(data, rx + rx * Math.cos(a), ry + ry * Math.sin(a), rx, ry, st, sweep);
      return { kind: 'path', data, open: true };
    }
    case 'downArrowCallout':
    case 'upArrowCallout': {
      // 箭头标注：一个方框下面（上面）伸出一个箭头。adj1 箭杆宽、adj2 箭头宽、adj3 箭头高（按短边），adj4 方框占的高度
      const a2 = Math.min(Math.max(0, adj(2, 25000)), (50000 * w) / ss);
      const a1 = Math.min(Math.max(0, adj(1, 25000)), a2 * 2);
      const a3 = Math.min(Math.max(0, adj(3, 25000)), (100000 * h) / ss);
      const a4 = Math.min(Math.max(0, adj(4, 64977)), 100000 - (a3 * ss) / h);
      const hc = w / 2;
      const dx1 = (ss * a2) / 100000;
      const dx2 = (ss * a1) / 200000;
      const [x1, x2, x3, x4] = [hc - dx1, hc - dx2, hc + dx2, hc + dx1];
      const dy3 = (ss * a3) / 100000;
      const boxH = (h * a4) / 100000;
      if (kind === 'downArrowCallout') {
        return poly([
          [0, 0],
          [w, 0],
          [w, boxH],
          [x3, boxH],
          [x3, h - dy3],
          [x4, h - dy3],
          [hc, h],
          [x1, h - dy3],
          [x2, h - dy3],
          [x2, boxH],
          [0, boxH],
        ]);
      }
      const top = h - boxH;
      return poly([
        [0, top],
        [x2, top],
        [x2, dy3],
        [x1, dy3],
        [hc, 0],
        [x4, dy3],
        [x3, dy3],
        [x3, top],
        [w, top],
        [w, h],
        [0, h],
      ]);
    }
    case 'donut': {
      // 空心圆：外圈顺时针、里圈逆时针（非零环绕规则下中间是空的），圈的粗细按短边的比例（默认 25%）
      const d = Math.min(ss / 2, Math.max(0, (ss * adj(1, 25000)) / 100000));
      const data: number[] = [];
      ellipsePath(data, w / 2, h / 2, w / 2, h / 2, false);
      if (d < ss / 2) ellipsePath(data, w / 2, h / 2, w / 2 - d, h / 2 - d, true);
      return { kind: 'path', data, open: false };
    }
    case 'line':
    case 'straightConnector1':
    case 'bentConnector2':
    case 'bentConnector3':
    case 'curvedConnector3':
      return { kind: 'path', data: [PATH_MOVE, 0, 0, PATH_LINE, w, h], open: true };
    case 'triangle': {
      const top = (w * adj(1, 50000)) / 100000;
      return poly([
        [top, 0],
        [w, h],
        [0, h],
      ]);
    }
    case 'rtTriangle':
      return poly([
        [0, 0],
        [w, h],
        [0, h],
      ]);
    case 'diamond':
    case 'flowChartDecision':
      return poly([
        [w / 2, 0],
        [w, h / 2],
        [w / 2, h],
        [0, h / 2],
      ]);
    case 'parallelogram': {
      const off = (ss * adj(1, 25000)) / 100000;
      return poly([
        [off, 0],
        [w, 0],
        [w - off, h],
        [0, h],
      ]);
    }
    case 'trapezoid': {
      const off = (ss * adj(1, 25000)) / 100000;
      return poly([
        [off, 0],
        [w - off, 0],
        [w, h],
        [0, h],
      ]);
    }
    case 'pentagon':
    case 'homePlate': {
      if (kind === 'homePlate') {
        const tip = (ss * adj(1, 50000)) / 100000;
        return poly([
          [0, 0],
          [w - tip, 0],
          [w, h / 2],
          [w - tip, h],
          [0, h],
        ]);
      }
      return regular(5, w, h);
    }
    case 'hexagon': {
      const off = (ss * adj(1, 25000)) / 100000;
      return poly([
        [off, 0],
        [w - off, 0],
        [w, h / 2],
        [w - off, h],
        [off, h],
        [0, h / 2],
      ]);
    }
    case 'octagon': {
      const off = (ss * adj(1, 29289)) / 100000;
      return poly([
        [off, 0],
        [w - off, 0],
        [w, off],
        [w, h - off],
        [w - off, h],
        [off, h],
        [0, h - off],
        [0, off],
      ]);
    }
    case 'chevron': {
      const tip = (ss * adj(1, 50000)) / 100000;
      return poly([
        [0, 0],
        [w - tip, 0],
        [w, h / 2],
        [w - tip, h],
        [0, h],
        [tip, h / 2],
      ]);
    }
    case 'rightArrow':
    case 'leftArrow': {
      const shaft = (h * adj(1, 50000)) / 100000;
      const head = Math.min(w, (ss * adj(2, 50000)) / 100000);
      const t = (h - shaft) / 2;
      const pts: [number, number][] = [
        [0, t],
        [w - head, t],
        [w - head, 0],
        [w, h / 2],
        [w - head, h],
        [w - head, h - t],
        [0, h - t],
      ];
      return poly(kind === 'leftArrow' ? pts.map(([x, y]) => [w - x, y]) : pts);
    }
    case 'upArrow':
    case 'downArrow': {
      const shaft = (w * adj(1, 50000)) / 100000;
      const head = Math.min(h, (ss * adj(2, 50000)) / 100000);
      const l = (w - shaft) / 2;
      const pts: [number, number][] = [
        [l, h],
        [l, head],
        [0, head],
        [w / 2, 0],
        [w, head],
        [w - l, head],
        [w - l, h],
      ];
      return poly(kind === 'downArrow' ? pts.map(([x, y]) => [x, h - y]) : pts);
    }
    case 'plus':
    case 'mathPlus': {
      const t = (ss * adj(1, 25000)) / 100000;
      return poly([
        [t, 0],
        [w - t, 0],
        [w - t, t],
        [w, t],
        [w, h - t],
        [w - t, h - t],
        [w - t, h],
        [t, h],
        [t, h - t],
        [0, h - t],
        [0, t],
        [t, t],
      ]);
    }
    case 'star4':
    case 'star5':
    case 'star6':
    case 'star8': {
      const points = Number(kind.slice(4));
      const inner = adj(1, points === 5 ? 19098 : points === 4 ? 12500 : 28868) / 50000;
      const pts: [number, number][] = [];
      for (let i = 0; i < points * 2; i++) {
        const angle = -Math.PI / 2 + (i * Math.PI) / points;
        const r = i % 2 === 0 ? 1 : inner;
        pts.push([w / 2 + (Math.cos(angle) * r * w) / 2, h / 2 + (Math.sin(angle) * r * h) / 2]);
      }
      return poly(pts);
    }
    default:
      return null;
  }
}

/** 正多边形，顶点朝上，撑满外框 */
function regular(sides: number, w: number, h: number): { kind: 'path'; data: number[]; open: boolean } {
  const pts: [number, number][] = [];
  for (let i = 0; i < sides; i++) {
    const angle = -Math.PI / 2 + (i * 2 * Math.PI) / sides;
    pts.push([w / 2 + (Math.cos(angle) * w) / 2, h / 2 + (Math.sin(angle) * h) / 2]);
  }
  const data: number[] = [];
  pts.forEach(([x, y], i) => data.push(i === 0 ? PATH_MOVE : PATH_LINE, x, y));
  data.push(PATH_CLOSE);
  return { kind: 'path', data, open: false };
}

/**
 * 自定义形状的 arcTo：从当前点沿椭圆（半径 wR、hR）从 stAng 转 swAng（六万分之一度）。
 * 当前点是起点角度在椭圆上的位置，由此推出椭圆的中心；每不到 90 度一段三次曲线。返回终点
 */
/** 一个椭圆（四段三次曲线，从右边开始；reverse 是逆时针） */
function ellipsePath(data: number[], cx: number, cy: number, rx: number, ry: number, reverse: boolean): void {
  const k = 0.5522847498;
  const pts: [number, number][] = [
    [cx + rx, cy],
    [cx, cy + ry],
    [cx - rx, cy],
    [cx, cy - ry],
  ];
  const order = reverse ? [0, 3, 2, 1, 0] : [0, 1, 2, 3, 0];
  data.push(PATH_MOVE, ...pts[order[0]!]!);
  for (let i = 1; i < order.length; i++) {
    const a = pts[order[i - 1]!]!;
    const b = pts[order[i]!]!;
    // 控制点：从 a 沿切线方向（往 b 的那一个轴）、到 b 沿切线方向
    const c1: [number, number] = a[1] === cy ? [a[0], a[1] + (b[1] - a[1]) * k] : [a[0] + (b[0] - a[0]) * k, a[1]];
    const c2: [number, number] = b[1] === cy ? [b[0], b[1] + (a[1] - b[1]) * k] : [b[0] + (a[0] - b[0]) * k, b[1]];
    data.push(PATH_CUBIC, ...c1, ...c2, ...b);
  }
  data.push(PATH_CLOSE);
}

/**
 * 一个西文字符在替代字体（Arimo、Inter 这类无衬线）里大约多宽（字号的倍数）：没有字体的度量，按类别估，
 * 宁可估宽一点（放宽文本框用，只在词放不下时才放宽）
 */
function latinWidth(ch: string): number {
  if (/[0-9]/.test(ch)) return 0.58;
  if (/[MW]/.test(ch)) return 0.86;
  if (/[A-Z]/.test(ch)) return 0.7;
  if (/[mw]/.test(ch)) return 0.84;
  if (/[a-z]/.test(ch)) return 0.56;
  if (/[.,:;'!|ilI]/.test(ch)) return 0.3;
  return 0.6;
}

/** 线的端点：PowerPoint 的写法 → 我们的 */
const CAPS: Record<string, Stroke['cap']> = { rnd: 'round', sq: 'square', flat: 'butt' };

const point = (m: Matrix, p: { x: number; y: number }): { x: number; y: number } => applyPoint(m, p.x, p.y);

function applyPoint(m: Matrix, x: number, y: number): { x: number; y: number } {
  const [px2, py2] = applyToPoint(m, x, y);
  return { x: px2, y: py2 };
}

/**
 * 写 grpFill 的形状用编组的填充：纯色照用；渐变的两端（编组那一层的坐标）换到形状自己的外框里的比例，
 * 这样几个形状拼起来是一整片渐变。没有编组的填充时不填
 */
function groupFillOn(paint: GroupPaint | undefined, matrix: Matrix, w: number, h: number): Fill | null {
  if (!paint?.fill) return null;
  const fill = paint.fill;
  if (fill.type !== 'gradient' || !paint.start || !paint.end) return fill;
  const back = invert(matrix);
  if (!back || w <= 0 || h <= 0) return fill;
  const rel = (p: { x: number; y: number }) => {
    const local = point(back, p);
    return { x: Math.round((local.x / w) * 10000) / 10000, y: Math.round((local.y / h) * 10000) / 10000 };
  };
  return { ...fill, start: rel(paint.start), end: rel(paint.end) };
}

/** 投影的对齐点（缩放时不动的那一点）在形状外框里的位置 */
const ALIGN_POINT: Record<string, [number, number]> = {
  tl: [0, 0],
  t: [0.5, 0],
  tr: [1, 0],
  l: [0, 0.5],
  ctr: [0.5, 0.5],
  r: [1, 0.5],
  bl: [0, 1],
  b: [0.5, 1],
  br: [1, 1],
};

function arcTo(
  data: number[],
  x: number,
  y: number,
  wR: number,
  hR: number,
  stAng: number,
  swAng: number,
): [number, number] {
  const start = (stAng / 60000) * (Math.PI / 180);
  const sweep = (swAng / 60000) * (Math.PI / 180);
  if (wR <= 0 || hR <= 0 || sweep === 0) return [x, y];
  const cx = x - wR * Math.cos(start);
  const cy = y - hR * Math.sin(start);
  const segments = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2)));
  const step = sweep / segments;
  const k = (4 / 3) * Math.tan(step / 4);
  let a = start;
  for (let i = 0; i < segments; i++) {
    const b = a + step;
    const x0 = cx + wR * Math.cos(a);
    const y0 = cy + hR * Math.sin(a);
    const x3 = cx + wR * Math.cos(b);
    const y3 = cy + hR * Math.sin(b);
    data.push(
      PATH_CUBIC,
      x0 - k * wR * Math.sin(a),
      y0 + k * hR * Math.cos(a),
      x3 + k * wR * Math.sin(b),
      y3 - k * hR * Math.cos(b),
      x3,
      y3,
    );
    a = b;
  }
  return [cx + wR * Math.cos(start + sweep), cy + hR * Math.sin(start + sweep)];
}
