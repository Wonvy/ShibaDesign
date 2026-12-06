import type {
  Canvas,
  CanvasKit,
  Font,
  FontWeight,
  FilterMode,
  Image,
  LineMetrics,
  MipmapMode,
  Paint,
  Paragraph,
  Path,
  TextBlob,
  Typeface,
} from 'canvaskit-wasm';
import {
  AUTO_SPACE_EM,
  SCRIPT_SCALE,
  SQUEEZE_EM,
  noBreakBefore,
  squeezeIndices,
  autoSpaceGaps,
  baseCharacterStyle,
  scriptShift,
  listMarkers,
  paragraphGeometry,
  paragraphRanges,
  paragraphStyles,
  styleOfChar,
  styleRuns,
  uprightInVertical,
  type CharacterStyle,
  type ParagraphStyle,
  type DocStore,
  type NodeId,
  type Rect,
  type SolidFill,
  type TextAlign,
  type TextNode,
  type TextSpan,
  type TextStyle,
} from '@shiba/core';
import { toSkColor } from '../skia';
import { emojiSquare, isColorEmoji, isRegionalIndicator, mergeFlag, type EmojiPlace } from './emoji';
import type { FontManager } from './fonts';
import { TextPathPlacer } from './path-text';
import {
  placeTateChuYoko,
  placeVertical,
  tateChuYokoGroups,
  tateChuYokoScale,
  verticalLineRect,
  type GlyphPlace,
} from './vertical';

/** 排版一个文本节点要用到的字体：每种样式的字体家族、字重、正斜体，以及用这种样式的那些字 */
export interface TextFontRequest {
  families: string[];
  text: string;
  weight: number;
  italic: boolean;
}

/** 一个文本节点要用到哪些字体。排版和"等字体加载完"都按它来，两边才对得上 */
export function textFontRequests(node: TextNode): TextFontRequest[] {
  const request = (style: CharacterStyle, text: string): TextFontRequest => ({
    families: [style.fontFamily.latin, style.fontFamily.cjk],
    text,
    weight: style.fontWeight,
    italic: style.italic,
  });
  // 第一项是整段的默认样式，用全部文字：行高的"支柱"和空文本都靠它
  const base = baseCharacterStyle(node);
  const requests = [request(base, node.text)];
  if (node.spans) {
    for (const run of styleRuns(node)) requests.push(request(run.style, node.text.slice(run.start, run.end)));
  }
  // 列表的符号和编号，用各段第一个字的样式（和排版时一样）
  if (node.paragraphs) {
    const ranges = paragraphRanges(node.text);
    listMarkers(paragraphStyles(node)).forEach((marker, i) => {
      const range = ranges[i]!;
      if (marker) requests.push(request(range.end > range.start ? styleOfChar(node, range.start) : base, marker));
    });
  }
  return requests;
}

/** 等一个文本节点用到的字体全部加载完 */
export async function ensureTextFonts(fonts: FontManager, node: TextNode): Promise<void> {
  await Promise.all(textFontRequests(node).map((r) => fonts.ensure(r.families, r.text, r.weight, r.italic)));
}

/** 列表项前面的符号或编号：单独排成一个小段落，基线和这一段第一行对齐 */
export interface TextMarker {
  paragraph: Paragraph;
  x: number;
  y: number;
  text: string;
  style: CharacterStyle;
}

/** 排好的一段（文本里用换行分开的一段） */
export interface TextBlock {
  paragraph: Paragraph;
  /** 这一段的左上角，本地坐标 */
  x: number;
  y: number;
  /** 这一段排版用的宽度和排出来的高度 */
  width: number;
  height: number;
  /** 这一段在节点文字里的范围（字符串下标，不含换行） */
  start: number;
  end: number;
  /** 段首有首行缩进的占位符时是 1。空的一段里还有一个零宽空格 */
  shift: number;
  /**
   * 中英文空隙的占位符在排版引擎里的位置（从小到大）。占位符不是文字里的字，
   * 文字里的位置和排版引擎里的位置之间用 toEngine / toText 换算
   */
  gaps: readonly number[];
  style: ParagraphStyle;
  marker: TextMarker | null;
  /** 这一段的行（排版引擎给的，坐标和位置都是这一段自己的） */
  lines: LineMetrics[];
  /** 第一行在整个文本的行里排第几 */
  firstLine: number;
  /**
   * 每一行在这一段里的位置：排版引擎给的（行高取整过的，12 号字 1.125 倍排成 14）和精确的（按引擎给的没取整的上下沿，13.5），
   * 以及这一行的字要往下挪多少（精确的基线 − 引擎的基线）。横排时按精确的摆；竖排、沿路径时两份一样、不挪
   */
  rows: TextRow[];
}

export interface TextRow {
  engineTop: number;
  engineHeight: number;
  top: number;
  height: number;
  shift: number;
}

/**
 * 这一段里排版引擎的 y（取整过的行）换成精确的 y：落在哪一行就挪这一行的字挪的那么多（row.shift），
 * 再夹在这一行精确的范围里（引擎取整多出来的空白在基线上面，挪过去以后落在行外，夹回来）
 */
export function toExactY(block: Pick<TextBlock, 'rows'>, y: number): number {
  const { rows } = block;
  if (rows.length === 0) return y;
  let row = rows[rows.length - 1]!;
  for (const r of rows) {
    if (y < r.engineTop + r.engineHeight) {
      row = r;
      break;
    }
  }
  return Math.min(Math.max(y + row.shift, row.top), row.top + row.height);
}

/** toExactY 反过来：精确的 y 换成排版引擎的 y（点击、上下移动光标时用） */
export function toEngineY(block: Pick<TextBlock, 'rows'>, y: number): number {
  const { rows } = block;
  if (rows.length === 0) return y;
  let row = rows[rows.length - 1]!;
  for (const r of rows) {
    if (y < r.top + r.height) {
      row = r;
      break;
    }
  }
  return Math.min(Math.max(y - row.shift, row.engineTop), row.engineTop + row.engineHeight - 0.01);
}

export interface TextLayout {
  /** 每一段一个，从上到下 */
  blocks: TextBlock[];
  /**
   * 文本框的宽度：固定宽度时是设定值，自动宽度时是最宽一段（连同左右缩进）的宽度。
   * 竖排时是转过来以后的大小（宽度是所有列加起来，高度是一列的长度）
   */
  width: number;
  height: number;
  /** 文本框左边、上边在本地坐标里的位置：横排是 0；竖排时原点在右上角、列往左排，左边是 −width；沿路径时是字和路径的外框 */
  left: number;
  top: number;
  /**
   * 竖排（见 core 的 vertical.ts）。blocks、lines、lineTops 这些都是"一列是一行"横着排的排版坐标，
   * 编辑用的几何查询在 TextLayouts 里换算成本地坐标；画的时候用 placedRuns
   */
  vertical: boolean;
  /** 沿路径排列（见 path-text.ts）：排版坐标同横排，画的时候用 placedRuns，几何查询换算到路径上 */
  placer: TextPathPlacer | null;
  /** 第一行的基线（排版坐标），沿路径时它就是路径 */
  firstBaseline: number;
  /** 竖排、沿路径、按精确行高摆的横排（straight）时画的字：每个字自己摆好（转好角度）的字形块，以及下划线、删除线（本地坐标） */
  placedRuns: VerticalRun[];
  /**
   * 横排的字不用排版引擎画、按精确的行位置自己摆（见 TextBlock.rows）：行高乘字号不是整数时，引擎把每行的高度取整，
   * 行越多差得越多（8 行差 4），这时按引擎给的字形和横向位置，每一行挪到精确的位置上画
   */
  straight: boolean;
  /** 所有段落的行，位置换算成整个文本的字符下标，坐标换算成本地坐标 */
  lines: LineMetrics[];
  /** 每一行的上沿和高度（本地坐标）。光标、上下移动都按它算 */
  lineTops: number[];
  lineHeights: number[];
  /** 还有字体没加载完，当前结果可能缺字；加载完会自动重排 */
  pending: boolean;
  /**
   * 上标、下标的字：排版时按缩小的字号、透明的颜色占好位置（后面的字照常往后排，光标、选区都对），
   * 画的时候再按这里记的字形抬高或降低一截画出来。排版引擎没有"基线偏移"，只能这样做
   */
  scripts: ScriptRun[];
  /**
   * 彩色表情（见 emoji.ts）：设了彩色表情的来源时，表情的单色字形不画，换成这些位图。
   * 有彩色表情时横排的字也自己摆（straight），所以这里的位置总是和 placedRuns 一起算出来的
   */
  emoji: PlacedEmoji[];
}

