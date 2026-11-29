import {
  MAX_STYLE_NAME,
  MAX_STYLES,
  applyTextStyle,
  cleanTextStyle,
  colorStyles,
  effectStyles,
  findColorStyle,
  findEffectStyle,
  findGradientStyle,
  findGridStyle,
  findTextStyle,
  gradientStyles,
  gridStyles,
  hasShapeStyle,
  isShadow,
  newStyleId,
  paragraphOfText,
  plainEffects,
  plainGradient,
  setBaseStyle,
  textStyles,
  type Color,
  type ColorRole,
  type ColorStyleDef,
  type EffectStyleDef,
  type GradientFill,
  type GradientStyleDef,
  type GridStyleDef,
  type LayoutGrid,
  type TextRole,
  type NodePatch,
  type SceneNode,
  type ShadowEffect,
  type TextNode,
  type TextStyle,
  type TextStyleDef,
  type Transaction,
} from '@shiba/core';
import type { Editor } from '../editor';
import type { Command } from './command';

/**
 * 颜色样式和文字样式的命令。样式存在根页面上，改样式时链接它的对象由 core 的整理器一起改（见 styles.ts），
 * 所以这里只管改样式列表和链接本身。样式的名字由界面起（内核不产生给人看的文字）。
 */

/** 颜色样式套在哪：填充、描边，或者第几个效果（投影、内阴影）的颜色 */
export type ColorTarget = 'fill' | 'stroke' | { effect: number };

/** 第 index 个效果，是阴影时返回它 */
function shadowAt(node: SceneNode, index: number): ShadowEffect | null {
  const effect = node.effects?.[index];
  return effect && isShadow(effect) ? effect : null;
}

function writeColorStyles(tx: Transaction, editor: Editor, next: readonly ColorStyleDef[]): void {
  tx.update(editor.store.root.id, { colorStyles: next.length > 0 ? next : undefined });
}

function writeTextStyles(tx: Transaction, editor: Editor, next: readonly TextStyleDef[]): void {
  tx.update(editor.store.root.id, { textStyles: next.length > 0 ? next : undefined });
}

const tidyName = (name: string): string => name.trim().slice(0, MAX_STYLE_NAME);

/** 能套颜色样式的填充：形状、画板背景、文本（整段的颜色） */
function canFill(node: SceneNode): boolean {
  return 'fill' in node;
}

/** 给一个节点的填充或描边套上颜色样式 */
function linkColor(node: SceneNode, target: ColorTarget, style: ColorStyleDef): NodePatch | null {
  if (typeof target === 'object') {
    const shadow = shadowAt(node, target.effect);
    if (!shadow) return null;
    const effects = node.effects!.map((e, i) =>
      i === target.effect ? { ...shadow, color: style.color, colorStyle: style.id } : e,
    );
    return { effects };
  }
  if (target === 'stroke') {
    if (!hasShapeStyle(node)) return null;
    return { stroke: { ...(node.stroke ?? { width: 1 }), color: style.color, colorStyle: style.id } };
  }
  if (!canFill(node)) return null;
  if (node.type === 'text') {
    // 整段换色，单独设过颜色的字也跟着换，和改整段颜色一样
    const patch = setBaseStyle(node, { color: style.color });
    return { ...patch, fill: { type: 'solid', color: style.color, colorStyle: style.id } };
  }
  return { fill: { type: 'solid', color: style.color, colorStyle: style.id } } as NodePatch;
}

/** 选区里第一个能取到颜色的对象的颜色，新建颜色样式时用 */
export function selectionColor(editor: Editor, target: ColorTarget): Color | null {
  for (const node of editor.selectedNodes()) {
    if (typeof target === 'object') {
      const shadow = shadowAt(node, target.effect);
      if (shadow) return shadow.color;
      continue;
    }
    if (target === 'stroke' && hasShapeStyle(node) && node.stroke) return node.stroke.color;
    if (target === 'fill' && 'fill' in node && node.fill?.type === 'solid') return node.fill.color;
  }
  return null;
}

export interface AddColorStyleArgs {
  /** 不给时自动生成 */
  id?: string;
  name: string;
  color: Color;
  /** 同时把选中对象的填充或描边链接到新样式 */
  link?: ColorTarget;
}

