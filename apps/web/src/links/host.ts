import { desktopBridge, desktopLinkUrl } from '../desktop/bridge';

/**
 * 链接的图片的原图从哪读（像 Illustrator 的"链接"）。文档里只记着原图的编号（ImageLink.id），
 * 编号对应到哪个文件由这里管，不写进文档：
 *
 * - 桌面版：主进程发的令牌。用户在系统的对话框里选图片，主进程给每张发一个令牌、记下路径（linked-images.json），
 *   界面按令牌从 app://shiba/.link/<令牌> 读（apps/desktop 的 serve.ts）。界面拿不到路径。
 * - 浏览器（Chrome、Edge 这类有"文件系统访问"接口的）：文件选择框给的文件句柄，按随机编号存进 IndexedDB。
 *   浏览器重启以后读要重新问权限，只能在用户点了按钮的那一下问（requestAccess）。
 * - 别的浏览器（Safari、Firefox）拿不到能再读一次的文件，不能链接，只能嵌入（linkHost 是 null）。
 *
 * 换台电脑、换个浏览器打开文档，这里没有这个编号：原图"找不到"，文档里存着的那张照样显示，可以重新链接。
 */

/** 选好的一张原图：编号、文件名、内容 */
export interface PickedImage {
  id: string;
  name: string;
  bytes: Uint8Array;
}

/** 读原图的结果：读到了；找不到（编号不认识、文件删了、挪走了）；要用户允许（浏览器重启以后） */
export type LinkRead = { state: 'ok'; bytes: Uint8Array } | { state: 'missing' } | { state: 'denied' };

export interface LinkHost {
  readonly kind: 'desktop' | 'browser';
  /** 弹出选文件的对话框选要链接的图片；取消了是空数组。typesLabel 是文件类型的说明（浏览器的选择框里显示） */
  pick(multiple: boolean, typesLabel: string): Promise<PickedImage[]>;
  read(id: string): Promise<LinkRead>;
  /** 浏览器里问一下读这几个原图的权限（要在点击的处理函数里调）；桌面版不用问 */
  requestAccess(ids: readonly string[]): Promise<void>;
}

/** 能链接的图片：位图（SVG 放进来是拆成可以编辑的对象，不是一张图片） */
export const LINKABLE_TYPES: Record<string, string[]> = {
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/webp': ['.webp'],
  'image/gif': ['.gif'],
  'image/bmp': ['.bmp'],
  'image/avif': ['.avif'],
};

/** 一张原图最大多少字节（和放图片时一样按不可信输入处理，太大的不读） */
export const MAX_LINKED_BYTES = 200 * 1024 * 1024;

let cached: LinkHost | null = null;

/** 现在能用的读原图的方式；这个浏览器不能链接时是 null（不记住"不能"，每次再看一眼，很便宜） */
export function linkHost(): LinkHost | null {
  if (cached) return cached;
  if (desktopBridge()) cached = desktopHost();
  else if (openFilePicker()) cached = browserHost();
  return cached;
}

// ───────────── 桌面版 ─────────────

function desktopHost(): LinkHost {
  return {
    kind: 'desktop',
    async pick(multiple) {
      const bridge = desktopBridge();
      if (!bridge) return [];
      const files = await bridge.pickLinkedImages(multiple);
      const out: PickedImage[] = [];
      for (const file of files) {
        const read = await readDesktop(file.token);
        if (read.state === 'ok') out.push({ id: file.token, name: file.name, bytes: read.bytes });
      }
      return out;
    },
    read: readDesktop,
    async requestAccess() {},
  };
}

async function readDesktop(token: string): Promise<LinkRead> {
  try {
    const response = await fetch(desktopLinkUrl(token), { cache: 'no-store' });
    if (!response.ok) return { state: 'missing' };
    const size = Number(response.headers.get('Content-Length') ?? 0);
    if (size > MAX_LINKED_BYTES) return { state: 'missing' };
    return { state: 'ok', bytes: new Uint8Array(await response.arrayBuffer()) };
  } catch {
    return { state: 'missing' };
  }
}

// ───────────── 浏览器 ─────────────

interface LinkedFileHandle {
  readonly kind: 'file';
  readonly name: string;
  getFile(): Promise<File>;
  isSameEntry?(other: LinkedFileHandle): Promise<boolean>;
  queryPermission?(options: { mode: 'read' }): Promise<PermissionState>;
  requestPermission?(options: { mode: 'read' }): Promise<PermissionState>;
}