/** 摆好的一个彩色表情和它的位图（位图归 TextLayouts 的缓存管，排版结果作废时不用释放） */
export interface PlacedEmoji extends EmojiPlace {
  image: Image;
  /** 取样方式（CanvasKit 的枚举，画的时候没有 CanvasKit 对象可查，排的时候放进来） */
  filter: FilterMode;
  mipmap: MipmapMode;
}

/** 竖排时的一段字：字形块已经按每个字的位置和转角摆好（本地坐标） */
export interface VerticalRun {
  blob: TextBlob | null;
  paint: Paint;
  /** 下划线、删除线：竖着的矩形（自己摆的横排是横着的） */
  lines: Rect[];
  /** 沿路径时的下划线、删除线：沿着路径弯的多边形 */
  outlines: Path[];
}

/** 一段上标或下标的字：字形、位置（本地坐标，已经挪过）、字体和颜色 */
export interface ScriptRun {
  font: Font;
  typeface: Typeface | null;
  glyphs: Uint16Array;
  positions: Float32Array;
  paint: Paint;
}

/** 把排好的文本画到画布上，原点是文本框的左上角（竖排时是右上角） */
export function drawTextLayout(canvas: Canvas, layout: TextLayout): void {
  if (layout.vertical || layout.placer || layout.straight) {
    for (const run of layout.placedRuns) {
      if (run.blob) canvas.drawTextBlob(run.blob, 0, 0, run.paint);
      for (const line of run.lines) canvas.drawRect([line.x, line.y, line.x + line.w, line.y + line.h], run.paint);
      for (const outline of run.outlines) canvas.drawPath(outline, run.paint);
    }
    drawEmoji(canvas, layout);
    return;
  }
  for (const block of layout.blocks) {
    canvas.drawParagraph(block.paragraph, block.x, block.y);
    if (block.marker) canvas.drawParagraph(block.marker.paragraph, block.marker.x, block.marker.y);
  }
  for (const run of layout.scripts) canvas.drawGlyphs(run.glyphs, run.positions, 0, 0, run.font, run.paint);
}

/** 画彩色表情：转到那个字的原点和角度上，位图铺满那个正方形（缩小时按多级纹理取样，小字也不发虚、不起锯齿） */
function drawEmoji(canvas: Canvas, layout: TextLayout): void {
  for (const emoji of layout.emoji) {
    const { image, square } = emoji;
    const cos = Math.cos(emoji.angle);
    const sin = Math.sin(emoji.angle);
    canvas.save();
    canvas.concat([cos, -sin, emoji.x, sin, cos, emoji.y, 0, 0, 1]);
    canvas.drawImageRectOptions(
      image,
      [0, 0, image.width(), image.height()],
      [square.x, square.y, square.x + square.side, square.y + square.side],
      emoji.filter,
      emoji.mipmap,
      null,
    );
    canvas.restore();
  }
}

function disposeLayout(layout: TextLayout): void {
  for (const block of layout.blocks) {
    block.paragraph.delete();
    block.marker?.paragraph.delete();
  }
  for (const run of layout.scripts) {
    run.font.delete();
    run.typeface?.delete();
    run.paint.delete();
  }
  for (const run of layout.placedRuns) {
    run.blob?.delete();
    run.paint.delete();
    for (const outline of run.outlines) outline.delete();
  }
  layout.placer?.dispose();
}

interface Entry {
  layout: TextLayout;
  // 排版结果只取决于下面这些字段。节点移动、改名、改透明度都不需要重排
  text: string;
  style: TextStyle;
  align: TextAlign;
  sizing: TextNode['sizing'];
  width: number;
  fill: SolidFill | null;
  spans: readonly TextSpan[] | undefined;
  paragraphs: TextNode['paragraphs'];
  autoSpace: boolean;
  squeeze: boolean;
  vertical: boolean;
  onPath: TextNode['onPath'];
  epoch: number;
}

const AUTO_LAYOUT_WIDTH = 1e6;

/**
 * 文本排版：把文本节点排成 Skia 段落并缓存，同时提供编辑需要的几何查询
 * （光标位置、点击位置对应的字符、选区矩形、上下行移动）。
 * 所有字符位置都是 JavaScript 字符串下标（UTF-16），坐标都是节点本地坐标。
 *
 * 每一段（用换行分开）单独排成一个 Skia 段落，按段前段后距从上往下摆：Skia 的段落样式（对齐）是整个段落共用的，
 * 也不支持缩进，所以每段各排各的。左缩进就是把这一段往右挪、排版宽度相应减小，右缩进只减小排版宽度；
 * 行高也按段（支柱和每段字的行高）；中英文之间的空隙是两个字之间的占位符；首行缩进是在段首放一个
 * 这么宽的占位符；列表的符号单独排成一个小段落，放在缩进出来的那一档里。
 */
