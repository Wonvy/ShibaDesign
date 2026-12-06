import type { PdfBookmark, PdfExportOptions, PdfOutputIntent, PdfPageSize } from '@shiba/renderer/pdf';

/**
 * 导出 PDF 的选项模型、纸张尺寸换算、页码范围解析、快捷预设与选项规范化。
 * 纯函数实现，不依赖浏览器全局对象，可在 Node 中直接单测。
 */

export const MM_TO_PT = 72 / 25.4;
export const IN_TO_PT = 72;

export type PdfUnit = 'mm' | 'pt' | 'in';
export type PdfScope = 'all' | 'current' | 'selection' | 'range';
export type PdfStandardChoice = 'standard' | 'pdfa-2b' | 'pdfx-4';
export type PdfPaperPreset = 'artboard' | 'a4' | 'a3' | 'a5' | 'b5' | 'letter' | 'legal' | 'tabloid' | 'custom';
export type PdfOrientation = 'auto' | 'portrait' | 'landscape';
export type PdfFitMode = 'contain' | 'cover' | 'center';
export type PdfCompression = 'auto' | 'jpeg' | 'lossless';
export type PdfDpiChoice = 0 | 72 | 150 | 300;
export type PdfRasterScale = 1 | 2 | 3;
export type PdfQuickPreset = 'standard' | 'print' | 'small' | 'archive' | 'pdfx';

export interface PaperSpec {
  id: Exclude<PdfPaperPreset, 'artboard' | 'custom'>;
  /** 纵向宽度（pt） */
  widthPt: number;
  /** 纵向高度（pt） */
  heightPt: number;
  /** 给人看的标称尺寸（无语言差异） */
  dimLabel: string;
}

export const PDF_PAPER_SPECS: readonly PaperSpec[] = [
  { id: 'a4', widthPt: 210 * MM_TO_PT, heightPt: 297 * MM_TO_PT, dimLabel: '210 × 297 mm' },
  { id: 'a3', widthPt: 297 * MM_TO_PT, heightPt: 420 * MM_TO_PT, dimLabel: '297 × 420 mm' },
  { id: 'a5', widthPt: 148 * MM_TO_PT, heightPt: 210 * MM_TO_PT, dimLabel: '148 × 210 mm' },
  { id: 'b5', widthPt: 176 * MM_TO_PT, heightPt: 250 * MM_TO_PT, dimLabel: '176 × 250 mm' },
  { id: 'letter', widthPt: 8.5 * IN_TO_PT, heightPt: 11 * IN_TO_PT, dimLabel: '8.5 × 11 in' },
  { id: 'legal', widthPt: 8.5 * IN_TO_PT, heightPt: 14 * IN_TO_PT, dimLabel: '8.5 × 14 in' },
  { id: 'tabloid', widthPt: 11 * IN_TO_PT, heightPt: 17 * IN_TO_PT, dimLabel: '11 × 17 in' },
];

export const PDF_DPI_OPTIONS: readonly PdfDpiChoice[] = [0, 300, 150, 72];
export const PDF_RASTER_SCALES: readonly PdfRasterScale[] = [1, 2, 3];

export interface PdfExportChoice {
  scope: PdfScope;
  /** 仅 scope === 'range' 时生效，例如 "1-3, 5" */
  pageRange: string;
  /** scope 为 all 时跳过隐藏的幻灯片 */
  skipHidden: boolean;
  /** 格式标准 */
  standard: PdfStandardChoice;
  /** 页面尺寸预设 */
  paper: PdfPaperPreset;
  /** 自定义纸张宽高（以 customUnit 为单位） */
  customWidth: number;
  customHeight: number;
  customUnit: PdfUnit;
  /** 预设纸张的方向 */
  orientation: PdfOrientation;
  /** 缩放适配方式 */
  fit: PdfFitMode;
  /** 四周页边距（mm） */
  marginMm: number;
  /** 四周出血（mm） */
  bleedMm: number;
  /** 裁切标记 */
  cropMarks: boolean;
  /** 图片压缩方式 */
  compression: PdfCompression;
  /** JPEG 压缩质量（1–100） */
  jpegQuality: number;
  /** 图片最大有效分辨率（DPI；0 表示不降采样） */
  maxDpi: PdfDpiChoice;
  /** 阴影、模糊等非矢量内容的光栅化倍率 */
  rasterScale: PdfRasterScale;
  /** 所有文字转为矢量轮廓 */
  outlineText: boolean;
  /** 包含书签 */
  bookmarks: boolean;
  /** 包含链接 */
  links: boolean;
  /** 包含无障碍标签 */
  tagged: boolean;
  /** 在标准 PDF 中嵌入 ShibaDesign 源数据，重新打开可无损编辑 */
  embedSource: boolean;
}

