import {
  assetIdsOf,
  referencedAssetIds,
  validateDocument,
  type Asset,
  type AssetStore,
  type DocStore,
  type DocumentData,
} from '@shiba/core';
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
 * 图片（很大，内容不变）只在第一次出现时写一次。
 * 写一次花的时间长时（IndexedDB 下文档很大时要卡住界面零点几秒）自动把保存间隔拉长。
 */

export interface Draft {
  document: DocumentData;
  assets: Asset[];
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
const DOCUMENT_KEY = draftSlot() ? `document-${draftSlot()}` : 'document';
const LEGACY_KEY = 'shiba.document';
const SAVE_DELAY = 500;
/** 写一次文档花了多久，下次就至少等它的这么多倍再写：保证自动保存最多占用一小部分时间 */
const SAVE_BACKOFF = 8;
const MAX_SAVE_DELAY = 20_000;

let opening: Promise<IDBDatabase> | null = null;
/** 用 OPFS 存时的草稿；浏览器不支持时是 null，存 IndexedDB */
let journal: DraftJournal | null = null;
/** 草稿是从 IndexedDB 读出来的（以前的版本存的）：写进 OPFS 以后清掉 IndexedDB 里的 */
let migrateFromIndexedDB = false;
/** 马上存一次（不等间隔），见 flushDraft */
let flushNow: (() => Promise<void>) | null = null;

/** 马上把草稿存下来：刷新网页之前调用（比如"有新版本，刷新"），最后几下改动不会丢。没开自动保存时什么都不做 */
export async function flushDraft(): Promise<void> {
  await flushNow?.();
}

/** 停下自动保存（forgetDraft 用：扔掉草稿以后别再写回去） */
let stopAutosave: (() => void) | null = null;

/**
 * 扔掉这个窗口的草稿（桌面版关掉一个窗口、还有别的窗口开着时，#214）：停下自动保存，删掉 OPFS 里这个窗口的文件夹、
 * IndexedDB 里它的文档。第一个窗口的草稿也一样扔（它的编号空出来，下一个新窗口从空白开始）
 */
export async function forgetDraft(): Promise<void> {
  stopAutosave?.();
  stopAutosave = null;
  journal = null;
  const folder = draftSlot() ? `draft-${draftSlot()}` : 'draft';
  try {
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(folder, { recursive: true });
  } catch {
    // 没有这个文件夹、浏览器不让用：没什么要扔的
  }
  await remove(KV, DOCUMENT_KEY).catch(() => undefined);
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

/** 清掉 IndexedDB 里以前的草稿（文档和资源） */
async function clearIndexedDB(): Promise<void> {
  const db = await open();
  await done(db.transaction(KV, 'readwrite').objectStore(KV).delete(DOCUMENT_KEY));
  await done(db.transaction(ASSETS, 'readwrite').objectStore(ASSETS).clear());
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

/** 上次的草稿读不出来、另存了一份时，存在哪（OPFS 里 draft/ 下面的路径） */
let brokenDraft: string | null = null;

/** 拿走"上次的草稿读不出来"的消息（只拿得到一次，界面据此提示一下）；没有时返回 null */
export function takeBrokenDraft(): string | null {
  const path = brokenDraft;
  brokenDraft = null;
  return path;
}

/** 读出上次的草稿。没有草稿、草稿损坏或浏览器不让用存储时返回 null */
export async function loadDraft(): Promise<Draft | null> {
  const files = await opfsDraftFiles(draftSlot() ? `draft-${draftSlot()}` : 'draft');
  if (files) {
    journal = new DraftJournal(files);
    try {
      const raw = await journal.load();
      if (raw) {
        // 存储里的内容也可能被别的东西改过，照样校验
        const document = validateDocument(raw);
        journal.adopt(document);
        const wanted = wantedAssets(document);
        const assets: Asset[] = [];
        const current = journal;
        for (const id of await journal.assetIds()) {
          // 文档已经不再引用的资源，趁启动时清掉。清不掉（上一个页面关掉时还拿着这个文件，或者别的标签页正在写）
          // 就留着下次再清：以前这一步出错会把整份草稿当成坏的，换成新文档（#197 测真文件时发现）
          if (!wanted.has(id)) {
            await current.removeAsset(id).catch((error: unknown) => {
              console.warn('[shiba] 清不掉草稿里不用的资源，下次再清', id, error);
            });
            continue;
          }
          // 读不出来的资源跳过（文档照样打开，这张图片显示成缺图），不连累整份草稿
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
      // 自动保存马上会用新文档盖掉它：先原样另存一份，免得上次的东西就这么没了
      try {
        brokenDraft = await journal.backup(new Date().toISOString());
      } catch (backupError) {
        console.warn('[shiba] 另存读不出来的草稿也失败了', backupError);
      }
    }
    const old = await loadFromIndexedDB();
    migrateFromIndexedDB = old !== null;
    return old;
  }
  return loadFromIndexedDB();
}

async function loadFromIndexedDB(): Promise<Draft | null> {
  try {
    let raw = await read<unknown>(KV, DOCUMENT_KEY);
    if (!raw && !draftSlot()) {
      // 早期版本把文档存在 localStorage 里，这里顺手迁移过来
      const legacy = localStorage.getItem(LEGACY_KEY);
      if (legacy) raw = JSON.parse(legacy);
    }
    if (!raw) return null;
    // 存储里的内容也可能被别的东西改过，照样校验
    const document = validateDocument(raw);

    const wanted = wantedAssets(document);
    const assets: Asset[] = [];
    for (const id of await keys(ASSETS)) {
      // 资源是几个窗口共用的一张表：别的窗口的草稿可能还要用，只有第一个窗口清不用的
      if (!wanted.has(id) && draftSlot()) continue;
      if (!wanted.has(id)) {
        // 文档已经不再引用的图片，趁启动时清掉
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

/**
 * 开启自动保存草稿。返回停下来的函数：编辑器不用了（开发时 React 的严格模式会先建一个再扔掉）一定要停，
 * 不然两个编辑器的文档轮流写进同一份草稿，读回来是混在一起的、或者被另一个盖掉
 */
export function enableDraftAutosave(store: DocStore, assets: AssetStore): () => void {
  const persisted = new Set<string>();
  /** 上次存过以后可能变了的节点（存储的修改通知里来的），存 OPFS 时只看这些 */
  const dirty = new Set<string>();
  let timer = 0;
  let failed = false;
  let delay = SAVE_DELAY;

  // 草稿是从 OPFS 读出来的：里面已经有的资源不用再写
  const loaded = journal && !migrateFromIndexedDB ? journal.assetIds() : Promise.resolve([]);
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
        if (journal) await journal.writeAsset(asset);
        else await write(ASSETS, asset.meta.id, asset);
        persisted.add(asset.meta.id);
      }
      // 量一下写入花了多久，据此调整间隔（IndexedDB 要在主线程上完整拷贝一遍文档，文档越大越慢）
      const started = performance.now();
      if (journal) {
        const ids = [...dirty];
        dirty.clear();
        try {
          await journal.save(store, ids);
        } catch (error) {
          // 没存进去：下次再试这些
          for (const id of ids) dirty.add(id);
          throw error;
        }
        if (migrateFromIndexedDB) {
          // 已经写进 OPFS 了，IndexedDB 里以前的草稿不再需要
          migrateFromIndexedDB = false;
          await clearIndexedDB().catch(() => {});
        }
      } else await write(KV, DOCUMENT_KEY, store.toJSON());
      delay = Math.min(MAX_SAVE_DELAY, Math.max(SAVE_DELAY, (performance.now() - started) * SAVE_BACKOFF));
      localStorage.removeItem(LEGACY_KEY);
      failed = false;
      // 真的有草稿要保留了：申请浏览器别在空间紧张时清掉它（这次打开以后只申请一次，见 persist.ts）
      void requestPersistAfterDraftSave();
    } catch (error) {
      // 隐私模式或空间不足时存不进去。只提示一次，不打断编辑
      if (!failed) console.warn('[shiba] 自动保存草稿失败', error);
      failed = true;
    }
  };
  // 一次接一次地存：上一次还没写完时下一次排在后面，日志不会交错
  const flush = (): Promise<void> => (ready = ready.then(save));

  const schedule = (): void => {
    clearTimeout(timer);
    timer = window.setTimeout(() => void flush(), delay);
  };
  const flushThis = async (): Promise<void> => {
    clearTimeout(timer);
    await flush();
  };
  flushNow = flushThis;
  const offStore = store.subscribe((event) => {
    for (const patch of event.patches) dirty.add(patch.id);
    schedule();
  });
  const offAssets = assets.subscribe(() => {
    // 资源库被整体替换（打开了另一个文件）时，之前"已存过"的记录不再可靠
    for (const id of [...persisted]) if (!assets.has(id)) persisted.delete(id);
    schedule();
  });
  const stop = (): void => {
    clearTimeout(timer);
    offStore();
    offAssets();
    if (flushNow === flushThis) flushNow = null;
    if (stopAutosave === stop) stopAutosave = null;
  };
  stopAutosave = stop;
  return stop;
}
