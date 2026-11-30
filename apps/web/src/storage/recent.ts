/**
 * 最近打开的文件（文件菜单的"打开最近"）：存的是文件选择框给的文件句柄，下次可以直接打开、保存时写回原文件。
 * 只有支持"文件系统访问"接口的浏览器（Chrome、Edge）能做：句柄能存进 IndexedDB，别的浏览器拿不到句柄，菜单里不显示。
 *
 * 句柄单独存在一个库里（不动草稿那个库的版本）。最多记 RECENT_LIMIT 个，同一个文件只记一次（isSameEntry），
 * 最近的在前面。存不了、读不出来时当作没有，不影响别的功能。
 *
 * 每一条还带着封面的缩略图（PNG），菜单和新建对话框里显示。缩略图在打开、保存的那一下顺手记下来，
 * 不在显示的时候去读文件：浏览器重启以后读文件要重新问权限，只能在用户点了的那一下里问。
 */

import { fromStoredHandle, toStoredHandle } from '../desktop/handle';

export interface RecentHandle {
  readonly name: string;
  getFile(): Promise<File>;
  isSameEntry?(other: RecentHandle): Promise<boolean>;
  queryPermission?(options: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
  requestPermission?(options: { mode: 'read' | 'readwrite' }): Promise<PermissionState>;
}

export interface RecentFile {
  name: string;
  handle: RecentHandle;
  /** 打开或保存的时间，毫秒 */
  at: number;
  /** 封面的缩略图（PNG）。以前的版本记的、画不出来的（没有画板）没有 */
  thumbnail?: Blob;
}

export const RECENT_LIMIT = 8;

const DB_NAME = 'shibadesign-recent';
const STORE = 'recent';
const KEY = 'files';

let cache: RecentFile[] = [];
const listeners = new Set<() => void>();
/** 缩略图的临时地址：同一张图只建一次，列表里不再有它时释放 */
const urls = new Map<Blob, string>();

function publish(next: RecentFile[]): void {
  cache = next;
  const kept = new Set(next.map((file) => file.thumbnail));
  for (const [blob, url] of urls) {
    if (kept.has(blob)) continue;
    URL.revokeObjectURL(url);
    urls.delete(blob);
  }
  for (const listener of [...listeners]) listener();
}

/** 一条最近文件的缩略图地址（img 的 src）；没有缩略图时是 null */
export function recentThumbnailUrl(file: RecentFile): string | null {
  const blob = file.thumbnail;
  if (!blob) return null;
  let url = urls.get(blob);
  if (!url) {
    url = URL.createObjectURL(blob);
    urls.set(blob, url);
  }
  return url;
}

/** 现在记着的最近文件（启动时从 IndexedDB 读进来，见 loadRecentFiles） */
export function recentFiles(): readonly RecentFile[] {
  return cache;
}

export function onRecentFilesChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 打不开'));
  });
}

/** 读出来的一条：桌面版的记录变回句柄（存坏了的变成没有句柄，loadRecentFiles 会把这一条去掉） */
function revive(item: unknown): RecentFile {
  if (!item || typeof item !== 'object') return item as RecentFile;
  const file = item as RecentFile;
  return { ...file, handle: fromStoredHandle(file.handle) as RecentHandle };
}

async function readAll(): Promise<RecentFile[]> {
  const db = await open();
  try {
    return await new Promise<RecentFile[]>((resolve, reject) => {
      const request = db.transaction(STORE).objectStore(STORE).get(KEY);
      request.onsuccess = () => resolve(Array.isArray(request.result) ? (request.result as unknown[]).map(revive) : []);
      request.onerror = () => reject(request.error ?? new Error('读不出最近文件'));
    });
  } finally {
    db.close();
  }
}

async function writeAll(files: readonly RecentFile[]): Promise<void> {
  const db = await open();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      // 桌面版里系统交来的文件的句柄带着函数，存不进去：换成一条记录（见 desktop/handle.ts）
      const stored = files.map((file) => ({ ...file, handle: toStoredHandle(file.handle) }));
      tx.objectStore(STORE).put(stored, KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('存不了最近文件'));
    });
  } finally {
    db.close();
  }
}

/** 启动时读一次。缩略图不是 Blob 的（存坏了）去掉缩略图，这一条照样留着 */
export async function loadRecentFiles(): Promise<void> {
  try {
    const files = (await readAll()).filter((f) => f && typeof f.name === 'string' && f.handle);
    publish(
      files.slice(0, RECENT_LIMIT).map((file) => {
        if (file.thumbnail === undefined || file.thumbnail instanceof Blob) return file;
        const rest = { ...file };
        delete rest.thumbnail;
        return rest;
      }),
    );
  } catch {
    publish([]);
  }
}

async function save(next: RecentFile[]): Promise<void> {
  publish(next);
  try {
    await writeAll(next);
  } catch {
    // 存不了（隐私模式）：这次会话里还记着
  }
}

async function same(a: RecentHandle, b: RecentHandle): Promise<boolean> {
  if (a === b) return true;
  try {
    return a.isSameEntry ? await a.isSameEntry(b) : false;
  } catch {
    return false;
  }
}

/**
 * 打开或保存了一个文件：记到最前面（同一个文件原来的那条去掉），超出上限的去掉最旧的。
 * thumbnail 是封面的缩略图：省略时沿用这个文件原来那条的（缩略图稍后才画好，见 setRecentThumbnail），
 * null 表示这个文件现在没有缩略图（存的时候没有画板）
 */
export async function rememberRecentFile(handle: RecentHandle, thumbnail?: Blob | null): Promise<void> {
  const kept: RecentFile[] = [];
  let previous: Blob | undefined;
  for (const file of cache) {
    if (await same(file.handle, handle)) previous ??= file.thumbnail;
    else kept.push(file);
  }
  const image = thumbnail === undefined ? previous : (thumbnail ?? undefined);
  const entry: RecentFile = { name: handle.name, handle, at: Date.now(), ...(image ? { thumbnail: image } : {}) };
  await save([entry, ...kept].slice(0, RECENT_LIMIT));
}

/** 只换一个文件的缩略图，不动顺序（打开 PDF 这类没有自带缩略图的文件后，画好封面再补上） */
export async function setRecentThumbnail(handle: RecentHandle, thumbnail: Blob): Promise<void> {
  const next: RecentFile[] = [];
  let found = false;
  for (const file of cache) {
    if (!found && (await same(file.handle, handle))) {
      found = true;
      next.push({ ...file, thumbnail });
    } else next.push(file);
  }
  if (found) await save(next);
}

/** 去掉一条（文件已经不在了）；handle 省略时全部清掉 */
export async function forgetRecentFile(handle?: RecentHandle): Promise<void> {
  const next: RecentFile[] = [];
  if (handle) for (const file of cache) if (!(await same(file.handle, handle))) next.push(file);
  await save(next);
}

/** 要读写这个文件的权限：已经有了直接用；没有时问一下（要在用户点菜单的那一下里调用） */
export async function ensurePermission(handle: RecentHandle): Promise<boolean> {
  const options = { mode: 'readwrite' as const };
  try {
    if (!handle.queryPermission || !handle.requestPermission) return true;
    if ((await handle.queryPermission(options)) === 'granted') return true;
    return (await handle.requestPermission(options)) === 'granted';
  } catch {
    return false;
  }
}