export const DEFAULT_PDF_CHOICE: PdfExportChoice = {
  scope: 'all',
  pageRange: '',
  skipHidden: false,
  standard: 'standard',
  paper: 'artboard',
  customWidth: 210,
  customHeight: 297,
  customUnit: 'mm',
  orientation: 'auto',
  fit: 'contain',
  marginMm: 0,
  bleedMm: 0,
  cropMarks: false,
  compression: 'auto',
  jpegQuality: 85,
  maxDpi: 0,
  rasterScale: 2,
  outlineText: false,
  bookmarks: true,
  links: true,
  tagged: true,
  embedSource: false,
};

const VALID_SCOPES = new Set<PdfScope>(['all', 'current', 'selection', 'range']);
const VALID_STANDARDS = new Set<PdfStandardChoice>(['standard', 'pdfa-2b', 'pdfx-4']);
const VALID_PAPERS = new Set<PdfPaperPreset>([
  'artboard',
  'a4',
  'a3',
  'a5',
  'b5',
  'letter',
  'legal',
  'tabloid',
  'custom',
]);
const VALID_UNITS = new Set<PdfUnit>(['mm', 'pt', 'in']);
const VALID_ORIENTATIONS = new Set<PdfOrientation>(['auto', 'portrait', 'landscape']);
const VALID_FITS = new Set<PdfFitMode>(['contain', 'cover', 'center']);
const VALID_COMPRESSIONS = new Set<PdfCompression>(['auto', 'jpeg', 'lossless']);