export const addColorStyle: Command<AddColorStyleArgs> = {
  id: 'style.color.add',
  enabled: (editor) => colorStyles(editor.store).length < MAX_STYLES,
  run(editor, { id, name, color, link }) {
    const style: ColorStyleDef = { id: id ?? newStyleId(), name: tidyName(name), color };
    editor.store.transact('add color style', (tx) => {
      writeColorStyles(tx, editor, [...colorStyles(editor.store), style]);
      if (!link) return;
      for (const node of editor.selectedNodes()) {
        const patch = linkColor(node, link, style);
        if (patch) tx.update(node.id, patch);
      }
    });
    editor.store.sealHistory();
  },
};

export interface UpdateColorStyleArgs {
  id: string;
  name?: string;
  color?: Color;
  /** 拖取色器时传同一个键，整个拖动合并成一步撤销；结束后调用方自己 sealHistory */
  mergeKey?: string;
}

export const updateColorStyle: Command<UpdateColorStyleArgs> = {
  id: 'style.color.update',
  enabled: (editor, args) => findColorStyle(editor.store, args?.id) !== null,
  run(editor, { id, name, color, mergeKey }) {
    const next = colorStyles(editor.store).map((s) =>
      s.id === id ? { ...s, ...(name !== undefined && { name: tidyName(name) }), ...(color && { color }) } : s,
    );
    editor.store.transact('color style', (tx) => writeColorStyles(tx, editor, next), { mergeKey });
    if (!mergeKey) editor.store.sealHistory();
  },
};

/** 删掉颜色样式：链接它的对象断开链接，颜色留着 */
export const removeColorStyle: Command<{ id: string }> = {
  id: 'style.color.remove',
  enabled: (editor, args) => findColorStyle(editor.store, args?.id) !== null,
  run(editor, { id }) {
    const next = colorStyles(editor.store).filter((s) => s.id !== id);
    editor.store.transact('remove color style', (tx) => writeColorStyles(tx, editor, next));
    editor.store.sealHistory();
  },
};

/** 把选中对象的填充或描边链接到一个颜色样式 */
export const applyColorStyle: Command<{ id: string; target: ColorTarget }> = {
  id: 'style.color.apply',
  enabled: (editor, args) => findColorStyle(editor.store, args?.id) !== null && editor.selection.length > 0,
  run(editor, { id, target }) {
    const style = findColorStyle(editor.store, id);
    if (!style) return;
    editor.updateSelection('apply color style', (node) => linkColor(node, target, style));
    editor.store.sealHistory();
  },
};

/** 断开选中对象的填充或描边和颜色样式的链接，颜色不变 */
export const detachColorStyle: Command<{ target: ColorTarget }> = {
  id: 'style.color.detach',
  run(editor, { target }) {
    editor.updateSelection('detach color style', (node) => {
      if (typeof target === 'object') {
        const shadow = shadowAt(node, target.effect);
        if (!shadow?.colorStyle) return null;
        const { colorStyle: _drop, ...rest } = shadow;
        return { effects: node.effects!.map((e, i) => (i === target.effect ? rest : e)) };
      }
      if (target === 'stroke' && hasShapeStyle(node) && node.stroke?.colorStyle) {
        const { colorStyle: _drop, ...stroke } = node.stroke;
        return { stroke };
      }
      if (target === 'fill' && 'fill' in node && node.fill?.type === 'solid' && node.fill.colorStyle) {
        const { colorStyle: _drop, ...fill } = node.fill;
        return { fill } as NodePatch;
      }
      return null;
    });
    editor.store.sealHistory();
  },
};

/** 选中的文本 */
function selectedTexts(editor: Editor): TextNode[] {
  return editor.selectedNodes().filter((n): n is TextNode => n.type === 'text');
}

export interface AddTextStyleArgs {
  id?: string;
  name: string;
  /** 不给时取选中的第一段文本的样式 */
  style?: TextStyle;
  /** 同时把选中的文本链接到新样式 */
  link?: boolean;
}

