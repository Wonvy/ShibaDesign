import { zipSync, type Zippable } from 'fflate';
import {
  isSafeLinkUrl,
  type ArrowHead,
  type Color,
  type GradientStop,
  type StrokeCap,
  type StrokeJoin,
  type TextAlign,
} from '@shiba/core';
import {
  PPTX_SHIBA_DATA_PATH,
  PPTX_SHIBA_DATA_REL,
  PPTX_SHIBA_META_PATH,
  PPTX_SHIBA_META_REL,
  pptxSlidesDigest,
} from '../embedded-shiba';
import { emu, escXml, hexRgb, hundredthPt, pct100k, pptxAngle, tag, xmlDecl } from './xml';

/**
 * 写 PPTX 文件（Office Open XML，静态内容）：
 * 每页幻灯片生成一个 slide XML，可编辑的形状、路径、文本框、图片、编组、备注、隐藏幻灯片标志（show="0"），
 * 媒体图片按内容去重存进 ppt/media/。不依赖渲染引擎。
 */

export interface PptxMedia {
  bytes: Uint8Array;
  ext: 'png' | 'jpg' | 'gif' | 'webp';
}

export interface PptxTransform {
  x: number;
  y: number;
  w: number;
  h: number;
  /** 顺时针旋转角度（度） */
  rot?: number;
  flipH?: boolean;
  flipV?: boolean;
}

export type PptxFill =
  | { kind: 'none' }
  | { kind: 'solid'; color: Color }
  | { kind: 'linear'; angle: number; stops: readonly GradientStop[] }
  | { kind: 'radial'; cx: number; cy: number; stops: readonly GradientStop[] }
  | { kind: 'image'; image: PptxMedia; alpha?: number };

export interface PptxStroke {
  fill: PptxFill;
  width: number;
  cap?: StrokeCap;
  join?: StrokeJoin;
  miterLimit?: number;
  dash?: readonly number[];
  head?: ArrowHead;
  tail?: ArrowHead;
}

export interface PptxEffect {
  type: 'dropShadow' | 'innerShadow';
  color: Color;
  x: number;
  y: number;
  blur: number;
  spread?: number;
}

