import {
  rgba,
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

export interface TemplateDef {
  id: string;
  /** 演示稿：打开后进幻灯片视图 */
  slides: boolean;
  /** 界面模板：新建对话框里放在"界面"一组 */
  ui?: boolean;
  build(t: Translate): DocumentData;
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
