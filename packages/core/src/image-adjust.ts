import {
  NO_ADJUSTMENTS,
  type ImageAdjustments,
  type ImageCurves,
  type ImageFill,
  type ImageHsl,
  type ImageLut,
  type PresetFilter,
} from './model';
import { hasHsl } from './hsl';

/**
 * 图片调整面板的几节，以及按节重置、复制粘贴一套调整。都是纯函数，面板和命令共用。
 *
 * - filter：滤镜预设和强度，导入的查找表
 * - color：亮度、对比度、饱和度、色温、色调、色相
 * - tone：高光、阴影、白色、黑色
 * - hsl：HSL 8 色系分色调整
 * - curves：曲线
 * - detail：锐化、锐化半径、模糊、暗角
 * - frame：图片在形状里的缩放和位置
 */
export const IMAGE_SECTIONS = ['filter', 'color', 'tone', 'hsl', 'curves', 'detail', 'frame'] as const;
export type ImageSection = (typeof IMAGE_SECTIONS)[number];

export const COLOR_ADJUSTMENT_KEYS = ['brightness', 'contrast', 'saturation', 'temperature', 'tint', 'hue'] as const;
export const TONE_ADJUSTMENT_KEYS = ['highlights', 'shadows', 'whites', 'blacks'] as const;
export const DETAIL_ADJUSTMENT_KEYS = ['sharpen', 'sharpenRadius', 'blur', 'vignette'] as const;
const FRAME_KEYS = ['zoom', 'panX', 'panY'] as const;

/**
 * 整理调整参数，存进文档之前用：可选的锐化在不锐化时去掉（连同半径），半径是默认的 1 时去掉；
 * 可选的高光/阴影/白色/黑色/暗角为 0 时去掉；全都是默认值时返回 undefined，文档里不留一堆没有意义的零
 */
export function cleanAdjustments(adjust: ImageAdjustments): ImageAdjustments | undefined {
  const { sharpen, sharpenRadius, highlights, shadows, whites, blacks, vignette, ...base } = adjust;
  const next: ImageAdjustments = { ...base };
  if (sharpen) {
    next.sharpen = sharpen;
    if (sharpenRadius !== undefined && sharpenRadius !== 1) next.sharpenRadius = sharpenRadius;
  }
  if (highlights) next.highlights = highlights;
  if (shadows) next.shadows = shadows;
  if (whites) next.whites = whites;
  if (blacks) next.blacks = blacks;
  if (vignette) next.vignette = vignette;
  return Object.values(next).every((v) => v === 0) ? undefined : next;
}

/** 把 fill 上的一个可选字段设成 value；value 是 undefined 时去掉这个字段（不留 undefined 的键） */
function withField<K extends 'adjust' | 'curves' | 'hsl' | 'filter' | 'lut'>(
  fill: ImageFill,
  key: K,
  value: ImageFill[K] | undefined,
): ImageFill {
  const { [key]: _previous, ...rest } = fill;
  return (value === undefined ? rest : { ...rest, [key]: value }) as ImageFill;
}

/** 这一节有没有改过（面板上决定要不要显示这一节的"重置"） */
export function imageSectionChanged(fill: ImageFill, section: ImageSection): boolean {
  const adjust = fill.adjust;
  switch (section) {
    case 'filter':
      return fill.filter !== undefined || fill.lut !== undefined;
    case 'curves':
      return fill.curves !== undefined;
    case 'hsl':
      return hasHsl(fill.hsl);
    case 'color':
      return !!adjust && COLOR_ADJUSTMENT_KEYS.some((key) => adjust[key] !== 0);
    case 'tone':
      return !!adjust && TONE_ADJUSTMENT_KEYS.some((key) => (adjust[key] ?? 0) !== 0);
    case 'detail':
      return !!adjust && (!!adjust.sharpen || adjust.blur !== 0 || (adjust.vignette ?? 0) !== 0);
    case 'frame':
      return FRAME_KEYS.some((key) => fill[key] !== undefined);
  }
}

/** 把一节恢复成没调过的样子，别的节不动 */
export function resetImageSection(fill: ImageFill, section: ImageSection): ImageFill {
  switch (section) {
    case 'filter':
      return withField(withField(fill, 'filter', undefined), 'lut', undefined);
    case 'curves':
      return withField(fill, 'curves', undefined);
    case 'hsl':
      return withField(fill, 'hsl', undefined);
    case 'color':
    case 'tone':
    case 'detail': {
      if (!fill.adjust) return fill;
      const next: ImageAdjustments = { ...NO_ADJUSTMENTS, ...fill.adjust };
      if (section === 'color') for (const key of COLOR_ADJUSTMENT_KEYS) next[key] = 0;
      else if (section === 'tone') {
        for (const key of TONE_ADJUSTMENT_KEYS) delete next[key];
      } else {
        next.blur = 0;
        delete next.sharpen;
        delete next.sharpenRadius;
        delete next.vignette;
      }
      return withField(fill, 'adjust', cleanAdjustments(next));
    }
    case 'frame': {
      const { zoom: _zoom, panX: _panX, panY: _panY, ...rest } = fill;
      return rest;
    }
  }
}

/** 一套调整：调色和光影细节、曲线、HSL、滤镜和查找表。不含图片本身、修补层、蒙版和缩放位置（复制/粘贴调整搬的就是这些） */
export interface ImageLook {
  adjust?: ImageAdjustments;
  curves?: ImageCurves;
  hsl?: ImageHsl;
  filter?: PresetFilter;
  lut?: ImageLut;
}

export function imageLookOf(fill: ImageFill): ImageLook {
  const look: ImageLook = {};
  if (fill.adjust) look.adjust = fill.adjust;
  if (fill.curves) look.curves = fill.curves;
  if (fill.hsl) look.hsl = fill.hsl;
  if (fill.filter) look.filter = fill.filter;
  if (fill.lut) look.lut = fill.lut;
  return look;
}

/** 把一套调整整个换到另一张图片上：来源没有的项（比如没调曲线）目标上的也去掉，图片、修补层、缩放和位置不动 */
export function applyImageLook(fill: ImageFill, look: ImageLook): ImageFill {
  return withField(
    withField(
      withField(withField(withField(fill, 'adjust', look.adjust), 'curves', look.curves), 'hsl', look.hsl),
      'filter',
      look.filter,
    ),
    'lut',
    look.lut,
  );
}