export type PptxPathCmd =
  | { op: 'move'; x: number; y: number }
  | { op: 'line'; x: number; y: number }
  | { op: 'cubic'; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
  | { op: 'quad'; x1: number; y1: number; x: number; y: number }
  | { op: 'close' };

export interface PptxCustomPath {
  w: number;
  h: number;
  fill: boolean;
  cmds: readonly PptxPathCmd[];
}

export type PptxGeometry =
  | { kind: 'rect' }
  | { kind: 'roundRect'; radius: number }
  | { kind: 'ellipse' }
  | { kind: 'custom'; paths: readonly PptxCustomPath[] };

export interface PptxTextRun {
  text: string;
  latinFont: string;
  cjkFont: string;
  fontSize: number;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  letterSpacing?: number;
  script?: 'super' | 'sub';
  color?: Color | null;
  gradient?: PptxFill;
  link?: string;
}

export interface PptxParagraph {
  align: TextAlign;
  /** 行高倍数（ShibaDesign 倍数，1.2 相当于 PowerPoint 的 100%） */
  lineHeight: number;
  spaceBefore?: number;
  spaceAfter?: number;
  indent?: number;
  firstLine?: number;
  list?: 'bullet' | 'number';
  bullet?: string;
  listStart?: number;
  level?: number;
  runs: readonly PptxTextRun[];
}

export type PptxElement =
  | {
      kind: 'shape';
      name?: string;
      xfrm: PptxTransform;
      geometry: PptxGeometry;
      fill?: PptxFill;
      stroke?: PptxStroke;
      effects?: readonly PptxEffect[];
    }
  | {
      kind: 'picture';
      name?: string;
      xfrm: PptxTransform;
      image: PptxMedia;
      alpha?: number;
      crop?: { l: number; t: number; r: number; b: number };
      geometry?: PptxGeometry;
      stroke?: PptxStroke;
      effects?: readonly PptxEffect[];
    }
  | {
      kind: 'text';
      name?: string;
      xfrm: PptxTransform;
      vertical?: boolean;
      wrap: boolean;
      autoFit?: boolean;
      padding?: { l: number; t: number; r: number; b: number };
      paragraphs: readonly PptxParagraph[];
      effects?: readonly PptxEffect[];
    }
  | {
      kind: 'group';
      name?: string;
      xfrm: PptxTransform;
      childOff: { x: number; y: number };
      childExt: { w: number; h: number };
      children: readonly PptxElement[];
    };

export interface PptxSlide {
  name?: string;
  hidden?: boolean;
  notes?: string;
  background?: PptxFill | null;
  elements: readonly PptxElement[];
}

export interface PptxDeck {
  title?: string;
  creator?: string;
  width: number;
  height: number;
  slides: readonly PptxSlide[];
  /** 可选嵌入原始 .shiba 文档字节，再次用 ShibaDesign 打开时可无损还原 */
  shibaSource?: Uint8Array;
}

const NS_P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const NS_A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const NS_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const NS_CT = 'http://schemas.openxmlformats.org/package/2006/content-types';

const REL_TYPE = {
  officeDocument: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
  coreProps: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties',
  extProps: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties',
  slide: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide',
  slideMaster: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster',
  slideLayout: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout',
  theme: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme',
  presProps: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps',
  viewProps: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps',
  tableStyles: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles',
  notesMaster: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster',
  notesSlide: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide',
  image: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
  hyperlink: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
};

const MIME_MAP: Record<PptxMedia['ext'], string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

const ARROW_MAP: Record<ArrowHead, string> = {
  arrow: 'arrow',
  triangle: 'triangle',
  triangleOpen: 'arrow',
  circle: 'oval',
  circleOpen: 'oval',
  square: 'diamond',
  diamond: 'diamond',
  bar: 'none',
};

const ALIGN_MAP: Record<TextAlign, string> = {
  left: 'l',
  center: 'ctr',
  right: 'r',
  justify: 'just',
};

const enc = new TextEncoder();
const utf8 = (s: string): Uint8Array => enc.encode(s);

interface RelEntry {
  id: string;
  type: string;
  target: string;
  external?: boolean;
}

class RelBag {
  private readonly list: RelEntry[] = [];
  private next = 1;

  add(type: string, target: string, external = false): string {
    if (!external) {
      const existing = this.list.find((r) => !r.external && r.type === type && r.target === target);
      if (existing) return existing.id;
    } else {
      const existing = this.list.find((r) => r.external && r.type === type && r.target === target);
      if (existing) return existing.id;
    }
    const id = `rId${this.next++}`;
    this.list.push({ id, type, target, external });
    return id;
  }

  toXml(): string {
    const body = this.list
      .map((r) =>
        tag('Relationship', {
          Id: r.id,
          Type: r.type,
          Target: r.target,
          ...(r.external ? { TargetMode: 'External' } : {}),
        }),
      )
      .join('');
    return `${xmlDecl()}\n${tag('Relationships', { xmlns: NS_REL }, body)}`;
  }
}

function mediaHash(bytes: Uint8Array, ext: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const step = Math.max(1, Math.floor(bytes.length / 4096));
  for (let i = 0; i < bytes.length; i += step) {
    h1 = Math.imul(h1 ^ bytes[i]!, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ bytes[bytes.length - 1 - i]!, 0x85ebca6b) >>> 0;
  }
  return `${ext}:${bytes.length}:${h1.toString(16)}:${h2.toString(16)}`;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

export function writePptx(deck: PptxDeck): Uint8Array {
  if (deck.slides.length === 0) throw new Error('PPTX 至少需要一页幻灯片');
  const entries: Zippable = {};
  const mediaList: { fileName: string; ext: PptxMedia['ext']; bytes: Uint8Array }[] = [];
  const mediaBuckets = new Map<string, number[]>();
  const usedExts = new Set<PptxMedia['ext']>();

  const registerMedia = (media: PptxMedia): string => {
    const key = mediaHash(media.bytes, media.ext);
    const bucket = mediaBuckets.get(key) ?? [];
    for (const idx of bucket) {
      if (bytesEqual(mediaList[idx]!.bytes, media.bytes)) {
        return `../media/${mediaList[idx]!.fileName}`;
      }
    }
    const index = mediaList.length + 1;
    const fileName = `image${index}.${media.ext}`;
    mediaList.push({ fileName, ext: media.ext, bytes: media.bytes });
    bucket.push(index - 1);
    mediaBuckets.set(key, bucket);
    usedExts.add(media.ext);
    entries[`ppt/media/${fileName}`] = media.bytes;
    return `../media/${fileName}`;
  };

  const hasNotes = deck.slides.some((s) => (s.notes ?? '').trim().length > 0);
  const slideOverrides: string[] = [];
  const presRels = new RelBag();
  const slideIdsXml: string[] = [];

  const masterRId = presRels.add(REL_TYPE.slideMaster, 'slideMasters/slideMaster1.xml');
  presRels.add(REL_TYPE.presProps, 'presProps.xml');
  presRels.add(REL_TYPE.viewProps, 'viewProps.xml');
  presRels.add(REL_TYPE.theme, 'theme/theme1.xml');
  presRels.add(REL_TYPE.tableStyles, 'tableStyles.xml');
  const notesMasterRId = hasNotes ? presRels.add(REL_TYPE.notesMaster, 'notesMasters/notesMaster1.xml') : null;

  deck.slides.forEach((slide, i) => {
    const n = i + 1;
    // 每页各自从 2 开始分配形状 id，1 留给根 spTree
    let idSeq = 2;
    const nextId = (): number => idSeq++;
    const slidePath = `ppt/slides/slide${n}.xml`;
    const slideRels = new RelBag();
    slideRels.add(REL_TYPE.slideLayout, '../slideLayouts/slideLayout1.xml');

    const ctx: SlideContext = { rels: slideRels, registerMedia, nextId };
    const bgXml = slide.background
      ? tag('p:bg', {}, tag('p:bgPr', {}, fillXml(slide.background, ctx) + tag('a:effectLst')))
      : '';
    const shapesXml = slide.elements.map((el) => elementXml(el, ctx)).join('');
    const spTree = tag(
      'p:spTree',
      {},
      tag('p:nvGrpSpPr', {}, tag('p:cNvPr', { id: 1, name: '' }) + tag('p:cNvGrpSpPr') + tag('p:nvPr')) +
        tag(
          'p:grpSpPr',
          {},
          tag(
            'a:xfrm',
            {},
            tag('a:off', { x: 0, y: 0 }) +
              tag('a:ext', { cx: 0, cy: 0 }) +
              tag('a:chOff', { x: 0, y: 0 }) +
              tag('a:chExt', { cx: 0, cy: 0 }),
          ),
        ) +
        shapesXml,
    );
    const cSld = tag('p:cSld', slide.name ? { name: slide.name } : undefined, bgXml + spTree);
    const sld = tag(
      'p:sld',
      {
        'xmlns:a': NS_A,
        'xmlns:r': NS_R,
        'xmlns:p': NS_P,
        ...(slide.hidden ? { show: '0' } : {}),
      },
      cSld + tag('p:clrMapOvr', {}, tag('a:masterClrMapping')),
    );
    entries[slidePath] = utf8(`${xmlDecl()}\n${sld}`);
    slideOverrides.push(
      tag('Override', {
        PartName: `/${slidePath}`,
        ContentType: 'application/vnd.openxmlformats-officedocument.presentationml.slide+xml',
      }),
    );

    if ((slide.notes ?? '').trim().length > 0) {
      const notesPath = `ppt/notesSlides/notesSlide${n}.xml`;
      slideRels.add(REL_TYPE.notesSlide, `../notesSlides/notesSlide${n}.xml`);
      const notesRels = new RelBag();
      notesRels.add(REL_TYPE.slide, `../slides/slide${n}.xml`);
      notesRels.add(REL_TYPE.notesMaster, '../notesMasters/notesMaster1.xml');
      entries[`ppt/notesSlides/_rels/notesSlide${n}.xml.rels`] = utf8(notesRels.toXml());
      entries[notesPath] = utf8(notesSlideXml(slide.notes!));
      slideOverrides.push(
        tag('Override', {
          PartName: `/${notesPath}`,
          ContentType: 'application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml',
        }),
      );
    }

    entries[`ppt/slides/_rels/slide${n}.xml.rels`] = utf8(slideRels.toXml());
    const rId = presRels.add(REL_TYPE.slide, `slides/slide${n}.xml`);
    slideIdsXml.push(tag('p:sldId', { id: 256 + i, 'r:id': rId }));
  });

  // 演示文稿主文件与关系
  const rootRels = new RelBag();
  rootRels.add(REL_TYPE.officeDocument, 'ppt/presentation.xml');
  rootRels.add(REL_TYPE.coreProps, 'docProps/core.xml');
  rootRels.add(REL_TYPE.extProps, 'docProps/app.xml');
  entries['_rels/.rels'] = utf8(rootRels.toXml());

  const masterRels = new RelBag();
  masterRels.add(REL_TYPE.slideLayout, '../slideLayouts/slideLayout1.xml');
  masterRels.add(REL_TYPE.theme, '../theme/theme1.xml');
  entries['ppt/slideMasters/_rels/slideMaster1.xml.rels'] = utf8(masterRels.toXml());

  const layoutRels = new RelBag();
  layoutRels.add(REL_TYPE.slideMaster, '../slideMasters/slideMaster1.xml');
  entries['ppt/slideLayouts/_rels/slideLayout1.xml.rels'] = utf8(layoutRels.toXml());

  entries['ppt/presentation.xml'] = utf8(
    presentationXml(deck.width, deck.height, slideIdsXml.join(''), masterRId, notesMasterRId),
  );
  if (deck.shibaSource) {
    const digestEntries: Record<string, Uint8Array> = {};
    for (const [key, value] of Object.entries(entries)) {
      if (value instanceof Uint8Array) digestEntries[key] = value;
    }
    const digest = pptxSlidesDigest(digestEntries);
    // .shiba 本身已是 ZIP，按 level 0 原样写入避免二次压缩，同时在 OPC 关系与 Content_Types 中正式登记
    entries[PPTX_SHIBA_DATA_PATH] = [deck.shibaSource, { level: 0 }];
    entries[PPTX_SHIBA_META_PATH] = utf8(JSON.stringify({ version: 1, digest }));
    presRels.add(PPTX_SHIBA_DATA_REL, 'shiba/document.shiba');
    presRels.add(PPTX_SHIBA_META_REL, 'shiba/meta.json');
    slideOverrides.push(
      tag('Override', { PartName: `/${PPTX_SHIBA_DATA_PATH}`, ContentType: 'application/vnd.shibadesign' }),
      tag('Override', { PartName: `/${PPTX_SHIBA_META_PATH}`, ContentType: 'application/json' }),
    );
  }
  entries['ppt/_rels/presentation.xml.rels'] = utf8(presRels.toXml());
  entries['ppt/presProps.xml'] = utf8(presPropsXml());
  entries['ppt/viewProps.xml'] = utf8(viewPropsXml());
  entries['ppt/tableStyles.xml'] = utf8(tableStylesXml());
  entries['ppt/theme/theme1.xml'] = utf8(themeXml());
  entries['ppt/slideMasters/slideMaster1.xml'] = utf8(slideMasterXml());
  entries['ppt/slideLayouts/slideLayout1.xml'] = utf8(slideLayoutXml());

  if (hasNotes) {
    const nmRels = new RelBag();
    nmRels.add(REL_TYPE.theme, '../theme/theme1.xml');
    entries['ppt/notesMasters/_rels/notesMaster1.xml.rels'] = utf8(nmRels.toXml());
    entries['ppt/notesMasters/notesMaster1.xml'] = utf8(notesMasterXml());
    slideOverrides.push(
      tag('Override', {
        PartName: '/ppt/notesMasters/notesMaster1.xml',
        ContentType: 'application/vnd.openxmlformats-officedocument.presentationml.notesMaster+xml',
      }),
    );
  }

  entries['docProps/core.xml'] = utf8(corePropsXml(deck.title ?? 'Presentation', deck.creator ?? 'ShibaDesign'));
  entries['docProps/app.xml'] = utf8(appPropsXml(deck.slides.length));
  entries['[Content_Types].xml'] = utf8(contentTypesXml(usedExts, slideOverrides.join('')));

  return zipSync(entries, { level: 6 });
}

interface SlideContext {
  rels: RelBag;
  registerMedia(media: PptxMedia): string;
  nextId(): number;
}

const MAX_SLIDE_EMU = 51206400; // OOXML 幻灯片最大边长（56 英寸）
const MIN_SLIDE_EMU = 914400; // OOXML 幻灯片最小边长（1 英寸）

function clampInt(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, Math.round(v)));
}

