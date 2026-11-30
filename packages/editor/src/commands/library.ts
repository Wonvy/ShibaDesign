import {
  DocStore,
  assetIdsOf,
  componentSetOf,
  components,
  createNode,
  descendants,
  isComponent,
  translation,
  type Asset,
  type DocumentData,
  type PageNode,
  type SceneNode,
} from '@shiba/core';
import type { Editor } from '../editor';
import type { Command } from './command';

/**
 * 组件库（跨文档的组件和样式）：把另一个 .shiba 文件里的主组件和样式导进这份文档。没有服务器，库就是一个文件：
 * 设计规范放在一个文件里，别的文件"导入组件库"选它。再导入同一个库（文件名一样）就是"更新"：
 * - 导进来的东西的 id 由库名和它在库里的 id 算出来（libraryId），每次一样。所以再导一次时找得到上次导进来的主组件和样式，
 *   原地换成新的内容；主组件里的节点 id 也不变，这份文档里的实例照常同步，实例上的覆盖留着；
 * - 主组件放在一个"组件库"画板上（不当幻灯片），用户挪过它们的位置时更新不会挪回去；
 * - 样式按库里的顺序加在后面，值变了时链接它们的对象跟着变（样式的整理器）。
 * 库里已经删掉的主组件、样式留着（这份文档可能还在用），只是不再更新。用到的图片一起带过来。
 * 变体集整个搬过来（集本身、里面的变体、集上的组件属性），实例照样能换变体。
 */

