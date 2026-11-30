import { generateKeyBetween, generateNKeysBetween } from 'fractional-indexing';
import { syncComponents } from './components';
import { DOCUMENT_VERSION, createNode, type DocumentData, type NodeId, type NodePatch, type SceneNode } from './model';
import { syncStyles } from './styles';
import { syncVariables } from './variables';
import { validateDocument } from './validate';

/** 一个节点在一次修改前后的样子；创建时 before 为空，删除时 after 为空 */
export interface Patch {
  id: NodeId;
  before: SceneNode | undefined;
  after: SceneNode | undefined;
}

export interface StoreChange {
  patches: readonly Patch[];
  /** silent 是不进撤销历史的修改（见 TransactOptions.history），不算用户改了文档 */
  source: 'transact' | 'undo' | 'redo' | 'load' | 'abandon' | 'silent';
}

export interface TransactOptions {
  /** 相同 mergeKey 的连续事务合并成一步撤销，用于拖动、滑块等连续操作 */
  mergeKey?: string;
  /**
   * false：不进撤销历史，也不打断正在合并的连续操作。用于不是用户做的、派生出来的修改，
   * 比如字体晚到以后文字变宽，自动布局重新排一次
   */
  history?: boolean;
}

interface HistoryEntry {
  label: string;
  mergeKey: string | null;
  patches: Map<NodeId, Patch>;
}

type Listener = (change: StoreChange) => void;

/**
 * 整理器：每次事务的 fn 执行完、记进撤销历史之前调用，在同一个事务里补上派生的修改，
 * 比如改了颜色样式之后把所有链接它的对象一起改掉、改了主组件之后同步所有实例。
 * 这样一次修改连同它带出来的修改是一步撤销；撤销、重做是整体换回快照，不再调用整理器。
 * @param userPatches fn 自己做的修改（不含整理器补的），用来分辨哪些是用户改的
 */
export type Normalizer = (tx: Transaction, store: DocStore, userPatches: readonly Patch[]) => void;

/** 内置的整理器，按顺序执行：先换变量（切换模式时颜色样式跟着换），再让样式落到对象上，再把主组件的变化同步给实例 */
const BUILTIN_NORMALIZERS: readonly Normalizer[] = [syncVariables, syncStyles, syncComponents];

const HISTORY_LIMIT = 200;

/** 事务内的写接口。所有写操作立即生效，并记下修改前的样子以便撤销 */
export class Transaction {
  readonly patches = new Map<NodeId, Patch>();

  constructor(
    private readonly nodes: Map<NodeId, SceneNode>,
    /**
     * 每次写入时调用（before 是这个节点现在的样子，after 是要写成的样子），让存储丢弃或更新派生的缓存和索引，
     * 保证事务内读到的子节点列表、实例索引是最新的
     */
    private readonly invalidate: (before: SceneNode | undefined, after: SceneNode | undefined) => void,
  ) {}

  get(id: NodeId): SceneNode | undefined {
    return this.nodes.get(id);
  }

  create<T extends SceneNode>(node: T): T {
    if (this.nodes.has(node.id)) throw new Error(`节点 ${node.id} 已存在`);
    this.record(node.id, undefined, node);
    this.nodes.set(node.id, node);
    return node;
  }

  update(id: NodeId, patch: NodePatch): SceneNode {
    const before = this.nodes.get(id);
    if (!before) throw new Error(`节点 ${id} 不存在`);
    const after = { ...before, ...patch } as SceneNode;
    this.record(id, before, after);
    this.nodes.set(id, after);
    return after;
  }

  /** 整个换掉一个节点（可以去掉字段、换类型）。id 必须不变 */
  replace(node: SceneNode): SceneNode {
    const before = this.nodes.get(node.id);
    if (!before) throw new Error(`节点 ${node.id} 不存在`);
    this.record(node.id, before, node);
    this.nodes.set(node.id, node);
    return node;
  }

  /** 删除节点及其所有后代 */
  remove(id: NodeId): void {
    const node = this.nodes.get(id);
    if (!node) return;
    for (const other of [...this.nodes.values()]) {
      if (other.parent === id) this.remove(other.id);
    }
    this.record(id, node, undefined);
    this.nodes.delete(id);
  }

