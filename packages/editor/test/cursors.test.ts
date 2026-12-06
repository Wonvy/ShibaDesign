import { describe, expect, it, vi } from 'vitest';
import {
  ANCHOR_POINT_CURSOR,
  EYEDROPPER_CURSOR,
  PATH_RESHAPE_CURSOR,
  PENCIL_CURSOR,
  PEN_ADD_CURSOR,
  PEN_CLOSE_CURSOR,
  PEN_CONTINUE_CURSOR,
  PEN_CONVERT_CURSOR,
  PEN_CURSOR,
  PEN_REMOVE_CURSOR,
  PEN_START_CURSOR,
  PRECISE_CURSOR,
  preciseCursor,
} from '../src/tools/cursors';
import { canvasKit, pointer, scene } from './helpers';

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

const PEN_CURSORS = [
  PEN_START_CURSOR,
  PEN_CURSOR,
  PEN_ADD_CURSOR,
  PEN_REMOVE_CURSOR,
  PEN_CLOSE_CURSOR,
  PEN_CONVERT_CURSOR,
  PEN_CONTINUE_CURSOR,
];

const ALL_GRAPHIC_CURSORS = [
  EYEDROPPER_CURSOR,
  ...PEN_CURSORS,
  ANCHOR_POINT_CURSOR,
  PATH_RESHAPE_CURSOR,
  PENCIL_CURSOR,
  PRECISE_CURSOR,
];

