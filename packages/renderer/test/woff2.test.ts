import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { beforeAll, describe, expect, it } from 'vitest';
import { woff2ToSfnt } from '@shiba/io';
import { WOFF2_SAMPLES } from '../../io/test/woff2-samples';
import type { Typeface } from 'canvaskit-wasm';
import { loadCanvasKit, type CanvasKit } from '../src';

/**
 * WOFF2 解码的对照：排版引擎自己能读 WOFF2（里面是 Google 的 WOFF2 解码），拿它读原文件和读我们解出来的字体比：
 * 每个字形的宽度、外框一样，逐个画出来像素一样
 */

const require = createRequire(import.meta.url);
let ck: CanvasKit;

beforeAll(async () => {
  ck = await loadCanvasKit(require.resolve('canvaskit-wasm/bin/canvaskit.wasm'));
});

function draw(typeface: Typeface, glyphs: Uint16Array): Uint8Array {
  const columns = 32;
  const cell = 40;
  const rows = Math.ceil(glyphs.length / columns);
  const surface = ck.MakeSurface(columns * cell, rows * cell)!;
  const canvas = surface.getCanvas();
  canvas.clear(ck.WHITE);
  const font = new ck.Font(typeface, 28);
  const paint = new ck.Paint();
  paint.setColor(ck.BLACK);
  const positions = new Float32Array(glyphs.length * 2);
  glyphs.forEach((_, i) => {
    positions[i * 2] = (i % columns) * cell + 6;
    positions[i * 2 + 1] = Math.floor(i / columns) * cell + 30;
  });
  canvas.drawGlyphs(glyphs, positions, 0, 0, font, paint);
  const image = surface.makeImageSnapshot();
  const pixels = image.readPixels(0, 0, {
    width: columns * cell,
    height: rows * cell,
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  }) as Uint8Array;
  image.delete();
  surface.delete();
  font.delete();
  paint.delete();
  return pixels;
}

describe('WOFF2 解出来的字体和排版引擎直接读 WOFF2 一样', () => {
  it.each(WOFF2_SAMPLES)('%s', (name) => {
    const woff2 = new Uint8Array(readFileSync(require.resolve(`@fontsource/${name}`)));
    const theirs = ck.Typeface.MakeTypefaceFromData(woff2.slice().buffer)!;
    const ours = ck.Typeface.MakeTypefaceFromData(woff2ToSfnt(woff2).slice().buffer)!;
    expect(theirs).toBeTruthy();
    expect(ours).toBeTruthy();
    const a = new ck.Font(theirs, 64);
    const b = new ck.Font(ours, 64);
    // 字形个数用 maxp 里的
    const view = new DataView(woff2ToSfnt(woff2).buffer);
    const numGlyphs = readNumGlyphs(view);
    const glyphs = Uint16Array.from({ length: numGlyphs }, (_, i) => i);
    expect(Array.from(b.getGlyphWidths(glyphs))).toEqual(Array.from(a.getGlyphWidths(glyphs)));
    expect(Array.from(b.getGlyphBounds(glyphs))).toEqual(Array.from(a.getGlyphBounds(glyphs)));
    const pa = draw(theirs, glyphs);
    const pb = draw(ours, glyphs);
    let diff = 0;
    for (let i = 0; i < pa.length; i++) if (pa[i] !== pb[i]) diff++;
    expect(diff).toBe(0);
    a.delete();
    b.delete();
    theirs.delete();
    ours.delete();
  });
});

function readNumGlyphs(view: DataView): number {
  const count = view.getUint16(4);
  for (let i = 0; i < count; i++) {
    const at = 12 + i * 16;
    if (view.getUint32(at) === 0x6d617870) return view.getUint16(view.getUint32(at + 8) + 4);
  }
  throw new Error('no maxp');
}
