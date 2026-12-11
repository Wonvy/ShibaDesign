import {
  createNode,
  instanceNodes,
  isComponent,
  isInstance,
  keyBetween,
  nextSeq,
  slides,
  translation,
  type ArtboardNode,
  type GroupNode,
  type NodeId,
} from '@shiba/core';
import type { Editor } from '../editor';
import { addArtboard } from './artboard';
import type { Command } from './command';

/**
 * 母版（PPT 的幻灯片母版）：用组件做。母版是一个主组件（带 slideMaster 标记），放在一个不当幻灯片的"母版"画板上；
 * 用它的每一页上放一个它的实例，按约束改大小（instanceBox 就是这一页的大小）。改母版（主组件）时所有用它的页跟着变；
 * 某一页上改了标题、正文的字，记成覆盖，留着自己的。母版的内容外框和页一样大：最下面垫一个和页一样大、没有填充的矩形，
 * 这样实例的框和页对得上。
 */

/** 文档里的母版：带 slideMaster 标记的主组件，按树的先序 */
export function slideMasters(editor: Editor): GroupNode[] {
  return [...editor.store.all()].filter((n): n is GroupNode => isComponent(n) && n.slideMaster === true);
}

/** 放母版的画板（不当幻灯片），没有时 null */
function mastersBoard(editor: Editor): ArtboardNode | null {
  const { store } = editor;
  for (const node of store.children(store.root.id)) {
    if (
      node.type === 'artboard' &&
      !node.deck &&
      store.children(node.id).some((c) => isComponent(c) && c.slideMaster)
    ) {
      return node;
    }
  }
  return null;
}

export interface MakeMasterArgs {
  /** 母版画板的名字（界面按语言给） */
  boardName: string;
  /** 母版的名字 */
  name: string;
}

/**
 * 把当前这一页做成母版：这一页上的东西搬进一个新的主组件，放到"母版"画板上（没有时在幻灯片右边新建一个），
 * 这一页换成这个母版的实例，看起来不变。一步撤销
 */
export const makeMaster: Command<MakeMasterArgs> = {
  id: 'slide.makeMaster',
  enabled: (editor) => {
    const slide = editor.activeArtboard;
    return !!slide?.deck && editor.store.children(slide.id).length > 0;
  },
  run(editor, { boardName, name }) {
    const { store } = editor;
    const slide = editor.activeArtboard;
    if (!slide?.deck) return;
    const content = store.children(slide.id);
    if (content.length === 0) return;
    const [w, h] = slide.size;
    let masterId: NodeId = '';
    store.transact('make master', (tx) => {
      // 母版画板：放在所有东西的下面（不挤进幻灯片那一排，之后新建的页照样往右排），里面的母版竖着排
      let board = mastersBoard(editor);
      let top = 0;
      if (!board) {
        const boxes = store.children(store.root.id).map((n) => editor.geometry.worldBounds(n));
        const left = boxes.length > 0 ? Math.min(...boxes.map((b) => b.x)) : 0;
        const bottom = boxes.length > 0 ? Math.max(...boxes.map((b) => b.y + b.h)) : 0;
        board = createNode('artboard', {
          parent: store.root.id,
          index: store.indexOnTop(store.root.id),
          seq: nextSeq(store, 'artboard'),
          name: boardName,
          transform: translation(left, bottom + 400),
          size: [w, h],
          fill: null,
          deck: null,
        }) as ArtboardNode;
        tx.create(board);
      } else {
        top = Math.max(0, ...store.children(board.id).map((n) => n.transform[5] + h + 80));
        if (board.size[1] < top + h) tx.update(board.id, { size: [Math.max(board.size[0], w), top + h] });
      }
      // 主组件：先垫一个和页一样大的空矩形（让内容外框和页对齐），再把页上的东西搬进去（层序、位置不变）
      const main = createNode('group', {
        parent: board.id,
        index: keyBetween(store.children(board.id).at(-1)?.index ?? null, null),
        seq: nextSeq(store, 'group'),
        name,
        transform: translation(0, top),
        component: true,
        slideMaster: true,
      }) as GroupNode;
      tx.create(main);
      masterId = main.id;
      const frame = createNode('rect', {
        parent: main.id,
        index: keyBetween(null, content[0]!.index),
        seq: nextSeq(store, 'rect'),
        size: [w, h],
        fill: null,
        stroke: null,
        cornerRadius: 0,
      });
      tx.create(frame);
      for (const node of content) tx.update(node.id, { parent: main.id });
      // 这一页换成母版的实例：按约束改大小，框就是页的大小
      const copies = instanceNodes(store, main.id, {
        parent: slide.id,
        index: keyBetween(null, null),
        transform: translation(0, 0),
        seq: nextSeq(store, 'group'),
      });
      for (const node of copies) tx.create(node);
      tx.update(copies[0]!.id, { instanceBox: [w, h] });
      // 这一页的动画原来作用在页上的东西：改成作用在实例里对应的副本上（编组里的对象也能单独加动画）
      const bySource = new Map(copies.flatMap((c) => (c.source ? [[c.source, c.id] as const] : [])));
      const deck = slide.deck!;
      if (deck.animations?.length) {
        const animations = deck.animations.map((a) => ({ ...a, target: bySource.get(a.target) ?? a.target }));
        tx.update(slide.id, { deck: { ...deck, animations } });
      }
    });
    store.sealHistory();
    editor.select([]);
    if (masterId) editor.setActiveArtboard(slide.id);
  },
};

/** 用母版新建一页：沿用当前页的大小和背景，放一个母版的实例（按约束，框是页的大小），插在当前页后面。一步撤销 */
export const addSlideFromMaster: Command<{ masterId: NodeId }> = {
  id: 'slide.addFromMaster',
  enabled: (editor, args) => {
    const main = args ? editor.store.get(args.masterId) : undefined;
    return isComponent(main) && main.slideMaster === true;
  },
  run(editor, { masterId }) {
    const { store } = editor;
    const main = store.get(masterId);
    if (!isComponent(main)) return;
    store.beginGroup();
    try {
      addArtboard.run(editor, undefined);
      const slide = editor.activeArtboard;
      if (!slide) return;
      const nodes = instanceNodes(store, masterId, {
        parent: slide.id,
        index: keyBetween(null, null),
        transform: translation(0, 0),
        seq: nextSeq(store, 'group'),
      });
      store.transact('add slide from master', (tx) => {
        for (const node of nodes) tx.create(node);
        tx.update(nodes[0]!.id, { instanceBox: [slide.size[0], slide.size[1]] });
      });
    } finally {
      store.endGroup();
    }
    store.sealHistory();
  },
};

/** 这一页用的是哪个母版（页上第一个母版的实例）；没有时 null */
export function masterOfSlide(editor: Editor, slideId: NodeId): GroupNode | null {
  for (const node of editor.store.children(slideId)) {
    if (!isInstance(node)) continue;
    const main = editor.store.get(node.instanceOf);
    if (isComponent(main) && main.slideMaster) return main;
  }
  return null;
}

/** 幻灯片按顺序（给界面列"用这个母版的页"用） */
export function slidesUsingMaster(editor: Editor, masterId: NodeId): ArtboardNode[] {
  return slides(editor.store).filter((s) => masterOfSlide(editor, s.id)?.id === masterId);
}
