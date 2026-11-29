import type { Asset, AssetMeta, DocumentData, NodeId, SceneNode } from '@shiba/core';

/**
 * 存在 OPFS（浏览器给每个网站的私有文件夹）里的草稿：一份底稿加一个只往后追加的改动日志。
 *
 * 以前每次自动保存都把整份文档交给 IndexedDB，文档很大时（几十页的 PDF）每次都要在主线程上拷一遍整份文档，
 * 只能把保存间隔拉长。现在只把变了的节点写进日志，平常的一次修改只写几个节点：调用方告诉这里哪些节点可能变了
 * （存储的修改通知里有），节点是不可变的，和上次存进去的那个按引用一比就知道是不是真变了；不告诉时整份比一遍。日志太长（比底稿还大、行数太多）或者大半节点都变了（打开了另一个文件）时，
 * 重写一次底稿、清空日志。
 *
 * 写一个文件是原子的（OPFS 的 createWritable 写到临时文件，close 时才替换），所以底稿、日志都不会写一半。
 * 底稿带一个"第几代"，日志的每一行也记着代数：重写底稿以后、清空日志之前断了电，旧日志里上一代的改动不会被
 * 再套到新底稿上。日志最后一行读不懂（理论上不会）时到此为止，前面的照用。
 *
 * 图片、字体这些资源一个资源一对文件：assets/<id>.bin 是内容，assets/<id>.json 是信息，先写内容再写信息，
 * 有信息文件才算存好了。
 *
 * 这个模块只管格式，文件怎么读写由 DraftFiles 决定（网页里是 OPFS，测试里是内存），方便在 Node 里测
 */

export interface DraftFiles {
  /** 读一个文本文件；没有这个文件时返回 null */
  readText(path: string): Promise<string | null>;
  readBytes(path: string): Promise<Uint8Array | null>;
  /** 写一个文件（原子地替换）；append 时接在原来的内容后面 */
  write(path: string, data: string | Uint8Array, append?: boolean): Promise<void>;
  /** 删掉一个文件；没有时什么都不做 */
  remove(path: string): Promise<void>;
  /** 一个文件夹里的文件名；没有这个文件夹时是空的 */
  list(dir: string): Promise<string[]>;
}

const BASE = 'document.json';
const LOG = 'log.jsonl';
const ASSETS = 'assets';
/** 读不出来的草稿另存在这里 */
const BROKEN = 'broken';
/** 最多留几份读不出来的草稿 */
const BROKEN_KEEP = 3;
/** 日志超过这么多字节、并且比底稿还大时重写底稿 */
const COMPACT_MIN_BYTES = 256 * 1024;
/** 日志超过这么多行时重写底稿（读的时候一行一行套，太多了启动慢） */
const MAX_LOG_LINES = 2000;
const ASSET_ID = /^[a-f0-9]{8,64}$/;

interface LogLine {
  /** 第几代（和底稿一致才用） */
  g: number;
  /** 根节点 id */
  r: NodeId;
  /** 新的或改了的节点 */
  s?: Record<NodeId, SceneNode>;
  /** 删掉的节点 */
  d?: NodeId[];
}

export type SaveResult = 'none' | 'append' | 'compact';

/** 要存的文档：DocStore 就是一个 */
export interface DraftSource {
  readonly root: { readonly id: NodeId };
  get(id: NodeId): SceneNode | undefined;
  toJSON(): DocumentData;
}

export class DraftJournal {
  /** 最后一次存进去的节点（引用）；还没存过、也没读过时是 null，下次存整份 */
  private persisted: Map<NodeId, SceneNode> | null = null;
  private rootId: NodeId | null = null;
  private generation = 0;
  private baseBytes = 0;
  private logBytes = 0;
  private logLines = 0;

  constructor(private readonly files: DraftFiles) {}

