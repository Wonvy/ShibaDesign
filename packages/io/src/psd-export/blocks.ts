import {
  dashPattern,
  miterLimitOf,
  normalizeStops,
  strokeAlignOf,
  type BlendMode,
  type Color,
  type Effect,
  type GradientFill,
  type Matrix,
  type ShadowEffect,
  type Stroke,
  type Subpath,
  type TextAlign,
} from '@shiba/core';
import { PsdBinaryWriter } from './binary';
import {
  EngineSymbol,
  engineFloat,
  rgbDesc,
  versionedDescriptor,
  writeDescriptor,
  writeEngineData,
  type DescVal,
  type EngineOut,
} from './descriptor';

/**
 * PSD 图层附加信息块（8BIM 块）：
 * luni、lsct、vmsk、SoCo、GdFl、vstk、lfx2、TySh（含 EngineData 与 Warp）。
 */

export const PSD_BLEND_KEYS: Record<BlendMode | 'pass', string> = {
  normal: 'norm',
  pass: 'pass',
  dissolve: 'diss',
  darken: 'dark',
  multiply: 'mul ',
  'color-burn': 'idiv',
  'linear-burn': 'lbrn',
  'darker-color': 'dkCl',
  lighten: 'lite',
  screen: 'scrn',
  'color-dodge': 'div ',
  'linear-dodge': 'lddg',
  'lighter-color': 'lgCl',
  overlay: 'over',
  'soft-light': 'sLit',
  'hard-light': 'hLit',
  'vivid-light': 'vLit',
  'linear-light': 'lLit',
  'pin-light': 'pLit',
  'hard-mix': 'hMix',
  difference: 'diff',
  exclusion: 'smud',
  subtract: 'fsub',
  divide: 'fdiv',
  hue: 'hue ',
  saturation: 'sat ',
  color: 'colr',
  luminosity: 'lum ',
};

export function luniBlock(name: string): Uint8Array {
  const w = new PsdBinaryWriter();
  w.u32(name.length);
  for (let i = 0; i < name.length; i++) w.u16(name.charCodeAt(i));
  return w.done();
}

export function lsctBlock(section: 1 | 2 | 3, blendKey?: string): Uint8Array {
  const w = new PsdBinaryWriter();
  w.u32(section);
  if (blendKey) w.ascii('8BIM').ascii(blendKey);
  return w.done();
}

export function lyidBlock(id: number): Uint8Array {
  return new PsdBinaryWriter().u32(id).done();
}

/** 矢量蒙版（vmsk）：8.24 定点数坐标（先 y 后 x，按画布高、宽比例） */
export function vmskBlock(
  subpaths: readonly Subpath[],
  canvasWidth: number,
  canvasHeight: number,
  invert = false,
): Uint8Array {
  const w = new PsdBinaryWriter();
  const fixed = (v: number): void => {
    w.i32(Math.round(v * 16777216));
  };
  w.u32(3); // 版本 3
  w.u32(invert ? 1 : 0);
  // 路径填充规则记录（6）与剪贴板记录（7）
  w.u16(6).zeros(24);
  for (const sub of subpaths) {
    if (sub.anchors.length === 0) continue;
    w.u16(sub.closed ? 0 : 3)
      .u16(sub.anchors.length)
      .zeros(22);
    const recType = sub.closed ? 1 : 4;
    for (const a of sub.anchors) {
      w.u16(recType);
      fixed(a.inY / canvasHeight);
      fixed(a.inX / canvasWidth);
      fixed(a.y / canvasHeight);
      fixed(a.x / canvasWidth);
      fixed(a.outY / canvasHeight);
      fixed(a.outX / canvasWidth);
    }
  }
  return w.done();
}

export function socoBlock(color: Color): Uint8Array {
  return versionedDescriptor('null', {
    'Clr ': rgbDesc(color.r, color.g, color.b),
  });
}