/** OOXML ST_TextTypeface 最长 31 字符且不能含控制字符 */
function safeTypeface(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name
    .replace(/[\u0000-\u001f]/g, '')
    .trim()
    .slice(0, 31);
}

function gradStopsXml(stops: readonly GradientStop[]): string {
  const list =
    stops.length >= 2
      ? stops
      : stops.length === 1
        ? [
            { offset: 0, color: stops[0]!.color },
            { offset: 1, color: stops[0]!.color },
          ]
        : [
            { offset: 0, color: { r: 0, g: 0, b: 0, a: 1 } },
            { offset: 1, color: { r: 0, g: 0, b: 0, a: 1 } },
          ];
  return list.map((s) => tag('a:gs', { pos: pct100k(s.offset) }, colorXml(s.color))).join('');
}

function colorXml(color: Color): string {
  const alpha = Number.isFinite(color.a) ? Math.max(0, Math.min(1, color.a)) : 1;
  const mods = alpha < 0.9999 ? tag('a:alpha', { val: pct100k(alpha) }) : '';
  return tag('a:srgbClr', { val: hexRgb(color.r, color.g, color.b) }, mods);
}

function fillXml(fill: PptxFill | undefined, ctx: SlideContext): string {
  if (!fill) return '';
  switch (fill.kind) {
    case 'none':
      return tag('a:noFill');
    case 'solid':
      return tag('a:solidFill', {}, colorXml(fill.color));
    case 'linear': {
      const gs = gradStopsXml(fill.stops);
      return tag(
        'a:gradFill',
        { rotWithShape: '1' },
        tag('a:gsLst', {}, gs) + tag('a:lin', { ang: pptxAngle(fill.angle), scaled: '0' }),
      );
    }
    case 'radial': {
      const gs = gradStopsXml(fill.stops);
      const cx = pct100k(fill.cx);
      const cy = pct100k(fill.cy);
      const fillToRect = tag('a:fillToRect', { l: cx, t: cy, r: 100000 - cx, b: 100000 - cy });
      return tag(
        'a:gradFill',
        { rotWithShape: '1' },
        tag('a:gsLst', {}, gs) + tag('a:path', { path: 'circle' }, fillToRect),
      );
    }
    case 'image': {
      const target = ctx.registerMedia(fill.image);
      const rId = ctx.rels.add(REL_TYPE.image, target);
      const alphaMod =
        fill.alpha !== undefined && Number.isFinite(fill.alpha) && fill.alpha < 0.9999
          ? tag('a:alphaModFix', { amt: pct100k(fill.alpha) })
          : '';
      return tag(
        'a:blipFill',
        { dpi: '0', rotWithShape: '1' },
        tag('a:blip', { 'r:embed': rId }, alphaMod) + tag('a:stretch', {}, tag('a:fillRect')),
      );
    }
  }
}

