import {
  assetIdsOf,
  referencedAssetIds,
  validateDocument,
  type Asset,
  type AssetStore,
  type DocStore,
  type DocumentData,
} from '@shiba/core';
import { parsePersistedTabs, tabDocumentKey, tabDraftFolder, type PersistedTabs } from '../tabs/state';
import { DraftJournal } from './draft-journal';
import { opfsDraftFiles } from './opfs';
import { requestPersistAfterDraftSave } from './persist';

/**
 * 本地草稿：把正在编辑的文档自动存在浏览器里，刷新或意外关闭后能接着做。
 * 它不是"保存文件"——真正的保存是文件菜单里的 .shiba 文件。
 *
 * 浏览器支持 OPFS（私有文件夹）时存在那里：一份底稿加一个改动日志，每次只追加变了的节点（见 draft-journal.ts），
 * 文档再大平常一次保存也只写几个节点。不支持时（较旧的 Safari）存在 IndexedDB 里，文档每次修改后整份重写。
 * 以前存在 IndexedDB 里的草稿第一次在支持 OPFS 的浏览器里打开时读出来，下一次保存写进 OPFS 后把旧的清掉。
 *
 * 支持多标签页（#214 后扩展）：每个窗口里同时打开的每个标签有各自编号（1, 2, 3…）和各自独立的草稿槽，
 * 1 号标签继续用原来的 draft / draft-<window> 文件夹，升级上来的用户草稿不受影响；标签页列表存在 localStorage。
 */

export interface Draft {
  document: DocumentData;
  assets: Asset[];
}

export interface DraftSession {
  readonly tabId: number;
  load(): Promise<Draft | null>;
  startAutosave(store: DocStore, assets: AssetStore): () => void;
  flush(): Promise<void>;
  forget(): Promise<void>;
}

/**
 * 这个窗口的草稿编号（桌面版的多窗口，#214）：网址上的 ?window=2 这样，第一个窗口（和浏览器里）没有，用以前那一份草稿。
 * 别的窗口的草稿存在 OPFS 的 draft-2 这些文件夹、IndexedDB 的 document-2 这些键里
 */
export function draftSlot(): string {
  if (typeof location === 'undefined') return '';
  const value = new URLSearchParams(location.search).get('window') ?? '';
  return /^[2-9]$|^[1-9]\d{1,2}$/.test(value) ? value : '';
}

const DB_NAME = 'shibadesign';
const DB_VERSION = 1;
const KV = 'kv';
const ASSETS = 'assets';
const LEGACY_KEY = 'shiba.document';
const SAVE_DELAY = 500;
/** 写一次文档花了多久，下次就至少等它的这么多倍再写：保证自动保存最多占用一小部分时间 */
const SAVE_BACKOFF = 8;
const MAX_SAVE_DELAY = 20_000;

let opening: Promise<IDBDatabase> | null = null;
/** 上次的草稿读不出来、另存了一份时，存在哪（OPFS 里 draft/ 下面的路径） */
let brokenDraft: string | null = null;

/** 拿走"上次的草稿读不出来"的消息（只拿得到一次，界面据此提示一下）；没有时返回 null */
export function takeBrokenDraft(): string | null {
  const path = brokenDraft;
  brokenDraft = null;
  return path;
}

function tabsMetaKey(): string {
  const slot = draftSlot();
  return slot ? `shiba.tabs.${slot}` : 'shiba.tabs';
}

export function loadTabsMeta(): PersistedTabs | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(tabsMetaKey());
    if (!raw) return null;
    return parsePersistedTabs(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function saveTabsMeta(meta: PersistedTabs): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(tabsMetaKey(), JSON.stringify(meta));
  } catch {
    // 隐私模式下存不了，不影响这次打开里使用
  }
}

export function clearTabsMeta(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(tabsMetaKey());
  } catch {
    // 隐私模式下忽略
  }
}

function open(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(KV)) db.createObjectStore(KV);
      if (!db.objectStoreNames.contains(ASSETS)) db.createObjectStore(ASSETS);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 打不开'));
  });
  return opening;
}

function done<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 请求失败'));
  });
}

async function read<T>(store: string, key: string): Promise<T | undefined> {
  const db = await open();
  return done(db.transaction(store).objectStore(store).get(key) as IDBRequest<T | undefined>);
}

async function write(store: string, key: string, value: unknown): Promise<void> {
  const db = await open();
  await done(db.transaction(store, 'readwrite').objectStore(store).put(value, key));
}