export const addTextStyle: Command<AddTextStyleArgs> = {
  id: 'style.text.add',
  enabled: (editor, args) =>
    textStyles(editor.store).length < MAX_STYLES && (!!args?.style || selectedTexts(editor).length > 0),
  run(editor, { id, name, style, link }) {
    const text = style ? undefined : selectedTexts(editor)[0];
    const source = style ?? text?.style ?? editor.defaultTextStyle;
    // 段落参数（对齐、段距）从选中的文本取；左对齐、没有段距的不记
    const paragraph = text ? paragraphOfText(text) : undefined;
    const def: TextStyleDef = {
      id: id ?? newStyleId(),
      name: tidyName(name),
      style: cleanTextStyle(source),
      ...(paragraph ? { paragraph } : {}),
    };
    editor.store.transact('add text style', (tx) => {
      writeTextStyles(tx, editor, [...textStyles(editor.store), def]);
      if (link) for (const node of selectedTexts(editor)) tx.update(node.id, applyTextStyle(node, def));
    });
    editor.store.sealHistory();
  },
};

export interface UpdateTextStyleArgs {
  id: string;
  name?: string;
  style?: TextStyle;
}

export const updateTextStyle: Command<UpdateTextStyleArgs> = {
  id: 'style.text.update',
  enabled: (editor, args) => findTextStyle(editor.store, args?.id) !== null,
  run(editor, { id, name, style }) {
    const next = textStyles(editor.store).map((s) =>
      s.id === id
        ? { ...s, ...(name !== undefined && { name: tidyName(name) }), ...(style && { style: cleanTextStyle(style) }) }
        : s,
    );
    editor.store.transact('text style', (tx) => writeTextStyles(tx, editor, next));
    editor.store.sealHistory();
  },
};

/** 用选中的第一段文本现在的样子重新定义文字样式，所有链接它的文本跟着变，选中的文本也链接上 */
export const redefineTextStyle: Command<{ id: string }> = {
  id: 'style.text.redefine',
  enabled: (editor, args) => findTextStyle(editor.store, args?.id) !== null && selectedTexts(editor).length > 0,
  run(editor, { id }) {
    const texts = selectedTexts(editor);
    const source = texts[0];
    const current = findTextStyle(editor.store, id);
    if (!source || !current) return;
    const { paragraph: _old, ...rest } = current;
    const paragraph = paragraphOfText(source);
    const def: TextStyleDef = { ...rest, style: cleanTextStyle(source.style), ...(paragraph ? { paragraph } : {}) };
    editor.store.transact('redefine text style', (tx) => {
      writeTextStyles(
        tx,
        editor,
        textStyles(editor.store).map((s) => (s.id === id ? def : s)),
      );
      for (const node of texts) {
        const latest = tx.get(node.id);
        if (latest?.type === 'text') tx.update(node.id, applyTextStyle(latest, def));
      }
    });
    editor.store.sealHistory();
  },
};

export const removeTextStyle: Command<{ id: string }> = {
  id: 'style.text.remove',
  enabled: (editor, args) => findTextStyle(editor.store, args?.id) !== null,
  run(editor, { id }) {
    const next = textStyles(editor.store).filter((s) => s.id !== id);
    editor.store.transact('remove text style', (tx) => writeTextStyles(tx, editor, next));
    editor.store.sealHistory();
  },
};

/** 给选中的文本套用文字样式（整个文本） */
export const applyTextStyleCommand: Command<{ id: string }> = {
  id: 'style.text.apply',
  enabled: (editor, args) => findTextStyle(editor.store, args?.id) !== null && selectedTexts(editor).length > 0,
  run(editor, { id }) {
    const def = findTextStyle(editor.store, id);
    if (!def) return;
    editor.updateSelection('apply text style', (node) => (node.type === 'text' ? applyTextStyle(node, def) : null));
    editor.store.sealHistory();
  },
};

/** 断开选中文本和文字样式的链接，样子不变 */
export const detachTextStyle: Command = {
  id: 'style.text.detach',
  enabled: (editor) => selectedTexts(editor).some((n) => n.textStyle !== undefined),
  run(editor) {
    editor.store.transact('detach text style', (tx) => {
      for (const node of selectedTexts(editor)) {
        if (node.textStyle === undefined) continue;
        const { textStyle: _drop, ...rest } = node;
        tx.replace(rest as TextNode);
      }
    });
    editor.store.sealHistory();
  },
};

// ───────────── 效果样式 ─────────────

function writeEffectStyles(tx: Transaction, editor: Editor, next: readonly EffectStyleDef[]): void {
  tx.update(editor.store.root.id, { effectStyles: next.length > 0 ? next : undefined });
}