function xfrmXml(xfrm: PptxTransform, extra?: string): string {
  const rot = xfrm.rot ? pptxAngle(xfrm.rot) : undefined;
  return tag(
    'a:xfrm',
    {
      ...(rot ? { rot } : {}),
      ...(xfrm.flipH ? { flipH: '1' } : {}),
      ...(xfrm.flipV ? { flipV: '1' } : {}),
    },
    tag('a:off', { x: emu(xfrm.x), y: emu(xfrm.y) }) +
      tag('a:ext', { cx: Math.max(1, emu(xfrm.w)), cy: Math.max(1, emu(xfrm.h)) }) +
      (extra ?? ''),
  );
}

function geometryXml(geom: PptxGeometry, w: number, h: number): string {
  switch (geom.kind) {
    case 'rect':
      return tag('a:prstGeom', { prst: 'rect' }, tag('a:avLst'));
    case 'roundRect': {
      const minSide = Math.max(1e-6, Math.min(w, h));
      const adj = pct100k(Math.min(0.5, Math.max(0, geom.radius / minSide)));
      return tag(
        'a:prstGeom',
        { prst: 'roundRect' },
        tag('a:avLst', {}, tag('a:gd', { name: 'adj', fmla: `val ${adj}` })),
      );
    }
    case 'ellipse':
      return tag('a:prstGeom', { prst: 'ellipse' }, tag('a:avLst'));
    case 'custom': {
      const scale = 100;
      const paths = geom.paths
        .filter((p) => p.cmds.length > 0)
        .map((p) => {
          const pw = Math.max(1, Number.isFinite(p.w) ? Math.round(p.w * scale) : 1);
          const ph = Math.max(1, Number.isFinite(p.h) ? Math.round(p.h * scale) : 1);
          const pt = (x: number, y: number) =>
            tag('a:pt', {
              x: Number.isFinite(x) ? Math.round(x * scale) : 0,
              y: Number.isFinite(y) ? Math.round(y * scale) : 0,
            });
          const cmds = p.cmds
            .map((cmd) => {
              switch (cmd.op) {
                case 'move':
                  return tag('a:moveTo', {}, pt(cmd.x, cmd.y));
                case 'line':
                  return tag('a:lnTo', {}, pt(cmd.x, cmd.y));
                case 'cubic':
                  return tag('a:cubicBezTo', {}, pt(cmd.x1, cmd.y1) + pt(cmd.x2, cmd.y2) + pt(cmd.x, cmd.y));
                case 'quad':
                  return tag('a:quadBezTo', {}, pt(cmd.x1, cmd.y1) + pt(cmd.x, cmd.y));
                case 'close':
                  return tag('a:close');
              }
            })
            .join('');
          return tag('a:path', { w: pw, h: ph, ...(p.fill ? {} : { fill: 'none' }) }, cmds);
        })
        .join('');
      if (!paths) return tag('a:prstGeom', { prst: 'rect' }, tag('a:avLst'));
      return tag(
        'a:custGeom',
        {},
        tag('a:avLst') +
          tag('a:gdLst') +
          tag('a:ahLst') +
          tag('a:cxnLst') +
          tag('a:rect', { l: '0', t: '0', r: 'r', b: 'b' }) +
          tag('a:pathLst', {}, paths),
      );
    }
  }
}

function strokeXml(stroke: PptxStroke | undefined, ctx: SlideContext): string {
  if (!stroke || !Number.isFinite(stroke.width) || stroke.width <= 0) return '';
  const cap = stroke.cap === 'round' ? 'rnd' : stroke.cap === 'square' ? 'sq' : 'flat';
  let body = fillXml(stroke.fill, ctx);
  if (stroke.dash && stroke.dash.length > 0) {
    const pairs: string[] = [];
    for (let i = 0; i < stroke.dash.length; i += 2) {
      const rawD = ((stroke.dash[i] ?? 1) / stroke.width) * 100000;
      const rawSp = ((stroke.dash[i + 1] ?? stroke.dash[i] ?? 1) / stroke.width) * 100000;
      pairs.push(tag('a:ds', { d: clampInt(rawD, 1000, 10000000), sp: clampInt(rawSp, 1000, 10000000) }));
    }
    body += tag('a:custDash', {}, pairs.join(''));
  } else {
    body += tag('a:prstDash', { val: 'solid' });
  }
  if (stroke.join === 'round') body += tag('a:round');
  else if (stroke.join === 'bevel') body += tag('a:bevel');
  else {
    const lim = stroke.miterLimit !== undefined && Number.isFinite(stroke.miterLimit) ? stroke.miterLimit : 4;
    body += tag('a:miter', { lim: clampInt(lim * 100000, 100000, 10000000) });
  }
  if (stroke.head && ARROW_MAP[stroke.head] !== 'none') {
    body += tag('a:headEnd', { type: ARROW_MAP[stroke.head], w: 'med', len: 'med' });
  }
  if (stroke.tail && ARROW_MAP[stroke.tail] !== 'none') {
    body += tag('a:tailEnd', { type: ARROW_MAP[stroke.tail], w: 'med', len: 'med' });
  }
  return tag('a:ln', { w: clampInt(emu(stroke.width), 1, 20116800), cap, cmpd: 'sng', algn: 'ctr' }, body);
}

