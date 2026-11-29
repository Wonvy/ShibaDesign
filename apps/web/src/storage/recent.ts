/**
 * 最近打开的文件（文件菜单的"打开最近"）：存的是文件选择框给的文件句柄，下次可以直接打开、保存时写回原文件。
 * 只有支持"文件系统访问"接口的浏览器（Chrome、Edge）能做：句柄能存进 IndexedDB，别的浏览器拿不到句柄，菜单里不显示。
 *
 * 句柄单独存在一个库里（不动草稿那个库的版本）。最多记 RECENT_LIMIT 个，同一个文件只记一次（isSameEntry），
 * 最近的在前面。存不了、读不出来时当作没有，不影响别的功能。
 */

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
}

export const RECENT_LIMIT = 8;

const DB_NAME = 'shibadesign-recent';
const STORE = 'recent';
const KEY = 'files';

let cache: RecentFile[] = [];
const listeners = new Set<() => void>();

function publish(next: RecentFile[]): void {
  cache = next;
  for (const listener of [...listeners]) listener();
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

async function readAll(): Promise<RecentFile[]> {
  const db = await open();
  try {
    return await new Promise<RecentFile[]>((resolve, reject) => {
      const request = db.transaction(STORE).objectStore(STORE).get(KEY);
      request.onsuccess = () => resolve(Array.isArray(request.result) ? (request.result as RecentFile[]) : []);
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
      tx.objectStore(STORE).put(files, KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('存不了最近文件'));
    });
  } finally {
    db.close();
  }
}

/** 启动时读一次 */
export async function loadRecentFiles(): Promise<void> {
  try {
    publish((await readAll()).filter((f) => f && typeof f.name === 'string' && f.handle).slice(0, RECENT_LIMIT));
  } catch {
    publish([]);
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

/** 打开或保存了一个文件：记到最前面（同一个文件原来的那条去掉），超出上限的去掉最旧的 */
export async function rememberRecentFile(handle: RecentHandle): Promise<void> {
  const kept: RecentFile[] = [];
  for (const file of cache) if (!(await same(file.handle, handle))) kept.push(file);
  const next = [{ name: handle.name, handle, at: Date.now() }, ...kept].slice(0, RECENT_LIMIT);
  publish(next);
  try {
    await writeAll(next);
  } catch {
    // 存不了（隐私模式）：这次会话里还记着
  }
}

/** 去掉一条（文件已经不在了）；handle 省略时全部清掉 */
export async function forgetRecentFile(handle?: RecentHandle): Promise<void> {
  const next: RecentFile[] = [];
  if (handle) for (const file of cache) if (!(await same(file.handle, handle))) next.push(file);
  publish(next);
  try {
    await writeAll(next);
  } catch {
    // 同上
  }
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
