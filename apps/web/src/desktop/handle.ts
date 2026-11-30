import { desktopBridge, desktopFileUrl, type DesktopBridge, type DesktopFile } from './bridge';

/**
 * 桌面版里文档的"句柄"：系统交给我们打开的文件（双击 .shiba、拖到图标上），和在系统的打开、存储对话框里选的文件。
 * 长得和浏览器的文件选择框给的文件句柄一样（name、getFile、createWritable、isSameEntry），
 * files.ts 和"打开最近"不用区分是哪一种——保存照样写回原文件。
 * 背后是主进程发的令牌：读走 app://shiba/.file/<令牌>，写走一条消息（见 bridge.ts）。
 *
 * 浏览器给的句柄能原样存进 IndexedDB；这种句柄带着函数存不进去，存的时候换成一条记录
 * （toStoredHandle），读出来再变回句柄（fromStoredHandle）。令牌主进程那边也存着，重启以后还认。
 */

const RECORD_KIND = 'shiba-desktop-file';

interface StoredDesktopHandle {
  kind: typeof RECORD_KIND;
  token: string;
  name: string;
}

export interface DesktopHandle {
  readonly name: string;
  readonly desktopToken: string;
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(data: Uint8Array<ArrayBuffer>): Promise<void>; close(): Promise<void> }>;
  isSameEntry(other: unknown): Promise<boolean>;
}

export function isDesktopHandle(value: unknown): value is DesktopHandle {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { desktopToken?: unknown }).desktopToken === 'string'
  );
}

/** bridge 和 load 只在单测里传：换成假的主进程和假的读取 */
export function desktopHandle(
  file: DesktopFile,
  bridge: () => DesktopBridge | null = desktopBridge,
  load: (url: string) => Promise<Response> = (url) => fetch(url, { cache: 'no-store' }),
): DesktopHandle {
  const { token, name } = file;
  return {
    name,
    desktopToken: token,
    async getFile() {
      const response = await load(desktopFileUrl(token));
      // 文件不在了、挪走了：和文件句柄一样报"找不到"，"打开最近"会把这一条去掉
      if (!response.ok) throw new DOMException(`${name}: ${response.status}`, 'NotFoundError');
      return new File([await response.blob()], name);
    },
    async createWritable() {
      const parts: Uint8Array<ArrayBuffer>[] = [];
      return {
        async write(data) {
          parts.push(data);
        },
        async close() {
          const host = bridge();
          if (!host) throw new DOMException('not in the desktop app', 'InvalidStateError');
          const size = parts.reduce((sum, part) => sum + part.length, 0);
          let bytes = parts[0] ?? new Uint8Array(0);
          if (parts.length > 1) {
            bytes = new Uint8Array(size);
            let offset = 0;
            for (const part of parts) {
              bytes.set(part, offset);
              offset += part.length;
            }
          }
          await host.writeFile(token, bytes);
        },
      };
    },
    async isSameEntry(other) {
      // 主进程给同一个路径发的总是同一个令牌
      return isDesktopHandle(other) && other.desktopToken === token;
    },
  };
}

/** 存进 IndexedDB 之前：桌面版的句柄换成记录，别的原样 */
export function toStoredHandle(handle: unknown): unknown {
  if (!isDesktopHandle(handle)) return handle;
  const record: StoredDesktopHandle = { kind: RECORD_KIND, token: handle.desktopToken, name: handle.name };
  return record;
}

/** 从 IndexedDB 读出来以后：记录变回句柄，别的原样。记录缺字段的（存坏了）是 null */
export function fromStoredHandle(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;
  const record = value as Partial<StoredDesktopHandle>;
  if (record.kind !== RECORD_KIND) return value;
  if (typeof record.token !== 'string' || typeof record.name !== 'string' || !record.token || !record.name) return null;
  return desktopHandle({ token: record.token, name: record.name });
}