/** 能加效果的选中对象（页面以外的都行，画板也行） */
function effectTargets(editor: Editor): SceneNode[] {
  return editor.selectedNodes().filter((n) => n.type !== 'page' && !n.locked);
}

/** 给一个对象套上效果样式：效果换成样式的，记下链接 */
function linkEffects(def: EffectStyleDef): NodePatch {
  return { effects: def.effects.length > 0 ? def.effects : undefined, effectStyle: def.id };
}

export interface AddEffectStyleArgs {
  id?: string;
  name: string;
}

/** 用选中的第一个对象现在的效果新建一个效果样式，选中的对象都链接上 */
export const addEffectStyle: Command<AddEffectStyleArgs> = {
  id: 'style.effect.add',
  enabled: (editor) =>
    effectStyles(editor.store).length < MAX_STYLES && effectTargets(editor).some((n) => (n.effects?.length ?? 0) > 0),
  run(editor, { id, name }) {
    const source = effectTargets(editor).find((n) => (n.effects?.length ?? 0) > 0);
    if (!source) return;
    const def: EffectStyleDef = {
      id: id ?? newStyleId(),
      name: tidyName(name),
      effects: plainEffects(source.effects!),
    };
    editor.store.transact('add effect style', (tx) => {
      writeEffectStyles(tx, editor, [...effectStyles(editor.store), def]);
      for (const node of effectTargets(editor)) tx.update(node.id, linkEffects(def));
    });
    editor.store.sealHistory();
  },
};

/** 给选中的对象套用效果样式 */
export const applyEffectStyle: Command<{ id: string }> = {
  id: 'style.effect.apply',
  enabled: (editor, args) => findEffectStyle(editor.store, args?.id) !== null && effectTargets(editor).length > 0,
  run(editor, { id }) {
    const def = findEffectStyle(editor.store, id);
    if (!def) return;
    editor.store.transact('apply effect style', (tx) => {
      for (const node of effectTargets(editor)) tx.update(node.id, linkEffects(def));
    });
    editor.store.sealHistory();
  },
};

/** 改名 */
export const updateEffectStyle: Command<{ id: string; name: string }> = {
  id: 'style.effect.update',
  enabled: (editor, args) => findEffectStyle(editor.store, args?.id) !== null,
  run(editor, { id, name }) {
    const next = effectStyles(editor.store).map((s) => (s.id === id ? { ...s, name: tidyName(name) } : s));
    editor.store.transact('effect style', (tx) => writeEffectStyles(tx, editor, next));
    editor.store.sealHistory();
  },
};

/** 用选中的第一个对象现在的效果重新定义样式：所有链接它的对象跟着变，选中的对象也链接上 */
export const redefineEffectStyle: Command<{ id: string }> = {
  id: 'style.effect.redefine',
  enabled: (editor, args) => findEffectStyle(editor.store, args?.id) !== null && effectTargets(editor).length > 0,
  run(editor, { id }) {
    const current = findEffectStyle(editor.store, id);
    const source = effectTargets(editor)[0];
    if (!current || !source) return;
    const def: EffectStyleDef = { ...current, effects: plainEffects(source.effects ?? []) };
    editor.store.transact('redefine effect style', (tx) => {
      writeEffectStyles(
        tx,
        editor,
        effectStyles(editor.store).map((s) => (s.id === id ? def : s)),
      );
      for (const node of effectTargets(editor)) tx.update(node.id, linkEffects(def));
    });
    editor.store.sealHistory();
  },
};

export const removeEffectStyle: Command<{ id: string }> = {
  id: 'style.effect.remove',
  enabled: (editor, args) => findEffectStyle(editor.store, args?.id) !== null,
  run(editor, { id }) {
    const next = effectStyles(editor.store).filter((s) => s.id !== id);
    editor.store.transact('remove effect style', (tx) => writeEffectStyles(tx, editor, next));
    editor.store.sealHistory();
  },
};

/** 断开选中对象和效果样式的链接，效果留着 */
export const detachEffectStyle: Command = {
  id: 'style.effect.detach',
  enabled: (editor) => effectTargets(editor).some((n) => n.effectStyle !== undefined),
  run(editor) {
    editor.store.transact('detach effect style', (tx) => {
      for (const node of effectTargets(editor)) {
        if (node.effectStyle === undefined) continue;
        const { effectStyle: _drop, ...rest } = node;
        tx.replace(rest as SceneNode);
      }
    });
    editor.store.sealHistory();
  },
};

