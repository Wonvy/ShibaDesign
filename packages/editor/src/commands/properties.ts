import {
  hasBoxCorners,
  type BlendMode,
  type Effect,
  type Fill,
  type GradientFill,
  type ImageFill,
  type NodePatch,
  type RectNode,
  type SceneNode,
  type Stroke,
  type TextAlign,
  type TextStyle,
} from '@shiba/core';
import type { Editor } from '../editor';
import { DEFAULT_PASTE_STYLE_OPTIONS, type PasteStyleOptions } from '../types';
import type { Command } from './command';

/**
 * 拷贝图层样式、粘贴图层样式（Ctrl+Shift+C / Ctrl+Shift+V，同时兼容 ⌥⌘C / ⌥⌘V）：
 * 把一个对象的外观套到别的对象上。
 * 只记在编辑器里，不写进系统剪贴板，免得冲掉用户刚复制的对象
 */
interface PropertySet {
  opacity: number;
  blendMode: BlendMode;
  /** 省略表示来源没有这一项（比如编组没有填充） */
  fill?: Fill | null;
  stroke?: Stroke | null;
  cornerRadius?: number;
  corners?: Pick<RectNode, 'cornerRadii' | 'cornerStyle' | 'cornerSmoothing'>;
  text?: {
    style: TextStyle;
    align: TextAlign;
    textStyle?: string;
    autoSpace?: boolean;
    squeezePunctuation?: boolean;
    fillGradient?: GradientFill;
  };
  /** 投影、模糊；页面以外的对象都有 */
  effects?: readonly Effect[] | undefined;
  effectStyle?: string;
  hasEffects?: boolean;
}

const copied = new WeakMap<Editor, PropertySet>();

function propertiesOf(node: SceneNode): PropertySet {
  const props: PropertySet = { opacity: node.opacity, blendMode: node.blendMode };
  if ('fill' in node) {
    props.fill = node.type === 'text' && node.fillGradient ? node.fillGradient : node.fill;
  }
  if ('stroke' in node) props.stroke = node.stroke;
  if (hasBoxCorners(node)) {
    props.cornerRadius = node.cornerRadius;
    props.corners = {
      cornerRadii: node.cornerRadii,
      cornerStyle: node.cornerStyle,
      cornerSmoothing: node.cornerSmoothing,
    };
  } else if (node.type === 'polygon') {
    props.cornerRadius = node.cornerRadius;
    props.corners = {
      cornerStyle: node.cornerStyle,
      cornerSmoothing: node.cornerSmoothing,
    };
  }
  if (node.type === 'text') {
    props.text = {
      style: node.style,
      align: node.align,
      textStyle: node.textStyle,
      autoSpace: node.autoSpace,
      squeezePunctuation: node.squeezePunctuation,
      fillGradient: node.fillGradient,
    };
  }
  if (node.type !== 'page') {
    props.hasEffects = true;
    props.effects = node.effects;
    props.effectStyle = node.effectStyle;
  }
  return props;
}

/** 把来源图片的调色与滤镜套到目标图片上，保留目标自己的图片内容、裁切、蒙版与修补层 */
function mergeImageStyle(target: ImageFill, source: ImageFill): ImageFill {
  const next: ImageFill = { ...target };
  if (source.adjust !== undefined) next.adjust = source.adjust;
  else delete next.adjust;
  if (source.curves !== undefined) next.curves = source.curves;
  else delete next.curves;
  if (source.hsl !== undefined) next.hsl = source.hsl;
  else delete next.hsl;
  if (source.filter !== undefined) next.filter = source.filter;
  else delete next.filter;
  if (source.lut !== undefined) next.lut = source.lut;
  else delete next.lut;
  return next;
}

/**
 * 把复制来的属性换成对某个节点有意义的修改；文本支持纯色和渐变，画板不收图片。
 * preserveImage 为 true（拷贝/粘贴图层样式）时不替换图片本身：
 * 图片 → 图片按 options.imageAdjust 决定是否同步调色与滤镜，普通形状与图片之间互不覆盖填充
 */