function effectsXml(effects: readonly PptxEffect[] | undefined, w: number, h: number): string {
  if (!effects || effects.length === 0) return '';
  const items = effects
    .map((e) => {
      const ex = Number.isFinite(e.x) ? e.x : 0;
      const ey = Number.isFinite(e.y) ? e.y : 0;
      const dist = Math.max(0, emu(Math.hypot(ex, ey)));
      const dir = pptxAngle((Math.atan2(ey, ex) * 180) / Math.PI);
      const blurRad = Math.max(0, emu(e.blur));
      if (e.type === 'innerShadow') {
        return tag('a:innerShdw', { blurRad, dist, dir }, colorXml(e.color));
      }
      const spread = e.spread !== undefined && Number.isFinite(e.spread) ? e.spread : 0;
      const denom = Number.isFinite(w + h) ? Math.max(1, w + h) : 1;
      const rawScale = (1 + (spread * 4) / denom) * 100000;
      const scale = spread !== 0 && Number.isFinite(rawScale) ? clampInt(rawScale, 1000, 1000000) : undefined;
      return tag(
        'a:outerShdw',
        {
          blurRad,
          dist,
          dir,
          algn: 'ctr',
          rotWithShape: '1',
          ...(scale !== undefined ? { sx: scale, sy: scale } : {}),
        },
        colorXml(e.color),
      );
    })
    .join('');
  return tag('a:effectLst', {}, items);
}

function runPropsXml(tagName: 'a:rPr' | 'a:endParaRPr', run: PptxTextRun, ctx: SlideContext): string {
  const baseline = run.script === 'super' ? 30000 : run.script === 'sub' ? -25000 : undefined;
  const rawSpc = run.letterSpacing ? hundredthPt(run.letterSpacing) : 0;
  const spc = rawSpc !== 0 && Number.isFinite(rawSpc) ? clampInt(rawSpc, -400000, 400000) : undefined;
  let inner = '';
  if (run.gradient) inner += fillXml(run.gradient, ctx);
  else if (run.color) inner += tag('a:solidFill', {}, colorXml(run.color));
  else inner += tag('a:noFill');
  const latin = run.latinFont ? safeTypeface(run.latinFont) : '';
  const ea = run.cjkFont ? safeTypeface(run.cjkFont) : '';
  if (latin) inner += tag('a:latin', { typeface: latin });
  if (ea) inner += tag('a:ea', { typeface: ea });
  // a:endParaRPr 在 OOXML 规范中不承载可点击超链接，只在正文 a:rPr 上挂载
  if (tagName === 'a:rPr' && run.link && isSafeLinkUrl(run.link)) {
    const rId = ctx.rels.add(REL_TYPE.hyperlink, run.link, true);
    inner += tag('a:hlinkClick', { 'r:id': rId });
  }
  return tag(
    tagName,
    {
      lang: /[\u3400-\u9fff]/.test(run.text) ? 'zh-CN' : 'en-US',
      sz: clampInt(hundredthPt(run.fontSize), 100, 400000),
      ...(run.bold ? { b: '1' } : { b: '0' }),
      ...(run.italic ? { i: '1' } : { i: '0' }),
      ...(run.underline ? { u: 'sng' } : {}),
      ...(run.strikethrough ? { strike: 'sngStrike' } : {}),
      ...(spc !== undefined ? { spc } : {}),
      ...(baseline !== undefined ? { baseline } : {}),
      dirty: '0',
    },
    inner,
  );
}