// ───────────── 渐变样式 ─────────────

function writeGradientStyles(tx: Transaction, editor: Editor, next: readonly GradientStyleDef[]): void {
  tx.update(editor.store.root.id, { gradientStyles: next.length > 0 ? next : undefined });
}

/** 选中的、填充是渐变的对象（文本的渐变是另一个字段 fillGradient，不在这里） */
function gradientTargets(editor: Editor): SceneNode[] {
  return editor.selectedNodes().filter((n) => !n.locked && 'fill' in n && n.type !== 'text');
}

function gradientOf(node: SceneNode): GradientFill | null {
  return 'fill' in node && node.fill?.type === 'gradient' ? node.fill : null;
}

/** 给一个对象的填充套上渐变样式 */
function linkGradient(def: GradientStyleDef): NodePatch {
  return { fill: { ...plainGradient(def.gradient), gradientStyle: def.id } } as NodePatch;
}

export interface AddGradientStyleArgs {
  id?: string;
  name: string;
}

/** 用选中的第一个渐变填充新建渐变样式，选中的对象都链接上 */
export const addGradientStyle: Command<AddGradientStyleArgs> = {
  id: 'style.gradient.add',
  enabled: (editor) =>
    gradientStyles(editor.store).length < MAX_STYLES && gradientTargets(editor).some((n) => gradientOf(n) !== null),
  run(editor, { id, name }) {
    const source = gradientTargets(editor)
      .map(gradientOf)
      .find((g) => g !== null);
    if (!source) return;
    const def: GradientStyleDef = { id: id ?? newStyleId(), name: tidyName(name), gradient: plainGradient(source) };
    editor.store.transact('add gradient style', (tx) => {
      writeGradientStyles(tx, editor, [...gradientStyles(editor.store), def]);
      for (const node of gradientTargets(editor)) tx.update(node.id, linkGradient(def));
    });
    editor.store.sealHistory();
  },
};

export const applyGradientStyle: Command<{ id: string }> = {
  id: 'style.gradient.apply',
  enabled: (editor, args) => findGradientStyle(editor.store, args?.id) !== null && gradientTargets(editor).length > 0,
  run(editor, { id }) {
    const def = findGradientStyle(editor.store, id);
    if (!def) return;
    editor.store.transact('apply gradient style', (tx) => {
      for (const node of gradientTargets(editor)) tx.update(node.id, linkGradient(def));
    });
    editor.store.sealHistory();
  },
};

/** 改名 */
export const updateGradientStyle: Command<{ id: string; name: string }> = {
  id: 'style.gradient.update',
  enabled: (editor, args) => findGradientStyle(editor.store, args?.id) !== null,
  run(editor, { id, name }) {
    const next = gradientStyles(editor.store).map((s) => (s.id === id ? { ...s, name: tidyName(name) } : s));
    editor.store.transact('gradient style', (tx) => writeGradientStyles(tx, editor, next));
    editor.store.sealHistory();
  },
};

/** 用选中的第一个渐变填充重新定义样式：所有链接它的对象跟着变，选中的也链接上 */
export const redefineGradientStyle: Command<{ id: string }> = {
  id: 'style.gradient.redefine',
  enabled: (editor, args) =>
    findGradientStyle(editor.store, args?.id) !== null && gradientTargets(editor).some((n) => gradientOf(n) !== null),
  run(editor, { id }) {
    const current = findGradientStyle(editor.store, id);
    const source = gradientTargets(editor)
      .map(gradientOf)
      .find((g) => g !== null);
    if (!current || !source) return;
    const def: GradientStyleDef = { ...current, gradient: plainGradient(source) };
    editor.store.transact('redefine gradient style', (tx) => {
      writeGradientStyles(
        tx,
        editor,
        gradientStyles(editor.store).map((s) => (s.id === id ? def : s)),
      );
      for (const node of gradientTargets(editor)) tx.update(node.id, linkGradient(def));
    });
    editor.store.sealHistory();
  },
};