export function gdflBlock(gradient: GradientFill, width: number, height: number): Uint8Array {
  const stops = normalizeStops(gradient.stops);
  const clrs: DescVal[] = stops.map((s) => [
    'Objc',
    'Clrt',
    {
      'Clr ': rgbDesc(s.color.r, s.color.g, s.color.b),
      Type: ['enum', 'Clry', 'UsrS'],
      Lctn: ['long', Math.round(s.offset * 4096)],
      Mdpn: ['long', 50],
    },
  ]);
  const trns: DescVal[] = stops.map((s) => [
    'Objc',
    'TrnS',
    {
      Opct: ['UntF', '#Prc', Math.round(s.color.a * 100)],
      Lctn: ['long', Math.round(s.offset * 4096)],
      Mdpn: ['long', 50],
    },
  ]);
  const dx = (gradient.end.x - gradient.start.x) * Math.max(1, width);
  const dy = (gradient.end.y - gradient.start.y) * Math.max(1, height);
  // Photoshop 线性角度：逆时针，0 是从左到右，y 向上（见 psd/layers.ts 第 164 行）
  const angleDeg = (-Math.atan2(dy, dx) * 180) / Math.PI;
  const isRadial = gradient.kind === 'radial';
  return versionedDescriptor('null', {
    Dthr: ['bool', true],
    Rvrs: ['bool', false],
    Type: ['enum', 'GrdT', isRadial ? 'Rdl ' : 'Lnr '],
    Angl: ['UntF', '#Ang', angleDeg],
    'Scl ': ['UntF', '#Prc', 100],
    Grad: [
      'Objc',
      'Grdn',
      {
        'Nm  ': ['TEXT', 'Gradient'],
        GrdF: ['enum', 'GrdF', 'CstS'],
        Intr: ['doub', 4096],
        Clrs: ['VlLs', clrs],
        Trns: ['VlLs', trns],
      },
    ],
  });
}

export function vstkBlock(
  stroke: Stroke | null,
  fillEnabled: boolean,
  alignOverride?: 'inside' | 'center' | 'outside',
): Uint8Array {
  const align = alignOverride ?? (stroke ? (stroke.align ?? 'center') : 'center');
  const alignEnum =
    align === 'inside'
      ? 'strokeStyleAlignInside'
      : align === 'outside'
        ? 'strokeStyleAlignOutside'
        : 'strokeStyleAlignCenter';
  const cap = stroke?.cap ?? 'butt';
  const capEnum =
    cap === 'round' ? 'strokeStyleRoundCap' : cap === 'square' ? 'strokeStyleSquareCap' : 'strokeStyleButtCap';
  const join = stroke?.join ?? 'miter';
  const joinEnum =
    join === 'round' ? 'strokeStyleRoundJoin' : join === 'bevel' ? 'strokeStyleBevelJoin' : 'strokeStyleMiterJoin';
  const c = stroke?.color ?? { r: 0, g: 0, b: 0, a: 1 };
  const dash = stroke ? dashPattern(stroke) : null;
  const w = Math.max(0.01, stroke?.width ?? 1);
  const dashList: DescVal[] = dash ? dash.map((d) => ['doub', Math.round((d / w) * 100) / 100]) : [];
  return versionedDescriptor('strokeStyle', {
    strokeStyleVersion: ['long', 2],
    strokeEnabled: ['bool', stroke !== null && stroke.width > 0],
    fillEnabled: ['bool', fillEnabled],
    strokeStyleLineWidth: ['UntF', '#Pxl', stroke?.width ?? 1],
    strokeStyleLineDashOffset: ['UntF', '#Pnt', stroke?.dashOffset ?? 0],
    strokeStyleMiterLimit: ['doub', stroke ? miterLimitOf(stroke) : 4],
    strokeStyleLineCapType: ['enum', 'strokeStyleLineCapType', capEnum],
    strokeStyleLineJoinType: ['enum', 'strokeStyleLineJoinType', joinEnum],
    strokeStyleLineAlignment: ['enum', 'strokeStyleLineAlignment', alignEnum],
    strokeStyleScaleLock: ['bool', false],
    strokeStyleStrokeAdjust: ['bool', false],
    strokeStyleLineDashSet: ['VlLs', dashList],
    strokeStyleBlendMode: ['enum', 'BlnM', 'Nrml'],
    strokeStyleOpacity: ['UntF', '#Prc', Math.round(c.a * 100)],
    strokeStyleContent: ['Objc', 'solidColorLayer', { 'Clr ': rgbDesc(c.r, c.g, c.b) }],
    strokeStyleResolution: ['doub', 72],
  });
}

