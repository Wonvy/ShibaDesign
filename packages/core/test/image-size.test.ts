import { describe, expect, it } from 'vitest';
import { encodedImageSize } from '@shiba/core';

function bytes(...parts: (number | number[])[]): Uint8Array {
  return Uint8Array.from(parts.flat());
}
const u32 = (v: number) => [(v >>> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
const u16 = (v: number) => [(v >> 8) & 255, v & 255];
const le16 = (v: number) => [v & 255, (v >> 8) & 255];

describe('只读文件头的图片尺寸', () => {
  it('PNG：IHDR 里的宽高', () => {
    const png = bytes(
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      u32(13),
      [0x49, 0x48, 0x44, 0x52],
      u32(6000),
      u32(4000),
    );
    expect(encodedImageSize(png)).toEqual({ width: 6000, height: 4000 });
  });

  it('JPEG：帧头里的宽高；EXIF 方向是 6（转了 90 度）时宽高对调', () => {
    const sof = [0xff, 0xc0, ...u16(17), 8, ...u16(3000), ...u16(5000), 3];
    expect(encodedImageSize(bytes([0xff, 0xd8], sof))).toEqual({ width: 5000, height: 3000 });
    // APP1：Exif\0\0 + 大端的 TIFF 头，一个目录项：方向 = 6
    const tiff = [0x4d, 0x4d, 0x00, 0x2a, ...u32(8), ...u16(1), ...u16(0x0112), ...u16(3), ...u32(1), ...u16(6), 0, 0];
    const exif = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff];
    const app1 = [0xff, 0xe1, ...u16(exif.length + 2), ...exif];
    expect(encodedImageSize(bytes([0xff, 0xd8], app1, sof))).toEqual({ width: 3000, height: 5000 });
  });

  it('GIF 和 WebP（无损）', () => {
    expect(encodedImageSize(bytes([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], le16(640), le16(480)))).toEqual({
      width: 640,
      height: 480,
    });
    // RIFF....WEBPVP8L：签名一个字节 0x2f，然后 14 位宽 − 1、14 位高 − 1
    const bits = (1000 - 1) | ((800 - 1) << 14);
    const webp = bytes(
      [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c, 0, 0, 0, 0, 0x2f],
      [bits & 255, (bits >> 8) & 255, (bits >> 16) & 255, (bits >>> 24) & 255],
      [0, 0, 0, 0, 0],
    );
    expect(encodedImageSize(webp)).toEqual({ width: 1000, height: 800 });
  });

  it('认不出、截断、乱写的返回 null', () => {
    expect(encodedImageSize(bytes([1, 2, 3, 4]))).toBeNull();
    expect(encodedImageSize(bytes([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8]))).toBeNull();
    expect(encodedImageSize(bytes([0xff, 0xd8, 0x00, 0x00, 0x00, 0x00]))).toBeNull();
  });
});