export const removeGradientStyle: Command<{ id: string }> = {
  id: 'style.gradient.remove',
  enabled: (editor, args) => findGradientStyle(editor.store, args?.id) !== null,
  run(editor, { id }) {
    const next = gradientStyles(editor.store).filter((s) => s.id !== id);
    editor.store.transact('remove gradient style', (tx) => writeGradientStyles(tx, editor, next));
    editor.store.sealHistory();
  },
};

/** 断开选中对象的填充和渐变样式的链接，渐变留着 */
export const detachGradientStyle: Command = {
  id: 'style.gradient.detach',
  enabled: (editor) => gradientTargets(editor).some((n) => gradientOf(n)?.gradientStyle !== undefined),
  run(editor) {
    editor.updateSelection('detach gradient style', (node) => {
      const fill = gradientOf(node);
      return fill?.gradientStyle !== undefined ? ({ fill: plainGradient(fill) } as NodePatch) : null;
    });
    editor.store.sealHistory();
  },
};

// ───────────── 网格样式 ─────────────

function writeGridStyles(tx: Transaction, editor: Editor, next: readonly GridStyleDef[]): void {
  tx.update(editor.store.root.id, { gridStyles: next.length > 0 ? next : undefined });
}

/** 选中的、能放版面网格的：画板、画框 */
function gridTargets(editor: Editor): SceneNode[] {
  return editor.selectedNodes().filter((n) => !n.locked && (n.type === 'artboard' || n.type === 'frame'));
}

function gridsOf(node: SceneNode): readonly LayoutGrid[] {
  return (node.type === 'artboard' || node.type === 'frame' ? node.layoutGrids : undefined) ?? [];
}

/** 给画板、画框套上网格样式：网格换成样式的，记下链接 */
function linkGrids(def: GridStyleDef): NodePatch {
  return { layoutGrids: def.grids.length > 0 ? def.grids : undefined, gridStyle: def.id } as NodePatch;
}

/** 用选中的第一个有网格的画板（画框）现在的网格新建网格样式，选中的画板、画框都链接上 */
export const addGridStyle: Command<{ id?: string; name: string }> = {
  id: 'style.grid.add',
  enabled: (editor) =>
    gridStyles(editor.store).length < MAX_STYLES && gridTargets(editor).some((n) => gridsOf(n).length > 0),
  run(editor, { id, name }) {
    const source = gridTargets(editor).find((n) => gridsOf(n).length > 0);
    if (!source) return;
    const def: GridStyleDef = { id: id ?? newStyleId(), name: tidyName(name), grids: gridsOf(source) };
    editor.store.transact('add grid style', (tx) => {
      writeGridStyles(tx, editor, [...gridStyles(editor.store), def]);
      for (const node of gridTargets(editor)) tx.update(node.id, linkGrids(def));
    });
    editor.store.sealHistory();
  },
};

/** 给选中的画板、画框套用网格样式 */
export const applyGridStyle: Command<{ id: string }> = {
  id: 'style.grid.apply',
  enabled: (editor, args) => findGridStyle(editor.store, args?.id) !== null && gridTargets(editor).length > 0,
  run(editor, { id }) {
    const def = findGridStyle(editor.store, id);
    if (!def) return;
    editor.store.transact('apply grid style', (tx) => {
      for (const node of gridTargets(editor)) tx.update(node.id, linkGrids(def));
    });
    editor.store.sealHistory();
  },
};

/** 改名 */
export const updateGridStyle: Command<{ id: string; name: string }> = {
  id: 'style.grid.update',
  enabled: (editor, args) => findGridStyle(editor.store, args?.id) !== null,
  run(editor, { id, name }) {
    const next = gridStyles(editor.store).map((s) => (s.id === id ? { ...s, name: tidyName(name) } : s));
    editor.store.transact('grid style', (tx) => writeGridStyles(tx, editor, next));
    editor.store.sealHistory();
  },
};

/** 用选中的第一个画板（画框）现在的网格重新定义样式：所有链接它的跟着变，选中的也链接上 */
export const redefineGridStyle: Command<{ id: string }> = {
  id: 'style.grid.redefine',
  enabled: (editor, args) => findGridStyle(editor.store, args?.id) !== null && gridTargets(editor).length > 0,
  run(editor, { id }) {
    const current = findGridStyle(editor.store, id);
    const source = gridTargets(editor)[0];
    if (!current || !source) return;
    const def: GridStyleDef = { ...current, grids: gridsOf(source) };
    editor.store.transact('redefine grid style', (tx) => {
      writeGridStyles(
        tx,
        editor,
        gridStyles(editor.store).map((s) => (s.id === id ? def : s)),
      );
      for (const node of gridTargets(editor)) tx.update(node.id, linkGrids(def));
    });
    editor.store.sealHistory();
  },
};