async function remove(store: string, key: string): Promise<void> {
  const db = await open();
  await done(db.transaction(store, 'readwrite').objectStore(store).delete(key));
}

async function keys(store: string): Promise<string[]> {
  const db = await open();
  return (await done(db.transaction(store).objectStore(store).getAllKeys())).map(String);
}

/** 文档引用的资源 id */
function wantedAssets(document: DocumentData): Set<string> {
  const wanted = new Set<string>();
  for (const node of Object.values(document.nodes)) for (const id of assetIdsOf(node)) wanted.add(id);
  return wanted;
}

const activeSessions = new Map<number, DraftSessionImpl>();

class DraftSessionImpl implements DraftSession {
  readonly tabId: number;
  private readonly folder: string;
  private readonly documentKey: string;
  private journal: DraftJournal | null = null;
  private migrateFromIndexedDB = false;
  private flushNow: (() => Promise<void>) | null = null;
  private stopAutosave: (() => void) | null = null;

  constructor(tabId: number) {
    this.tabId = tabId;
    const slot = draftSlot();
    this.folder = tabDraftFolder(slot, tabId);
    this.documentKey = tabDocumentKey(slot, tabId);
  }

  private async clearIndexedDB(): Promise<void> {
    const db = await open();
    await done(db.transaction(KV, 'readwrite').objectStore(KV).delete(this.documentKey));
    // 资源表几个标签、几个窗口共用：只有仅剩 1 号标签且非副窗口时才清掉整个表
    if (!draftSlot() && this.tabId === 1 && activeSessions.size <= 1) {
      await done(db.transaction(ASSETS, 'readwrite').objectStore(ASSETS).clear());
    }
  }

  private async loadFromIndexedDB(): Promise<Draft | null> {
    try {
      let raw = await read<unknown>(KV, this.documentKey);
      if (!raw && !draftSlot() && this.tabId === 1) {
        // 早期版本把文档存在 localStorage 里，这里顺手迁移过来
        const legacy = localStorage.getItem(LEGACY_KEY);
        if (legacy) raw = JSON.parse(legacy);
      }
      if (!raw) return null;
      const document = validateDocument(raw);
      const wanted = wantedAssets(document);
      const assets: Asset[] = [];
      for (const id of await keys(ASSETS)) {
        // 资源是几个窗口/标签共用的一张表：只有第一个窗口的 1 号标签负责清理不用的
        if (!wanted.has(id) && (draftSlot() || this.tabId !== 1)) continue;
        if (!wanted.has(id)) {
          await remove(ASSETS, id);
          continue;
        }
        const asset = await read<Asset>(ASSETS, id);
        if (asset?.meta?.id === id && asset.bytes instanceof Uint8Array) assets.push(asset);
      }
      return { document, assets };
    } catch (error) {
      console.warn('[shiba] 读取本地草稿失败，改用新文档', error);
      return null;
    }
  }

  async load(): Promise<Draft | null> {
    const files = await opfsDraftFiles(this.folder);
    if (files) {
      this.journal = new DraftJournal(files);
      try {
        const raw = await this.journal.load();
        if (raw) {
          const document = validateDocument(raw);
          this.journal.adopt(document);
          const wanted = wantedAssets(document);
          const assets: Asset[] = [];
          const current = this.journal;
          for (const id of await this.journal.assetIds()) {
            if (!wanted.has(id)) {
              await current.removeAsset(id).catch((error: unknown) => {
                console.warn('[shiba] 清不掉草稿里不用的资源，下次再清', id, error);
              });
              continue;
            }
            const asset = await current.readAsset(id).catch((error: unknown) => {
              console.warn('[shiba] 草稿里的资源读不出来，先跳过', id, error);
              return null;
            });
            if (asset) assets.push(asset);
          }
          return { document, assets };
        }
      } catch (error) {
        console.warn('[shiba] 读取本地草稿失败，看看以前存在 IndexedDB 里的', error);
        try {
          brokenDraft = await this.journal.backup(new Date().toISOString());
        } catch (backupError) {
          console.warn('[shiba] 另存读不出来的草稿也失败了', backupError);
        }
      }
      const old = await this.loadFromIndexedDB();
      this.migrateFromIndexedDB = old !== null;
      return old;
    }
    return this.loadFromIndexedDB();
  }

