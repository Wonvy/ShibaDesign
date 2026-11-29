import type { Matrix } from '@shiba/core';
import type { Box, PdfImageSource } from './ir';

/**
 * 网格渐变（PDF 的 4 到 7 型渐变：自由三角形、格子三角形、孔斯曲面、张量曲面）画成一张图。
 * pdf.js 已经把它们都拆成了一个个三角形，每个顶点带一个颜色（交出来的是 ["Mesh", 类型, 顶点坐标, 顶点颜色, 顶点数, ...]，
 * 每三个顶点一个三角形，颜色每个顶点 4 个字节：RGB 加一个补位）。这里在页面上按顶点颜色线性插值（Gouraud）填每个三角形，
 * 得到的图放在三角形们的外框（再和 box 取交集）上；三角形外面是透明的。
 *
 * 我们的形状只有线性、径向、角度渐变，网格渐变没法当填充保留下来，画成图片是最接近原样的办法（以前用平均色顶上）。
 * @param matrix 渐变坐标 → 页面坐标
 * @param box 只画这个范围（裁剪范围和页面的交集），页面坐标
 * @param maxSide 图片的长边最多多少像素；每个页面单位最多 2 个像素
 */
export function rasterizeMesh(
  ir: unknown,
  matrix: Matrix,
  box: Box,
  maxSide = 1024,
): { source: PdfImageSource; matrix: Matrix } | null {
  if (!Array.isArray(ir) || ir[0] !== 'Mesh') return null;
  const positions = ir[2];
  const colors = ir[3];
  if (!(positions instanceof Float32Array) || !(colors instanceof Uint8Array)) return null;
  const count = Math.min(Math.floor(positions.length / 2), Math.floor(colors.length / 4));
  const triangles = Math.floor(count / 3);
  if (triangles === 0) return null;

  // 顶点换到页面坐标，量出外框
  const [a, b, c, d, e, f] = matrix;
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < count; i++) {
    const px = positions[i * 2]!;
    const py = positions[i * 2 + 1]!;
    const x = a * px + c * py + e;
    const y = b * px + d * py + f;
    xs[i] = x;
    ys[i] = y;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  x0 = Math.max(x0, box.x0);
  y0 = Math.max(y0, box.y0);
  x1 = Math.min(x1, box.x1);
  y1 = Math.min(y1, box.y1);
  if (!(x1 - x0 > 1e-6 && y1 - y0 > 1e-6)) return null;

  const scale = Math.min(2, maxSide / Math.max(x1 - x0, y1 - y0));
  const width = Math.max(1, Math.ceil((x1 - x0) * scale));
  const height = Math.max(1, Math.ceil((y1 - y0) * scale));
  const sx = width / (x1 - x0);
  const sy = height / (y1 - y0);
  const data = new Uint8Array(width * height * 4);

  for (let t = 0; t < triangles; t++) {
    const i0 = t * 3;
    const i1 = i0 + 1;
    const i2 = i0 + 2;
    // 三角形的顶点换到像素坐标
    const ax = (xs[i0]! - x0) * sx;
    const ay = (ys[i0]! - y0) * sy;
    const bx = (xs[i1]! - x0) * sx;
    const by = (ys[i1]! - y0) * sy;
    const cx = (xs[i2]! - x0) * sx;
    const cy = (ys[i2]! - y0) * sy;
    const area = (bx - ax) * (cy - ay) - (cx - ax) * (by - ay);
    if (Math.abs(area) < 1e-12) continue;
    const left = Math.max(0, Math.floor(Math.min(ax, bx, cx)));
    const right = Math.min(width - 1, Math.ceil(Math.max(ax, bx, cx)));
    const top = Math.max(0, Math.floor(Math.min(ay, by, cy)));
    const bottom = Math.min(height - 1, Math.ceil(Math.max(ay, by, cy)));
    // 边上的像素：两个相邻三角形都认它，后画的那个盖上去，不会留缝
    const eps = -1e-6 * Math.abs(area);
    for (let y = top; y <= bottom; y++) {
      const py = y + 0.5;
      for (let x = left; x <= right; x++) {
        const px = x + 0.5;
        // 重心坐标
        const w0 = ((bx - px) * (cy - py) - (cx - px) * (by - py)) / area;
        const w1 = ((cx - px) * (ay - py) - (ax - px) * (cy - py)) / area;
        const w2 = 1 - w0 - w1;
        if (w0 * Math.abs(area) < eps || w1 * Math.abs(area) < eps || w2 * Math.abs(area) < eps) continue;
        const at = (y * width + x) * 4;
        for (let k = 0; k < 3; k++) {
          const value = w0 * colors[i0 * 4 + k]! + w1 * colors[i1 * 4 + k]! + w2 * colors[i2 * 4 + k]!;
          data[at + k] = Math.round(Math.min(255, Math.max(0, value)));
        }
        data[at + 3] = 255;
      }
    }
  }
  return {
    source: { width, height, format: 'rgba', data },
    // 图片的单位正方形（左上角为原点、y 向下）放到页面上的这个范围
    matrix: [x1 - x0, 0, 0, y1 - y0, x0, y0],
  };
}