export class TextLayouts {
  private entries = new Map<NodeId, Entry>();
  /** 正在排的是不是竖排（build 开头设，skTextStyle 用） */
  private verticalBuild = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly ck: CanvasKit,
    store: DocStore,
    readonly fonts: FontManager,
  ) {
    this.unsubscribe = store.subscribe((change) => {
      for (const patch of change.patches) {
        if (!patch.after) this.drop(patch.id);
      }
    });
  }

  get(node: TextNode): TextLayout {
    // 固定宽度时折行的宽度：横排是文本框的宽，竖排是一列的长度（文本框的高）
    const width = node.sizing === 'fixed' ? node.size[node.vertical ? 1 : 0] : 0;
    const cached = this.entries.get(node.id);
    const sameStructure =
      cached !== undefined &&
      cached.text === node.text &&
      cached.align === node.align &&
      cached.sizing === node.sizing &&
      cached.width === width &&
      cached.fill === node.fill &&
      cached.paragraphs === node.paragraphs &&
      cached.autoSpace === (node.autoSpace === true) &&
      cached.squeeze === (node.squeezePunctuation === true) &&
      cached.vertical === (node.vertical === true) &&
      cached.onPath === node.onPath;
    if (
      sameStructure &&
      cached.epoch === this.fonts.epoch &&
      cached.style === node.style &&
      cached.spans === node.spans
    ) {
      return cached.layout;
    }
    // 切换字体、字重或斜体时，新字体还没加载完就先沿用上一个完整排版：
    // 否则中间帧会用未注册进 Skia 的字体排成空白或错字，导致文本框闪一下再弹回来
    if (sameStructure && !cached.layout.pending && this.isPending(node)) {
      return cached.layout;
    }
    if (cached) disposeLayout(cached.layout);
    const layout = this.build(node);
    this.entries.set(node.id, {
      layout,
      text: node.text,
      style: node.style,
      align: node.align,
      sizing: node.sizing,
      width,
      fill: node.fill,
      spans: node.spans,
      paragraphs: node.paragraphs,
      autoSpace: node.autoSpace === true,
      squeeze: node.squeezePunctuation === true,
      vertical: node.vertical === true,
      onPath: node.onPath,
      epoch: this.fonts.epoch,
    });
    return layout;
  }

  /** 丢弃全部缓存。字体加载完成后调用 */
  clear(): void {
    for (const entry of this.entries.values()) disposeLayout(entry.layout);
    this.entries.clear();
  }

  dispose(): void {
    this.unsubscribe();
    this.clear();
    for (const cached of this.emojiImages.values()) cached.image?.delete();
    this.emojiImages.clear();
    for (const typeface of this.faceTypefaces.values()) typeface?.delete();
    this.faceTypefaces.clear();
  }

  /** 解码好的彩色表情位图，按表情缓存；PNG 换了（换了来源）时重新解码 */
  private emojiImages = new Map<string, { png: Uint8Array; image: Image | null }>();

  private emojiImage(cluster: string): Image | null {
    const png = this.fonts.emojiPng(cluster);
    if (!png) return null;
    const cached = this.emojiImages.get(cluster);
    if (cached?.png === png) return cached.image;
    cached?.image?.delete();
    const image = this.ck.MakeImageFromEncoded(png);
    this.emojiImages.set(cluster, { png, image });
    return image;
  }

  /** 认字体文件用的 Skia 字体，按字体文件缓存（syntheticStyle 用） */
  private faceTypefaces = new Map<string, Typeface | null>();

  /**
   * 自己摆字时排版引擎有没有模拟斜体、粗体：0.42 版的排版结果里不填 fakeItalic、fakeBold（见 shaped.ts），
   * 按"要斜体但用的字体文件不是斜体""要的字重至少 600、比字体文件重 200 以上"推断，和导出时一样。
   * 用的是哪个文件：这段字的字形编号和候选文件里一样的那个（先比按区间该用的分片，再比这几个家族已加载的全部分片）
   */
  private syntheticStyle(
    typeface: Typeface | null,
    chars: string,
    style: CharacterStyle,
  ): { italic: boolean; bold: boolean } {
    const none = { italic: false, bold: false };
    if (!typeface || !chars || (!style.italic && style.fontWeight < 600)) return none;
    const families = [style.fontFamily.latin, style.fontFamily.cjk];
    const actual = typeface.getGlyphIDs(chars);
    const candidates = [
      ...this.fonts
        .resolve(families, chars, style.fontWeight, style.italic)
        .names.map((name) => this.fonts.loadedFace(name, style.fontWeight, style.italic)),
      ...this.fonts.loadedFaces(families, style.fontWeight, style.italic),
    ];
    for (const face of candidates) {
      if (!face) continue;
      if (!this.faceTypefaces.has(face.key)) {
        this.faceTypefaces.set(face.key, this.ck.Typeface.MakeTypefaceFromData(face.bytes.slice(0)));
      }
      const ids = this.faceTypefaces.get(face.key)?.getGlyphIDs(chars);
      if (!ids || ids.length !== actual.length || ids.some((id, i) => id !== actual[i])) continue;
      return {
        italic: style.italic && !face.italic,
        bold: style.fontWeight >= 600 && style.fontWeight - face.weight >= 200,
      };
    }
    return none;
  }

  /** 文字里有没有要画成彩色的表情（包括列表符号） */
  private hasColorEmoji(node: TextNode, blocks: readonly TextBlock[]): boolean {
    if (!this.fonts.colorEmoji) return false;
    return isColorEmoji(node.text) || blocks.some((block) => block.marker && isColorEmoji(block.marker.text));
  }

  // ───────────── 编辑用的几何查询 ─────────────

  /** 光标在某个字符位置时的矩形（宽度为 0；竖排时是横着的，高度为 0） */
  caretRect(node: TextNode, offset: number): Rect {
    const layout = this.get(node);
    return toLocalRect(layout, this.engineCaret(node, layout, offset));
  }

  /**
   * 光标画成的线段（本地坐标的两个点）。横排是竖线，竖排是横线，沿路径时垂直于路径。
   * 编辑时画光标用它；caretRect 是它的外框（放输入法候选框、记住横向位置用）
   */
  caretShape(node: TextNode, offset: number): [{ x: number; y: number }, { x: number; y: number }] {
    const layout = this.get(node);
    const rect = this.engineCaret(node, layout, offset);
    return [toLocalPoint(layout, rect.x, rect.y), toLocalPoint(layout, rect.x, rect.y + rect.h)];
  }

  /** 一段选区画成的多边形（本地坐标），每行一个或多个；沿路径时跟着路径弯 */
  selectionShapes(node: TextNode, start: number, end: number): { x: number; y: number }[][] {
    const layout = this.get(node);
    return this.engineRects(node, layout, start, end).map((rect) => toLocalPolygon(layout, rect));
  }

  /** 光标在排版坐标里的矩形 */
  private engineCaret(node: TextNode, layout: TextLayout, offset: number): Rect {
    const block = blockAt(layout.blocks, offset);
    const local = toEngine(block, offset);
    const line = lineAt(block.lines, local);
    const index = line ? block.firstLine + line.lineNumber : -1;
    const top = layout.lineTops[index] ?? block.y;
    const height = layout.lineHeights[index] ?? block.height;
    const { ck } = this;
    /** 一段字符（整个文本的下标）左边或右边的横坐标，这一段自己的坐标 */
    const edge = (from: number, to: number, side: 'left' | 'right'): number | null => {
      const rects = block.paragraph.getRectsForRange(
        toEngine(block, from),
        toEngine(block, to),
        ck.RectHeightStyle.Max,
        ck.RectWidthStyle.Tight,
      );
      const rect = side === 'left' ? rects[0] : rects[rects.length - 1];
      return rect ? (side === 'left' ? rect.rect[0]! : rect.rect[2]!) : null;
    };

    let x: number | null = null;
    if (offset > block.start && line && local > line.startIndex)
      x = edge(prevBoundary(node.text, offset), offset, 'right');
    else if (offset < block.end) x = edge(offset, nextBoundary(node.text, offset), 'left');
    // 空的一段：有首行缩进时光标在占位符后面，否则按对齐方式
    if (x === null && block.shift > 0) x = block.paragraph.getRectsForPlaceholders()[0]?.rect[2] ?? null;
    x ??= line ? line.left : alignedStart(block.style.align, block.width);
    return { x: block.x + x, y: top, w: 0, h: height };
  }

  /** 本地坐标里的一个点最接近哪个字符位置 */
  offsetAt(node: TextNode, localX: number, localY: number): number {
    const layout = this.get(node);
    if (layout.placer) return this.nearestOffset(node, layout, localX, localY);
    const { blocks } = layout;
    const x = layout.vertical ? localY : localX;
    const y = layout.vertical ? -localX : localY;
    // 落在段与段之间的空隙里时，算离得近的那一段
    let block = blocks[blocks.length - 1]!;
    for (let i = 0; i < blocks.length; i++) {
      const current = blocks[i]!;
      const next = blocks[i + 1];
      const bottom = next ? (current.y + current.height + next.y) / 2 : Infinity;
      if (y < bottom) {
        block = current;
        break;
      }
    }
    if (block.lines.length === 0) return block.start;
    const inBlock = Math.min(Math.max(y - block.y, 0), Math.max(0, block.height - 0.01));
    const pos = block.paragraph.getGlyphPositionAtCoordinate(x - block.x, toEngineY(block, inBlock)).pos;
    return toText(block, pos);
  }

  /**
   * 沿路径排列时点击的位置：路径弯来弯去，没法直接换算回排版坐标，
   * 就挨个看每个字符位置的光标中点，取离这个点最近的
   */
  private nearestOffset(node: TextNode, layout: TextLayout, x: number, y: number): number {
    let best = 0;
    let bestDistance = Infinity;
    for (let offset = 0; offset <= node.text.length; offset = nextBoundary(node.text, offset)) {
      const rect = this.engineCaret(node, layout, offset);
      const p = toLocalPoint(layout, rect.x, rect.y + rect.h / 2);
      const distance = Math.hypot(p.x - x, p.y - y);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = offset;
      }
      if (offset >= node.text.length) break;
    }
    return best;
  }

  /** 一段字符范围覆盖的矩形，每行一个或多个 */
  selectionRects(node: TextNode, start: number, end: number): Rect[] {
    const layout = this.get(node);
    return this.engineRects(node, layout, start, end).map((rect) => toLocalRect(layout, rect));
  }

  /** 一段字符范围在排版坐标里覆盖的矩形 */
  private engineRects(node: TextNode, layout: TextLayout, start: number, end: number): Rect[] {
    if (start === end) return [];
    const { ck } = this;
    const from = Math.min(start, end);
    const to = Math.max(start, end);
    const rects: Rect[] = [];
    for (const block of layout.blocks) {
      const a = Math.max(from, block.start);
      const b = Math.min(to, block.end);
      if (a >= b) continue;
      for (const { rect } of block.paragraph.getRectsForRange(
        toEngine(block, a),
        toEngine(block, b),
        ck.RectHeightStyle.Max,
        ck.RectWidthStyle.Tight,
      )) {
        // 排版引擎的行是取整过的：换到精确的行位置上
        const top = toExactY(block, rect[1]!);
        rects.push({
          x: block.x + rect[0]!,
          y: block.y + top,
          w: rect[2]! - rect[0]!,
          h: toExactY(block, rect[3]!) - top,
        });
      }
    }
    return rects;
  }

  /**
   * 光标换到上一行或下一行（竖排时是右边或左边的一列）后的字符位置。
   * x 是希望保持的位置：横排是本地坐标的 x，竖排是本地坐标的 y（沿着列）
   */
  verticalMove(node: TextNode, offset: number, direction: -1 | 1, desired: number): number {
    const layout = this.get(node);
    // 沿路径时各行平行地沿着路径排，按这一行里的位置（排版坐标）走
    const x = layout.placer ? this.engineCaret(node, layout, offset).x : desired;
    const block = blockAt(layout.blocks, offset);
    const line = lineAt(block.lines, toEngine(block, offset));
    if (!line) return offset;
    const target = block.firstLine + line.lineNumber + direction;
    if (target < 0) return 0;
    if (target >= layout.lines.length) return node.text.length;
    const targetBlock = layout.blocks.find((b) => target >= b.firstLine && target < b.firstLine + b.lines.length)!;
    const middle = layout.lineTops[target]! + layout.lineHeights[target]! / 2;
    const pos = targetBlock.paragraph.getGlyphPositionAtCoordinate(
      x - targetBlock.x,
      toEngineY(targetBlock, middle - targetBlock.y),
    ).pos;
    return toText(targetBlock, pos);
  }

  /**
   * 某个字符位置所在的那一行（按画面上折出来的行，不是按换行符分的段）的开头和结尾，Home / End 用。
   * 结尾不含行尾折行处的空格（光标放在空格后面会显示到下一行的开头）；段落的最后一行到这一段的末尾
   */
  lineRange(node: TextNode, offset: number): { start: number; end: number } {
    const layout = this.get(node);
    const block = blockAt(layout.blocks, offset);
    const line = lineAt(block.lines, toEngine(block, offset));
    if (!line) return { start: block.start, end: block.end };
    const last = line.lineNumber === block.lines.length - 1;
    return {
      start: toText(block, line.startIndex),
      end: last ? block.end : Math.max(toText(block, line.startIndex), toText(block, line.endExcludingWhitespaces)),
    };
  }

  /** 某个字符位置所在的词，双击选词用 */
  wordAt(node: TextNode, offset: number): { start: number; end: number } {
    const block = blockAt(this.get(node).blocks, offset);
    if (block.end === block.start) return { start: block.start, end: block.start };
    const range = block.paragraph.getWordBoundary(toEngine(block, Math.min(offset, block.end - 1)));
    return { start: toText(block, range.start), end: toText(block, range.end) };
  }

  private drop(id: NodeId): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    disposeLayout(entry.layout);
    this.entries.delete(id);
  }

  /** 触发这个节点需要的全部字体加载，返回是否还有字体在加载中 */
  private isPending(node: TextNode): boolean {
    let pending = false;
    for (const r of textFontRequests(node)) {
      if (this.fonts.resolve(r.families, r.text, r.weight, r.italic).pending) pending = true;
    }
    return pending;
  }

  private build(node: TextNode): TextLayout {
    const { ck, fonts } = this;
    const { style } = node;
    let pending = false;
    // 竖排：标点换成竖排的字形（字体的 vert 特性），见 skTextStyle
    this.verticalBuild = node.vertical === true && !node.onPath;
    const resolve = (s: CharacterStyle, text: string): string[] => {
      const resolved = fonts.resolve([s.fontFamily.latin, s.fontFamily.cjk], text, s.fontWeight, s.italic);
      if (resolved.pending) pending = true;
      return resolved.names;
    };
    const base = baseCharacterStyle(node);
    const baseNames = resolve(base, node.text);
    const runs = styleRuns(node);

    // 不同字体的上下沿比例不一样，中英文混排的行会比纯中文的行高出几个像素。
    // 用"支柱"把每一行的高度强制成 字号 × 行高，行距才均匀。
    // 但有字比默认字号大时不能强制，否则大字的行会和上下行叠在一起：这时支柱只是最小行高，行跟着大字长高
    const forced = runs.every((run) => run.style.fontSize <= style.fontSize + 1e-6);
    // 每段可以有自己的行高，支柱也按段走
    const strutStyle = (lineHeight: number) => ({
      strutEnabled: true,
      fontFamilies: baseNames,
      fontSize: style.fontSize,
      heightMultiplier: lineHeight,
      halfLeading: true,
      forceStrutHeight: forced,
    });
    const ranges = paragraphRanges(node.text);
    const styles = paragraphStyles(node);
    const markers = listMarkers(styles);
    // 中英文之间的空隙：在两个字之间放一个这么宽、不占高度的占位符（键是占位符前面那个字的结尾位置）。
    // 不用加字距的办法：排版引擎给行首的字加字距时会把整行往右推半个字距
    const gapWidths = new Map<number, number>();
    if (node.autoSpace) {
      for (const gap of autoSpaceGaps(node.text)) {
        gapWidths.set(gap.index + gap.length, styleOfChar(node, gap.index).fontSize * AUTO_SPACE_EM);
      }
    }

    // 标点挤压：连着的两个全角标点里前一个的位置；行首禁则：要在前面放连接符（U+2060）的位置
    const squeezable = node.squeezePunctuation ? squeezeIndices(node.text) : [];
    const joins = noBreakBefore(node.text);

    /**
     * 排一段的段落（还没定宽度）。skip 里的空隙不放、noSqueeze 里的标点不挤（正好在那里折行的）。
     * 返回段落、首行缩进占位符的个数、所有不是文字的位置（占位符、连接符，在排版引擎里的位置）、
     * 空隙占位符在排版引擎里和文字里的位置、挤了哪些标点
     */
    const buildParagraph = (
      range: { start: number; end: number },
      paragraphStyle: (typeof styles)[number],
      geometry: ReturnType<typeof paragraphGeometry>,
      skip: ReadonlySet<number>,
      noSqueeze: ReadonlySet<number>,
    ) => {
      const builder = ck.ParagraphBuilder.MakeFromFontProvider(
        new ck.ParagraphStyle({
          textAlign: toSkAlign(ck, paragraphStyle.align),
          strutStyle: strutStyle(paragraphStyle.lineHeight),
          textStyle: this.skTextStyle(base, baseNames, paragraphStyle.lineHeight),
          // 排版引擎默认把每行的宽度向上取整再判断放不放得下（Flutter 留下来的做法），宽度正好等于一行字长的文本框
          // （打开 PDF 时文本框的宽度就是最长那一行）会把这一行的最后一个词挤到下一行。按实际宽度判断
          applyRoundingHack: false,
        }),
        fonts.provider,
      );
      let shift = 0;
      if (geometry.firstLine > 0 && range.start === paragraphStart(range.start)) {
        // 首行缩进：段首放一个这么宽、不占高度的占位符
        builder.addPlaceholder(geometry.firstLine, 0, ck.PlaceholderAlignment.Baseline, ck.TextBaseline.Alphabetic, 0);
        shift = 1;
      }
      const gapEngine: number[] = [];
      const gapText: number[] = [];
      const extras: number[] = [];
      const inside = (at: number): boolean => at > range.start && at < range.end;
      const cuts = [...gapWidths.keys()].filter((at) => inside(at) && !skip.has(at));
      const cutSet = new Set(cuts);
      const joinSet = new Set(joins.filter(inside));
      const squeezed = squeezable.filter((at) => at >= range.start && at + 1 < range.end && !noSqueeze.has(at));
      const squeezeSet = new Set(squeezed);
      // 样式要断开的地方：空隙、连接符、挤压的标点（单独成一段，前后都断）
      const breaks = new Set([...cutSet, ...joinSet, ...squeezed, ...squeezed.map((at) => at + 1)]);
      let engine = shift;
      if (node.spans || breaks.size > 0) {
        // 按样式分段，再在空隙处切开、放占位符
        const pieces = node.spans ? runs : [{ start: 0, end: node.text.length, style: base }];
        for (const run of pieces) {
          const from = Math.max(run.start, range.start);
          const to = Math.min(run.end, range.end);
          let at = from;
          while (at < to) {
            if (cutSet.has(at) && !gapText.includes(at)) {
              builder.addPlaceholder(
                gapWidths.get(at)!,
                0,
                ck.PlaceholderAlignment.Baseline,
                ck.TextBaseline.Alphabetic,
                0,
              );
              gapEngine.push(engine);
              gapText.push(at);
              extras.push(engine);
              engine += 1;
            }
            let next = at + 1;
            while (next < to && !breaks.has(next)) next++;
            const text = node.text.slice(at, next);
            let style = run.style;
            // 纵中横（竖排时）：三个字以上按字数缩小，整组大约一个字宽
            if (node.vertical && style.tcy) {
              style = {
                ...style,
                fontSize: style.fontSize * tateChuYokoScale([...node.text.slice(run.start, run.end)].length),
              };
            }
            // 挤压：这个标点的字距减半个字，后面的字往前挪（字本身不动，见 architecture.md 的"标点挤压"）
            if (squeezeSet.has(at))
              style = { ...style, letterSpacing: style.letterSpacing - SQUEEZE_EM * style.fontSize };
            builder.pushStyle(
              new ck.TextStyle(this.skTextStyle(style, resolve(style, text), paragraphStyle.lineHeight)),
            );
            // 行首禁则：这个字前面放一个不可断的连接符（不占宽度），排版引擎就不会在它前面折行
            if (joinSet.has(at)) {
              builder.addText('\u2060');
              extras.push(engine);
              engine += 1;
            }
            builder.addText(text);
            builder.pop();
            engine += text.length;
            at = next;
          }
        }
      } else if (range.end > range.start) {
        builder.addText(node.text.slice(range.start, range.end));
      }
      // 空的一段排版引擎不给行，也没有高度：放一个零宽空格，这一段就有一行的高度和光标位置。
      // 它在排版引擎里占一个位置，但换算回文字下标时都夹到这一段的范围（空）里
      if (range.end === range.start) builder.addText('\u200b');
      const paragraph = builder.build();
      builder.delete();
      return { paragraph, shift, gaps: extras, gapEngine, gapText, squeezed };
    };

    /** 文字位置所在的那一段的开头 */
    const paragraphStart = (offset: number): number => node.text.lastIndexOf('\n', offset - 1) + 1;

    /**
     * 排一块（一段，或者悬挂缩进时一段的第一行、其余几行）：按 width 排，再把正好在折行处的空隙、挤压去掉重排
     * （折行处本来就不需要空隙；挤压的标点落在行首会被排版引擎往左推、落在行尾时和下一行的标点之间也没什么可挤的）。
     * 去掉以后宽度刚好够、又排回同一行的就不加了：放回去又会在这里折行
     */
    const layoutPiece = (
      range: { start: number; end: number },
      paragraphStyle: (typeof styles)[number],
      geometry: ReturnType<typeof paragraphGeometry>,
      width: number,
      prebuilt: ReturnType<typeof buildParagraph> | null,
    ) => {
      let built = prebuilt ?? buildParagraph(range, paragraphStyle, geometry, new Set(), new Set());
      const skip = new Set<number>();
      const noSqueeze = new Set<number>();
      for (let round = 0; round < 3; round++) {
        built.paragraph.layout(width);
        let changed = false;
        const at = (engineIndex: number): number =>
          toText({ start: range.start, end: range.end, shift: built.shift, gaps: built.gaps }, engineIndex);
        for (const line of built.paragraph.getLineMetrics()) {
          if (line.lineNumber > 0) {
            const k = built.gapEngine.findIndex((gap) => gap === line.startIndex || gap === line.startIndex - 1);
            if (k >= 0 && !skip.has(built.gapText[k]!)) {
              skip.add(built.gapText[k]!);
              changed = true;
            }
          }
          // 挤压的标点在行首，或者是一行的最后一个字
          for (const pos of built.squeezed) {
            const start = at(line.startIndex);
            const last = at(line.endExcludingWhitespaces) - 1;
            if ((line.lineNumber > 0 && pos === start) || pos === last) {
              if (!noSqueeze.has(pos)) {
                noSqueeze.add(pos);
                changed = true;
              }
            }
          }
        }
        if (!changed) break;
        built.paragraph.delete();
        built = buildParagraph(range, paragraphStyle, geometry, skip, noSqueeze);
      }
      built.paragraph.layout(width);
      return built;
    };

    const drafts = ranges.map((range, i) => {
      const paragraphStyle = styles[i]!;
      const geometry = paragraphGeometry(paragraphStyle, style.fontSize);
      const built = buildParagraph(range, paragraphStyle, geometry, new Set(), new Set());
      // 悬挂缩进（负的首行缩进）：第一行往左伸出去这么多，但不超出文本框的左边
      const hang = geometry.firstLine < 0 ? Math.min(-geometry.firstLine, geometry.left) : 0;
      return { built, range, style: paragraphStyle, geometry, hang, markerText: markers[i] ?? null };
    });

    let width: number;
    // 沿路径排列不折行
    if (node.sizing === 'fixed' && !node.onPath) {
      width = Math.max(1, node.size[node.vertical ? 1 : 0]);
    } else {
      // 先用极大的宽度排一次量出最宽的一段，再按这个宽度重排，这样居中和右对齐才有意义
      let widest = 0;
      for (const draft of drafts) {
        draft.built.paragraph.layout(AUTO_LAYOUT_WIDTH);
        widest = Math.max(
          widest,
          draft.geometry.left - draft.hang + draft.built.paragraph.getLongestLine() + draft.geometry.right,
        );
      }
      width = Math.ceil(widest) + 1;
    }

    const blocks: TextBlock[] = [];
    const lines: LineMetrics[] = [];
    const lineTops: number[] = [];
    const lineHeights: number[] = [];
    let y = 0;
    drafts.forEach((draft, i) => {
      const { geometry, hang } = draft;
      const blockWidth = Math.max(1, width - geometry.left - geometry.right);
      // 一段排成一块；悬挂缩进时第一行单独一块（往左伸出去、宽出这么多），其余几行一块。
      // 排版引擎不支持每行不同的缩进，只能拆开排：先按第一行的宽度排一次找出第一行在哪里断
      type Piece = {
        built: ReturnType<typeof buildParagraph>;
        range: { start: number; end: number };
        x: number;
        width: number;
      };
      let pieces: Piece[];
      if (hang > 0 && draft.range.end > draft.range.start) {
        const first = layoutPiece(draft.range, draft.style, geometry, blockWidth + hang, draft.built);
        const metrics = first.paragraph.getLineMetrics();
        if (metrics.length > 1) {
          const cut = toText(
            { start: draft.range.start, end: draft.range.end, shift: first.shift, gaps: first.gaps },
            metrics[0]!.endIndex,
          );
          first.paragraph.delete();
          const head = { start: draft.range.start, end: cut };
          const rest = { start: cut, end: draft.range.end };
          pieces = [
            {
              built: layoutPiece(head, draft.style, geometry, blockWidth + hang, null),
              range: head,
              x: geometry.left - hang,
              width: blockWidth + hang,
            },
            {
              built: layoutPiece(rest, draft.style, geometry, blockWidth, null),
              range: rest,
              x: geometry.left,
              width: blockWidth,
            },
          ];
        } else {
          pieces = [{ built: first, range: draft.range, x: geometry.left - hang, width: blockWidth + hang }];
        }
      } else {
        pieces = [
          {
            built: layoutPiece(draft.range, draft.style, geometry, blockWidth, draft.built),
            range: draft.range,
            x: geometry.left,
            width: blockWidth,
          },
        ];
      }
      pieces.forEach((piece, k) => {
        if (k === 0 && i > 0) y += drafts[i - 1]!.style.spaceAfter + draft.style.spaceBefore;
        const { built } = piece;
        const metrics = built.paragraph.getLineMetrics();
        // 横排：按引擎给的没取整的上下沿重新摆每一行（见 TextBlock.rows）；竖排、沿路径照引擎的
        const exact = !node.vertical && !node.onPath;
        const rows: TextRow[] = [];
        let engineTop = 0;
        let exactTop = 0;
        for (const line of metrics) {
          const engineHeight = line.height;
          // 精确的行高：支柱把每行强制成一样高时是 字号 × 这一段的行高；否则是引擎给的没取整的上下沿
          const height = !exact
            ? engineHeight
            : forced
              ? style.fontSize * draft.style.lineHeight
              : Math.max(0.01, line.ascent + line.descent);
          // 引擎取整多出来（或少掉）的高度都在基线上面：精确的基线 = 精确的上沿 +（引擎的基线 − 引擎的上沿 − 取整差）
          const rounding = engineHeight - height;
          rows.push({
            engineTop,
            engineHeight,
            top: exact ? exactTop : engineTop,
            height,
            shift: exact ? exactTop - engineTop - rounding : 0,
          });
          engineTop += engineHeight;
          exactTop += height;
        }
        const height = exact && metrics.length > 0 ? exactTop : built.paragraph.getHeight();
        const block: TextBlock = {
          paragraph: built.paragraph,
          x: piece.x,
          y,
          width: piece.width,
          height,
          start: piece.range.start,
          end: piece.range.end,
          shift: built.shift,
          gaps: built.gaps,
          style: draft.style,
          marker: null,
          lines: metrics,
          firstLine: lines.length,
          rows,
        };
        // 竖排、沿路径：行高被强制成一样时每行等分这一块的高度；否则按各行自己的高度（排版引擎给的是取整过的，按总高度缩放回去）。
        // 横排按精确的行位置
        const raw = metrics.map((line) => (forced ? 1 : Math.max(1, line.height)));
        const total = raw.reduce((sum, h) => sum + h, 0) || 1;
        let top = y;
        metrics.forEach((line, n) => {
          const h = exact ? rows[n]!.height : (raw[n]! / total) * height;
          if (exact) top = y + rows[n]!.top;
          const map = (index: number): number => toText(block, index);
          lines.push({
            ...line,
            lineNumber: lines.length,
            startIndex: map(line.startIndex),
            endIndex: map(line.endIndex),
            endExcludingWhitespaces: map(line.endExcludingWhitespaces),
            endIncludingNewline: map(line.endIncludingNewline),
            baseline: line.baseline + y + rows[n]!.shift,
            left: line.left + block.x,
          });
          lineTops.push(top);
          lineHeights.push(h);
          top += h;
        });
        if (k === 0 && draft.markerText && geometry.markerRight !== null) {
          block.marker = this.marker(node, block, draft.markerText, geometry.markerRight, base, resolve);
        }
        blocks.push(block);
        y += height;
      });
    });
    if (node.onPath) {
      // 沿路径：文本框是摆好的字和路径一起的外框
      const placer = new TextPathPlacer(ck, node.onPath);
      const layout: TextLayout = {
        blocks,
        width: 0,
        height: 0,
        left: 0,
        top: 0,
        vertical: false,
        placer,
        firstBaseline: lines[0]?.baseline ?? 0,
        placedRuns: [],
        straight: false,
        lines,
        lineTops,
        lineHeights,
        pending,
        scripts: [],
        emoji: [],
      };
      const box = [...placer.bounds];
      layout.placedRuns = this.placedRuns(node, layout, box);
      layout.left = box[0]!;
      layout.top = box[1]!;
      layout.width = Math.max(1, box[2]! - box[0]!);
      layout.height = Math.max(1, box[3]! - box[1]!);
      return layout;
    }
    if (node.vertical) {
      // 竖排：排出来的"宽"是一列的长度、"高"是所有列加起来；转过来以后反过来，文本框在原点左边
      const layout: TextLayout = {
        blocks,
        width: y,
        height: width,
        left: -y,
        top: 0,
        vertical: true,
        placer: null,
        firstBaseline: 0,
        placedRuns: [],
        straight: false,
        lines,
        lineTops,
        lineHeights,
        pending,
        scripts: [],
        emoji: [],
      };
      layout.placedRuns = this.placedRuns(node, layout, null);
      return layout;
    }
    // 有哪一行被引擎的取整挪开了，或者有要画成彩色的表情：横排的字也自己摆（上标、下标一起摆好，不另外画）
    const straight =
      blocks.some((block) => block.rows.some((row) => Math.abs(row.shift) > 1e-3)) || this.hasColorEmoji(node, blocks);
    const scripts = !straight && runs.some((run) => run.style.script !== 'normal') ? this.scriptRuns(node, blocks) : [];
    const layout: TextLayout = {
      blocks,
      width,
      height: y,
      left: 0,
      top: 0,
      vertical: false,
      placer: null,
      firstBaseline: 0,
      placedRuns: [],
      straight,
      lines,
      lineTops,
      lineHeights,
      pending,
      scripts,
      emoji: [],
    };
    if (straight) layout.placedRuns = this.placedRuns(node, layout, null);
    return layout;
  }

  /**
   * 竖排、沿路径时画的字：按排版引擎给的每个字的字形和位置，一个个摆到该在的位置上（见 placeGlyph），
   * 做成转好角度的字形块。颜色、上标下标、下划线删除线按这个字在节点里的样式来；列表的符号跟着它那一段的第一行。
   * 沿路径时落在路径以外的字不画，下划线删除线不画；box 给了时把摆好的每个字的格子并进去（[x0, y0, x1, y1]）
   */
  private placedRuns(node: TextNode, layout: TextLayout, box: number[] | null): VerticalRun[] {
    const { ck } = this;
    const out: VerticalRun[] = [];
    const piece = (
      paragraph: Paragraph,
      text: string,
      dx: number,
      dy: number,
      firstLine: number,
      styleAt: (index: number) => CharacterStyle,
      rowShiftOf: (lineIndex: number) => number | undefined = () => 0,
    ): void => {
      const toUtf16 = utf8ToUtf16(text);
      const metrics = paragraph.getLineMetrics();
      for (const [lineIndex, line] of paragraph.getShapedLines().entries()) {
        const lineNumber = firstLine + Math.min(lineIndex, metrics.length - 1);
        const center = (layout.lineTops[lineNumber] ?? 0) + (layout.lineHeights[lineNumber] ?? 0) / 2;
        // 横排按精确的行位置：这一行的字往下挪多少（列表符号跟着它那一段的第一行）
        const rowShift = layout.straight ? (rowShiftOf(lineIndex) ?? 0) : 0;
        const baseline = (metrics[lineIndex]?.baseline ?? line.baseline) + dy + rowShift;
        for (const run of line.runs) {
          const typeface = run.typeface as Typeface | null;
          const count = run.glyphs.length;
          const first = toUtf16.get(run.offsets[0]!);
          const style = count > 0 && first !== undefined ? styleAt(first) : null;
          if (!style?.color) {
            typeface?.delete();
            continue;
          }
          const font = new ck.Font(typeface, run.size);
          // 字的位置不取整到整像素、不做字形微调（微调会把横笔挪到整像素上，竖排时字的位置不在整像素上），
          // 和转轮廓、导出的字形一样。字体没有粗体、斜体文件时排版引擎模拟的加粗、斜切照样带上
          font.setSubpixel(true);
          font.setHinting(ck.FontHinting.None);
          const fake = this.syntheticStyle(
            typeface,
            text.slice(first!, toUtf16.get(run.offsets[count]!) ?? text.length),
            style,
          );
          if (fake.bold) font.setEmbolden(true);
          if (fake.italic) font.setSkewX(-0.25);
          const fontMetrics = font.getMetrics();
          // 横躺着的字的中线在基线上方多少：上沿（负数）和下沿取平均
          const central = -(fontMetrics.ascent + fontMetrics.descent) / 2;
          const shift = scriptShift(style.script, style.fontSize);
          const xforms: number[] = [];
          const glyphs: number[] = [];
          // 竖排时两位的数字横着排成一个字（纵中横）
          const runChars: string[] = [];
          for (let i = 0; i < count; i++) {
            const from = toUtf16.get(run.offsets[i]!) ?? 0;
            runChars.push(text.slice(from, toUtf16.get(run.offsets[i + 1]!) ?? from + 1));
          }
          // 设了纵中横的字：连着的几个是一组（按每个字自己的样式认，排版引擎的一段字里可能有设了的、没设的）；
          // 别的按自动的规矩（两位的数字）
          let groups: Map<number, { start: number; count: number }> | null = null;
          if (layout.vertical) {
            groups = tateChuYokoGroups(runChars);
            const forced = runChars.map((_, i) => styleAt(toUtf16.get(run.offsets[i]!) ?? 0).tcy === true);
            for (let i = 0; i < count; i++) {
              if (!forced[i]) continue;
              let end = i;
              while (end + 1 < count && forced[end + 1]) end++;
              for (let k = i; k <= end; k++) groups.set(k, { start: i, count: end - i + 1 });
              i = end;
            }
          }
          const advanceAt = (i: number): number =>
            (run.positions[i * 2 + 2] ?? run.positions[i * 2]!) - run.positions[i * 2]!;
          const center = (layout.lineTops[lineNumber] ?? 0) + (layout.lineHeights[lineNumber] ?? 0) / 2;
          /** 第 i 个字画在哪里、转多少度 */
          const placeAt = (i: number): GlyphPlace | null => {
            const group = groups?.get(i);
            const x = run.positions[i * 2]! + dx;
            return group
              ? placeTateChuYoko(
                  run.positions[group.start * 2]! + dx,
                  Array.from({ length: group.count }, (_, k) => advanceAt(group.start + k)),
                  run.size,
                  center,
                  shift,
                )[i - group.start]!
              : layout.straight
                ? { x, y: run.positions[i * 2 + 1]! + dy + rowShift + shift, angle: 0 }
                : placeGlyph(layout, lineNumber, x, advanceAt(i), run.size, runChars[i]!, central, shift, baseline);
          };
          const squareOf = (i: number) => emojiSquare(font.getGlyphBounds([run.glyphs[i]!]), advanceAt(i), run.size);
          /** 和前一个字合成国旗、已经画了的字 */
          let merged = -1;
          for (let i = 0; i < count; i++) {
            const char = runChars[i]!;
            const advance = advanceAt(i);
            const place = placeAt(i);
            if (!place) continue;
            const cos = Math.cos(place.angle);
            const sin = Math.sin(place.angle);
            // 彩色表情：单色的字形不画，换成位图，摆在单色字形墨迹的位置上。国旗是两个字合成一个
            const flag = i !== merged && isRegionalIndicator(char) && isRegionalIndicator(runChars[i + 1]);
            const cluster = flag ? char + runChars[i + 1]! : char;
            const image =
              i !== merged && this.fonts.colorEmoji && isColorEmoji(cluster) ? this.emojiImage(cluster) : null;
            const square = image ? squareOf(i) : null;
            if (image && square) {
              const next = flag ? placeAt(i + 1) : null;
              const at = next
                ? mergeFlag({ ...place, square }, { ...next, square: squareOf(i + 1) })
                : { x: place.x, y: place.y, angle: place.angle, square };
              if (next) merged = i + 1;
              layout.emoji.push({
                cluster,
                ...at,
                image,
                filter: ck.FilterMode.Linear,
                mipmap: ck.MipmapMode.Linear,
              });
            } else if (i !== merged) {
              xforms.push(cos, sin, place.x, place.y);
              glyphs.push(run.glyphs[i]!);
            }
            if (box) {
              // 这个字的格子（字宽 × 上下沿）转过以后的四个角；表情再加上位图的正方形
              for (const [u, v] of [
                [0, fontMetrics.ascent],
                [advance, fontMetrics.ascent],
                [0, fontMetrics.descent],
                [advance, fontMetrics.descent],
                ...(square
                  ? ([
                      [square.x, square.y],
                      [square.x + square.side, square.y + square.side],
                    ] as const)
                  : []),
              ] as const) {
                const px = place.x + u * cos - v * sin;
                const py = place.y + u * sin + v * cos;
                box[0] = Math.min(box[0]!, px);
                box[1] = Math.min(box[1]!, py);
                box[2] = Math.max(box[2]!, px);
                box[3] = Math.max(box[3]!, py);
              }
            }
          }
          const blob =
            glyphs.length > 0 ? ck.TextBlob.MakeFromRSXformGlyphs(glyphs, Float32Array.from(xforms), font) : null;
          const paint = new ck.Paint();
          paint.setAntiAlias(true);
          paint.setColor(toSkColor(ck, style.color));
          const lines: Rect[] = [];
          // 横排自己摆的时候下划线、删除线也自己画：和排版引擎（以及导出时的 decorationLines）一样，
          // 粗细取字体里记的下划线粗细（没有时字号的 1/14，只有删除线时用删除线的粗细），线的中心在基线往下字体记的位置处
          // 沿路径时按同样的位置算好（排版坐标里横着的一条），再弯成沿着路径的多边形
          if ((layout.straight || layout.placer) && (style.underline || style.strikethrough)) {
            const x0 = run.positions[0]! + dx;
            const x1 = (run.positions[count * 2] ?? run.positions[count * 2 - 2]!) + dx;
            const lineBaseline = baseline + shift;
            let thickness =
              fontMetrics.underlineThickness && fontMetrics.underlineThickness > 0
                ? fontMetrics.underlineThickness
                : run.size / 14;
            if (
              style.strikethrough &&
              !style.underline &&
              fontMetrics.strikeoutThickness &&
              fontMetrics.strikeoutThickness > 0
            ) {
              thickness = fontMetrics.strikeoutThickness;
            }
            if (style.underline) {
              const position =
                fontMetrics.underlinePosition && fontMetrics.underlinePosition > 0
                  ? fontMetrics.underlinePosition
                  : thickness;
              lines.push({ x: x0, y: lineBaseline + position - thickness / 2, w: x1 - x0, h: thickness });
            }
            if (style.strikethrough) {
              const position = fontMetrics.strikeoutPosition ?? -run.size * 0.3;
              lines.push({ x: x0, y: lineBaseline + position - thickness / 2, w: x1 - x0, h: thickness });
            }
          }
          const outlines: Path[] = [];
          if (layout.placer) {
            for (const rect of lines.splice(0)) {
              const builder = new ck.PathBuilder();
              builder.addPolygon(
                toLocalPolygon(layout, rect).flatMap((p) => [p.x, p.y]),
                true,
              );
              outlines.push(builder.detachAndDelete());
            }
          }
          if (layout.vertical && (style.underline || style.strikethrough)) {
            const x0 = run.positions[0]! + dx;
            const x1 = (run.positions[count * 2] ?? run.positions[count * 2 - 2]!) + dx;
            let thickness =
              fontMetrics.underlineThickness && fontMetrics.underlineThickness > 0
                ? fontMetrics.underlineThickness
                : run.size / 14;
            if (style.strikethrough && !style.underline && fontMetrics.strikeoutThickness)
              thickness = fontMetrics.strikeoutThickness;
            const baseline = center + central + shift;
            if (style.underline) {
              const position =
                fontMetrics.underlinePosition && fontMetrics.underlinePosition > 0
                  ? fontMetrics.underlinePosition
                  : thickness;
              lines.push(verticalLineRect(x0, x1, baseline + position, thickness));
            }
            if (style.strikethrough) {
              lines.push(
                verticalLineRect(x0, x1, baseline + (fontMetrics.strikeoutPosition ?? -run.size * 0.3), thickness),
              );
            }
          }
          font.delete();
          typeface?.delete();
          out.push({ blob, paint, lines, outlines });
        }
      }
    };
    for (const block of layout.blocks) {
      if (block.marker) {
        const { marker } = block;
        piece(
          marker.paragraph,
          marker.text,
          marker.x,
          marker.y,
          block.firstLine,
          () => marker.style,
          () => block.rows[0]?.shift,
        );
      }
      if (block.end === block.start) continue;
      // 交给排版引擎的文字：占位符（首行缩进、中英文空隙）各占一个位置
      let text = node.text.slice(block.start, block.end);
      for (const at of [...(block.shift > 0 ? [0] : []), ...block.gaps])
        text = `${text.slice(0, at)}\ufffc${text.slice(at)}`;
      piece(
        block.paragraph,
        text,
        block.x,
        block.y,
        block.firstLine,
        (index) => styleOfChar(node, toText(block, index)),
        (lineIndex) => block.rows[lineIndex]?.shift,
      );
    }
    return out;
  }

  /** 排好以后找出上标、下标的字（见 TextLayout.scripts）：按排版引擎给的字形和位置，挪到抬高或降低以后的地方 */
  private scriptRuns(node: TextNode, blocks: readonly TextBlock[]): ScriptRun[] {
    const { ck } = this;
    const out: ScriptRun[] = [];
    for (const block of blocks) {
      // 交给排版引擎的文字：占位符（首行缩进、中英文空隙）各占一个位置
      let text = node.text.slice(block.start, block.end);
      for (const at of [...(block.shift > 0 ? [0] : []), ...block.gaps])
        text = `${text.slice(0, at)}\ufffc${text.slice(at)}`;
      const toUtf16 = utf8ToUtf16(text);
      for (const line of block.paragraph.getShapedLines()) {
        for (const run of line.runs) {
          const typeface = run.typeface as Typeface | null;
          const count = run.glyphs.length;
          const first = toUtf16.get(run.offsets[0]!);
          const style = count > 0 && first !== undefined ? styleOfChar(node, toText(block, first)) : null;
          if (!style || style.script === 'normal' || !style.color) {
            typeface?.delete();
            continue;
          }
          const shift = scriptShift(style.script, style.fontSize);
          const positions = Float32Array.from(run.positions.subarray(0, count * 2));
          for (let i = 0; i < count; i++) {
            positions[i * 2] = positions[i * 2]! + block.x;
            positions[i * 2 + 1] = positions[i * 2 + 1]! + block.y + shift;
          }
          const paint = new ck.Paint();
          paint.setAntiAlias(true);
          paint.setColor(toSkColor(ck, style.color));
          out.push({
            font: new ck.Font(typeface, run.size),
            typeface,
            glyphs: Uint16Array.from(run.glyphs.subarray(0, count)),
            positions,
            paint,
          });
        }
      }
    }
    return out;
  }

  /** 列表符号：用这一段第一个字的样式（不带下划线、删除线），右边缘对齐到 right，基线和第一行对齐 */
  private marker(
    node: TextNode,
    block: TextBlock,
    text: string,
    right: number,
    base: CharacterStyle,
    resolve: (style: CharacterStyle, text: string) => string[],
  ): TextMarker {
    const { ck, fonts } = this;
    const style: CharacterStyle = {
      ...(block.end > block.start ? styleOfChar(node, block.start) : base),
      underline: false,
      strikethrough: false,
    };
    const builder = ck.ParagraphBuilder.MakeFromFontProvider(
      new ck.ParagraphStyle({ textStyle: this.skTextStyle(style, resolve(style, text), block.style.lineHeight) }),
      fonts.provider,
    );
    builder.addText(text);
    const paragraph = builder.build();
    builder.delete();
    paragraph.layout(AUTO_LAYOUT_WIDTH);
    const width = paragraph.getMaxIntrinsicWidth();
    const own = paragraph.getLineMetrics()[0]?.baseline ?? 0;
    const first = (block.lines[0]?.baseline ?? own) + (block.rows[0]?.shift ?? 0);
    return { paragraph, x: right - width, y: block.y + first - own, text, style };
  }

  private skTextStyle(style: CharacterStyle, families: string[], lineHeight: number) {
    const { ck } = this;
    const decoration =
      (style.underline ? ck.UnderlineDecoration : 0) | (style.strikethrough ? ck.LineThroughDecoration : 0);
    // 上标、下标：按缩小的字号占位置，画成透明的，真正的字形另外抬高或降低画（见 TextLayout.scripts）
    const script = style.script !== 'normal';
    const color = style.color && !script ? toSkColor(ck, style.color) : ck.TRANSPARENT;
    const variations = this.fonts.variationsFor(families, style.fontWeight, style.italic);
    return {
      color,
      fontFamilies: families,
      fontSize: script ? style.fontSize * SCRIPT_SCALE : style.fontSize,
      fontStyle: {
        weight: toSkWeight(ck, style.fontWeight),
        slant: style.italic ? ck.FontSlant.Italic : ck.FontSlant.Upright,
      },
      heightMultiplier: lineHeight,
      halfLeading: true,
      letterSpacing: style.letterSpacing,
      // 竖排时标点（，。「」……）换成竖排的字形，立着画的时候位置、方向才对
      fontFeatures: this.verticalBuild ? [{ name: 'vert', value: 1 }] : [],
      // 可变字体：按字重设粗细轴，或者用系统列出的命名样子的轴值（加载时已经把文件里写的字重改成了这个字体的字重，
      // 引擎不会再模拟加粗）
      ...(variations ? { fontVariations: variations } : {}),
      decoration,
      decorationColor: color,
      decorationThickness: 1,
    };
  }
}