  private record(id: NodeId, before: SceneNode | undefined, after: SceneNode | undefined): void {
    const existing = this.patches.get(id);
    if (existing) existing.after = after;
    else this.patches.set(id, { id, before, after });
    this.invalidate(this.nodes.get(id), after);
  }
}

/**
 * 文档存储：节点表 + 事务 + 撤销重做。
 * 现在是单机内存实现；以后接协同时保持这个接口，换掉内部实现。
 */
export class DocStore {
  private nodes = new Map<NodeId, SceneNode>();
  private rootId: NodeId;
  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  private listeners = new Set<Listener>();
  private childrenCache: Map<NodeId, SceneNode[]> | null = null;
  /**
   * 主组件 → 它的最外层实例（实例根节点的 id）。第一次用到时扫一遍，之后每次改动只按改了的节点增减，
   * 同步组件时不用每次把所有节点扫一遍（节点很多时拖主组件里的东西，每一帧都要同步）
   */
  private instanceIndex: Map<NodeId, Set<NodeId>> | null = null;
  private sealed = true;
  private _version = 0;
  private normalizers: Normalizer[] = [...BUILTIN_NORMALIZERS];
  private groupKey: string | null = null;
  private groupCounter = 0;

  private constructor(data: DocumentData) {
    this.rootId = data.rootId;
    for (const node of Object.values(data.nodes)) this.nodes.set(node.id, node);
  }

  /** 新建一个只有根页面的空文档 */
  static create(): DocStore {
    const root = createNode('page', { parent: null, index: 'a0', seq: 1 });
    return new DocStore({ version: DOCUMENT_VERSION, rootId: root.id, nodes: { [root.id]: root } });
  }

  static fromJSON(data: DocumentData): DocStore {
    validateDocument(data);
    return new DocStore(data);
  }

  toJSON(): DocumentData {
    return { version: DOCUMENT_VERSION, rootId: this.rootId, nodes: Object.fromEntries(this.nodes) };
  }

  /** 整体替换文档内容并清空历史 */
  load(data: DocumentData): void {
    validateDocument(data);
    const patches: Patch[] = [];
    for (const node of this.nodes.values()) patches.push({ id: node.id, before: node, after: undefined });
    this.nodes = new Map(Object.values(data.nodes).map((n) => [n.id, n]));
    this.instanceIndex = null;
    for (const node of this.nodes.values()) patches.push({ id: node.id, before: undefined, after: node });
    this.rootId = data.rootId;
    this.undoStack = [];
    this.redoStack = [];
    this.emit({ patches, source: 'load' });
  }

  /** 每次文档变化加一，可用作缓存键 */
  get version(): number {
    return this._version;
  }

  get size(): number {
    return this.nodes.size;
  }

  get root(): SceneNode {
    return this.require(this.rootId);
  }

  get(id: NodeId): SceneNode | undefined {
    return this.nodes.get(id);
  }

  require(id: NodeId): SceneNode {
    const node = this.nodes.get(id);
    if (!node) throw new Error(`节点 ${id} 不存在`);
    return node;
  }

  has(id: NodeId): boolean {
    return this.nodes.has(id);
  }

  all(): IterableIterator<SceneNode> {
    return this.nodes.values();
  }

  /** 子节点，按层叠顺序从下到上 */
  children(id: NodeId): readonly SceneNode[] {
    if (!this.childrenCache) {
      const cache = new Map<NodeId, SceneNode[]>();
      for (const node of this.nodes.values()) {
        if (node.parent === null) continue;
        let list = cache.get(node.parent);
        if (!list) cache.set(node.parent, (list = []));
        list.push(node);
      }
      for (const list of cache.values()) list.sort(compareIndex);
      this.childrenCache = cache;
    }
    return this.childrenCache.get(id) ?? EMPTY;
  }

  /** 某个主组件的所有最外层实例的 id，加上嵌套在实例里、换成了它的实例（见 instanceIndex） */
  instanceIds(componentId: NodeId): readonly NodeId[] {
    if (!this.instanceIndex) {
      this.instanceIndex = new Map();
      for (const node of this.nodes.values()) this.indexInstance(node, true);
    }
    const set = this.instanceIndex.get(componentId);
    return set ? [...set] : EMPTY_IDS;
  }

