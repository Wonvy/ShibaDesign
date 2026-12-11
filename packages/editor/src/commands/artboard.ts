import {
  artboards,
  buildLayout,
  cloneSubtree,
  colorStyleFor,
  colorStyles,
  createId,
  createNode,
  descendants,
  keyBetween,
  multiply,
  nextSeq,
  rgba,
  slides,
  solid,
  textStyles,
  transformRect,
  translation,
  type ArtboardNode,
  type Color,
  type LayoutTexts,
  type NodeId,
  type Normalizer,
  type Rect,
  type SceneNode,
  type SlideAnimation,
  type SlideDeck,
  type Transaction,
} from '@shiba/core';
import type { Editor } from '../editor';
import type { Command } from './command';

const DEFAULT_SIZE: readonly [number, number] = [1280, 720];
const GAP = 80;

/** 新画板在自由画布上的位置：排在最右边的画板右侧 */
function nextPosition(editor: Editor, alignTo: ArtboardNode | undefined): { x: number; y: number } {
  const boards = artboards(editor.store);
  if (boards.length === 0) return { x: 0, y: 0 };
  const right = Math.max(...boards.map((b) => b.transform[4] + b.size[0]));
  return { x: right + GAP, y: alignTo ? alignTo.transform[5] : boards[0]!.transform[5] };
}

export interface AddArtboardArgs {
  /** 版式的 id，见 core 的 layouts.ts。省略表示空白的一页 */
  layout?: string;
  /** 版式里的占位文字，界面层按当前语言给 */
  texts?: LayoutTexts;
  /** texts 当占位提示用（文本框是空的，见 core 的 LayoutContext.placeholders）；省略时是文本框里的字 */
  placeholders?: boolean;
  /** 插在指定画板后面（在幻灯片顺序里）；省略时插在当前页后面，没有当前页时排在最后 */
  after?: NodeId;
}

/** 背景的代表色：纯色就是它，渐变取第一个色标。版式按它决定文字用深色还是浅色 */
function backgroundColor(fill: ArtboardNode['fill']): Color {
  if (!fill) return rgba(1, 1, 1);
  return fill.type === 'solid' ? fill.color : fill.stops[0]!.color;
}

/**
 * 一个新画板（还没放进文档）。传了 after 且它在幻灯片序列里时，排在它后面；否则排在幻灯片的最后一页。
 * 文档里有"背景"颜色样式时链接它，否则沿用 like（通常是当前这一页）的背景，都没有时是白色
 */
export function newArtboard(
  editor: Editor,
  box: { x: number; y: number; size: readonly [number, number] },
  like?: ArtboardNode,
  after?: ArtboardNode,
): ArtboardNode {
  const { store } = editor;
  const deck = slides(store);
  const at = after?.deck ? deck.findIndex((s) => s.id === after.id) : -1;
  const lower = (at >= 0 ? deck[at] : deck.at(-1))?.deck?.order ?? null;
  const upper = at >= 0 ? (deck[at + 1]?.deck?.order ?? null) : null;
  const backgroundStyle = colorStyleFor(colorStyles(store), 'background');
  return createNode('artboard', {
    parent: store.root.id,
    index: store.indexOnTop(store.root.id),
    seq: nextSeq(store, 'artboard'),
    transform: translation(box.x, box.y),
    size: box.size,
    fill: backgroundStyle
      ? { type: 'solid', color: backgroundStyle.color, colorStyle: backgroundStyle.id }
      : (like?.fill ?? solid(rgba(1, 1, 1))),
    deck: { order: keyBetween(lower, upper), notes: '' },
  });
}

export interface PlaceFrameArgs {
  size: readonly [number, number];
  /** 新画框（画板）的名字，比如"手机" */
  name?: string;
}

/**
 * 按预设尺寸放一个画框（画框工具选中时属性面板里的预设）：幻灯片视图里放在这一页中间（是画框）；
 * 画布视图里放在最右边那个画板的右侧（是新画板，也是幻灯片的最后一页）
 */
export const placeFrame: Command<PlaceFrameArgs> = {
  id: 'frame.place',
  run(editor, { size, name }) {
    const { store } = editor;
    const board = editor.viewMode === 'slides' ? editor.activeArtboard : null;
    let id: NodeId;
    if (board) {
      const node = createNode('frame', {
        parent: board.id,
        index: store.indexOnTop(board.id),
        seq: nextSeq(store, 'frame'),
        ...(name ? { name } : {}),
        transform: translation((board.size[0] - size[0]) / 2, (board.size[1] - size[1]) / 2),
        size,
        fill: solid(rgba(1, 1, 1)),
        stroke: null,
        cornerRadius: 0,
        clip: true,
      });
      store.transact('place frame', (tx) => tx.create(node));
      id = node.id;
    } else {
      const position = nextPosition(editor, undefined);
      const node = { ...newArtboard(editor, { ...position, size }), ...(name ? { name } : {}) };
      store.transact('place artboard', (tx) => tx.create(node));
      id = node.id;
      editor.reveal(id);
    }
    store.sealHistory();
    editor.select([id]);
    editor.setTool('select');
  },
};