/** 导进来的东西的 id：库名和它在库里的 id 合起来算一个 12 位的值，和 createId 的格式一样 */
export function libraryId(library: string, id: string): string {
  const key = `${library}\u0000${id}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9747b28c;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
  }
  return ((h1 >>> 0).toString(36) + (h2 >>> 0).toString(36)).padStart(12, '0').slice(-12);
}

export interface ImportLibraryArgs {
  /** 库的名字（库文件的文件名，不带扩展名） */
  name: string;
  /** 放主组件的画板叫什么（界面按语言给） */
  boardName: string;
  document: DocumentData;
  assets: readonly Asset[];
}

export interface ImportLibraryResult {
  components: number;
  styles: number;
  /** 这次是更新（以前导过这个库） */
  updated: boolean;
}

/** 节点里引用样式的字段（填充、描边、阴影、文字、效果、渐变、网格、一部分字的颜色），按 map 换成导进来以后的 id */
function remapStyleRefs(value: unknown, map: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) return value.map((v) => remapStyleRefs(v, map));
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (
      (key === 'colorStyle' ||
        key === 'textStyle' ||
        key === 'effectStyle' ||
        key === 'gradientStyle' ||
        key === 'gridStyle') &&
      typeof v === 'string'
    ) {
      out[key] = map.get(v) ?? v;
    } else out[key] = remapStyleRefs(v, map);
  }
  return out;
}

const STYLE_FIELDS = ['colorStyles', 'textStyles', 'effectStyles', 'gradientStyles', 'gridStyles'] as const;

/** 导入（或者更新）一个组件库。一步撤销。库里没有主组件也没有样式时什么都不做 */
export function importLibrary(editor: Editor, args: ImportLibraryArgs): ImportLibraryResult {
  const { store } = editor;
  const lib = DocStore.fromJSON(args.document);
  const mains = components(lib);
  const libRoot = lib.root.type === 'page' ? (lib.root as PageNode) : null;
  const styleMap = new Map<string, string>();
  for (const field of STYLE_FIELDS) {
    for (const style of libRoot?.[field] ?? []) styleMap.set(style.id, libraryId(args.name, style.id));
  }
  if (mains.length === 0 && styleMap.size === 0) return { components: 0, styles: 0, updated: false };
  const mapId = (id: string): string => libraryId(args.name, id);
  const mainIds = new Set(mains.map((m) => m.id));
  const existingBoard = store.children(store.root.id).find((n) => n.type === 'artboard' && n.library === args.name);
  const updated = !!existingBoard || mains.some((m) => store.has(mapId(m.id)));

  store.transact('import library', (tx) => {
    // 样式：按库里的顺序，已有的原地换掉，新的加在后面
    const root = tx.get(store.root.id) as PageNode;
    const patch: Record<string, unknown> = {};
    for (const field of STYLE_FIELDS) {
      const incoming = (libRoot?.[field] ?? []) as readonly { id: string }[];
      if (incoming.length === 0) continue;
      const current = [...((root[field] ?? []) as readonly { id: string }[])];
      for (const style of incoming) {
        const next = { ...(remapStyleRefs(style, styleMap) as object), id: mapId(style.id), library: args.name };
        const at = current.findIndex((s) => s.id === next.id);
        if (at >= 0) current[at] = next;
        else current.push(next);
      }
      patch[field] = current;
    }
    if (Object.keys(patch).length > 0) tx.update(store.root.id, patch);

    if (mains.length === 0) return;
    // 放主组件的画板：没有时在所有东西的右边新建一个
    let boardId = existingBoard?.id;
    if (!boardId) {
      const right = Math.max(
        0,
        ...store.children(store.root.id).map((n) => {
          const b = editor.geometry.worldBounds(n);
          return b.x + b.w;
        }),
      );
      const board = createNode('artboard', {
        parent: store.root.id,
        index: store.indexOnTop(store.root.id),
        seq: 1,
        name: args.boardName,
        library: args.name,
        transform: translation(right + 400, 0),
        size: [800, 600],
        fill: null,
        deck: null,
      });
      tx.create(board);
      boardId = board.id;
    }
    // 搬过来的单位：变体集（连同里面的变体）、不在集里的主组件。新的竖着排在画板里；以前导过的留在原来的位置
    const units: SceneNode[] = [];
    for (const main of mains) {
      const unit = componentSetOf(lib, main) ?? main;
      if (!units.includes(unit)) units.push(unit);
    }
    let y = 40;
    for (const main of units) {
      const id = mapId(main.id);
      const old = tx.get(id);
      const nodes = [main, ...descendants(lib, main.id)];
      const keep = new Set(nodes.map((n) => mapId(n.id)));
      // 库里删掉了的子节点：去掉
      if (old) for (const gone of descendants(store, id)) if (!keep.has(gone.id) && tx.get(gone.id)) tx.remove(gone.id);
      for (const node of nodes) {
        const copy = remapStyleRefs(node, styleMap) as Record<string, unknown>;
        copy.id = mapId(node.id);
        copy.lineageId = libraryId(`${args.name}#lineage`, node.lineageId);
        if (node.id === main.id) {
          copy.parent = old?.parent ?? boardId;
          copy.transform = old?.transform ?? translation(40, y);
          copy.library = args.name;
        } else {
          copy.parent = mapId(node.parent!);
          // 变体集里的变体也记上是哪个库的（资源面板按它分组）
          if (mainIds.has(node.id)) copy.library = args.name;
        }
        // 嵌套的实例指向库里的主组件、副本指向库里的节点：换成导进来以后的 id
        if (typeof copy.instanceOf === 'string' && mainIds.has(copy.instanceOf)) {
          copy.instanceOf = mapId(copy.instanceOf);
        }
        if (typeof copy.source === 'string') copy.source = mapId(copy.source);
        const next = copy as unknown as SceneNode;
        if (tx.get(next.id)) tx.replace(next);
        else tx.create(next);
      }
      // 下一个往下排（按库里节点的盒子估高度：几何缓存只认这份文档里的节点）
      if (!old) y += Math.max(100, main.size[1]) + 60;
    }
  });
  store.sealHistory();

  // 用到的图片：带过来（已经有的不重复）
  const wanted = new Set<string>();
  for (const main of mains)
    for (const node of [main, ...descendants(lib, main.id)]) assetIdsOf(node).forEach((id) => wanted.add(id));
  for (const asset of args.assets)
    if (wanted.has(asset.meta.id) && !editor.assets.has(asset.meta.id)) editor.assets.put(asset);

  return { components: mains.length, styles: styleMap.size, updated };
}

/** 这份文档里导进来的组件库的名字（主组件、样式上记着的），按名字排 */
export function libraryNames(editor: Editor): string[] {
  const names = new Set<string>();
  for (const node of editor.store.all()) if (node.library && isComponent(node)) names.add(node.library);
  const root = editor.store.root;
  if (root.type === 'page') {
    for (const field of STYLE_FIELDS)
      for (const style of root[field] ?? []) if (style.library) names.add(style.library);
  }
  return [...names].sort();
}

/** 命令的包装：给命令面板、菜单用不上（要先选文件），界面直接调 importLibrary */
export const importLibraryCommand: Command<ImportLibraryArgs> = {
  id: 'library.import',
  run(editor, args) {
    importLibrary(editor, args);
  },
};
