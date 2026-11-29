import { describe, expect, it } from 'vitest';
import { formatBytes, pngSize, writeFilesToFolder, type FolderHandle } from '../src/export-helpers';

describe('导出的小工具', () => {
  it('存进文件夹：每个文件建一个（同名的覆盖），写完关上', async () => {
    const written = new Map<string, Uint8Array>();
    const folder: FolderHandle = {
      name: '导出',
      async getFileHandle(name) {
        return {
          async createWritable() {
            let data: Uint8Array = new Uint8Array();
            return {
              async write(bytes: Uint8Array) {
                data = bytes;
              },
              async close() {
                written.set(name, data);
              },
            };
          },
        };
      },
    };
    const count = await writeFilesToFolder(folder, [
      { name: '封面@2x.png', bytes: new Uint8Array([1, 2]) },
      { name: '封面.pdf', bytes: new Uint8Array([3]) },
    ]);
    expect(count).toBe(2);
    expect([...written.keys()]).toEqual(['封面@2x.png', '封面.pdf']);
    expect([...written.get('封面.pdf')!]).toEqual([3]);
  });

  it('PNG 文件头里的宽高；不是 PNG 时没有', () => {
    const png = new Uint8Array(24);
    png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    new DataView(png.buffer).setUint32(16, 800);
    new DataView(png.buffer).setUint32(20, 450);
    expect(pngSize(png)).toEqual({ width: 800, height: 450 });
    expect(pngSize(new Uint8Array([0xff, 0xd8, 0xff]))).toBeNull();
  });

  it('文件大小：B、KB（小于 10 KB 带一位小数）、MB', () => {
    expect(formatBytes(900)).toBe('900 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(24 * 1024)).toBe('24 KB');
    expect(formatBytes(3.25 * 1024 * 1024)).toBe('3.3 MB');
  });
});
