import { describe, expect, it, vi } from 'vitest';
import type { CanvasKit } from 'canvaskit-wasm';
import { TextShaper, type ShapedRun } from '../src/text/shaped';

/**
 * 排版用的字体文件和嵌入用的字体文件字形编号不一样时，连字、变体这类按字符查不到的字形：
 * 两个文件各排一次这几个字，排版字体排出来正是它，就换成嵌入字体排出来的那个。
 * 这里不用真的字体（找不到两个文件里连字编号不一样的现成字体），把"按字符查"和"排一次"换成假的，只看换的规矩
 */
describe('换成嵌入字体里的字形编号', () => {
  const run = (glyphs: number[], text: string[]): ShapedRun =>
    ({ face: { key: 'f', bytes: new Uint8Array() }, glyphs, text }) as unknown as ShapedRun;

  function shaper(shaped: Record<string, number[]>) {
    const s = new TextShaper({} as CanvasKit, {} as never, {} as never, {} as never);
    const lookup = (table: Record<string, number>) => ({
      getGlyphIDs: (text: string) => [table[text] ?? 0],
    });
    // 排版字体：f 是 10、i 是 11；嵌入字体：f 是 20、i 是 21
    vi.spyOn(s, 'embeddedTypeface').mockReturnValue(lookup({ f: 20, i: 21 }) as never);
    vi.spyOn(s as unknown as { typeface(): unknown }, 'typeface').mockReturnValue(lookup({ f: 10, i: 11 }));
    vi.spyOn(s as unknown as { shapedGlyphs(): unknown }, 'shapedGlyphs').mockImplementation(
      ((key: string, _bytes: unknown, text: string) =>
        shaped[`${key.endsWith('|embedded') ? 'embedded' : 'shaping'}:${text}`] ?? []) as never,
    );
    return s;
  }

  it('单个字按字符映射表换；连字（fi 是一个字形）按两个文件排出来的换', () => {
    const s = shaper({ 'shaping:fi': [50], 'embedded:fi': [70] });
    const r = run([10, 50, 11], ['f', 'fi', 'i']);
    s.remapToEmbedded(r, new Uint8Array());
    expect(r.glyphs).toEqual([20, 70, 21]);
  });

  it('排版字体排出来的不是它（要看前后文的变体）、嵌入字体排出来不止一个字形时保持原样', () => {
    const s = shaper({ 'shaping:fi': [51], 'shaping:ffl': [60], 'embedded:ffl': [61, 62] });
    const r = run([50, 60], ['fi', 'ffl']);
    s.remapToEmbedded(r, new Uint8Array());
    expect(r.glyphs).toEqual([50, 60]);
  });
});