function elementXml(el: PptxElement, ctx: SlideContext): string {
  const id = ctx.nextId();
  switch (el.kind) {
    case 'shape': {
      const nv = tag(
        'p:nvSpPr',
        {},
        tag('p:cNvPr', { id, name: el.name ?? `Shape ${id}` }) + tag('p:cNvSpPr') + tag('p:nvPr'),
      );
      const spPr = tag(
        'p:spPr',
        {},
        xfrmXml(el.xfrm) +
          geometryXml(el.geometry, el.xfrm.w, el.xfrm.h) +
          fillXml(el.fill ?? { kind: 'none' }, ctx) +
          strokeXml(el.stroke, ctx) +
          effectsXml(el.effects, el.xfrm.w, el.xfrm.h),
      );
      return tag('p:sp', {}, nv + spPr);
    }
    case 'picture': {
      const nv = tag(
        'p:nvPicPr',
        {},
        tag('p:cNvPr', { id, name: el.name ?? `Image ${id}` }) +
          tag('p:cNvPicPr', {}, tag('a:picLocks', { noChangeAspect: '1' })) +
          tag('p:nvPr'),
      );
      const target = ctx.registerMedia(el.image);
      const rId = ctx.rels.add(REL_TYPE.image, target);
      const alphaMod =
        el.alpha !== undefined && el.alpha < 0.9999 ? tag('a:alphaModFix', { amt: pct100k(el.alpha) }) : '';
      const srcRect = el.crop
        ? tag('a:srcRect', {
            l: pct100k(el.crop.l),
            t: pct100k(el.crop.t),
            r: pct100k(el.crop.r),
            b: pct100k(el.crop.b),
          })
        : '';
      const blipFill = tag(
        'p:blipFill',
        {},
        tag('a:blip', { 'r:embed': rId }, alphaMod) + srcRect + tag('a:stretch', {}, tag('a:fillRect')),
      );
      const spPr = tag(
        'p:spPr',
        {},
        xfrmXml(el.xfrm) +
          geometryXml(el.geometry ?? { kind: 'rect' }, el.xfrm.w, el.xfrm.h) +
          strokeXml(el.stroke, ctx) +
          effectsXml(el.effects, el.xfrm.w, el.xfrm.h),
      );
      return tag('p:pic', {}, nv + blipFill + spPr);
    }
    case 'text': {
      const nv = tag(
        'p:nvSpPr',
        {},
        tag('p:cNvPr', { id, name: el.name ?? `Text ${id}` }) + tag('p:cNvSpPr', { txBox: '1' }) + tag('p:nvPr'),
      );
      const spPr = tag(
        'p:spPr',
        {},
        xfrmXml(el.xfrm) +
          tag('a:prstGeom', { prst: 'rect' }, tag('a:avLst')) +
          tag('a:noFill') +
          effectsXml(el.effects, el.xfrm.w, el.xfrm.h),
      );
      const pad = el.padding ?? { l: 0, t: 0, r: 0, b: 0 };
      const bodyPr = tag(
        'a:bodyPr',
        {
          wrap: el.wrap ? 'square' : 'none',
          lIns: emu(pad.l),
          tIns: emu(pad.t),
          rIns: emu(pad.r),
          bIns: emu(pad.b),
          rtlCol: '0',
          anchor: 't',
          ...(el.vertical ? { vert: 'eaVert' } : {}),
        },
        el.autoFit ? tag('a:spAutoFit') : tag('a:noAutofit'),
      );
      const ps = el.paragraphs
        .map((p) => {
          const spcPct = clampInt((p.lineHeight / 1.2) * 100000, 50000, 13200000);
          let pPrInner = tag('a:lnSpc', {}, tag('a:spcPct', { val: spcPct }));
          if (p.spaceBefore && Number.isFinite(p.spaceBefore) && p.spaceBefore > 0) {
            pPrInner += tag('a:spcBef', {}, tag('a:spcPts', { val: clampInt(hundredthPt(p.spaceBefore), 0, 158400) }));
          }
          if (p.spaceAfter && Number.isFinite(p.spaceAfter) && p.spaceAfter > 0) {
            pPrInner += tag('a:spcAft', {}, tag('a:spcPts', { val: clampInt(hundredthPt(p.spaceAfter), 0, 158400) }));
          }
          if (p.list === 'bullet') {
            pPrInner += tag('a:buChar', { char: p.bullet ?? '•' });
          } else if (p.list === 'number') {
            pPrInner += tag('a:buAutoNum', {
              type: 'arabicPeriod',
              ...(p.listStart && p.listStart > 1 ? { startAt: clampInt(p.listStart, 1, 32767) } : {}),
            });
          } else {
            pPrInner += tag('a:buNone');
          }
          const marL = p.indent && Number.isFinite(p.indent) ? clampInt(emu(p.indent), 0, MAX_SLIDE_EMU) : 0;
          const indent =
            p.firstLine && Number.isFinite(p.firstLine) ? clampInt(emu(p.firstLine), -MAX_SLIDE_EMU, MAX_SLIDE_EMU) : 0;
          const pPr = tag(
            'a:pPr',
            {
              algn: ALIGN_MAP[p.align],
              ...(p.level ? { lvl: clampInt(p.level, 0, 8) } : {}),
              ...(marL ? { marL } : {}),
              ...(indent ? { indent } : {}),
            },
            pPrInner,
          );
          const runs = p.runs
            .filter((r) => r.text.length > 0)
            // DrawingML 的 a:t 在 dml-main.xsd 中为纯 xsd:string，不能带 xml:space="preserve" 属性
            .map((r) => tag('a:r', {}, runPropsXml('a:rPr', r, ctx) + `<a:t>${escXml(r.text)}</a:t>`))
            .join('');
          const last = p.runs[p.runs.length - 1];
          const endPr = last
            ? runPropsXml('a:endParaRPr', last, ctx)
            : tag('a:endParaRPr', { lang: 'zh-CN', dirty: '0' });
          return tag('a:p', {}, pPr + runs + endPr);
        })
        .join('');
      const txBody = tag('p:txBody', {}, bodyPr + tag('a:lstStyle') + ps);
      return tag('p:sp', {}, nv + spPr + txBody);
    }
    case 'group': {
      const nv = tag(
        'p:nvGrpSpPr',
        {},
        tag('p:cNvPr', { id, name: el.name ?? `Group ${id}` }) + tag('p:cNvGrpSpPr') + tag('p:nvPr'),
      );
      const grpSpPr = tag(
        'p:grpSpPr',
        {},
        xfrmXml(
          el.xfrm,
          tag('a:chOff', { x: emu(el.childOff.x), y: emu(el.childOff.y) }) +
            tag('a:chExt', { cx: Math.max(1, emu(el.childExt.w)), cy: Math.max(1, emu(el.childExt.h)) }),
        ),
      );
      return tag('p:grpSp', {}, nv + grpSpPr + el.children.map((c) => elementXml(c, ctx)).join(''));
    }
  }
}

// ───────────── OOXML 样板文件 ─────────────