function clampNum(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export function normalizePdfChoice(raw: Partial<PdfExportChoice> | null | undefined): PdfExportChoice {
  const d = DEFAULT_PDF_CHOICE;
  const maxDpi = PDF_DPI_OPTIONS.includes(raw?.maxDpi as PdfDpiChoice) ? (raw!.maxDpi as PdfDpiChoice) : d.maxDpi;
  const rasterScale = PDF_RASTER_SCALES.includes(raw?.rasterScale as PdfRasterScale)
    ? (raw!.rasterScale as PdfRasterScale)
    : d.rasterScale;
  return {
    scope: raw?.scope && VALID_SCOPES.has(raw.scope) ? raw.scope : d.scope,
    pageRange: typeof raw?.pageRange === 'string' ? raw.pageRange : d.pageRange,
    skipHidden: typeof raw?.skipHidden === 'boolean' ? raw.skipHidden : d.skipHidden,
    standard: raw?.standard && VALID_STANDARDS.has(raw.standard) ? raw.standard : d.standard,
    paper: raw?.paper && VALID_PAPERS.has(raw.paper) ? raw.paper : d.paper,
    customWidth: clampNum(raw?.customWidth, d.customWidth, 1, 50000),
    customHeight: clampNum(raw?.customHeight, d.customHeight, 1, 50000),
    customUnit: raw?.customUnit && VALID_UNITS.has(raw.customUnit) ? raw.customUnit : d.customUnit,
    orientation: raw?.orientation && VALID_ORIENTATIONS.has(raw.orientation) ? raw.orientation : d.orientation,
    fit: raw?.fit && VALID_FITS.has(raw.fit) ? raw.fit : d.fit,
    marginMm: clampNum(raw?.marginMm, d.marginMm, 0, 200),
    bleedMm: clampNum(raw?.bleedMm, d.bleedMm, 0, 50),
    cropMarks: typeof raw?.cropMarks === 'boolean' ? raw.cropMarks : d.cropMarks,
    compression: raw?.compression && VALID_COMPRESSIONS.has(raw.compression) ? raw.compression : d.compression,
    jpegQuality: Math.round(clampNum(raw?.jpegQuality, d.jpegQuality, 1, 100)),
    maxDpi,
    rasterScale,
    outlineText: typeof raw?.outlineText === 'boolean' ? raw.outlineText : d.outlineText,
    bookmarks: typeof raw?.bookmarks === 'boolean' ? raw.bookmarks : d.bookmarks,
    links: typeof raw?.links === 'boolean' ? raw.links : d.links,
    tagged: typeof raw?.tagged === 'boolean' ? raw.tagged : d.tagged,
    embedSource: typeof raw?.embedSource === 'boolean' ? raw.embedSource : d.embedSource,
  };
}

/** 各快捷预设改动的参数子集（保留用户的范围和纸张选择） */
type PresetFields = Pick<
  PdfExportChoice,
  | 'standard'
  | 'bleedMm'
  | 'cropMarks'
  | 'compression'
  | 'jpegQuality'
  | 'maxDpi'
  | 'rasterScale'
  | 'outlineText'
  | 'bookmarks'
  | 'links'
  | 'tagged'
  | 'embedSource'
>;

export const PDF_QUICK_PRESETS: Record<PdfQuickPreset, PresetFields> = {
  standard: {
    standard: 'standard',
    bleedMm: 0,
    cropMarks: false,
    compression: 'auto',
    jpegQuality: 85,
    maxDpi: 0,
    rasterScale: 2,
    outlineText: false,
    bookmarks: true,
    links: true,
    tagged: true,
    embedSource: false,
  },
  small: {
    standard: 'standard',
    bleedMm: 0,
    cropMarks: false,
    compression: 'jpeg',
    jpegQuality: 75,
    maxDpi: 150,
    rasterScale: 1,
    outlineText: false,
    bookmarks: true,
    links: true,
    tagged: false,
    embedSource: false,
  },
  print: {
    standard: 'standard',
    bleedMm: 3,
    cropMarks: true,
    compression: 'lossless',
    jpegQuality: 95,
    maxDpi: 300,
    rasterScale: 3,
    outlineText: false,
    bookmarks: false,
    links: false,
    tagged: false,
    embedSource: false,
  },
  archive: {
    standard: 'pdfa-2b',
    bleedMm: 0,
    cropMarks: false,
    compression: 'auto',
    jpegQuality: 85,
    maxDpi: 0,
    rasterScale: 2,
    outlineText: false,
    bookmarks: true,
    links: true,
    tagged: true,
    embedSource: false,
  },
  pdfx: {
    standard: 'pdfx-4',
    bleedMm: 3,
    cropMarks: true,
    compression: 'lossless',
    jpegQuality: 95,
    maxDpi: 300,
    rasterScale: 3,
    outlineText: true,
    bookmarks: false,
    links: false,
    tagged: false,
    embedSource: false,
  },
};

export function applyPdfPreset(choice: PdfExportChoice, preset: PdfQuickPreset): PdfExportChoice {
  return { ...choice, ...PDF_QUICK_PRESETS[preset] };
}

/** 识别当前配置是否精确匹配某个快捷预设，不匹配时返回 null */
export function matchPdfPreset(choice: PdfExportChoice): PdfQuickPreset | null {
  for (const [id, spec] of Object.entries(PDF_QUICK_PRESETS) as [PdfQuickPreset, PresetFields][]) {
    const matches = (Object.keys(spec) as (keyof PresetFields)[]).every((key) => {
      if (key === 'jpegQuality' && choice.compression !== 'jpeg') return true;
      return choice[key] === spec[key];
    });
    if (matches) return id;
  }
  return null;
}

export function toPoints(value: number, unit: PdfUnit): number {
  if (unit === 'mm') return value * MM_TO_PT;
  if (unit === 'in') return value * IN_TO_PT;
  return value;
}

export function fromPoints(pt: number, unit: PdfUnit): number {
  const raw = unit === 'mm' ? pt / MM_TO_PT : unit === 'in' ? pt / IN_TO_PT : pt;
  return Math.round(raw * 100) / 100;
}

export type PageRangeResult = { ok: true; indices: number[] } | { ok: false; error: 'empty' | 'syntax' | 'outOfRange' };

/**
 * 解析页码范围字符串（1-based，如 "1-3, 5, 7-9"），返回去重保序的 0-based 页码索引。
 * 兼容中英文逗号、顿号、破折号。
 */
export function parsePageRange(input: string, total: number): PageRangeResult {
  if (total <= 0) return { ok: false, error: 'outOfRange' };
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, error: 'empty' };
  const parts = trimmed
    .split(/[,，、]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return { ok: false, error: 'empty' };
  const seen = new Set<number>();
  const indices: number[] = [];
  for (const part of parts) {
    const single = /^(\d+)$/.exec(part);
    if (single) {
      const page = Number(single[1]);
      if (page < 1 || page > total) return { ok: false, error: 'outOfRange' };
      const idx = page - 1;
      if (!seen.has(idx)) {
        seen.add(idx);
        indices.push(idx);
      }
      continue;
    }
    const range = /^(\d+)\s*[-–—~]\s*(\d+)$/.exec(part);
    if (!range) return { ok: false, error: 'syntax' };
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start < 1 || end < 1 || start > total || end > total) return { ok: false, error: 'outOfRange' };
    const step = start <= end ? 1 : -1;
    for (let page = start; step > 0 ? page <= end : page >= end; page += step) {
      const idx = page - 1;
      if (!seen.has(idx)) {
        seen.add(idx);
        indices.push(idx);
      }
    }
  }
  return indices.length > 0 ? { ok: true, indices } : { ok: false, error: 'empty' };
}

