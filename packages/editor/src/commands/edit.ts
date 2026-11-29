import {
  cloneSubtree,
  isInstanceCopy,
  keyBetween,
  mapCharacterStyle,
  nextSeq,
  paragraphStyles,
  setParagraphStyle,
  topLevelOnly,
  translated,
  type NodeId,
  type NodeType,
  type Transaction,
} from '@shiba/core';
import { nudgePose } from '../keyframe-time';
import type { Editor } from '../editor';
import { translateNode } from '../ops';
import { captureOriginals, resizeLocal, textBoxOf } from '../resize';
import { pruneAnimations } from './animation';
import { duplicateArtboard } from './artboard';
import type { Command } from './command';

const DUPLICATE_OFFSET = 16;

/**
 * 上一次创建副本的结果：新节点 id → 它是从哪个节点复制来的。紧接着把副本挪了一段再按 ⌘D，
 * 就按同样的偏移继续复制（Sketch、Figma 都有，排一排等距的东西很方便）；选区换了就不算
 */
const lastDuplicate = new WeakMap<Editor, Map<NodeId, NodeId>>();

/** 选中的正好是上一次复制出来的副本时，副本相对原件挪了多少；否则是默认的错开 */
function repeatOffset(editor: Editor): { dx: number; dy: number } {
  const fallback = { dx: DUPLICATE_OFFSET, dy: DUPLICATE_OFFSET };
  const memory = lastDuplicate.get(editor);
  const selection = editor.selection;
  if (!memory || memory.size !== selection.length || !selection.every((id) => memory.has(id))) return fallback;
  const first = selection[0];
  const copy = first ? editor.store.get(first) : undefined;
  const source = first ? editor.store.get(memory.get(first)!) : undefined;
  if (!copy || !source || copy.parent !== source.parent) return fallback;
  const dx = copy.transform[4] - source.transform[4];
  const dy = copy.transform[5] - source.transform[5];
  return dx === 0 && dy === 0 ? fallback : { dx, dy };
}

const hasSelection = (editor: Editor): boolean => editor.selection.length > 0;

export const undo: Command = {
  id: 'edit.undo',
  enabled: (editor) => editor.store.canUndo,
  run: (editor) => void editor.store.undo(),
};

export const redo: Command = {
  id: 'edit.redo',
  enabled: (editor) => editor.store.canRedo,
  run: (editor) => void editor.store.redo(),
};

/**
 * 删除选中的对象。实例里的东西删不掉（实例的结构由主组件决定），删除等于把它隐藏，
 * 这是一项覆盖，重置实例就回来了
 */
export const deleteSelection: Command = {
  id: 'edit.delete',
  enabled: hasSelection,
  run(editor) {
    const ids = topLevelOnly(editor.store, editor.selection);
    editor.store.transact('delete', (tx) => {
      for (const id of ids) {
        const node = tx.get(id);
        if (!node) continue;
        if (isInstanceCopy(node)) tx.update(id, { visible: false });
        else tx.remove(id);
      }
      pruneAnimations(tx, editor.store);
    });
    editor.store.sealHistory();
  },
};

/**
 * 在调用方的事务里复制一组节点（各自放在原件上面），返回原件 id → 副本 id。
 * 画板整个复制（保留血缘，动画跟着换，见 duplicateArtboard），别的对象挪 (dx, dy)。
 * 实例里的东西不能复制（会往实例里加东西），跳过。创建副本和 Alt 拖动复制共用
 */
export function cloneNodes(
  editor: Editor,
  tx: Transaction,
  ids: readonly NodeId[],
  dx: number,
  dy: number,
): Map<NodeId, NodeId> {
  const { store } = editor;
  const out = new Map<NodeId, NodeId>();
  for (const id of topLevelOnly(store, ids)) {
    const source = store.get(id);
    if (!source || !source.parent || isInstanceCopy(source)) continue;
    if (source.type === 'artboard') {
      out.set(id, duplicateArtboard(editor, tx, source.id));
      continue;
    }
    const siblings = store.children(source.parent);
    const above = siblings[siblings.findIndex((s) => s.id === id) + 1];
    const [root, ...rest] = cloneSubtree(store, id, { keepLineage: false });
    tx.create({
      ...root!,
      index: keyBetween(source.index, above?.index ?? null),
      seq: nextSeq(store, source.type as NodeType),
      transform: translated(source.transform, dx, dy),
    });
    rest.forEach((node) => tx.create(node));
    out.set(id, root!.id);
  }
  return out;
}

/** 复制选中的对象，错开一点放；紧接着挪过副本的话按挪过的偏移放 */
export const duplicate: Command = {
  id: 'edit.duplicate',
  enabled: (editor) => editor.selectedNodes().some((n) => !isInstanceCopy(n)),
  run(editor) {
    const { store } = editor;
    const { dx, dy } = repeatOffset(editor);
    const map = store.transact('duplicate', (tx) => cloneNodes(editor, tx, editor.selection, dx, dy));
    store.sealHistory();
    const created = [...map.values()];
    editor.select(created);
    // 只记普通对象：画板的副本放在别处，不按偏移重复
    lastDuplicate.set(
      editor,
      new Map([...map].filter(([source]) => store.get(source)?.type !== 'artboard').map(([s, c]) => [c, s])),
    );
  },
};