/**
 * 新建一个画板，插在指定页（或当前页）后面；没有当前页时排在幻灯片的最后一页。
 * 大小和背景沿用参照页（文档里有"背景"颜色样式时链接它），可以按版式摆好标题、正文、图片占位框
 */
export const addArtboard: Command<AddArtboardArgs | undefined> = {
  id: 'artboard.add',
  run(editor, args) {
    const { store } = editor;
    const deck = slides(store);
    const target = args?.after ? store.get(args.after) : undefined;
    const anchor = (target?.type === 'artboard' ? target : undefined) ?? editor.activeArtboard ?? deck.at(-1);
    const position = nextPosition(editor, anchor);
    const board = newArtboard(editor, { ...position, size: anchor?.size ?? DEFAULT_SIZE }, anchor, anchor);
    const content = args?.layout
      ? buildLayout(
          args.layout,
          {
            parent: board.id,
            size: board.size,
            texts: args.texts ?? {},
            fonts: editor.defaultTextStyle.fontFamily,
            colorStyles: colorStyles(store),
            textStyles: textStyles(store),
            background: backgroundColor(board.fill),
            ...(args.placeholders ? { placeholders: true } : {}),
          },
          (type) => nextSeq(store, type),
        )
      : [];
    store.transact('add artboard', (tx) => {
      tx.create(board);
      for (const node of content) tx.create(node);
      // 版式按一行估算文字的高度：排版以后真的高度超出了（标题折成两行），把下面的东西往下推
      pushDownOverlaps(editor, tx, content);
    });
    store.sealHistory();
    editor.select([]);
    editor.setActiveArtboard(board.id);
    if (editor.viewMode === 'canvas') editor.zoomToFit();
  },
};

/**
 * 按真的排版结果挪开版式里压在一起的东西：每个文本框画出来的底边要是超过了它下面（左右有重叠的）对象的顶边，
 * 把那个对象和它下面同一列的都往下推，中间留出原来估算时的间距（文本字号的一半）。
 * 在建这些节点的同一个事务里做（排版用的是事务里最新的节点），是同一步撤销
 */
function pushDownOverlaps(editor: Editor, tx: Transaction, created: readonly SceneNode[]): void {
  const ids = created.map((n) => n.id);
  const top = (id: NodeId): number => boxIn(editor, tx, id)?.y ?? 0;
  // 从上往下看每个文本框
  for (const id of [...ids].sort((a, b) => top(a) - top(b))) pushBelow(editor, tx, id, ids, Infinity);
}

/** 节点在父坐标里的外框（事务里最新的样子） */
function boxIn(editor: Editor, tx: Transaction, id: NodeId): Rect | null {
  const node = tx.get(id);
  return node ? transformRect(node.transform, editor.geometry.localBounds(node)) : null;
}

/**
 * 文本框 id 下面（顶边在它的顶边下面、左右有重叠）的东西离它的底边不到字号的一半：往下推开，一起推同样的距离。
 * others 是要看的那些对象，最多推 limit。返回推了多少、推了哪些；没推时 null
 */
function pushBelow(
  editor: Editor,
  tx: Transaction,
  id: NodeId,
  others: readonly NodeId[],
  limit: number,
): { shift: number; moved: NodeId[] } | null {
  const text = tx.get(id);
  const own = boxIn(editor, tx, id);
  if (text?.type !== 'text' || !own) return null;
  const gap = text.style.fontSize * 0.5;
  const bottom = own.y + own.h;
  const below = others.filter((other) => {
    const b = boxIn(editor, tx, other);
    return other !== id && b !== null && b.y > own.y && b.x < own.x + own.w && b.x + b.w > own.x;
  });
  if (below.length === 0) return null;
  const top = Math.min(...below.map((other) => boxIn(editor, tx, other)!.y));
  const shift = Math.min(limit, bottom + gap - top);
  if (shift <= 0.5) return null;
  for (const other of below) {
    const node = tx.get(other)!;
    tx.update(other, { transform: multiply(translation(0, shift), node.transform) });
  }
  return { shift, moved: below };
}

/** 一个占位文本框推开过的东西：一共推了多少（还没收回的），每个被推的对象推完以后的纵坐标 */
interface PushRecord {
  by: number;
  targets: Map<NodeId, number>;
}

/**
 * 版式的排法跟着打的字走（整理器，编辑器建好时加上）：按版式新建的页上的文本框（带 placeholder 的，直接放在幻灯片上）
 * 改了以后排出来变高了，底边压到了下面（左右有重叠的）东西：把它们往下推开，中间留字号的一半，最多推它长高的那么多
 * （本来就压着的不算它的事）。锁定、隐藏的不动。和改字是同一步撤销。
 *
 * 删短了往回收：推的时候在内存里记下推了哪些、推了多少、推完各在哪（PushRecord，不进文件）；变矮时，还在推完那个位置的
 * （没被人挪过）往上收，最多收回推过的那么多、也不超过变矮的量。挪过的、撤销以后位置对不上的不收（分不清是不是自己挪的）。
 * 刷新页面以后记录就没了，那时删短不收
 */