/** 删掉样式：链接它的画板、画框断开，网格留着 */
export const removeGridStyle: Command<{ id: string }> = {
  id: 'style.grid.remove',
  enabled: (editor, args) => findGridStyle(editor.store, args?.id) !== null,
  run(editor, { id }) {
    const next = gridStyles(editor.store).filter((s) => s.id !== id);
    editor.store.transact('remove grid style', (tx) => writeGridStyles(tx, editor, next));
    editor.store.sealHistory();
  },
};

/** 断开选中的画板、画框和网格样式的链接，网格留着 */
export const detachGridStyle: Command = {
  id: 'style.grid.detach',
  enabled: (editor) => gridTargets(editor).some((n) => (n.type === 'artboard' || n.type === 'frame') && !!n.gridStyle),
  run(editor) {
    editor.store.transact('detach grid style', (tx) => {
      for (const node of gridTargets(editor)) {
        if ((node.type !== 'artboard' && node.type !== 'frame') || node.gridStyle === undefined) continue;
        const { gridStyle: _drop, ...rest } = node;
        tx.replace(rest as SceneNode);
      }
    });
    editor.store.sealHistory();
  },
};

// ───────────── 用途、排序 ─────────────

/** 样式的种类：颜色、文字、效果、渐变、网格 */
export type StyleKind = 'color' | 'text' | 'effect' | 'gradient' | 'grid';

const STYLE_FIELDS = {
  color: 'colorStyles',
  text: 'textStyles',
  effect: 'effectStyles',
  gradient: 'gradientStyles',
  grid: 'gridStyles',
} as const;

function stylesOf(editor: Editor, kind: StyleKind): readonly { id: string }[] {
  const root = editor.store.root;
  return (root.type === 'page' ? root[STYLE_FIELDS[kind]] : undefined) ?? [];
}

/**
 * 给自己的样式指定用途（颜色：背景、文字、强调、次要；文字：标题、副标题、正文、说明），幻灯片版式按用途取样式。
 * 一种用途只给一个样式：别的样式原来是这个用途的去掉。role 为 null 时去掉这个样式的用途
 */
export const setStyleRole: Command<{ kind: 'color' | 'text'; id: string; role: ColorRole | TextRole | null }> = {
  id: 'style.role',
  enabled: (editor, args) => !!args && stylesOf(editor, args.kind).some((s) => s.id === args.id),
  run(editor, { kind, id, role }) {
    const list = stylesOf(editor, kind) as readonly (ColorStyleDef | TextStyleDef)[];
    const next = list.map((s) => {
      if (s.id === id) {
        const { role: _old, ...rest } = s;
        return role ? { ...rest, role } : rest;
      }
      if (role && s.role === role) {
        const { role: _drop, ...rest } = s;
        return rest;
      }
      return s;
    });
    editor.store.transact('style role', (tx) => tx.update(editor.store.root.id, { [STYLE_FIELDS[kind]]: next }));
    editor.store.sealHistory();
  },
};

/** 调整样式的顺序：把 id 挪到 before 前面（before 为 null 时挪到最后）。资源面板里拖动样式时用 */
export const moveStyle: Command<{ kind: StyleKind; id: string; before: string | null }> = {
  id: 'style.move',
  enabled: (editor, args) => !!args && stylesOf(editor, args.kind).some((s) => s.id === args.id),
  run(editor, { kind, id, before }) {
    const list = stylesOf(editor, kind);
    const moving = list.find((s) => s.id === id);
    if (!moving || before === id) return;
    const rest = list.filter((s) => s.id !== id);
    const at = before === null ? rest.length : rest.findIndex((s) => s.id === before);
    if (at < 0) return;
    const next = [...rest.slice(0, at), moving, ...rest.slice(at)];
    if (next.every((s, i) => s === list[i])) return;
    editor.store.transact('move style', (tx) => tx.update(editor.store.root.id, { [STYLE_FIELDS[kind]]: next }));
    editor.store.sealHistory();
  },
};
