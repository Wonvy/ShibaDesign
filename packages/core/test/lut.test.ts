import { describe, expect, it } from 'vitest';
import { LutError, applyCubeLut, parseCubeLut } from '@shiba/core';

/** 一个 2 × 2 × 2 的 .cube：红变得最快；out 给每一格的输出颜色 */
function cube(out: (r: number, g: number, b: number) => [number, number, number], header = ''): string {
  const lines = ['# 测试用', 'TITLE "测试"', 'LUT_3D_SIZE 2', header];
  for (let b = 0; b < 2; b++)
    for (let g = 0; g < 2; g++) for (let r = 0; r < 2; r++) lines.push(out(r, g, b).join(' '));
  return lines.join('\n');
}

describe('3D 查找表（.cube）', () => {
  it('读出格子数、标题和数据；红变得最快；按表查颜色是三线性插值', () => {
    // 反相的表：每种颜色变成它的补色
    const lut = parseCubeLut(cube((r, g, b) => [1 - r, 1 - g, 1 - b]));
    expect(lut.size).toBe(2);
    expect(lut.title).toBe('测试');
    expect([...lut.data.slice(0, 6)]).toEqual([1, 1, 1, 0, 1, 1]);
    const [r, g, b] = applyCubeLut(lut, 0.25, 0.5, 0.75);
    expect(r).toBeCloseTo(0.75, 5);
    expect(g).toBeCloseTo(0.5, 5);
    expect(b).toBeCloseTo(0.25, 5);
  });

  it('输入范围（DOMAIN_MIN / MAX）：先换算到 0 到 1 再查', () => {
    const lut = parseCubeLut(cube((r, g, b) => [r, g, b], 'DOMAIN_MIN 0 0 0\nDOMAIN_MAX 2 2 2'));
    expect(applyCubeLut(lut, 1, 1, 1)[0]).toBeCloseTo(0.5, 5);
  });

  it('坏文件报出原因：没有格子数、格子数不对、1D 的表、读不出来的数、行数不对', () => {
    const reason = (text: string) => {
      try {
        parseCubeLut(text);
        return 'ok';
      } catch (error) {
        return error instanceof LutError ? error.reason : 'other';
      }
    };
    expect(reason('0 0 0\n1 1 1')).toBe('noSize');
    expect(reason('LUT_3D_SIZE 1')).toBe('badSize');
    expect(reason('LUT_3D_SIZE 99')).toBe('badSize');
    expect(reason('LUT_1D_SIZE 16')).toBe('oneDimensional');
    expect(reason(cube(() => [0, 0, 0]).replace('0 0 0', '0 x 0'))).toBe('badNumber');
    expect(reason(cube(() => [0, 0, 0]) + '\n0 0 0')).toBe('count');
    expect(reason('LUT_3D_SIZE 2\n0 0 0')).toBe('count');
    // 超出 0 到 1 的值夹回来
    expect(parseCubeLut(cube(() => [2, -1, 0.5])).data[0]).toBe(1);
  });
});