/** 复制一份并挪一下（⌥ 加方向键，Illustrator 的习惯） */
export const duplicateNudge: Command<{ dx: number; dy: number }> = {
  id: 'edit.duplicateNudge',
  enabled: (editor) => editor.selectedNodes().some((n) => !isInstanceCopy(n) && n.type !== 'artboard'),
  run(editor, { dx, dy }) {
    const { store } = editor;
    // 选中的都是文本（没在编辑）：和编辑文字时一样，⌥←→ 改字距、⌥↑↓ 改行高（竖排时反过来），不复制。
    // 要复制一份文本用 ⌘D 或者按住 ⌥ 拖
    const selected = editor.selectedNodes();
    if (selected.length > 0 && selected.every((n) => n.type === 'text')) {
      adjustTextSpacing(editor, dx, dy);
      return;
    }
    const ids = editor
      .selectedNodes()
      .filter((n) => n.type !== 'artboard')
      .map((n) => n.id);
    const map = store.transact('duplicate', (tx) => cloneNodes(editor, tx, ids, dx, dy));
    store.sealHistory();
    editor.select([...map.values()]);
  },
};

/**
 * 选中的文本整段改字距、行高（⌥ 加方向键，按住 Shift 时 dx、dy 是 10，一次改得多一些）：沿着字排的方向改字距
 * （每次 0.5），另一个方向改行高（每次 0.05，往上、往右是收紧）。每个文本按自己现在的值改；连续按合成一步撤销
 */
function adjustTextSpacing(editor: Editor, dx: number, dy: number): void {
  const big = Math.abs(dx) >= 10 || Math.abs(dy) >= 10 ? 5 : 1;
  editor.updateSelection(
    'text spacing',
    (node) => {
      if (node.type !== 'text' || node.locked) return null;
      const along = node.vertical ? dy !== 0 : dx !== 0;
      if (along) {
        const delta = (dx > 0 || dy > 0 ? 0.5 : -0.5) * big;
        return mapCharacterStyle(node, 0, node.text.length, 'letterSpacing', (v) => Math.round((v + delta) * 10) / 10);
      }
      const delta = (dy < 0 || dx > 0 ? -0.05 : 0.05) * big;
      const current = paragraphStyles(node)[0]?.lineHeight ?? node.style.lineHeight;
      const next = Math.max(0.5, Math.round((current + delta) * 100) / 100);
      return setParagraphStyle(node, 0, node.text.length, { lineHeight: next });
    },
    'text-spacing-keys',
  );
}

/** 用键盘改大小（⌘ 加方向键）：改右边和下边，每个对象沿自己的方向改。连续按是一步撤销 */
export const resizeBy: Command<{ dw: number; dh: number }> = {
  id: 'edit.resize',
  enabled: (editor) => editor.selectedNodes().some((n) => !n.locked),
  run(editor, { dw, dh }) {
    const { store } = editor;
    const ids = topLevelOnly(store, editor.selection);
    const textWidth = textBoxOf(editor.textLayouts);
    const originals = captureOriginals(store, ids, textWidth);
    store.transact(
      'resize',
      (tx) => {
        for (const id of ids) {
          const node = originals.get(id);
          if (!node) continue;
          const box = editor.geometry.localBounds(node);
          const next = { ...box, w: Math.max(1, box.w + dw), h: Math.max(1, box.h + dh) };
          resizeLocal(tx, store, originals, id, box, next);
        }
      },
      { mergeKey: `resize:${editor.selection.join(',')}` },
    );
  },
};

export const selectAll: Command = {
  id: 'edit.selectAll',
  run: (editor) => editor.select(editor.selectableNodes().map((n) => n.id)),
};

/** Esc：工具锁着时先解锁、回到选择工具（选中的不变），否则取消选择 */
export const deselect: Command = {
  id: 'edit.deselect',
  enabled: (editor) => editor.toolLocked || hasSelection(editor),
  run(editor) {
    if (editor.toolLocked) editor.setTool('select');
    else editor.clearSelection();
  },
};

export const nudge: Command<{ dx: number; dy: number }> = {
  id: 'edit.nudge',
  enabled: hasSelection,
  run(editor, { dx, dy }) {
    const { store } = editor;
    // 看着时间轴上的某个时刻、选中的是关键帧动画的对象：记成这个时刻的关键帧
    if (editor.animationTime && nudgePose(editor, dx, dy)) return;
    // 连续按方向键合并成一步撤销
    store.transact(
      'nudge',
      (tx) => topLevelOnly(store, editor.selection).forEach((id) => translateNode(tx, store, id, dx, dy)),
      { mergeKey: `nudge:${editor.selection.join(',')}` },
    );
  },
};

export const setTool: Command<string> = {
  id: 'tool.set',
  run: (editor, id) => editor.setTool(id),
};