/** 校验印刷厂提供的输出设备（打印机）ICC 色彩配置文件 */
export function parseIccProfile(profile: Uint8Array, fileName: string): PdfOutputIntent | null {
  if (profile.length < 132) return null;
  const tag = (at: number): string => String.fromCharCode(...profile.subarray(at, at + 4));
  const components = { CMYK: 4, 'RGB ': 3, GRAY: 1 }[tag(16)];
  if (tag(36) !== 'acsp' || tag(12) !== 'prtr' || !components) return null;
  const info = fileName.replace(/\.ic[cm]$/i, '') || 'Custom';
  return { profile, components: components as 3 | 4, condition: 'Custom', info };
}

/** 把用户的纸张与适配设置转成渲染器认识的 PdfPageSize（按画板原尺寸时返回 undefined） */
export function resolvePdfPageSize(choice: PdfExportChoice): PdfPageSize | undefined {
  if (choice.paper === 'artboard') return undefined;
  let width: number;
  let height: number;
  let autoOrientation = false;
  if (choice.paper === 'custom') {
    width = Math.max(1, toPoints(choice.customWidth, choice.customUnit));
    height = Math.max(1, toPoints(choice.customHeight, choice.customUnit));
  } else {
    const spec = PDF_PAPER_SPECS.find((s) => s.id === choice.paper) ?? PDF_PAPER_SPECS[0]!;
    if (choice.orientation === 'landscape') {
      width = spec.heightPt;
      height = spec.widthPt;
    } else {
      width = spec.widthPt;
      height = spec.heightPt;
      autoOrientation = choice.orientation === 'auto';
    }
  }
  return {
    width,
    height,
    fit: choice.fit,
    margin: choice.marginMm > 0 ? choice.marginMm * MM_TO_PT : 0,
    autoOrientation,
  };
}

export interface PdfBuildExtras {
  title?: string;
  bookmarks?: readonly (PdfBookmark | null)[];
  language?: string;
  outputIntent?: PdfOutputIntent;
  shibaSource?: Uint8Array;
}

/** 把界面选项和文档上下文拼成传给 editor.exportPdf 的完整选项 */
export function buildPdfExportOptions(choice: PdfExportChoice, extras: PdfBuildExtras): PdfExportOptions {
  const standard = choice.standard === 'standard' ? undefined : choice.standard;
  const pageSize = resolvePdfPageSize(choice);
  const bleed = choice.bleedMm > 0 ? choice.bleedMm * MM_TO_PT : 0;
  const hasImageOpts = choice.compression !== 'auto' || choice.maxDpi > 0;
  return {
    ...(extras.title ? { title: extras.title } : {}),
    ...(choice.bookmarks && extras.bookmarks ? { bookmarks: extras.bookmarks } : {}),
    includeLinks: choice.links,
    tagged: choice.tagged,
    ...(extras.language ? { language: extras.language } : {}),
    ...(standard ? { standard } : {}),
    ...(standard === 'pdfx-4' && extras.outputIntent ? { outputIntent: extras.outputIntent } : {}),
    ...(pageSize ? { pageSize } : {}),
    ...(bleed > 0 ? { bleed } : {}),
    ...(choice.cropMarks ? { cropMarks: true } : {}),
    ...(choice.outlineText ? { outlineText: true } : {}),
    ...(hasImageOpts
      ? {
          images: {
            compression: choice.compression,
            quality: choice.jpegQuality,
            ...(choice.maxDpi > 0 ? { maxDpi: choice.maxDpi } : {}),
          },
        }
      : {}),
    rasterScale: choice.rasterScale,
    // PDF/A 和 PDF/X 不允许嵌入非标准私有数据
    ...(choice.embedSource && !standard && extras.shibaSource ? { shibaSource: extras.shibaSource } : {}),
  };
}