/**
 * 竖排、沿路径排列时一个字画在哪里、转多少度（见 vertical.ts、path-text.ts）。落在路径以外时是 null
 * @param line 这个字在第几行（整个文本的行号）
 * @param baseline 这一行的基线（排版坐标）
 */
export function placeGlyph(
  layout: TextLayout,
  line: number,
  x: number,
  advance: number,
  size: number,
  char: string,
  central: number,
  shift: number,
  baseline: number,
): GlyphPlace | null {
  if (layout.placer) return layout.placer.place(x, advance, baseline - layout.firstBaseline + shift);
  const center = (layout.lineTops[line] ?? 0) + (layout.lineHeights[line] ?? 0) / 2;
  return placeVertical(x, advance, size, uprightInVertical(char), center, central, shift);
}

/** 排版坐标里的一个点 → 本地坐标。横排不变；竖排顺时针转 90 度；沿路径时落到路径上 */
function toLocalPoint(layout: TextLayout, x: number, y: number): { x: number; y: number } {
  if (layout.placer) return layout.placer.point(x, y - layout.firstBaseline);
  if (layout.vertical) return { x: -y, y: x };
  return { x, y };
}

/** 排版坐标里的矩形 → 本地坐标。横排不变；竖排顺时针转 90 度（光标从竖线变成横线）；沿路径时取落到路径上以后的外框 */
function toLocalRect(layout: TextLayout, rect: Rect): Rect {
  if (layout.placer) {
    const corners = toLocalPolygon(layout, rect);
    const xs = corners.map((p) => p.x);
    const ys = corners.map((p) => p.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
  }
  if (!layout.vertical) return rect;
  return { x: -(rect.y + rect.h), y: rect.x, w: rect.h, h: rect.w };
}

/** 排版坐标里的矩形 → 本地坐标里的多边形。沿路径时上下两条边沿着路径取点（每 4 个单位一个） */
export function toLocalPolygon(layout: TextLayout, rect: Rect): { x: number; y: number }[] {
  const steps = layout.placer ? Math.min(200, Math.max(1, Math.ceil(rect.w / 4))) : 1;
  const top: { x: number; y: number }[] = [];
  const bottom: { x: number; y: number }[] = [];
  for (let i = 0; i <= steps; i++) {
    const x = rect.x + (rect.w * i) / steps;
    top.push(toLocalPoint(layout, x, rect.y));
    bottom.push(toLocalPoint(layout, x, rect.y + rect.h));
  }
  return [...top, ...bottom.reverse()];
}

/**
 * 文字里的位置 → 这一段在排版引擎里的位置：跳过段首的首行缩进占位符和中英文空隙的占位符。
 * 正好在空隙处的位置（前一个字之后、后一个字之前）算在占位符后面
 */
export function toEngine(block: Pick<TextBlock, 'start' | 'shift' | 'gaps'>, offset: number): number {
  let pos = offset - block.start + block.shift;
  for (const gap of block.gaps) {
    if (gap <= pos) pos++;
    else break;
  }
  return pos;
}

/** 排版引擎里的位置 → 文字里的位置（夹到这一段的范围里）。落在占位符上时是它前面那个字的结尾 */
export function toText(block: Pick<TextBlock, 'start' | 'end' | 'shift' | 'gaps'>, pos: number): number {
  let before = 0;
  for (const gap of block.gaps) {
    if (gap < pos) before++;
    else break;
  }
  return Math.min(Math.max(block.start + pos - block.shift - before, block.start), block.end);
}

/** 字符位置所在的那一段：范围包含它的（段末算这一段）；超出时是最后一段 */
function blockAt(blocks: readonly TextBlock[], offset: number): TextBlock {
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    // 悬挂缩进把一段拆成两块，交界处的位置算在后一块（第二行）的开头，和同一块里折行处的光标一样
    if (offset < block.end || (offset === block.end && blocks[i + 1]?.start !== offset)) return block;
  }
  return blocks[blocks.length - 1]!;
}

