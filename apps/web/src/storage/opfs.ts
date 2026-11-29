import type { DraftFiles } from './draft-journal';

/**
 * 用 OPFS（Origin Private File System，浏览器给每个网站的私有文件夹，用户看不到）存草稿的文件。
 * 要浏览器有 navigator.storage.getDirectory 和文件句柄的 createWritable（Chrome、Edge、Firefox 111 起、Safari 26 起）；
 * 没有时返回 null，草稿照旧存 IndexedDB。
 *
 * createWritable 先写到一个临时文件，close 时才替换原来的文件，所以写到一半断了也不会留下半个文件
 */
export async function opfsDraftFiles(folder = 'draft'): Promise<DraftFiles | null> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.getDirectory !== 'function') return null;
  if (typeof FileSystemFileHandle === 'undefined' || !('createWritable' in FileSystemFileHandle.prototype)) return null;
  try {
    const root = await navigator.storage.getDirectory();
    return new OpfsFiles(await root.getDirectoryHandle(folder, { create: true }));
  } catch {
    // 隐私模式等不让用
    return null;
  }
}

const isNotFound = (error: unknown): boolean =>
  error instanceof DOMException && (error.name === 'NotFoundError' || error.name === 'TypeMismatchError');

class OpfsFiles implements DraftFiles {
  constructor(private readonly root: FileSystemDirectoryHandle) {}

  /** 路径里的文件夹一层层找下去（create 时没有就建），返回最后一层文件夹和文件名 */
  private async locate(path: string, create: boolean): Promise<{ dir: FileSystemDirectoryHandle; name: string }> {
    const parts = path.split('/');
    const name = parts.pop()!;
    let dir = this.root;
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create });
    return { dir, name };
  }

  private async file(path: string): Promise<File | null> {
    try {
      const { dir, name } = await this.locate(path, false);
      return await (await dir.getFileHandle(name)).getFile();
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  async readText(path: string): Promise<string | null> {
    return (await (await this.file(path))?.text()) ?? null;
  }

  async readBytes(path: string): Promise<Uint8Array | null> {
    const file = await this.file(path);
    return file ? new Uint8Array(await file.arrayBuffer()) : null;
  }

  async write(path: string, data: string | Uint8Array, append = false): Promise<void> {
    const { dir, name } = await this.locate(path, true);
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable({ keepExistingData: append });
    try {
      if (append) await writable.seek((await handle.getFile()).size);
      await writable.write(typeof data === 'string' ? data : (data.slice() as Uint8Array<ArrayBuffer>));
      await writable.close();
    } catch (error) {
      // 没写完：放弃这次的临时文件，原来的文件不动
      await writable.abort().catch(() => {});
      throw error;
    }
  }

  async remove(path: string): Promise<void> {
    try {
      const { dir, name } = await this.locate(path, false);
      await dir.removeEntry(name);
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  async list(path: string): Promise<string[]> {
    try {
      let dir = this.root;
      for (const part of path.split('/')) dir = await dir.getDirectoryHandle(part);
      const names: string[] = [];
      // TypeScript 的 DOM 类型里文件夹句柄还没有异步迭代
      for await (const name of (dir as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(name);
      return names;
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }
}