/** 浏览器的文件选择框（"文件系统访问"接口，只有 Chromium 内核的浏览器有） */
type OpenFilePicker = (options?: {
  multiple?: boolean;
  excludeAcceptAllOption?: boolean;
  types?: { description?: string; accept: Record<string, string[]> }[];
}) => Promise<LinkedFileHandle[]>;

function openFilePicker(): OpenFilePicker | null {
  if (typeof window === 'undefined') return null;
  const picker = (window as unknown as { showOpenFilePicker?: OpenFilePicker }).showOpenFilePicker;
  return typeof picker === 'function' ? picker.bind(window) : null;
}

const DB_NAME = 'shibadesign-links';
const STORE = 'handles';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 打不开'));
  });
}

async function storeHandle(id: string, handle: LinkedFileHandle): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(handle, id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('存不了文件句柄'));
    });
  } finally {
    db.close();
  }
}

/** 存过的句柄里有没有同一个文件：有就用它的编号（同一张原图放两次，链接面板里是一行，更新时一起换） */
async function findSameHandle(handle: LinkedFileHandle): Promise<string | null> {
  const db = await openDb();
  let entries: [string, LinkedFileHandle][];
  try {
    entries = await new Promise((resolve, reject) => {
      const out: [string, LinkedFileHandle][] = [];
      const request = db.transaction(STORE).objectStore(STORE).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve(out);
        out.push([String(cursor.key), cursor.value as LinkedFileHandle]);
        cursor.continue();
      };
      request.onerror = () => reject(request.error ?? new Error('读不出文件句柄'));
    });
  } finally {
    db.close();
  }
  for (const [id, stored] of entries) {
    try {
      if (stored.name === handle.name && (await stored.isSameEntry?.(handle))) return id;
    } catch {
      // 存坏了的句柄：跳过
    }
  }
  return null;
}

async function loadHandle(id: string): Promise<LinkedFileHandle | null> {
  const db = await openDb();
  try {
    return await new Promise<LinkedFileHandle | null>((resolve, reject) => {
      const request = db.transaction(STORE).objectStore(STORE).get(id);
      request.onsuccess = () => {
        const value = request.result as LinkedFileHandle | undefined;
        // 存坏了的（不是句柄）当没有
        resolve(value && typeof value.getFile === 'function' ? value : null);
      };
      request.onerror = () => reject(request.error ?? new Error('读不出文件句柄'));
    });
  } finally {
    db.close();
  }
}

async function readHandle(handle: LinkedFileHandle): Promise<LinkRead> {
  try {
    const permission = (await handle.queryPermission?.({ mode: 'read' })) ?? 'granted';
    if (permission !== 'granted') return { state: 'denied' };
    const file = await handle.getFile();
    if (file.size > MAX_LINKED_BYTES) return { state: 'missing' };
    return { state: 'ok', bytes: new Uint8Array(await file.arrayBuffer()) };
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotAllowedError') return { state: 'denied' };
    // 文件删了、挪走了（NotFoundError）、读不了
    return { state: 'missing' };
  }
}

function browserHost(): LinkHost {
  return {
    kind: 'browser',
    async pick(multiple, typesLabel) {
      let handles: LinkedFileHandle[];
      try {
        handles = await openFilePicker()!({
          multiple,
          excludeAcceptAllOption: true,
          types: [{ description: typesLabel, accept: LINKABLE_TYPES }],
        });
      } catch {
        // 取消了（AbortError）
        return [];
      }
      const out: PickedImage[] = [];
      for (const handle of handles.slice(0, multiple ? 50 : 1)) {
        const read = await readHandle(handle);
        if (read.state !== 'ok') continue;
        let id: string = crypto.randomUUID();
        try {
          const same = await findSameHandle(handle);
          if (same) id = same;
          else await storeHandle(id, handle);
        } catch {
          // 存不了句柄（隐私模式）：这次照样放上去，只是以后认不出原图
        }
        out.push({ id, name: handle.name, bytes: read.bytes });
      }
      return out;
    },
    async read(id) {
      let handle: LinkedFileHandle | null = null;
      try {
        handle = await loadHandle(id);
      } catch {
        handle = null;
      }
      return handle ? readHandle(handle) : { state: 'missing' };
    },
    async requestAccess(ids) {
      for (const id of ids) {
        try {
          const handle = await loadHandle(id);
          await handle?.requestPermission?.({ mode: 'read' });
        } catch {
          // 用户拒绝了、句柄没了：读的时候照样是"要允许"或者"找不到"
        }
      }
    },
  };
}