export function layoutPushNormalizer(editor: Editor): Normalizer {
  const records = new Map<NodeId, PushRecord>();
  const yOf = (tx: Transaction, id: NodeId): number | null => tx.get(id)?.transform[5] ?? null;
  return (tx, store, userPatches) => {
    for (const patch of userPatches) {
      const { before, after } = patch;
      if (before?.type !== 'text' || after?.type !== 'text' || before === after || !after.placeholder) continue;
      const parent = after.parent ? tx.get(after.parent) : undefined;
      if (parent?.type !== 'artboard' || !parent.deck) continue;
      const grown = editor.geometry.localBounds(after).h - editor.geometry.localBounds(before).h;
      if (grown > 0.5) {
        const others = store
          .children(parent.id)
          .filter((node) => node.id !== after.id && node.visible && !node.locked)
          .map((node) => node.id);
        const pushed = pushBelow(editor, tx, after.id, others, grown);
        if (!pushed) continue;
        const record = records.get(after.id) ?? { by: 0, targets: new Map<NodeId, number>() };
        // 这次没推到的、以前推过的：位置对不上了，不再管它们（不然下次收的时候会把它们收过头）
        for (const id of [...record.targets.keys()]) if (!pushed.moved.includes(id)) record.targets.delete(id);
        if (record.targets.size === 0) record.by = 0;
        record.by += pushed.shift;
        for (const id of pushed.moved) record.targets.set(id, yOf(tx, id)!);
        records.set(after.id, record);
      } else if (grown < -0.5) {
        const record = records.get(after.id);
        if (!record || record.by <= 0) continue;
        const amount = Math.min(-grown, record.by);
        for (const [id, y] of record.targets) {
          const node = tx.get(id);
          // 被人挪过（或者撤销以后回到了推之前）的不收，也不再记着
          if (!node || node.locked || !node.visible || Math.abs(node.transform[5] - y) > 0.01) {
            record.targets.delete(id);
            continue;
          }
          tx.update(id, { transform: multiply(translation(0, -amount), node.transform) });
          record.targets.set(id, yOf(tx, id)!);
        }
        record.by -= amount;
        if (record.by <= 0.01 || record.targets.size === 0) records.delete(after.id);
      }
    }
  };
}

/**
 * 在调用方的事务里复制一个画板，返回新画板的 id。
 * 子节点的 lineageId 保持不变，这样两页之间的"平滑"切换能自动配对。
 */
export function duplicateArtboard(editor: Editor, tx: Transaction, sourceId: NodeId): NodeId {
  const { store } = editor;
  const source = store.require(sourceId) as ArtboardNode;
  const deck = slides(store);
  const next = deck[deck.findIndex((s) => s.id === sourceId) + 1];
  const position = nextPosition(editor, source);
  const originals = [source, ...descendants(store, sourceId)];
  const [root, ...rest] = cloneSubtree(store, sourceId, { keepLineage: true });
  // 复制出来的节点和原节点一一对应、顺序相同，据此把动画的目标换成新节点
  const idMap = new Map(originals.map((node, i) => [node.id, [root, ...rest][i]!.id]));
  const animations = source.deck?.animations?.flatMap((a) => {
    const target = idMap.get(a.target);
    return target ? [{ ...a, id: createId(), target }] : [];
  });
  tx.create({
    ...(root as ArtboardNode),
    index: store.indexOnTop(store.root.id),
    seq: nextSeq(store, 'artboard'),
    transform: translation(position.x, position.y),
    deck: source.deck
      ? copyDeck(source.deck, keyBetween(source.deck.order, next?.deck?.order ?? null), animations)
      : null,
  });
  rest.forEach((node) => tx.create(node));
  return root!.id;
}

/**
 * 复制一页的设置：换上新的顺序，动画换成指向新节点的那一份（原来那份指向的是原页面上的节点）；
 * 节的开头不跟着复制（副本接在原来那一页的节里，不再开一节）
 */
function copyDeck(source: SlideDeck, order: string, animations: SlideAnimation[] | undefined): SlideDeck {
  const { animations: _original, section: _section, ...rest } = source;
  return { ...rest, order, ...(animations && animations.length > 0 ? { animations } : {}) };
}

export const duplicateActiveArtboard: Command<NodeId | undefined> = {
  id: 'artboard.duplicate',
  enabled: (editor, id) => (id ? editor.store.has(id) : editor.activeArtboard !== null),
  run(editor, id) {
    const sourceId = id ?? editor.activeArtboard?.id;
    if (!sourceId) return;
    const created = editor.store.transact('duplicate artboard', (tx) => duplicateArtboard(editor, tx, sourceId));
    editor.store.sealHistory();
    editor.select([]);
    editor.setActiveArtboard(created);
    if (editor.viewMode === 'canvas') editor.zoomToFit();
  },
};

export const deleteArtboard: Command<NodeId> = {
  id: 'artboard.delete',
  enabled: (editor, id) => editor.store.get(id)?.type === 'artboard',
  run(editor, id) {
    editor.store.transact('delete artboard', (tx) => tx.remove(id));
    editor.store.sealHistory();
    if (editor.viewMode === 'slides') editor.zoomToFit();
  },
};
