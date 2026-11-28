import { beforeAll, describe, expect, it } from 'vitest';
import { histogramScale, imageHistogram, type ImageFill } from '@shiba/core';
import type { CanvasKit } from '@shiba/renderer';
import { canvasKit, scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

/** 左半黑、右半白的 64 × 32 的 PNG */
function halfBlackPng(): Uint8Array {
  const surface = ck.MakeSurface(64, 32)!;
  const canvas = surface.getCanvas();
  canvas.clear(ck.WHITE);
  const paint = new ck.Paint();
  paint.setColor(ck.BLACK);
  canvas.drawRect(ck.LTRBRect(0, 0, 32, 32), paint);
  paint.delete();
  const image = surface.makeImageSnapshot();
  const bytes = image.encodeToBytes()!;
  image.delete();
  surface.delete();
  return bytes;
}

describe('直方图', () => {
  it('按通道统计，亮度用 Rec. 709 的权重；几乎透明的像素不算', () => {
    const pixels = Uint8ClampedArray.from([255, 0, 0, 255, 0, 0, 255, 255, 10, 10, 10, 0]);
    const h = imageHistogram(pixels);
    expect(h.red[255]).toBe(1);
    expect(h.red[0]).toBe(1);
    expect(h.blue[255]).toBe(1);
    expect(h.rgb[54]).toBe(1);
    expect(h.rgb[18]).toBe(1);
    expect(h.rgb[10]).toBe(0);
  });

  it('画多高按去掉纯黑纯白两格之后最高的算；只有两头有数时按两头算', () => {
    const bins = new Uint32Array(256);
    bins[0] = 1000;
    bins[100] = 40;
    bins[200] = 20;
    expect(histogramScale(bins)).toBe(40);
    expect(histogramScale(Uint32Array.from({ length: 256 }, (_, i) => (i === 255 ? 7 : 0)))).toBe(7);
  });

  it('图片填充的直方图是进曲线之前的：调了亮度跟着变（减亮度时白的变灰），调曲线不变；结果有缓存', async () => {
    const s = scene(ck);
    const meta = (await s.editor.importImage(halfBlackPng(), { mime: 'image/png' }))!;
    const fill: ImageFill = { type: 'image', assetId: meta.id, fit: 'cover' };
    const plain = s.editor.imageHistogram(fill)!;
    // 一半黑一半白
    expect(plain.rgb[0]! + plain.rgb[255]!).toBe(64 * 32);
    expect(plain.rgb[0]).toBe(32 * 32);
    const curved = s.editor.imageHistogram({
      ...fill,
      curves: {
        rgb: [
          { x: 0, y: 0.5 },
          { x: 1, y: 1 },
        ],
      },
    });
    expect(curved).toBe(plain);
    const adjust = { brightness: -50, contrast: 0, saturation: 0, temperature: 0, tint: 0, hue: 0, blur: 0 };
    const darker = s.editor.imageHistogram({ ...fill, adjust })!;
    // 亮度是乘法：黑的还是黑，白的变成一半的灰
    expect(darker.rgb[255]).toBe(0);
    expect(darker.rgb[0]).toBe(32 * 32);
  });
});