function contentTypesXml(mediaExts: ReadonlySet<PptxMedia['ext']>, overrides: string): string {
  const defaults = [
    tag('Default', { Extension: 'rels', ContentType: 'application/vnd.openxmlformats-package.relationships+xml' }),
    tag('Default', { Extension: 'xml', ContentType: 'application/xml' }),
    ...[...mediaExts].map((ext) => tag('Default', { Extension: ext, ContentType: MIME_MAP[ext] })),
  ].join('');
  const std = [
    ['/ppt/presentation.xml', 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml'],
    ['/ppt/presProps.xml', 'application/vnd.openxmlformats-officedocument.presentationml.presProps+xml'],
    ['/ppt/viewProps.xml', 'application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml'],
    ['/ppt/tableStyles.xml', 'application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml'],
    ['/ppt/theme/theme1.xml', 'application/vnd.openxmlformats-officedocument.theme+xml'],
    [
      '/ppt/slideMasters/slideMaster1.xml',
      'application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml',
    ],
    [
      '/ppt/slideLayouts/slideLayout1.xml',
      'application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml',
    ],
    ['/docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml'],
    ['/docProps/app.xml', 'application/vnd.openxmlformats-officedocument.extended-properties+xml'],
  ]
    .map(([PartName, ContentType]) => tag('Override', { PartName, ContentType }))
    .join('');
  return `${xmlDecl()}\n${tag('Types', { xmlns: NS_CT }, defaults + std + overrides)}`;
}

function presentationXml(
  width: number,
  height: number,
  slideIds: string,
  masterRId: string,
  notesMasterRId: string | null,
): string {
  const cx = clampInt(emu(width), MIN_SLIDE_EMU, MAX_SLIDE_EMU);
  const cy = clampInt(emu(height), MIN_SLIDE_EMU, MAX_SLIDE_EMU);
  const masters = tag('p:sldMasterIdLst', {}, tag('p:sldMasterId', { id: '2147483648', 'r:id': masterRId }));
  const notesMasters = notesMasterRId
    ? tag('p:notesMasterIdLst', {}, tag('p:notesMasterId', { 'r:id': notesMasterRId }))
    : '';
  const body =
    masters +
    notesMasters +
    tag('p:sldIdLst', {}, slideIds) +
    tag('p:sldSz', { cx, cy }) +
    tag('p:notesSz', { cx: 6858000, cy: 9144000 });
  return `${xmlDecl()}\n${tag('p:presentation', { 'xmlns:a': NS_A, 'xmlns:r': NS_R, 'xmlns:p': NS_P }, body)}`;
}

function slideMasterXml(): string {
  const spTree = tag(
    'p:spTree',
    {},
    tag('p:nvGrpSpPr', {}, tag('p:cNvPr', { id: 1, name: '' }) + tag('p:cNvGrpSpPr') + tag('p:nvPr')) +
      tag(
        'p:grpSpPr',
        {},
        tag(
          'a:xfrm',
          {},
          tag('a:off', { x: 0, y: 0 }) +
            tag('a:ext', { cx: 0, cy: 0 }) +
            tag('a:chOff', { x: 0, y: 0 }) +
            tag('a:chExt', { cx: 0, cy: 0 }),
        ),
      ),
  );
  const masterBg = tag('p:bg', {}, tag('p:bgRef', { idx: '1001' }, tag('a:schemeClr', { val: 'bg1' })));
  const clrMap = tag('p:clrMap', {
    bg1: 'lt1',
    tx1: 'dk1',
    bg2: 'lt2',
    tx2: 'dk2',
    accent1: 'accent1',
    accent2: 'accent2',
    accent3: 'accent3',
    accent4: 'accent4',
    accent5: 'accent5',
    accent6: 'accent6',
    hlink: 'hlink',
    folHlink: 'folHlink',
  });
  const layouts = tag('p:sldLayoutIdLst', {}, tag('p:sldLayoutId', { id: '2147483649', 'r:id': 'rId1' }));
  const txStyles = tag(
    'p:txStyles',
    {},
    tag('p:titleStyle', {}, tag('a:lvl1pPr', {}, tag('a:defRPr', { sz: 4400 }))) +
      tag('p:bodyStyle', {}, tag('a:lvl1pPr', {}, tag('a:defRPr', { sz: 1800 }))) +
      tag('p:otherStyle', {}, tag('a:lvl1pPr', {}, tag('a:defRPr', { sz: 1800 }))),
  );
  return `${xmlDecl()}\n${tag(
    'p:sldMaster',
    { 'xmlns:a': NS_A, 'xmlns:r': NS_R, 'xmlns:p': NS_P },
    tag('p:cSld', {}, masterBg + spTree) + clrMap + layouts + txStyles,
  )}`;
}

function slideLayoutXml(): string {
  const spTree = tag(
    'p:spTree',
    {},
    tag('p:nvGrpSpPr', {}, tag('p:cNvPr', { id: 1, name: '' }) + tag('p:cNvGrpSpPr') + tag('p:nvPr')) +
      tag(
        'p:grpSpPr',
        {},
        tag(
          'a:xfrm',
          {},
          tag('a:off', { x: 0, y: 0 }) +
            tag('a:ext', { cx: 0, cy: 0 }) +
            tag('a:chOff', { x: 0, y: 0 }) +
            tag('a:chExt', { cx: 0, cy: 0 }),
        ),
      ),
  );
  return `${xmlDecl()}\n${tag(
    'p:sldLayout',
    { 'xmlns:a': NS_A, 'xmlns:r': NS_R, 'xmlns:p': NS_P, type: 'blank', preserve: '1' },
    tag('p:cSld', { name: 'Blank' }, spTree) + tag('p:clrMapOvr', {}, tag('a:masterClrMapping')),
  )}`;
}

function notesMasterXml(): string {
  const spTree = tag(
    'p:spTree',
    {},
    tag('p:nvGrpSpPr', {}, tag('p:cNvPr', { id: 1, name: '' }) + tag('p:cNvGrpSpPr') + tag('p:nvPr')) +
      tag(
        'p:grpSpPr',
        {},
        tag(
          'a:xfrm',
          {},
          tag('a:off', { x: 0, y: 0 }) +
            tag('a:ext', { cx: 0, cy: 0 }) +
            tag('a:chOff', { x: 0, y: 0 }) +
            tag('a:chExt', { cx: 0, cy: 0 }),
        ),
      ),
  );
  const clrMap = tag('p:clrMap', {
    bg1: 'lt1',
    tx1: 'dk1',
    bg2: 'lt2',
    tx2: 'dk2',
    accent1: 'accent1',
    accent2: 'accent2',
    accent3: 'accent3',
    accent4: 'accent4',
    accent5: 'accent5',
    accent6: 'accent6',
    hlink: 'hlink',
    folHlink: 'folHlink',
  });
  return `${xmlDecl()}\n${tag(
    'p:notesMaster',
    { 'xmlns:a': NS_A, 'xmlns:r': NS_R, 'xmlns:p': NS_P },
    tag('p:cSld', {}, spTree) + clrMap,
  )}`;
}

function notesSlideXml(notes: string): string {
  const paragraphs = notes
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) =>
      tag(
        'a:p',
        {},
        tag('a:r', {}, tag('a:rPr', { lang: 'zh-CN', dirty: '0' }) + `<a:t>${escXml(line)}</a:t>`) +
          tag('a:endParaRPr', { lang: 'zh-CN', dirty: '0' }),
      ),
    )
    .join('');
  const bodySp = tag(
    'p:sp',
    {},
    tag(
      'p:nvSpPr',
      {},
      tag('p:cNvPr', { id: 2, name: 'Notes Placeholder' }) +
        tag('p:cNvSpPr', {}, tag('a:spLocks', { noGrp: '1' })) +
        tag('p:nvPr', {}, tag('p:ph', { type: 'body', idx: '1' })),
    ) +
      tag('p:spPr') +
      tag('p:txBody', {}, tag('a:bodyPr') + tag('a:lstStyle') + paragraphs),
  );
  const spTree = tag(
    'p:spTree',
    {},
    tag('p:nvGrpSpPr', {}, tag('p:cNvPr', { id: 1, name: '' }) + tag('p:cNvGrpSpPr') + tag('p:nvPr')) +
      tag(
        'p:grpSpPr',
        {},
        tag(
          'a:xfrm',
          {},
          tag('a:off', { x: 0, y: 0 }) +
            tag('a:ext', { cx: 0, cy: 0 }) +
            tag('a:chOff', { x: 0, y: 0 }) +
            tag('a:chExt', { cx: 0, cy: 0 }),
        ),
      ) +
      bodySp,
  );
  return `${xmlDecl()}\n${tag(
    'p:notes',
    { 'xmlns:a': NS_A, 'xmlns:r': NS_R, 'xmlns:p': NS_P },
    tag('p:cSld', {}, spTree) + tag('p:clrMapOvr', {}, tag('a:masterClrMapping')),
  )}`;
}