function patchFor(
  node: SceneNode,
  props: PropertySet,
  preserveImage: boolean,
  options: PasteStyleOptions = DEFAULT_PASTE_STYLE_OPTIONS,
): NodePatch | null {
  const patch: Record<string, unknown> = {};
  if (options.opacity && node.type !== 'artboard') {
    patch.opacity = props.opacity;
    patch.blendMode = props.blendMode;
  }
  if (options.effects && node.type !== 'page' && props.hasEffects) {
    // 来源没有效果时把目标的效果也去掉（和填充、描边一样整套换过去）
    patch.effects = props.effects;
    patch.effectStyle = props.effectStyle;
  }
  if ('fill' in node && props.fill !== undefined) {
    const fill = props.fill;
    if (node.type === 'text') {
      if (options.fill) {
        if (fill === null || fill.type === 'solid') {
          patch.fill = fill;
          patch.fillGradient = undefined;
        } else if (fill.type === 'gradient') {
          patch.fillGradient = fill;
          if (fill.stops[0]) patch.fill = { type: 'solid', color: fill.stops[0].color };
        }
      }
    } else if (node.type === 'artboard') {
      if (options.fill && (fill === null || fill.type !== 'image')) patch.fill = fill;
    } else if (preserveImage) {
      const targetFill = node.fill;
      if (targetFill?.type === 'image') {
        if (options.imageAdjust && fill?.type === 'image') patch.fill = mergeImageStyle(targetFill, fill);
      } else if (options.fill && fill?.type !== 'image') {
        patch.fill = fill;
      }
    } else if (options.fill) {
      patch.fill = fill;
    }
  }
  if (options.stroke && 'stroke' in node && props.stroke !== undefined) patch.stroke = props.stroke;
  if (options.corners) {
    if (hasBoxCorners(node) && props.cornerRadius !== undefined) {
      patch.cornerRadius = props.cornerRadius;
      Object.assign(patch, props.corners);
    } else if (node.type === 'polygon' && props.cornerRadius !== undefined) {
      patch.cornerRadius = props.cornerRadius;
      if (props.corners) {
        patch.cornerStyle = props.corners.cornerStyle;
        patch.cornerSmoothing = props.corners.cornerSmoothing;
      }
    }
  }
  if (options.text && node.type === 'text' && props.text) {
    patch.style = props.text.style;
    patch.align = props.text.align;
    patch.textStyle = props.text.textStyle;
    patch.autoSpace = props.text.autoSpace;
    patch.squeezePunctuation = props.text.squeezePunctuation;
    if (options.fill && props.text.fillGradient !== undefined) patch.fillGradient = props.text.fillGradient;
  }
  return Object.keys(patch).length > 0 ? (patch as NodePatch) : null;
}

export const copyProperties: Command = {
  id: 'edit.copyProperties',
  enabled: (editor) => editor.selection.length === 1,
  run(editor) {
    const node = editor.selectedNodes()[0];
    if (!node) return;
    copied.set(editor, propertiesOf(node));
    editor.notice('copiedStyle');
  },
};

export const pasteProperties: Command<Partial<PasteStyleOptions> | undefined> = {
  id: 'edit.pasteProperties',
  enabled: (editor) => copied.has(editor) && editor.selection.length > 0,
  run(editor, override) {
    const props = copied.get(editor);
    if (!props) return;
    const options: PasteStyleOptions = override ? { ...editor.view.pasteStyle, ...override } : editor.view.pasteStyle;
    let applied = false;
    editor.updateSelection('paste properties', (node) => {
      const patch = patchFor(node, props, true, options);
      if (patch) applied = true;
      return patch;
    });
    editor.store.sealHistory();
    if (applied) editor.notice('pastedStyle');
  },
};

/** 有没有复制过属性（界面上决定"粘贴图层样式"能不能点） */
export function hasCopiedProperties(editor: Editor): boolean {
  return copied.has(editor);
}

/** 吸管用：把 source 的外观套到选中的对象上；fillOnly 只套填充（Alt 点） */
export function applyPropertiesFrom(editor: Editor, source: SceneNode, fillOnly: boolean): void {
  const props = propertiesOf(source);
  editor.updateSelection('eyedropper', (node) => {
    const patch = patchFor(node, props, false);
    if (!patch || !fillOnly) return patch;
    if (node.type === 'text') {
      const out: Record<string, unknown> = {};
      if ('fill' in patch) out.fill = (patch as { fill: unknown }).fill;
      if ('fillGradient' in patch) out.fillGradient = (patch as { fillGradient: unknown }).fillGradient;
      return Object.keys(out).length > 0 ? (out as NodePatch) : null;
    }
    return 'fill' in patch ? ({ fill: (patch as { fill: unknown }).fill } as NodePatch) : null;
  });
  editor.store.sealHistory();
}