function shadowDesc(e: ShadowEffect, cls: 'DrSh' | 'IrSh', scale: number): DescVal {
  const x = e.x * scale;
  const y = e.y * scale;
  const blur = e.blur * scale;
  const spread = e.spread * scale;
  const dist = Math.hypot(x, y);
  // layers.ts: x = -dist * cos(angle), y = dist * sin(angle)
  const angle = dist > 1e-6 ? (Math.atan2(y, -x) * 180) / Math.PI : 120;
  const size = Math.max(0, blur + spread);
  const ckmt = size > 1e-6 ? Math.max(0, Math.min(100, (spread / size) * 100)) : 0;
  return [
    'Objc',
    cls,
    {
      enab: ['bool', true],
      present: ['bool', true],
      showInDialog: ['bool', true],
      'Md  ': ['enum', 'BlnM', 'Mltp'],
      'Clr ': rgbDesc(e.color.r, e.color.g, e.color.b),
      Opct: ['UntF', '#Prc', Math.round(e.color.a * 100)],
      uglg: ['bool', false],
      lagl: ['UntF', '#Ang', angle],
      Dstn: ['UntF', '#Pxl', dist],
      Ckmt: ['UntF', '#Pxl', ckmt],
      blur: ['UntF', '#Pxl', size],
      Nose: ['UntF', '#Prc', 0],
      AntA: ['bool', false],
      ...(cls === 'DrSh' ? { layerConceals: ['bool', !e.knockout] } : {}),
    },
  ];
}

export function lfx2Block(effects: readonly Effect[], scale = 1): Uint8Array | null {
  const drops = effects.filter((e): e is ShadowEffect => e.type === 'dropShadow');
  const inners = effects.filter((e): e is ShadowEffect => e.type === 'innerShadow');
  if (drops.length === 0 && inners.length === 0) return null;
  const items: Record<string, DescVal> = {
    'Scl ': ['UntF', '#Prc', 100],
    masterFXSwitch: ['bool', true],
  };
  if (drops.length > 0) {
    const list = drops.map((d) => shadowDesc(d, 'DrSh', scale));
    items.DrSh = list[0]!;
    if (list.length > 1) items.dropShadowMulti = ['VlLs', list];
  }
  if (inners.length > 0) {
    const list = inners.map((d) => shadowDesc(d, 'IrSh', scale));
    items.IrSh = list[0]!;
    if (list.length > 1) items.innerShadowMulti = ['VlLs', list];
  }
  return versionedDescriptor('null', items, 0);
}

// ───────────── TySh 原生文字图层 ─────────────

export interface PsdTextRun {
  length: number;
  postscriptFont: string;
  isCjk?: boolean;
  fontSize: number;
  lineHeight: number;
  letterSpacing: number;
  fauxBold?: boolean;
  fauxItalic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  color: Color;
}

export interface PsdTextParagraph {
  length: number;
  align: TextAlign;
  spaceBefore?: number;
  spaceAfter?: number;
  indent?: number;
  firstLine?: number;
}

export interface PsdTextInput {
  text: string;
  /** 2×3 变换矩阵（PSD 画布像素坐标）：点文字原点在第一行基线，段落文字原点在框的左上角 */
  transform: Matrix;
  shapeType: 0 | 1;
  /** 文本框宽、高（shapeType === 1 时写入 BoxBounds [0, 0, boxH, boxW]） */
  boxWidth: number;
  boxHeight: number;
  /** 相对原点的包围盒 [left, top, right, bottom]（未经过 transform 的局部坐标） */
  bounds: readonly [number, number, number, number];
  runs: readonly PsdTextRun[];
  paragraphs: readonly PsdTextParagraph[];
}

/** 常见内置常规体就是家族名本身的中文字体 PostScript 名（不带 -Regular） */
const PLAIN_REGULAR_FACES = new Set([
  'MicrosoftYaHei',
  'SimSun',
  'SimHei',
  'KaiTi',
  'FangSong',
  'NSimSun',
  'DengXian',
  'YouYuan',
  'LiSu',
]);