/** 字符位置所在的行：起点不超过它的最后一行 */
function lineAt(lines: readonly LineMetrics[], offset: number): LineMetrics | null {
  let found: LineMetrics | null = null;
  for (const line of lines) {
    if (line.startIndex <= offset) found = line;
    else break;
  }
  return found;
}

/** 空文本或空行时，光标按对齐方式应该出现在哪 */
function alignedStart(align: TextAlign, width: number): number {
  if (align === 'center') return width / 2;
  if (align === 'right') return width;
  return 0;
}

/**
 * 按"字"（字素簇）切分：国旗（两个区域指示符）、带肤色的表情、用零宽连接符连起来的表情、带变体选择符的字
 * 都是几个码位合成一个字，光标不能停在它们中间（排版引擎也不给中间的位置）。没有 Intl.Segmenter 时按码位切
 */
const graphemes =
  typeof Intl !== 'undefined' && 'Segmenter' in Intl
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

/** 前一个字的起点。代理对（比如表情符号）、几个码位合成的字要整个跳过 */
export function prevBoundary(text: string, offset: number): number {
  if (offset <= 0) return 0;
  const segment = graphemes?.segment(text).containing(offset - 1);
  if (segment) return segment.index;
  const low = text.charCodeAt(offset - 1);
  const high = text.charCodeAt(offset - 2);
  const isPair = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff;
  return Math.max(0, offset - (isPair ? 2 : 1));
}