describe('自己画的鼠标指针', () => {
  it('所有图形光标都是一张 28×28 SVG 加热点加 crosshair 退路；带白色外衬和深色主线', () => {
    for (const cursor of ALL_GRAPHIC_CURSORS) {
      const { svg, hotspot, fallback } = parse(cursor);
      expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
      expect(svg).toContain('viewBox="0 0 28 28"');
      // 白色衬底 + 深色线条（钢笔与准星用 #111111，吸管/铅笔用 #1b1e23）
      expect(svg).toContain('stroke="#ffffff"');
      expect(svg).toMatch(/stroke="#(111111|1b1e23)"/);
      expect(svg).toContain('<path d="');
      // 热点在图里面
      expect(hotspot[0]).toBeGreaterThanOrEqual(0);
      expect(hotspot[0]).toBeLessThanOrEqual(28);
      expect(hotspot[1]).toBeGreaterThanOrEqual(0);
      expect(hotspot[1]).toBeLessThanOrEqual(28);
      expect(fallback).toBe('crosshair');
    }
  });

  it('热点在笔尖、吸管尖、折角尖和精确准星正中央', () => {
    expect(parse(EYEDROPPER_CURSOR).hotspot).toEqual([4, 24]);
    expect(parse(PENCIL_CURSOR).hotspot).toEqual([4, 24]);
    for (const pen of PEN_CURSORS) expect(parse(pen).hotspot).toEqual([3, 3]);
    expect(parse(ANCHOR_POINT_CURSOR).hotspot).toEqual([4, 4]);
    expect(parse(PATH_RESHAPE_CURSOR).hotspot).toEqual([4, 4]);
    expect(parse(PRECISE_CURSOR).hotspot).toEqual([14, 14]);
  });

  it('Caps Lock 打开时图形光标换成 Illustrator 精确中空十字准星（钢笔保留角标），系统自带指针不动', () => {
    // 非钢笔图形光标、纯钢笔 → 换成纯精确中空十字准星
    for (const graphic of [PEN_CURSOR, EYEDROPPER_CURSOR, PENCIL_CURSOR, ANCHOR_POINT_CURSOR, PATH_RESHAPE_CURSOR]) {
      expect(preciseCursor(graphic, true)).toBe(PRECISE_CURSOR);
      expect(preciseCursor(graphic, false)).toBe(graphic);
    }
    // 带状态角标的钢笔光标 → 换成带对应右下角角标的精确中空十字准星（热点都在正中央 (14, 14)，彼此互不相同）
    const badged = [
      PEN_START_CURSOR,
      PEN_ADD_CURSOR,
      PEN_REMOVE_CURSOR,
      PEN_CLOSE_CURSOR,
      PEN_CONVERT_CURSOR,
      PEN_CONTINUE_CURSOR,
    ];
    const preciseSet = new Set<string>();
    for (const c of badged) {
      const p = preciseCursor(c, true);
      expect(p).not.toBe(c);
      expect(p).not.toBe(PRECISE_CURSOR);
      expect(parse(p).hotspot).toEqual([14, 14]);
      expect(parse(p).fallback).toBe('crosshair');
      expect(preciseCursor(c, false)).toBe(c);
      preciseSet.add(p);
    }
    expect(preciseSet.size).toBe(badged.length);

    for (const system of ['default', 'text', 'grab', 'crosshair', 'zoom-in']) {
      expect(preciseCursor(system, true)).toBe(system);
      expect(preciseCursor(system, false)).toBe(system);
    }
  });

  it('钢笔未开始画显示带星号 * 光标，开始画后切为纯钢笔，悬停尾点/起点/按 Alt 切对应 Illustrator 光标', async () => {
    const ck = await canvasKit();
    const s = scene(ck, []);
    const setCursor = vi.spyOn(s.editor, 'setCursor');
    s.editor.setTool('pen');
    // 刚切到钢笔工具、尚未落点：显示带星号 * 的新建路径钢笔
    expect(setCursor).toHaveBeenLastCalledWith(PEN_START_CURSOR);

    const pen = s.editor.tool;
    // 在空白处移动鼠标：保持新建路径钢笔（带 *）
    pen.onPointerMove!(pointer({ x: 50, y: 50 }, { down: false }), s.editor);
    expect(setCursor).toHaveBeenLastCalledWith(PEN_START_CURSOR);

    // 落第一点、拖动、松手后：星号消失，切为绘制中的纯钢笔光标
    pen.onPointerDown!(pointer({ x: 100, y: 100 }), s.editor);
    expect(setCursor).toHaveBeenLastCalledWith(PEN_CURSOR);
    pen.onPointerMove!(pointer({ x: 140, y: 120 }, { down: true }), s.editor);
    pen.onPointerUp!(pointer({ x: 140, y: 120 }, { down: false }), s.editor);
    pen.onPointerMove!(pointer({ x: 200, y: 100 }, { down: false }), s.editor);
    expect(setCursor).toHaveBeenLastCalledWith(PEN_CURSOR);

    // 放第二个点
    pen.onPointerDown!(pointer({ x: 200, y: 100 }), s.editor);
    pen.onPointerUp!(pointer({ x: 200, y: 100 }, { down: false }), s.editor);
    // 悬停当前最后一个锚点 → 折角角标 ^
    pen.onPointerMove!(pointer({ x: 200, y: 100 }, { down: false }), s.editor);
    expect(setCursor).toHaveBeenLastCalledWith(PEN_CONVERT_CURSOR);
    // 悬停起点（准备闭合）→ 圆圈角标 ○
    pen.onPointerMove!(pointer({ x: 100, y: 100 }, { down: false }), s.editor);
    expect(setCursor).toHaveBeenLastCalledWith(PEN_CLOSE_CURSOR);
    // 按住 Alt 悬停锚点 → 锚点折角光标
    pen.onPointerMove!(pointer({ x: 200, y: 100 }, { down: false, alt: true }), s.editor);
    expect(setCursor).toHaveBeenLastCalledWith(ANCHOR_POINT_CURSOR);

    // 回车结束开放路径后，恢复带星号 * 的新建路径钢笔
    pen.onKeyDown!({ key: 'Enter' } as KeyboardEvent, s.editor);
    expect(setCursor).toHaveBeenLastCalledWith(PEN_START_CURSOR);
  });
});