  startAutosave(store: DocStore, assets: AssetStore): () => void {
    activeSessions.set(this.tabId, this);
    const persisted = new Set<string>();
    const dirty = new Set<string>();
    let timer = 0;
    let failed = false;
    let delay = SAVE_DELAY;

    const loaded = this.journal && !this.migrateFromIndexedDB ? this.journal.assetIds() : Promise.resolve<string[]>([]);
    let ready = loaded.then(
      (ids) => {
        for (const id of ids) persisted.add(id);
      },
      () => {},
    );

    const save = async (): Promise<void> => {
      try {
        const referenced = referencedAssetIds(store);
        for (const asset of assets.all()) {
          if (persisted.has(asset.meta.id) || !referenced.has(asset.meta.id)) continue;
          if (this.journal) await this.journal.writeAsset(asset);
          else await write(ASSETS, asset.meta.id, asset);
          persisted.add(asset.meta.id);
        }
        const started = performance.now();
        if (this.journal) {
          const ids = [...dirty];
          dirty.clear();
          try {
            await this.journal.save(store, ids);
          } catch (error) {
            for (const id of ids) dirty.add(id);
            throw error;
          }
          if (this.migrateFromIndexedDB) {
            this.migrateFromIndexedDB = false;
            await this.clearIndexedDB().catch(() => {});
          }
        } else await write(KV, this.documentKey, store.toJSON());
        delay = Math.min(MAX_SAVE_DELAY, Math.max(SAVE_DELAY, (performance.now() - started) * SAVE_BACKOFF));
        localStorage.removeItem(LEGACY_KEY);
        failed = false;
        void requestPersistAfterDraftSave();
      } catch (error) {
        if (!failed) console.warn('[shiba] 自动保存草稿失败', error);
        failed = true;
      }
    };

    const flush = (): Promise<void> => (ready = ready.then(save));
    const schedule = (): void => {
      clearTimeout(timer);
      timer = window.setTimeout(() => void flush(), delay);
    };
    const flushThis = async (): Promise<void> => {
      clearTimeout(timer);
      await flush();
    };
    this.flushNow = flushThis;
    const offStore = store.subscribe((event) => {
      for (const patch of event.patches) dirty.add(patch.id);
      schedule();
    });
    const offAssets = assets.subscribe(() => {
      for (const id of [...persisted]) if (!assets.has(id)) persisted.delete(id);
      schedule();
    });
    const stop = (): void => {
      clearTimeout(timer);
      offStore();
      offAssets();
      if (this.flushNow === flushThis) this.flushNow = null;
      if (this.stopAutosave === stop) this.stopAutosave = null;
      if (activeSessions.get(this.tabId) === this) activeSessions.delete(this.tabId);
    };
    this.stopAutosave = stop;
    return stop;
  }

  async flush(): Promise<void> {
    await this.flushNow?.();
  }

  async forget(): Promise<void> {
    this.stopAutosave?.();
    this.stopAutosave = null;
    this.journal = null;
    if (activeSessions.get(this.tabId) === this) activeSessions.delete(this.tabId);
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(this.folder, { recursive: true });
    } catch {
      // 没有这个文件夹、浏览器不让用：没什么要扔的
    }
    await remove(KV, this.documentKey).catch(() => undefined);
  }
}

export function createDraftSession(tabId: number): DraftSession {
  const existing = activeSessions.get(tabId);
  if (existing) return existing;
  return new DraftSessionImpl(tabId);
}

/** 立刻写完所有打开的标签页草稿（关窗口、退出前用） */
export async function flushAllDrafts(): Promise<void> {
  await Promise.all([...activeSessions.values()].map((s) => s.flush()));
}

/** 扔掉当前窗口里所有标签页的草稿和标签页记录（关掉一个副窗口时用） */
export async function forgetAllDrafts(tabIds: readonly number[]): Promise<void> {
  const ids = new Set<number>([...tabIds, ...activeSessions.keys()]);
  await Promise.all([...ids].map((id) => createDraftSession(id).forget()));
  clearTabsMeta();
}

// ───────────── 兼容旧的单文档调用与单测 ─────────────

let defaultSession: DraftSession | null = null;

function ensureDefaultSession(): DraftSession {
  defaultSession ??= createDraftSession(1);
  return defaultSession;
}

export async function loadDraft(): Promise<Draft | null> {
  defaultSession = createDraftSession(1);
  return defaultSession.load();
}

export function enableDraftAutosave(store: DocStore, assets: AssetStore): () => void {
  return ensureDefaultSession().startAutosave(store, assets);
}

export async function flushDraft(): Promise<void> {
  await defaultSession?.flush();
}

export async function forgetDraft(): Promise<void> {
  await ensureDefaultSession().forget();
  defaultSession = null;
}