  private indexInstance(node: SceneNode | undefined, add: boolean): void {
    if (!this.instanceIndex || node?.type !== 'group' || typeof node.instanceOf !== 'string') return;
    let set = this.instanceIndex.get(node.instanceOf);
    if (!add) {
      set?.delete(node.id);
      return;
    }
    // 嵌套在实例里的实例只有换过主组件的（instanceOf 是覆盖，或者按换组件属性换的、和主组件里的不一样）
    // 才直接跟着它的主组件
    if (node.source !== undefined && !node.overrides?.includes('instanceOf')) {
      const source = this.nodes.get(node.source);
      if (source?.type !== 'group' || source.instanceOf === undefined || source.instanceOf === node.instanceOf) return;
    }
    if (add) {
      if (!set) this.instanceIndex.set(node.instanceOf, (set = new Set()));
      set.add(node.id);
    } else set?.delete(node.id);
  }

  /** 在某个父节点的最上层追加时应使用的索引 */
  indexOnTop(parentId: NodeId): string {
    const siblings = this.children(parentId);
    return generateKeyBetween(siblings.at(-1)?.index ?? null, null);
  }

  /** 执行一次事务。fn 抛错时全部回滚 */
  transact<R>(label: string, fn: (tx: Transaction) => R, options: TransactOptions = {}): R {
    const tx = new Transaction(this.nodes, (before, after) => {
      this.childrenCache = null;
      this.indexInstance(before, false);
      this.indexInstance(after, true);
    });
    let result: R;
    try {
      result = fn(tx);
      const userPatches = [...tx.patches.values()].filter((p) => p.before !== p.after).map((p) => ({ ...p }));
      if (userPatches.length > 0) for (const normalize of this.normalizers) normalize(tx, this, userPatches);
    } catch (error) {
      this.apply(tx.patches.values(), 'before');
      throw error;
    }
    const patches = [...tx.patches.values()].filter((p) => p.before !== p.after);
    if (patches.length === 0) return result;
    if (options.history === false) {
      this.emit({ patches, source: 'silent' });
      return result;
    }

    // 分组进行中：一律用分组的合并键，合成一步
    const mergeKey = this.groupKey ?? options.mergeKey ?? null;
    const top = this.undoStack.at(-1);
    if (!this.sealed && mergeKey !== null && top?.mergeKey === mergeKey) {
      for (const patch of patches) {
        const existing = top.patches.get(patch.id);
        if (existing) existing.after = patch.after;
        else top.patches.set(patch.id, { ...patch });
      }
      // 合并后前后完全一样（比如新建了又删掉），这一步就没有存在的意义了
      if ([...top.patches.values()].every((p) => p.before === p.after)) this.undoStack.pop();
    } else {
      this.undoStack.push({ label, mergeKey, patches: new Map(patches.map((p) => [p.id, { ...p }])) });
      if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    }
    this.sealed = false;
    this.redoStack = [];
    this.emit({ patches, source: 'transact' });
    return result;
  }

  /** 结束一段连续操作：之后的事务不再并入上一步撤销。分组进行中时不起作用（等分组结束一起封口） */
  sealHistory(): void {
    if (this.groupKey !== null) return;
    this.sealed = true;
  }

  /**
   * 开始一组修改：到 endGroup 之前的所有事务合并成一步撤销，中间的 sealHistory 不起作用。
   * 给"拖数字输入框的标签连续改数值"这类操作用：每一帧照常提交，最后只留一步
   */
  beginGroup(): string {
    this.groupCounter += 1;
    this.groupKey = `group:${this.groupCounter}`;
    this.sealed = true;
    // 返回这一组的合并键：还没结束时可以用 abandon 整组放弃
    return this.groupKey;
  }

  endGroup(): void {
    if (this.groupKey === null) return;
    this.groupKey = null;
    this.sealed = true;
  }

