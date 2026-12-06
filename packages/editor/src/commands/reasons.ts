import {
  hasShapeStyle,
  isInstance,
  isInstanceCopy,
  sortByZOrder,
  topLevelOnly,
  componentOf,
  type SceneNode,
} from '@shiba/core';
import type { Editor } from '../editor';
import { structureEditable } from './group';

/**
 * 命令为什么现在不能用：菜单里变灰的项悬停时说明原因（"实例里的对象不能编组"）。
 * 原因是一个 id，界面翻译成提示（语言包的 reason.<id>）；内核不产生给人看的文字。
 * 只在命令不能执行时才问，所以这里按"最可能的那个原因"的顺序判断，不用再判断一遍能不能执行。
 * 新命令可以在 Command.reason 里写自己的，或者加进下面的表；都没有时界面上不说明
 */
export type ReasonFn = (editor: Editor, args?: unknown) => ReasonId | null;

/** 内置的原因 id，两个语言包的 reason 下都要有 */
export const REASON_IDS = [
  'noSelection',
  'artboardsOnly',
  'inInstance',
  'componentRules',
  'needOne',
  'needTwo',
  'needThree',
  'locked',
  'nothingToUndo',
  'nothingToRedo',
  'nothingCopied',
  'noParent',
  'noChildren',
  'noGroup',
  'noMask',
  'noAutoLayout',
  'notShapes',
  'noBoolean',
  'insideComponent',
  'containsComponent',
  'notInstance',
  'noOverrides',
  'noStroke',
  'alreadyPath',
  'notText',
  'needTextAndShape',
  'notOnPath',
  'noImage',
  'canvasOnly',
  'needTwoArtboards',
] as const;
export type ReasonId = (typeof REASON_IDS)[number];

function selected(editor: Editor): SceneNode[] {
  return editor.selectedNodes();
}

/** 没选中东西 */
function noSelection(editor: Editor): ReasonId | null {
  return editor.selection.length === 0 ? 'noSelection' : null;
}

/** 选中的对象改结构（编组、蒙版、布尔、包画框、做组件）时常见的原因；min 是至少要几个对象 */
export function structureReason(editor: Editor, min: number): ReasonId | null {
  const { store } = editor;
  const ids = topLevelOnly(store, editor.selection);
  if (ids.length === 0) return 'noSelection';
  const nodes = sortByZOrder(store, ids).filter((n) => n.type !== 'artboard' && n.type !== 'page');
  if (nodes.length === 0) return 'artboardsOnly';
  if (nodes.some(isInstanceCopy)) return 'inInstance';
  if (!structureEditable(editor, nodes)) return 'componentRules';
  if (nodes.length < min) return min >= 3 ? 'needThree' : 'needTwo';
  return null;
}

/** 至少要选中几个对象（对齐、分布） */
function count(min: number): ReasonFn {
  return (editor) => {
    const n = topLevelOnly(editor.store, editor.selection).length;
    if (n === 0) return 'noSelection';
    return n < min ? (min >= 3 ? 'needThree' : 'needTwo') : null;
  };
}

/** 选中的里面要有某种对象 */
function need(kind: ReasonId, test: (node: SceneNode) => boolean): ReasonFn {
  return (editor) => {
    const nodes = selected(editor);
    if (nodes.length === 0) return 'noSelection';
    if (!nodes.some(test)) return kind;
    if (nodes.filter(test).every(isInstanceCopy)) return 'inInstance';
    if (nodes.filter(test).every((n) => n.locked)) return 'locked';
    return null;
  };
}

const hasImage = (node: SceneNode): boolean => 'fill' in node && node.fill?.type === 'image';
const isShape = (node: SceneNode): boolean => hasShapeStyle(node);

