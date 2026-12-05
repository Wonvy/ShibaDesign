import { describe, expect, it } from 'vitest';
import { EYEDROPPER_CURSOR, PENCIL_CURSOR, PEN_CURSOR, PRECISE_CURSOR, preciseCursor } from '../src/tools/cursors';

/** 拆开一条 CSS cursor：地址、热点、退路 */
function parse(cursor: string): { svg: string; hotspot: [number, number]; fallback: string } {
  const match = /^url\("([^"]+)"\) (\d+) (\d+), (\w+)$/.exec(cursor);
  if (!match) throw new Error(`光标写得不对：${cursor}`);
  return {
    svg: decodeURIComponent(match[1]!.replace('data:image/svg+xml,', '')),
    hotspot: [Number(match[2]), Number(match[3])],
    fallback: match[4]!,
  };
}

describe('自己画的鼠标指针', () => {
  it('三个光标都是一张 SVG 加热点加退路；画了白色衬底和深色两遍', () => {
    for (const cursor of [EYEDROPPER_CURSOR, PEN_CURSOR, PENCIL_CURSOR]) {
      const { svg, hotspot, fallback } = parse(cursor);
      expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
      expect(svg).toContain('viewBox="0 0 28 28"');
      // 白色粗描边衬一层，深色描一遍
      expect(svg).toContain('stroke="#ffffff" stroke-width="4.5"');
      expect(svg).toContain('stroke="#1b1e23" stroke-width="2"');
      expect(svg).toContain('<path d="');
      // 热点在图里面
      expect(hotspot[0]).toBeGreaterThanOrEqual(0);
      expect(hotspot[0]).toBeLessThanOrEqual(28);
      expect(hotspot[1]).toBeGreaterThanOrEqual(0);
      expect(hotspot[1]).toBeLessThanOrEqual(28);
      expect(fallback).toBe(PRECISE_CURSOR);
    }
  });

  it('热点在笔尖、吸管尖上', () => {
    // 吸管、铅笔的尖在左下角，钢笔的尖在左上角
    expect(parse(EYEDROPPER_CURSOR).hotspot).toEqual([4, 24]);
    expect(parse(PENCIL_CURSOR).hotspot).toEqual([4, 24]);
    expect(parse(PEN_CURSOR).hotspot).toEqual([4, 4]);
  });

  it('Caps Lock 打开时图形光标换成十字，系统自带的那些不动', () => {
    expect(preciseCursor(PEN_CURSOR, true)).toBe('crosshair');
    expect(preciseCursor(EYEDROPPER_CURSOR, true)).toBe('crosshair');
    expect(preciseCursor(PEN_CURSOR, false)).toBe(PEN_CURSOR);
    for (const system of ['default', 'text', 'grab', 'crosshair', 'zoom-in']) {
      expect(preciseCursor(system, true)).toBe(system);
      expect(preciseCursor(system, false)).toBe(system);
    }
  });
});
