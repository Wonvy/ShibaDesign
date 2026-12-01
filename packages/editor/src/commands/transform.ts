import { topLevelOnly, type Point } from '@shiba/core';
import type { Editor } from '../editor';
import { captureOriginals, flipNodes, rotateNodes, textBoxOf } from '../resize';
import { scaleUniform } from '../scale';
import { scaleOrigin } from '../tools/scale';
import type { Command } from './command';

/** 能旋转和翻转的对象：除了画板之外的一切 */
function targets(editor: Editor): string[] {
  return topLevelOnly(editor.store, editor.selection).filter((id) => editor.store.get(id)?.type !== 'artboard');
}

/** 能等比缩放的对象：包含画板在内，排除锁定节点 */
function scaleTargets(editor: Editor): string[] {
  return topLevelOnly(editor.store, editor.selection).filter((id) => {
    const node = editor.store.get(id);
    return node !== undefined && !node.locked;
  });
}

/** 选区框的中心，旋转和翻转都以它为轴 */
function pivotOf(editor: Editor): Point | null {
  const frame = editor.selectionFrame();
  if (!frame) return null;
  const [tl, , br] = frame.corners;
  return { x: (tl.x + br.x) / 2, y: (tl.y + br.y) / 2 };
}

/** 把选中的对象绕选区中心旋转若干度，正数为顺时针 */
export const rotateSelection: Command<number> = {
  id: 'arrange.rotate',
  enabled: (editor) => targets(editor).length > 0,
  run(editor, degrees) {
    const { store } = editor;
    const ids = targets(editor);
    const pivot = pivotOf(editor);
    if (!pivot || ids.length === 0 || !Number.isFinite(degrees)) return;
    const originals = captureOriginals(store, ids);
    store.transact('rotate', (tx) => rotateNodes(tx, store, originals, ids, pivot, (degrees * Math.PI) / 180));
    store.sealHistory();
  },
};

export const flipSelection: Command<'horizontal' | 'vertical'> = {
  id: 'arrange.flip',
  enabled: (editor) => targets(editor).length > 0,
  run(editor, axis) {
    const { store } = editor;
    const ids = targets(editor);
    const pivot = pivotOf(editor);
    if (!pivot || ids.length === 0) return;
    store.transact('flip', (tx) => flipNodes(tx, store, ids, axis, pivot));
    store.sealHistory();
  },
};

/**
 * 等比缩放到 percent%（描边、圆角、字号一起变），属性面板和菜单用。
 * 中心是选区中心；用缩放工具时 Alt 单击定过中心的话用那个
 */
export const scaleSelection: Command<number> = {
  id: 'arrange.scale',
  enabled: (editor, percent) => scaleTargets(editor).length > 0 && Number.isFinite(percent) && percent > 0,
  run(editor, percent) {
    const { store } = editor;
    const ids = scaleTargets(editor);
    const from = editor.selectionBounds();
    if (!from || ids.length === 0) return;
    const originals = captureOriginals(store, ids, textBoxOf(editor.textLayouts));
    const pivot = scaleOrigin(editor) ?? { x: from.x + from.w / 2, y: from.y + from.h / 2 };
    store.transact('scale', (tx) =>
      scaleUniform(tx, store, originals, ids, from, pivot, percent / 100, editor.view.scaleByConstraints),
    );
    store.sealHistory();
  },
};
