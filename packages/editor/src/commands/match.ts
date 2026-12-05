import { topLevelOnly, worldTransform, type NodeId, type SceneNode, type TextNode } from '@shiba/core';
import { hasAutoLayout } from '../auto-layout';
import type { Editor } from '../editor';
import { translateNode } from '../ops';
import { captureOriginals, resizeLocal, textBoxOf } from '../resize';
import type { Command } from './command';

/**
 * 统一大小、交换位置、交换文本：右栏"排列"一节和"更多工具"里的几个按钮。
 */

/** 统一哪一边：宽、高，还是宽高都统一 */
export type MatchAxis = 'width' | 'height' | 'both';

/** 能改的对象：选区里最外层的、没锁的 */
function movable(editor: Editor): SceneNode[] {
  return topLevelOnly(editor.store, editor.selection)
    .map((id) => editor.store.get(id))
    .filter((node): node is SceneNode => node !== undefined && !node.locked);
}

/** 对象在画布上的实际宽高：本地的宽高乘上变换里的缩放（组件实例整体缩放过时也对），和属性栏里显示的一样 */
function actualSize(editor: Editor, node: SceneNode): { w: number; h: number; sx: number; sy: number } {
  const box = editor.geometry.localBounds(node);
  const m = worldTransform(editor.store, node.id);
  const sx = Math.hypot(m[0], m[1]) || 1;
  const sy = Math.hypot(m[2], m[3]) || 1;
  return { w: box.w * sx, h: box.h * sy, sx, sy };
}

/**
 * 以谁为准：设了对齐基准时是它，否则是第一个选中的（先点的那个）
 */
function referenceOf(editor: Editor, nodes: readonly SceneNode[]): SceneNode | null {
  const key = editor.keyObject ? nodes.find((n) => n.id === editor.keyObject) : undefined;
  if (key) return key;
  for (const id of editor.selection) {
    const node = nodes.find((n) => n.id === id);
    if (node) return node;
  }
  return nodes[0] ?? null;
}

/**
 * 统一宽度、高度、大小：别的对象改成和基准一样宽（高），在自己的方向上改（转过角度的也是），左上角不动。
 * 改大小走和属性栏输入宽高一样的路（resizeLocal）：文字、画框里的约束、实例的整体缩放都照常
 */
export const matchSize: Command<MatchAxis> = {
  id: 'arrange.matchSize',
  enabled: (editor) => movable(editor).length >= 2,
  run(editor, axis = 'both') {
    const nodes = movable(editor);
    const reference = referenceOf(editor, nodes);
    if (!reference || nodes.length < 2) return;
    const target = actualSize(editor, reference);
    const others = nodes.filter((n) => n.id !== reference.id);
    const { store } = editor;
    const originals = captureOriginals(
      store,
      others.map((n) => n.id),
      textBoxOf(editor.textLayouts),
    );
    store.transact('match size', (tx) => {
      for (const node of others) {
        const box = editor.geometry.localBounds(node);
        const own = actualSize(editor, node);
        const w = axis === 'height' ? box.w : target.w / own.sx;
        const h = axis === 'width' ? box.h : target.h / own.sy;
        if (!(w > 0) || !(h > 0) || (Math.abs(w - box.w) < 1e-6 && Math.abs(h - box.h) < 1e-6)) continue;
        resizeLocal(tx, store, originals, node.id, box, { x: box.x, y: box.y, w, h });
      }
    });
    store.sealHistory();
  },
};

/**
 * 交换位置：选中两个对象，互换位置（外框的中心对调，大小不同的也各自居中在对方原来的地方）。
 * 两个都在同一个自动布局画框里时，位置由布局决定，换的是它们在布局里的先后
 */
export const swapPosition: Command = {
  id: 'arrange.swapPosition',
  enabled: (editor) => movable(editor).length === 2,
  run(editor) {
    const nodes = movable(editor);
    if (nodes.length !== 2) return;
    const [a, b] = nodes as [SceneNode, SceneNode];
    const { store } = editor;
    const parent = a.parent && a.parent === b.parent ? store.get(a.parent) : undefined;
    if (parent && hasAutoLayout(parent)) {
      store.transact('swap position', (tx) => {
        tx.update(a.id, { index: b.index });
        tx.update(b.id, { index: a.index });
      });
      store.sealHistory();
      return;
    }
    const ba = editor.geometry.worldBounds(a);
    const bb = editor.geometry.worldBounds(b);
    const dx = bb.x + bb.w / 2 - (ba.x + ba.w / 2);
    const dy = bb.y + bb.h / 2 - (ba.y + ba.h / 2);
    store.transact('swap position', (tx) => {
      translateNode(tx, store, a.id, dx, dy);
      translateNode(tx, store, b.id, -dx, -dy);
    });
    store.sealHistory();
  },
};

/** 两个文本 */
function twoTexts(editor: Editor): [TextNode, TextNode] | null {
  const nodes = movable(editor);
  if (nodes.length !== 2 || nodes.some((n) => n.type !== 'text')) return null;
  return nodes as [TextNode, TextNode];
}

/**
 * 交换文本：选中两个文本框，互换里面的字（连同单独设了样式的字、每段的段落样式）。
 * 文本框自己的位置、大小、默认样式、颜色不动。从 PDF 带来的保真外观只对原来的字有效，换了字就不用了
 */
export const swapText: Command = {
  id: 'arrange.swapText',
  enabled: (editor) => twoTexts(editor) !== null,
  run(editor) {
    const pair = twoTexts(editor);
    if (!pair) return;
    const [a, b] = pair;
    // 整个换掉节点：没有的字段真的去掉（update 是合并，给 undefined 会留下一个空的键）
    const withTextOf = (node: TextNode, from: TextNode): TextNode => {
      const { spans: _spans, paragraphs: _paragraphs, appearance: _appearance, ...rest } = node;
      return {
        ...rest,
        text: from.text,
        ...(from.spans ? { spans: from.spans } : {}),
        ...(from.paragraphs ? { paragraphs: from.paragraphs } : {}),
      };
    };
    editor.store.transact('swap text', (tx) => {
      tx.replace(withTextOf(a, b));
      tx.replace(withTextOf(b, a));
    });
    editor.store.sealHistory();
  },
};

/** 测试用：基准是谁 */
export function matchReference(editor: Editor): NodeId | null {
  return referenceOf(editor, movable(editor))?.id ?? null;
}