export const DEFAULT_REASONS: Record<string, ReasonFn> = {
  'edit.undo': () => 'nothingToUndo',
  'edit.redo': () => 'nothingToRedo',
  'edit.delete': noSelection,
  'edit.nudge': noSelection,
  'edit.duplicate': (editor) => noSelection(editor) ?? 'inInstance',
  'edit.duplicateNudge': (editor) => noSelection(editor) ?? 'inInstance',
  'edit.resize': (editor) => noSelection(editor) ?? 'locked',
  'edit.copyProperties': (editor) => noSelection(editor) ?? 'needOne',
  'edit.pasteProperties': (editor) => noSelection(editor) ?? 'nothingCopied',
  'select.next': noSelection,
  'select.previous': noSelection,
  'select.parent': (editor) => noSelection(editor) ?? 'noParent',
  'select.children': (editor) => noSelection(editor) ?? 'noChildren',
  'node.toggleLock': noSelection,
  'node.toggleVisible': noSelection,
  'arrange.rotate': (editor) => noSelection(editor) ?? 'artboardsOnly',
  'arrange.flip': (editor) => noSelection(editor) ?? 'artboardsOnly',
  'arrange.scale': (editor) => noSelection(editor) ?? 'locked',
  'arrange.order': noSelection,
  'arrange.align': count(2),
  'arrange.distribute': count(3),
  'arrange.distributeGap': count(2),
  'arrange.keyObject': count(2),
  'arrange.matchSize': count(2),
  'arrange.matchRotation': count(2),
  'arrange.matchCornerRadius': count(2),
  'arrange.stepBlend': count(3),
  'arrange.swapPosition': count(2),
  'arrange.swapText': count(2),
  'group.create': (editor) => structureReason(editor, 1),
  'frame.wrap': (editor) => structureReason(editor, 1),
  'mask.create': (editor) => structureReason(editor, 2),
  'mask.toggle': (editor) => structureReason(editor, 2),
  'mask.release': (editor) => noSelection(editor) ?? 'noMask',
  'mask.setMode': (editor) => noSelection(editor) ?? 'noMask',
  'group.release': need('noGroup', (n) => n.type === 'group' || n.type === 'frame'),
  'frame.removeAutoLayout': (editor) => noSelection(editor) ?? 'noAutoLayout',
  'boolean.create': (editor) => {
    const base = structureReason(editor, 2);
    if (base === 'noSelection' || base === 'artboardsOnly' || base === 'inInstance') return base;
    const nodes = sortByZOrder(editor.store, topLevelOnly(editor.store, editor.selection));
    if (!nodes.every(isShape)) return 'notShapes';
    return base;
  },
  'boolean.release': (editor) => noSelection(editor) ?? 'noBoolean',
  'boolean.setOp': (editor) => noSelection(editor) ?? 'noBoolean',
  'component.create': (editor) => {
    const base = structureReason(editor, 1);
    if (base) return base;
    const nodes = sortByZOrder(editor.store, topLevelOnly(editor.store, editor.selection));
    const parent = nodes[0]?.parent;
    if (parent && componentOf(editor.store, parent)) return 'insideComponent';
    return 'containsComponent';
  },
  'component.detach': (editor) => noSelection(editor) ?? 'notInstance',
  'component.goToMain': (editor) => noSelection(editor) ?? (editor.selection.length > 1 ? 'needOne' : 'notInstance'),
  'component.reset': (editor) =>
    noSelection(editor) ?? (selected(editor).some(isInstance) ? 'noOverrides' : 'notInstance'),
  'path.outlineStroke': (editor) => {
    const shapes = selected(editor).filter(isShape);
    if (editor.selection.length === 0) return 'noSelection';
    if (shapes.length === 0) return 'notShapes';
    return shapes.every((n) => isInstanceCopy(n)) ? 'inInstance' : 'noStroke';
  },
  'path.offset': need('notShapes', isShape),
  'path.flatten': (editor) => {
    const base = need('notShapes', isShape)(editor);
    return base ?? 'alreadyPath';
  },
  'text.outline': need('notText', (n) => n.type === 'text'),
  'text.onPath': () => 'needTextAndShape',
  'text.releasePath': (editor) => noSelection(editor) ?? 'notOnPath',
  'image.copyAdjustments': need('noImage', hasImage),
  'image.pasteAdjustments': (editor) => need('noImage', hasImage)(editor) ?? 'nothingCopied',
  'image.resetRatio': need('noImage', hasImage),
  'image.matte': need('noImage', hasImage),
  'image.retouch.toggle': need('noImage', hasImage),
  'image.retouch.clear': need('noImage', hasImage),
  'image.localAdjustment.toggle': need('noImage', hasImage),
  'image.localAdjustment.invert': need('noImage', hasImage),
  'image.localAdjustment.remove': need('noImage', hasImage),
  'artboard.arrange': (editor) => (editor.viewMode !== 'canvas' ? 'canvasOnly' : 'needTwoArtboards'),
};