export function nextBoundary(text: string, offset: number): number {
  if (offset >= text.length) return text.length;
  const segment = graphemes?.segment(text).containing(offset);
  if (segment) return segment.index + segment.segment.length;
  const high = text.charCodeAt(offset);
  const low = text.charCodeAt(offset + 1);
  const isPair = high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
  return Math.min(text.length, offset + (isPair ? 2 : 1));
}

function toSkAlign(ck: CanvasKit, align: TextAlign) {
  switch (align) {
    case 'center':
      return ck.TextAlign.Center;
    case 'right':
      return ck.TextAlign.Right;
    case 'justify':
      return ck.TextAlign.Justify;
    default:
      return ck.TextAlign.Left;
  }
}

function toSkWeight(ck: CanvasKit, weight: number): FontWeight {
  const w = ck.FontWeight;
  const table: [number, FontWeight][] = [
    [100, w.Thin],
    [200, w.ExtraLight],
    [300, w.Light],
    [400, w.Normal],
    [500, w.Medium],
    [600, w.SemiBold],
    [700, w.Bold],
    [800, w.ExtraBold],
    [900, w.Black],
  ];
  let best = table[3]!;
  for (const entry of table) {
    if (Math.abs(entry[0] - weight) < Math.abs(best[0] - weight)) best = entry;
  }
  return best[1];
}

/** UTF-8 字节偏移 → JavaScript 字符串下标。排版引擎给的字符位置是前者 */
function utf8ToUtf16(text: string): Map<number, number> {
  const map = new Map<number, number>();
  let bytes = 0;
  let index = 0;
  for (const char of text) {
    map.set(bytes, index);
    const cp = char.codePointAt(0)!;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    index += char.length;
  }
  map.set(bytes, index);
  return map;
}
