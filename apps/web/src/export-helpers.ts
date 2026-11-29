/**
 * 导出用的几个小工具（不碰浏览器的全局对象，可以在 Node 里测）：存进文件夹、读 PNG 的大小、写文件大小
 */

/** 可以写的文件句柄里用到的部分 */
interface WritableFile {
  createWritable(): Promise<{ write(data: Uint8Array<ArrayBuffer>): Promise<void>; close(): Promise<void> }>;
}

/** 文件夹句柄里用到的部分（showDirectoryPicker 给的） */
export interface FolderHandle<F extends WritableFile = WritableFile> {
  name: string;
  getFileHandle(name: string, options: { create: boolean }): Promise<F>;
}

/** 把几个文件写进一个文件夹：同名的文件覆盖（和设计软件一样）。返回写了几个 */
export async function writeFilesToFolder(
  folder: FolderHandle,
  files: readonly { name: string; bytes: Uint8Array }[],
): Promise<number> {
  for (const file of files) {
    const handle = await folder.getFileHandle(file.name, { create: true });
    const writable = await handle.createWritable();
    await writable.write(file.bytes.slice() as Uint8Array<ArrayBuffer>);
    await writable.close();
  }
  return files.length;
}

/** PNG 文件头里的宽高；不是 PNG 时 null */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 24 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

/** 文件大小写成 B、KB、MB */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