export function postscriptName(family: string, weight: number, italic: boolean): string {
  const clean = family.replace(/\s+/g, '') || 'Inter';
  if (clean.includes('-')) return clean;
  const w =
    weight >= 850
      ? 'Black'
      : weight >= 750
        ? 'ExtraBold'
        : weight >= 650
          ? 'Bold'
          : weight >= 550
            ? 'SemiBold'
            : weight >= 450
              ? 'Medium'
              : weight <= 250
                ? 'Light'
                : 'Regular';
  const style = w === 'Regular' ? (italic ? 'Italic' : 'Regular') : italic ? `${w}Italic` : w;
  if (style === 'Regular' && PLAIN_REGULAR_FACES.has(clean)) return clean;
  return `${clean}-${style}`;
}

export function tyshBlock(input: PsdTextInput): Uint8Array {
  const rawText = input.text.replace(/\r\n?/g, '\r');
  // CoolType 要求文本与所有 RunLengthArray 总和末尾都包含一个结尾的 '\r'
  const fullText = `${rawText}\r`;

  // 收集字体表
  const fontIndex = new Map<string, number>();
  const fontSet: EngineOut[] = [];
  const registerFont = (name: string, isCjk: boolean): number => {
    const existing = fontIndex.get(name);
    if (existing !== undefined) return existing;
    const idx = fontSet.length;
    fontIndex.set(name, idx);
    fontSet.push({
      Name: name,
      Script: isCjk ? 2 : 0,
      FontType: 0,
      Synthetic: 0,
    });
    return idx;
  };

  const makeStyleSheet = (run: PsdTextRun): Record<string, EngineOut> => ({
    Font: registerFont(run.postscriptFont, Boolean(run.isCjk)),
    FontSize: engineFloat(run.fontSize),
    FauxBold: Boolean(run.fauxBold),
    FauxItalic: Boolean(run.fauxItalic),
    AutoLeading: false,
    Leading: engineFloat(run.fontSize * run.lineHeight),
    HorizontalScale: engineFloat(1),
    VerticalScale: engineFloat(1),
    Tracking: run.fontSize > 0 ? Math.round((run.letterSpacing / run.fontSize) * 1000) : 0,
    AutoKerning: true,
    Kerning: 0,
    BaselineShift: engineFloat(0),
    FontCaps: 0,
    FontBaseline: 0,
    Underline: Boolean(run.underline),
    Strikethrough: Boolean(run.strikethrough),
    Ligatures: true,
    DLigatures: false,
    NoBreak: false,
    FillColor: {
      Type: 1,
      Values: [engineFloat(run.color.a), engineFloat(run.color.r), engineFloat(run.color.g), engineFloat(run.color.b)],
    },
    StrokeColor: {
      Type: 1,
      Values: [engineFloat(1), engineFloat(0), engineFloat(0), engineFloat(0)],
    },
    FillFlag: true,
    StrokeFlag: false,
    FillFirst: true,
    YUnderline: 1,
    OutlineWidth: engineFloat(1),
    CharacterDirection: 0,
    HindiNumbers: false,
    Kashida: 1,
    DiacriticPos: 2,
  });

  const fallbackRun: PsdTextRun = {
    length: fullText.length,
    postscriptFont: 'Inter-Regular',
    fontSize: 16,
    lineHeight: 1.2,
    letterSpacing: 0,
    color: { r: 0, g: 0, b: 0, a: 1 },
  };
  const activeRuns = input.runs.length > 0 ? input.runs : [fallbackRun];
  const styleRunArray: EngineOut[] = [];
  const styleRunLengths: number[] = [];
  let covered = 0;
  for (let i = 0; i < activeRuns.length && covered < fullText.length; i++) {
    const r = activeRuns[i]!;
    const remaining = fullText.length - covered;
    const len = i === activeRuns.length - 1 ? remaining : Math.min(remaining, Math.max(0, Math.round(r.length)));
    if (len <= 0) continue;
    covered += len;
    styleRunLengths.push(len);
    styleRunArray.push({ StyleSheet: { StyleSheetData: makeStyleSheet(r) } });
  }
  if (covered < fullText.length) {
    const rem = fullText.length - covered;
    const last = styleRunLengths.length - 1;
    if (last >= 0) {
      styleRunLengths[last] = styleRunLengths[last]! + rem;
    } else {
      styleRunLengths.push(rem);
      styleRunArray.push({ StyleSheet: { StyleSheetData: makeStyleSheet(activeRuns[0]!) } });
    }
  }

  const justMap: Record<TextAlign, number> = { left: 0, right: 1, center: 2, justify: 3 };
  const makeParagraphProperties = (p: PsdTextParagraph): Record<string, EngineOut> => ({
    Justification: justMap[p.align],
    FirstLineIndent: engineFloat(p.firstLine ?? 0),
    StartIndent: engineFloat(p.indent ?? 0),
    EndIndent: engineFloat(0),
    SpaceBefore: engineFloat(p.spaceBefore ?? 0),
    SpaceAfter: engineFloat(p.spaceAfter ?? 0),
    AutoHyphenate: false,
    HyphenatedWordSize: 6,
    PreHyphen: 2,
    PostHyphen: 2,
    ConsecutiveHyphens: 8,
    Zone: engineFloat(36),
    WordSpacing: [engineFloat(0.8), engineFloat(1), engineFloat(1.33)],
    LetterSpacing: [engineFloat(0), engineFloat(0), engineFloat(0)],
    GlyphSpacing: [engineFloat(1), engineFloat(1), engineFloat(1)],
    AutoLeading: engineFloat(1.2),
    LeadingType: 0,
    Hanging: false,
    Burasagari: false,
    KinsokuOrder: 0,
    EveryLineComposer: false,
  });

  const activeParas: readonly PsdTextParagraph[] =
    input.paragraphs.length > 0 ? input.paragraphs : [{ length: fullText.length, align: 'left' }];
  const paraRunArray: EngineOut[] = [];
  const paraRunLengths: number[] = [];
  let pCovered = 0;
  for (let i = 0; i < activeParas.length && pCovered < fullText.length; i++) {
    const p = activeParas[i]!;
    const remaining = fullText.length - pCovered;
    const len = i === activeParas.length - 1 ? remaining : Math.min(remaining, Math.max(0, Math.round(p.length)));
    if (len <= 0) continue;
    pCovered += len;
    paraRunLengths.push(len);
    paraRunArray.push({
      ParagraphSheet: {
        DefaultStyleSheet: 0,
        Properties: makeParagraphProperties(p),
      },
    });
  }
  if (pCovered < fullText.length) {
    const rem = fullText.length - pCovered;
    const last = paraRunLengths.length - 1;
    if (last >= 0) {
      paraRunLengths[last] = paraRunLengths[last]! + rem;
    } else {
      paraRunLengths.push(rem);
      paraRunArray.push({
        ParagraphSheet: {
          DefaultStyleSheet: 0,
          Properties: makeParagraphProperties(activeParas[0]!),
        },
      });
    }
  }

  const cookie: Record<string, EngineOut> = {
    ShapeType: input.shapeType,
    PointBase: [engineFloat(0), engineFloat(0)],
    Base: {
      TransformPoint0: [engineFloat(1), engineFloat(0)],
      TransformPoint1: [engineFloat(0), engineFloat(1)],
      TransformPoint2: [engineFloat(0), engineFloat(0)],
    },
    ...(input.shapeType === 1
      ? { BoxBounds: [engineFloat(0), engineFloat(0), engineFloat(input.boxHeight), engineFloat(input.boxWidth)] }
      : {}),
  };

  const defaultStyleSheetData = makeStyleSheet(activeRuns[0]!);
  if (!fontIndex.has('AdobeInvisFont')) {
    fontSet.push({
      Name: 'AdobeInvisFont',
      Script: 0,
      FontType: 0,
      Synthetic: 0,
    });
  }

  const resourceDict: Record<string, EngineOut> = {
    KinsokuSet: [
      { Name: 'PhotoshopKinsokuHard', NoStart: '', NoEnd: '', Keep: '', Hanging: '', PredefinedTag: 0 },
      { Name: 'PhotoshopKinsokuSoft', NoStart: '', NoEnd: '', Keep: '', Hanging: '', PredefinedTag: 0 },
    ],
    MojiKumiSet: [
      { InternalName: 'Photoshop6MojiKumiSet1' },
      { InternalName: 'Photoshop6MojiKumiSet2' },
      { InternalName: 'Photoshop6MojiKumiSet3' },
      { InternalName: 'Photoshop6MojiKumiSet4' },
    ],
    TheNormalStyleSheet: 0,
    TheNormalParagraphSheet: 0,
    ParagraphSheetSet: [
      { Name: 'Normal RGB', DefaultStyleSheet: 0, Properties: makeParagraphProperties(activeParas[0]!) },
    ],
    StyleSheetSet: [{ Name: 'Normal RGB', StyleSheetData: defaultStyleSheetData }],
    FontSet: fontSet,
    SuperscriptSize: engineFloat(0.583),
    SuperscriptPosition: engineFloat(0.333),
    SubscriptSize: engineFloat(0.583),
    SubscriptPosition: engineFloat(0.333),
    SmallCapSize: engineFloat(0.7),
  };

  const engineBytes = writeEngineData({
    EngineDict: {
      Editor: { Text: fullText },
      ParagraphRun: {
        DefaultRunData: {
          ParagraphSheet: {
            DefaultStyleSheet: 0,
            Properties: {},
          },
        },
        RunArray: paraRunArray,
        RunLengthArray: paraRunLengths,
        IsJoinable: 1,
      },
      StyleRun: {
        DefaultRunData: { StyleSheet: { StyleSheetData: {} } },
        RunArray: styleRunArray,
        RunLengthArray: styleRunLengths,
        IsJoinable: 2,
      },
      GridInfo: {
        GridIsOn: false,
        GridLeading: engineFloat(22),
        GridLeadingFillColor: {
          Type: 1,
          Values: [engineFloat(0), engineFloat(0), engineFloat(0), engineFloat(1)],
        },
        AlignLineHeightToGridFlags: false,
      },
      AntiAlias: 4,
      UseFractionalGlyphWidths: true,
      Rendered: {
        Version: 1,
        Shapes: {
          WritingDirection: 0,
          Children: [
            {
              ShapeType: input.shapeType,
              Procession: 0,
              Lines: { WritingDirection: 0, Children: [] },
              Cookie: { Photoshop: cookie },
            },
          ],
        },
      },
      AlternateGlyphRun: {
        DefaultRunData: { Glyph: 0 },
        RunArray: [],
        RunLengthArray: [fullText.length],
        IsJoinable: 1,
      },
    },
    ResourceDict: resourceDict,
    // Photoshop 不同版本会从 DocumentResources 或 ResourceDict 取字体和样式表
    DocumentResources: resourceDict,
  });

  const [bLeft, bTop, bRight, bBottom] = input.bounds;
  const rctnDesc = (): DescVal => [
    'Objc',
    'Rctn',
    {
      'Top ': ['UntF', '#Pnt', bTop],
      Left: ['UntF', '#Pnt', bLeft],
      Btom: ['UntF', '#Pnt', bBottom],
      Rght: ['UntF', '#Pnt', bRight],
    },
  ];
  const w = new PsdBinaryWriter();
  w.u16(1); // TySh 版本 1
  for (const v of input.transform) w.f64(v);
  w.u16(50); // 文字版本 50
  w.u32(16); // 描述符版本 16
  writeDescriptor(w, 'TxLr', {
    'Txt ': ['TEXT', fullText],
    textGridding: ['enum', 'textGridding', 'None'],
    Ornt: ['enum', 'Ornt', 'Hrzn'],
    AntA: ['enum', 'Annt', 'antiAliasCrisp'],
    TextIndex: ['long', 0],
    bounds: rctnDesc(),
    boundingBox: rctnDesc(),
    EngineData: ['tdta', engineBytes],
  });
  // Warp 版本 (u16=1) + 描述符版本 (u32=16) + warp 描述符 + 4 × f64 边界
  w.u16(1).u32(16);
  writeDescriptor(w, 'warp', {
    warpStyle: ['enum', 'warpStyle', 'warpNone'],
    warpValue: ['doub', 0],
    warpPerspective: ['doub', 0],
    warpPerspectiveOther: ['doub', 0],
    warpRotate: ['enum', 'Ornt', 'Hrzn'],
    bounds: rctnDesc(),
    uOrder: ['long', 4],
    vOrder: ['long', 4],
  });
  w.f64(bLeft).f64(bTop).f64(bRight).f64(bBottom);
  return w.done();
}

export function sliceAlignmentNotice(): string {
  return new EngineSymbol('none').name;
}

export { strokeAlignOf };
