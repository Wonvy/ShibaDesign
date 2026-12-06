import { describe, expect, it } from 'vitest';
import {
  fileBaseName,
  imageMimeForPath,
  parseFileUrlPath,
  parseWindowsFileNameW,
  readClipboardImageWithRetry,
} from '../src/clipboard-image';

describe('桌面端剪贴板图片解析与重试', () => {
  it('解析 Windows FileNameW 与 file:// URL，并按后缀识别图片 MIME', () => {
    const winBuf = Buffer.from('C:\\Users\\Wonvy\\Pictures\\demo.PNG\0extra\0', 'ucs2');
    expect(parseWindowsFileNameW(winBuf)).toBe('C:\\Users\\Wonvy\\Pictures\\demo.PNG');
    expect(imageMimeForPath('C:\\Users\\Wonvy\\Pictures\\demo.PNG')).toBe('image/png');
    expect(imageMimeForPath('/tmp/photo.jpg')).toBe('image/jpeg');
    expect(imageMimeForPath('/tmp/readme.txt')).toBeNull();
    expect(fileBaseName('D:\\Images\\banner.jpg')).toBe('banner.jpg');
    expect(fileBaseName('/Users/wonvy/Pictures/hero.png')).toBe('hero.png');

    const urlBuf = Buffer.from('file:///C:/Users/Wonvy/Desktop/%E6%B5%8B%E8%AF%95.webp\r\n', 'utf8');
    expect(parseFileUrlPath(urlBuf)).toBe('C:/Users/Wonvy/Desktop/测试.webp');
  });

  it('首次读取剪贴板为空（Windows 延迟渲染）时自动重试并在就绪后成功返回', async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const result = await readClipboardImageWithRetry({
      availableFormats: () => ['image/png'],
      readNativePng: () => {
        calls += 1;
        return calls >= 2 ? fakePng : null;
      },
      readClipboardFilePath: () => null,
      readFileBytes: async () => null,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(result).not.toBeNull();
    expect(result?.source).toBe('nativeImage');
    expect(result?.attempts).toBe(2);
    expect(result?.bytes).toEqual(fakePng);
    expect(sleeps).toEqual([50]);
  });

  it('原生位图为空但剪贴板指向本地图片文件时，直接读取原图字节兜底', async () => {
    const fakeJpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
    const result = await readClipboardImageWithRetry({
      availableFormats: () => ['FileNameW'],
      readNativePng: () => null,
      readClipboardFilePath: () => 'D:\\Images\\banner.jpg',
      readFileBytes: async (p) => (p === 'D:\\Images\\banner.jpg' ? fakeJpg : null),
      sleep: async () => {},
    });
    expect(result).toEqual({
      bytes: fakeJpg,
      mime: 'image/jpeg',
      name: 'banner.jpg',
      source: 'filePath',
      attempts: 1,
    });
  });

  it('重试耗尽仍无图片时返回 null', async () => {
    const logs: string[] = [];
    const result = await readClipboardImageWithRetry({
      availableFormats: () => [],
      readNativePng: () => null,
      readClipboardFilePath: () => null,
      readFileBytes: async () => null,
      delays: [0, 10, 20],
      sleep: async () => {},
      log: (_level, msg) => logs.push(msg),
    });
    expect(result).toBeNull();
    expect(logs).toHaveLength(3);
  });
});
