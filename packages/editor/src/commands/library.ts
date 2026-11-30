import {
  DocStore,
  activeModeOf,
  addModePatch,
  removeModePatch,
  assetIdsOf,
  componentSetOf,
  components,
  createNode,
  descendants,
  isComponent,
  translation,
  variableModes,
  type Asset,
  type ColorStyleDef,
  type DocumentData,
  type NumberVariable,
  type PageNode,
  type SceneNode,
  type VariableMode,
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
 * 变量模式按名字对上（库里有"暗色"、这份文档也有"暗色"就是同一个），这份文档没有的模式加上；数字变量和颜色样式一样导进来。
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
    } else if (key === 'numberVars' && typeof v === 'object' && v !== null) {
      // 绑的数字变量（属性名 → 变量 id）
      out[key] = Object.fromEntries(
        Object.entries(v).map(([target, id]) => [target, typeof id === 'string' ? (map.get(id) ?? id) : id]),
      );
    } else out[key] = remapStyleRefs(v, map);
  }
  return out;
}

const STYLE_FIELDS = ['colorStyles', 'textStyles', 'effectStyles', 'gradientStyles', 'gridStyles'] as const;

/**
 * 变量模式：库里的模式先按以前对上过的（这个库加进来的模式，或者记在 sources 里的）对上这份文档的，再按名字对，
 * 都没有的加在后面（这份文档原来的样式、变量在新模式下先取现在的值）。这个库加进来的模式，库里改了名的跟着改名，
 * 库里删掉的跟着删（至少留一个模式）；这份文档自己的模式只对上，不改名、不删。
 * 返回改好模式以后的页面字段，和"这份文档的每个模式取库里哪个模式的值"
 */
function mergeModes(
  root: PageNode,
  libRoot: PageNode | null,
  library: string,
  mapId: (id: string) => string,
): { patch: Partial<PageNode>; libModeOf: (docMode: string | null) => string | null } {
  const libModes = variableModes(libRoot ?? undefined);
  let work: PageNode = root;
  const patch: Partial<PageNode> = {};
  const apply = (next: Partial<PageNode>): void => {
    Object.assign(patch, next);
    work = { ...work, ...next };
  };
  const toLib = new Map<string, string>();
  const missing: VariableMode[] = [];
  let docModes = [...variableModes(work)];
  for (const m of libModes) {
    const key = mapId(m.id);
    const known = docModes.findIndex((d) => d.id === key || d.sources?.includes(key));
    const at = known >= 0 ? known : docModes.findIndex((d) => !toLib.has(d.id) && d.name.trim() === m.name.trim());
    if (at < 0) {
      missing.push(m);
      continue;
    }
    const same = docModes[at]!;
    toLib.set(same.id, m.id);
    let next = same;
    // 这个库加进来的模式：库里改了名跟着改
    if (same.id === key && same.library === library && same.name !== m.name) next = { ...next, name: m.name };
    // 按名字对上的这份文档自己的模式：记下来，库里以后改了名还认得
    if (same.id !== key && !same.sources?.includes(key)) next = { ...next, sources: [...(same.sources ?? []), key] };
    docModes[at] = next;
  }
  if (docModes.some((d, i) => d !== variableModes(work)[i])) apply({ variableModes: docModes });
  for (let i = 0; i < missing.length; i++) {
    const mode: VariableMode = { id: mapId(missing[i]!.id), name: missing[i]!.name, library };
    toLib.set(mode.id, missing[i]!.id);
    // 这份文档还没有模式、库里不止一个时：头一个当基础模式，和第二个一起加
    if (variableModes(work).length === 0 && i + 1 < missing.length) {
      const next: VariableMode = { id: mapId(missing[i + 1]!.id), name: missing[i + 1]!.name, library };
      toLib.set(next.id, missing[i + 1]!.id);
      apply(addModePatch(work, next, mode));
      i++;
    } else apply(addModePatch(work, mode));
  }
  // 这个库加进来的、库里已经没有了的模式：删掉（removeModePatch 至少留一个）
  for (const mode of variableModes(work)) {
    if (mode.library !== library || toLib.has(mode.id)) continue;
    const removed = removeModePatch(work, mode.id);
    if (removed) apply(removed);
  }
  // 库里没对上的这份文档的模式：取库里第一个模式的值（库里没有模式时是 null，取它的当前值）
  const first = libModes[0]?.id ?? null;
  return { patch, libModeOf: (docMode) => (docMode !== null ? (toLib.get(docMode) ?? first) : first) };
}