function themeXml(): string {
  const clrScheme = tag(
    'a:clrScheme',
    { name: 'Shiba' },
    tag('a:dk1', {}, tag('a:srgbClr', { val: '000000' })) +
      tag('a:lt1', {}, tag('a:srgbClr', { val: 'FFFFFF' })) +
      tag('a:dk2', {}, tag('a:srgbClr', { val: '1F2937' })) +
      tag('a:lt2', {}, tag('a:srgbClr', { val: 'F3F4F6' })) +
      tag('a:accent1', {}, tag('a:srgbClr', { val: '2563EB' })) +
      tag('a:accent2', {}, tag('a:srgbClr', { val: 'DC2626' })) +
      tag('a:accent3', {}, tag('a:srgbClr', { val: '16A34A' })) +
      tag('a:accent4', {}, tag('a:srgbClr', { val: '9333EA' })) +
      tag('a:accent5', {}, tag('a:srgbClr', { val: '0891B2' })) +
      tag('a:accent6', {}, tag('a:srgbClr', { val: 'EA580C' })) +
      tag('a:hlink', {}, tag('a:srgbClr', { val: '2563EB' })) +
      tag('a:folHlink', {}, tag('a:srgbClr', { val: '7C3AED' })),
  );
  const fontScheme = tag(
    'a:fontScheme',
    { name: 'Shiba' },
    tag(
      'a:majorFont',
      {},
      tag('a:latin', { typeface: 'Inter' }) + tag('a:ea', { typeface: 'Noto Sans SC' }) + tag('a:cs', { typeface: '' }),
    ) +
      tag(
        'a:minorFont',
        {},
        tag('a:latin', { typeface: 'Inter' }) +
          tag('a:ea', { typeface: 'Noto Sans SC' }) +
          tag('a:cs', { typeface: '' }),
      ),
  );
  // dml-main.xsd 规定 fmtScheme 里的四组样式列表各至少包含 3 项（minOccurs="3"）
  const schemeGradFill = (topTint: string, botShade: string) =>
    tag(
      'a:gradFill',
      { rotWithShape: '1' },
      tag(
        'a:gsLst',
        {},
        tag('a:gs', { pos: '0' }, tag('a:schemeClr', { val: 'phClr' }, tag('a:tint', { val: topTint }))) +
          tag('a:gs', { pos: '100000' }, tag('a:schemeClr', { val: 'phClr' }, tag('a:shade', { val: botShade }))),
      ) + tag('a:lin', { ang: '5400000', scaled: '0' }),
    );
  const schemeSolidFill = tag('a:solidFill', {}, tag('a:schemeClr', { val: 'phClr' }));
  const schemeLn = (w: string) =>
    tag('a:ln', { w, cap: 'flat', cmpd: 'sng', algn: 'ctr' }, schemeSolidFill + tag('a:prstDash', { val: 'solid' }));
  const schemeEffect = tag('a:effectStyle', {}, tag('a:effectLst'));
  const fmtScheme = tag(
    'a:fmtScheme',
    { name: 'Shiba' },
    tag('a:fillStyleLst', {}, schemeSolidFill + schemeGradFill('50000', '100000') + schemeGradFill('80000', '90000')) +
      tag('a:lnStyleLst', {}, schemeLn('9525') + schemeLn('25400') + schemeLn('38100')) +
      tag('a:effectStyleLst', {}, schemeEffect + schemeEffect + schemeEffect) +
      tag(
        'a:bgFillStyleLst',
        {},
        schemeSolidFill + schemeGradFill('95000', '100000') + schemeGradFill('40000', '80000'),
      ),
  );
  return `${xmlDecl()}\n${tag(
    'a:theme',
    { 'xmlns:a': NS_A, name: 'Shiba Theme' },
    tag('a:themeElements', {}, clrScheme + fontScheme + fmtScheme) +
      tag('a:objectDefaults') +
      tag('a:extraClrSchemeLst'),
  )}`;
}

function presPropsXml(): string {
  return `${xmlDecl()}\n${tag('p:presentationPr', { 'xmlns:a': NS_A, 'xmlns:r': NS_R, 'xmlns:p': NS_P })}`;
}

function viewPropsXml(): string {
  return `${xmlDecl()}\n${tag('p:viewPr', { 'xmlns:a': NS_A, 'xmlns:r': NS_R, 'xmlns:p': NS_P })}`;
}

function tableStylesXml(): string {
  return `${xmlDecl()}\n${tag('a:tblStyleLst', { 'xmlns:a': NS_A, def: '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}' })}`;
}

function corePropsXml(title: string, creator: string): string {
  return `${xmlDecl()}\n${tag(
    'cp:coreProperties',
    {
      'xmlns:cp': 'http://schemas.openxmlformats.org/package/2006/metadata/core-properties',
      'xmlns:dc': 'http://purl.org/dc/elements/1.1/',
      'xmlns:dcterms': 'http://purl.org/dc/terms/',
      'xmlns:dcmitype': 'http://purl.org/dc/dcmitype/',
      'xmlns:xsi': 'http://www.w3.org/2001/XMLSchema-instance',
    },
    tag('dc:title', {}, escXml(title)) + tag('dc:creator', {}, escXml(creator)),
  )}`;
}

function appPropsXml(slides: number): string {
  // extended-properties.xsd 序列要求 Slides 在 Application 之前
  return `${xmlDecl()}\n${tag(
    'Properties',
    { xmlns: 'http://schemas.openxmlformats.org/officeDocument/2006/extended-properties' },
    tag('Slides', {}, String(slides)) + tag('Application', {}, 'ShibaDesign'),
  )}`;
}
