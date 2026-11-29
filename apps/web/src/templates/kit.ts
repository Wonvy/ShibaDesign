import {
  rgba,
  type Asset,
  type Color,
  type ColorRole,
  type ColorStyleDef,
  type DocumentData,
  type SolidFill,
  type TextRole,
  type TextStyle,
  type TextStyleDef,
} from '@shiba/core';

/** 内置模板共用的小工具：配色、字号，以及带用途的颜色样式、文字样式 */

export type Translate = (key: string) => string;

/** 模板的分类：新建对话框里按它筛选 */
export const TEMPLATE_CATEGORIES = ['slides', 'ui', 'print', 'social'] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

export interface TemplateDef {
  id: string;
  /** 演示稿：打开后进幻灯片视图 */
  slides: boolean;
  /** 界面模板：新建对话框里放在"界面"一组 */
  ui?: boolean;
  /** 分类（演示稿、界面、印刷品、社交媒体） */
  category: TemplateCategory;
  build(t: Translate): DocumentData;
  /** 模板用到的图片（文档里图片填充的 assetId 对得上）。只在浏览器里能生成；省略表示没有图片 */
  assets?(): Asset[];
}

export interface Palette {
  background: Color;
  text: Color;
  accent: Color;
  muted: Color;
}

export type TypeScale = Record<TextRole, TextStyle>;

export interface Theme {
  colors: ColorStyleDef[];
  texts: TextStyleDef[];
}

export function hex(value: string, a = 1): Color {
  const n = Number.parseInt(value.slice(1), 16);
  return rgba(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, a);
}

export function type(
  latin: string,
  cjk: string,
  fontSize: number,
  fontWeight: number,
  lineHeight: number,
  letterSpacing = 0,
): TextStyle {
  return { fontFamily: { latin, cjk }, fontSize, fontWeight, lineHeight, letterSpacing };
}

/** 一套带用途的颜色样式和文字样式。id 在一份文档里不重复就行，模板里用固定的 */
export function theme(t: Translate, palette: Palette, scale: TypeScale): Theme {
  const colorRoles: ColorRole[] = ['background', 'text', 'accent', 'muted'];
  const textRoles: TextRole[] = ['title', 'subtitle', 'body', 'caption'];
  return {
    colors: colorRoles.map((role) => ({
      id: `color-${role}`,
      name: t(`template.styleName.${role}`),
      color: palette[role],
      role,
    })),
    texts: textRoles.map((role) => ({
      id: `text-${role}`,
      name: t(`template.styleName.${role}`),
      style: scale[role],
      role,
    })),
  };
}

export function colorOf(theme: Theme, role: ColorRole): SolidFill {
  const style = theme.colors.find((c) => c.role === role)!;
  return { type: 'solid', color: style.color, colorStyle: style.id };
}

export function textOf(theme: Theme, role: TextRole): TextStyleDef {
  return theme.texts.find((s) => s.role === role)!;
}