  /**
   * 读出草稿：底稿加上日志里同一代的改动。没有草稿时返回 null。
   * 读出来的文档还没校验（调用方要校验）；校验通过后用 adopt 告诉这里，下次按它比
   */
  async load(): Promise<unknown> {
    const baseText = await this.files.readText(BASE);
    if (baseText === null) return null;
    const base: unknown = JSON.parse(baseText);
    if (!isObject(base) || typeof base.generation !== 'number' || !isObject(base.document)) {
      throw new Error('草稿的底稿读不懂');
    }
    const document = base.document;
    if (!isObject(document.nodes)) throw new Error('草稿的底稿读不懂');
    const nodes: Record<string, unknown> = { ...document.nodes };
    let rootId = document.rootId;
    const logText = (await this.files.readText(LOG)) ?? '';
    let lines = 0;
    for (const text of logText.split('\n')) {
      if (!text) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(text);
      } catch {
        break;
      }
      if (!isObject(entry) || entry.g !== base.generation) continue;
      if (isObject(entry.s)) Object.assign(nodes, entry.s);
      if (Array.isArray(entry.d)) for (const id of entry.d) if (typeof id === 'string') delete nodes[id];
      if (typeof entry.r === 'string') rootId = entry.r;
      lines++;
    }
    this.generation = base.generation;
    this.baseBytes = baseText.length;
    this.logBytes = logText.length;
    this.logLines = lines;
    return { ...document, rootId, nodes };
  }

  /** 读出来的草稿校验通过、装进编辑器了：记下它的节点，下次只存和它不一样的 */
  adopt(document: DocumentData): void {
    this.persisted = new Map(Object.entries(document.nodes));
    this.rootId = document.rootId;
  }

  /**
   * 存一次：只追加变了的节点；日志太长、大半都变了、还没存过时重写底稿。
   * @param ids 可能变了的节点（新建、改了、删了的）；省略时整份比一遍（几十万个节点要几十毫秒，平常别省略）
   */
  async save(source: DraftSource, ids?: Iterable<NodeId>): Promise<SaveResult> {
    const persisted = this.persisted;
    if (!persisted) return this.compact(source.toJSON());
    let candidates = ids;
    if (!candidates) {
      const all = new Set(Object.keys(source.toJSON().nodes));
      for (const id of persisted.keys()) all.add(id);
      candidates = all;
    }
    const changed: Record<NodeId, SceneNode> = {};
    let count = 0;
    const removed: NodeId[] = [];
    for (const id of new Set(candidates)) {
      const node = source.get(id);
      if (node) {
        if (persisted.get(id) !== node) {
          changed[id] = node;
          count++;
        }
      } else if (persisted.has(id)) removed.push(id);
    }
    const rootId = source.root.id;
    if (count === 0 && removed.length === 0 && rootId === this.rootId) return 'none';
    if ((count + removed.length) * 2 > persisted.size) return this.compact(source.toJSON());

    const entry: LogLine = { g: this.generation, r: rootId };
    if (count > 0) entry.s = changed;
    if (removed.length > 0) entry.d = removed;
    const line = JSON.stringify(entry) + '\n';
    const logBytes = this.logBytes + line.length;
    if ((logBytes > COMPACT_MIN_BYTES && logBytes > this.baseBytes) || this.logLines + 1 > MAX_LOG_LINES) {
      return this.compact(source.toJSON());
    }
    await this.files.write(LOG, line, true);
    for (const [id, node] of Object.entries(changed)) persisted.set(id, node);
    for (const id of removed) persisted.delete(id);
    this.rootId = rootId;
    this.logBytes = logBytes;
    this.logLines++;
    return 'append';
  }

  /** 重写底稿（新的一代），清空日志 */
  private async compact(document: DocumentData): Promise<SaveResult> {
    const generation = this.generation + 1;
    const text = JSON.stringify({ generation, document });
    await this.files.write(BASE, text);
    this.generation = generation;
    this.baseBytes = text.length;
    this.persisted = new Map(Object.entries(document.nodes));
    this.rootId = document.rootId;
    // 清不掉也不要紧：里面都是上一代的改动，读的时候跳过
    await this.files.write(LOG, '');
    this.logBytes = 0;
    this.logLines = 0;
    return 'compact';
  }

  /**
   * 草稿读不出来（文件坏了、校验不过）时，在改写它之前另存一份：底稿和日志原样拷到 broken/<stamp>-document.json、
   * broken/<stamp>-log.jsonl，最多留 BROKEN_KEEP 份（旧的删掉）。没有底稿时什么都不做。返回存下的底稿的路径
   */
  async backup(stamp: string): Promise<string | null> {
    const base = await this.files.readText(BASE);
    if (base === null) return null;
    const safe = stamp.replace(/[^0-9A-Za-z-]/g, '-');
    const path = `${BROKEN}/${safe}-document.json`;
    await this.files.write(path, base);
    const log = await this.files.readText(LOG);
    if (log) await this.files.write(`${BROKEN}/${safe}-log.jsonl`, log);
    const kept = (await this.files.list(BROKEN)).filter((name) => name.endsWith('-document.json')).sort();
    for (const name of kept.slice(0, Math.max(0, kept.length - BROKEN_KEEP))) {
      const prefix = name.slice(0, -'-document.json'.length);
      await this.files.remove(`${BROKEN}/${name}`);
      await this.files.remove(`${BROKEN}/${prefix}-log.jsonl`);
    }
    return path;
  }

  /** 存着的资源 id（信息文件写好了的） */
  async assetIds(): Promise<string[]> {
    return (await this.files.list(ASSETS))
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .filter((id) => ASSET_ID.test(id));
  }

  async readAsset(id: string): Promise<Asset | null> {
    if (!ASSET_ID.test(id)) return null;
    const metaText = await this.files.readText(`${ASSETS}/${id}.json`);
    const bytes = await this.files.readBytes(`${ASSETS}/${id}.bin`);
    if (metaText === null || bytes === null) return null;
    const meta: unknown = JSON.parse(metaText);
    if (!isObject(meta) || meta.id !== id || typeof meta.mime !== 'string') return null;
    return { meta: { ...(meta as unknown as AssetMeta), size: bytes.byteLength }, bytes };
  }

  async writeAsset(asset: Asset): Promise<void> {
    const id = asset.meta.id;
    if (!ASSET_ID.test(id)) return;
    await this.files.write(`${ASSETS}/${id}.bin`, asset.bytes);
    await this.files.write(`${ASSETS}/${id}.json`, JSON.stringify(asset.meta));
  }

  async removeAsset(id: string): Promise<void> {
    if (!ASSET_ID.test(id)) return;
    await this.files.remove(`${ASSETS}/${id}.json`);
    await this.files.remove(`${ASSETS}/${id}.bin`);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