/** 库里的一个颜色样式换成这份文档的模式：每个模式的颜色、引用按对上的库里的模式取，当前颜色是当前模式的 */
function importColorStyle(
  style: ColorStyleDef,
  docModes: readonly string[],
  docActive: string | null,
  libModeOf: (docMode: string | null) => string | null,
  mapId: (id: string) => string,
): ColorStyleDef {
  const colorIn = (docMode: string | null) => {
    const lib = libModeOf(docMode);
    return (lib !== null ? style.values?.[lib] : undefined) ?? style.color;
  };
  const aliasIn = (docMode: string | null) => style.aliases?.[libModeOf(docMode) ?? ''] ?? style.aliases?.[''];
  const next: ColorStyleDef = { ...style, color: colorIn(docActive) };
  delete next.values;
  delete next.aliases;
  if (docModes.length > 0) next.values = Object.fromEntries(docModes.map((m) => [m, colorIn(m)]));
  const aliases: Record<string, string> = {};
  for (const key of docModes.length > 0 ? docModes : [null]) {
    const target = aliasIn(key);
    if (target) aliases[key ?? ''] = mapId(target);
  }
  if (Object.keys(aliases).length > 0) next.aliases = aliases;
  return next;
}

/** 库里的一个数字变量换成这份文档的模式：每个模式的值、引用按对上的库里的模式取 */
function importNumberVariable(
  v: NumberVariable,
  docModes: readonly string[],
  docActive: string | null,
  libModeOf: (docMode: string | null) => string | null,
  mapId: (id: string) => string,
): NumberVariable {
  const valueIn = (docMode: string | null) => {
    const lib = libModeOf(docMode);
    return (lib !== null ? v.values?.[lib] : undefined) ?? v.value;
  };
  const aliasIn = (docMode: string | null) => v.aliases?.[libModeOf(docMode) ?? ''] ?? v.aliases?.[''];
  const next: NumberVariable = { id: mapId(v.id), name: v.name, value: valueIn(docActive) };
  if (docModes.length > 0) next.values = Object.fromEntries(docModes.map((m) => [m, valueIn(m)]));
  const aliases: Record<string, string> = {};
  for (const key of docModes.length > 0 ? docModes : [null]) {
    const target = aliasIn(key);
    if (target) aliases[key ?? ''] = mapId(target);
  }
  if (Object.keys(aliases).length > 0) next.aliases = aliases;
  return next;
}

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
  const styleCount = styleMap.size;
  // 数字变量的 id 也放进同一张表（节点上绑的变量跟着换）
  for (const v of libRoot?.numberVariables ?? []) styleMap.set(v.id, libraryId(args.name, v.id));
  if (mains.length === 0 && styleMap.size === 0) return { components: 0, styles: 0, updated: false };
  const mapId = (id: string): string => libraryId(args.name, id);
  const mainIds = new Set(mains.map((m) => m.id));
  const existingBoard = store.children(store.root.id).find((n) => n.type === 'artboard' && n.library === args.name);
  const updated = !!existingBoard || mains.some((m) => store.has(mapId(m.id)));

  store.transact('import library', (tx) => {
    // 样式：按库里的顺序，已有的原地换掉，新的加在后面
    // 先对上变量模式（这份文档没有的加上），库里的颜色样式、数字变量再按这份文档的模式取值
    const modes = mergeModes(tx.get(store.root.id) as PageNode, libRoot, args.name, mapId);
    const root = { ...(tx.get(store.root.id) as PageNode), ...modes.patch };
    const docModes = variableModes(root).map((m) => m.id);
    const docActive = activeModeOf(root);
    const patch: Record<string, unknown> = { ...modes.patch };
    for (const field of STYLE_FIELDS) {
      const incoming = (libRoot?.[field] ?? []) as readonly { id: string }[];
      if (incoming.length === 0) continue;
      const current = [...((root[field] ?? []) as readonly { id: string }[])];
      for (const style of incoming) {
        const own =
          field === 'colorStyles'
            ? importColorStyle(style as ColorStyleDef, docModes, docActive, modes.libModeOf, mapId)
            : style;
        const next = { ...(remapStyleRefs(own, styleMap) as object), id: mapId(style.id), library: args.name };
        const at = current.findIndex((s) => s.id === next.id);
        if (at >= 0) current[at] = next;
        else current.push(next);
      }
      patch[field] = current;
    }
    const numbers = libRoot?.numberVariables ?? [];
    if (numbers.length > 0) {
      const current = [...(root.numberVariables ?? [])];
      for (const v of numbers) {
        const next = importNumberVariable(v, docModes, docActive, modes.libModeOf, mapId);
        const at = current.findIndex((c) => c.id === next.id);
        if (at >= 0) current[at] = next;
        else current.push(next);
      }
      patch.numberVariables = current;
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

  return { components: mains.length, styles: styleCount, updated };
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