  /**
   * 放弃一段还没结束的连续操作（比如拖动到一半按了 Esc）：把带这个合并键的那一步整个撤回，
   * 从撤销历史里拿掉，也不放进重做。最上面那一步不是它、或者已经封口了，什么都不做，返回 false
   */
  abandon(mergeKey: string): boolean {
    const top = this.undoStack.at(-1);
    if (this.sealed || !top || top.mergeKey !== mergeKey) return false;
    this.undoStack.pop();
    this.apply(top.patches.values(), 'before');
    this.sealed = true;
    this.emit({
      patches: [...top.patches.values()].map((p) => ({ id: p.id, before: p.after, after: p.before })),
      source: 'abandon',
    });
    return true;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  /** 撤销、重做历史里记着的节点（每一步改之前、改之后的样子）。看某个资源还有没有可能被撤销回来时用 */
  *historyNodes(): Iterable<SceneNode> {
    for (const stack of [this.undoStack, this.redoStack]) {
      for (const entry of stack) {
        for (const patch of entry.patches.values()) {
          if (patch.before) yield patch.before;
          if (patch.after) yield patch.after;
        }
      }
    }
  }

  /** 撤销会撤掉的那一步的名字（事务的 label，比如 'move'）；没有可撤销的时为 null */
  get undoLabel(): string | null {
    return this.undoStack.at(-1)?.label ?? null;
  }

  /** 重做会做的那一步的名字；没有可重做的时为 null */
  get redoLabel(): string | null {
    return this.redoStack.at(-1)?.label ?? null;
  }

  /**
   * 撤销历史：labels 从早到晚列出做过的每一步，后面接着撤销掉、还能重做的；
   * position 是现在停在第几步之后（0 是一步都没做的样子）
   */
  history(): { labels: string[]; position: number } {
    const done = this.undoStack.map((e) => e.label);
    const undone = [...this.redoStack].reverse().map((e) => e.label);
    return { labels: [...done, ...undone], position: done.length };
  }

  /** 回到历史里的某一步之后：往回撤销或者往前重做到那里 */
  goToHistory(position: number): void {
    while (this.undoStack.length > position && this.undo()) {
      // 一步步撤销
    }
    while (this.undoStack.length < position && this.redo()) {
      // 一步步重做
    }
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  undo(): boolean {
    const entry = this.undoStack.pop();
    if (!entry) return false;
    this.apply(entry.patches.values(), 'before');
    this.redoStack.push(entry);
    this.sealed = true;
    this.emit({
      patches: [...entry.patches.values()].map((p) => ({ id: p.id, before: p.after, after: p.before })),
      source: 'undo',
    });
    return true;
  }

  redo(): boolean {
    const entry = this.redoStack.pop();
    if (!entry) return false;
    this.apply(entry.patches.values(), 'after');
    this.undoStack.push(entry);
    this.sealed = true;
    this.emit({ patches: [...entry.patches.values()], source: 'redo' });
    return true;
  }

  /** 加一个整理器，排在已有的后面。返回取消的函数 */
  addNormalizer(normalizer: Normalizer): () => void {
    this.normalizers.push(normalizer);
    return () => {
      this.normalizers = this.normalizers.filter((n) => n !== normalizer);
    };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private apply(patches: Iterable<Patch>, side: 'before' | 'after'): void {
    for (const patch of patches) {
      const node = patch[side];
      this.indexInstance(this.nodes.get(patch.id), false);
      if (node) this.nodes.set(patch.id, node);
      else this.nodes.delete(patch.id);
      this.indexInstance(node, true);
    }
    this.childrenCache = null;
  }

  private emit(change: StoreChange): void {
    this.childrenCache = null;
    this._version += 1;
    for (const listener of [...this.listeners]) listener(change);
  }
}

const EMPTY: readonly SceneNode[] = Object.freeze([]);
const EMPTY_IDS: readonly NodeId[] = Object.freeze([]);

function compareIndex(a: SceneNode, b: SceneNode): number {
  if (a.index < b.index) return -1;
  if (a.index > b.index) return 1;
  return a.id < b.id ? -1 : 1;
}

/** 在 a 与 b 之间生成一个索引；null 表示开头或结尾 */
export function keyBetween(a: string | null, b: string | null): string {
  return generateKeyBetween(a, b);
}

/** 在 a 与 b 之间生成 n 个递增的索引 */
export function keysBetween(a: string | null, b: string | null, n: number): string[] {
  return generateNKeysBetween(a, b, n);
}
