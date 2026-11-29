import type { CanvasKit, ContourMeasure } from 'canvaskit-wasm';
import type { TextPath } from '@shiba/core';
import { buildPath } from '../nodes/shapes';
import type { GlyphPlace } from './vertical';

/**
 * 沿路径排列（见 core 的 TextNode.onPath）：量好路径（只用第一条子路径），按"离起点多远"取路径上的点和方向。
 *
 * 排版照常横着排（不折行），第一行的基线就是路径：一个字在这一行里从 x 开始、宽 advance，
 * 它的中心落在路径上离起点"偏移 + x + advance / 2"处，字跟着那里的方向转；别的行（和上标下标）
 * 往路径的法线方向偏开它们离第一行基线的距离（往字的下方是正的）。闭合的路径从起点绕一圈，
 * 超过一圈的字不画；不闭合的路径两头以外的字不画。
 */
export class TextPathPlacer {
  readonly length: number;
  readonly closed: boolean;
  /** 路径（第一条子路径）的外框 [x0, y0, x1, y1]，本地坐标 */
  readonly bounds: [number, number, number, number];
  private readonly contour: ContourMeasure | null;
  private readonly offset: number;

  constructor(ck: CanvasKit, path: TextPath) {
    const first = path.subpaths[0];
    const skPath = buildPath(ck, first ? [first] : [], 'nonzero');
    const bounds = skPath.computeTightBounds();
    this.bounds = [bounds[0]!, bounds[1]!, bounds[2]!, bounds[3]!];
    const iter = new ck.ContourMeasureIter(skPath, false, 1);
    this.contour = iter.next();
    iter.delete();
    skPath.delete();
    this.length = this.contour?.length() ?? 0;
    this.closed = this.contour?.isClosed() ?? false;
    this.offset = Number.isFinite(path.offset) ? path.offset! : 0;
  }

  /**
   * 一个字的画法：原点（本地坐标）和转角
   * @param x 字在这一行里的起点（排版坐标）
   * @param baselineOffset 基线离路径多远，往字的下方是正的
   * @returns 字落在路径以外时是 null
   */
  place(x: number, advance: number, baselineOffset: number): GlyphPlace | null {
    const s = this.distance(x + advance / 2, true);
    if (s === null) return null;
    const [px, py, tx, ty] = this.contour!.getPosTan(s);
    // 法线（字的下方）是切线顺时针转 90 度
    const nx = -ty!;
    const ny = tx!;
    return {
      x: px! - (tx! * advance) / 2 + nx * baselineOffset,
      y: py! - (ty! * advance) / 2 + ny * baselineOffset,
      angle: Math.atan2(ty!, tx!),
    };
  }

  /**
   * 排版坐标的一个点（行里的位置 x、离第一行基线 offset）在本地坐标里的位置，光标、选区用。
   * 落在路径以外时夹到两头
   */
  point(x: number, baselineOffset: number): { x: number; y: number } {
    if (!this.contour || this.length <= 0) return { x: this.bounds[0], y: this.bounds[1] };
    const s = this.distance(x, false)!;
    const [px, py, tx, ty] = this.contour.getPosTan(s);
    return { x: px! - ty! * baselineOffset, y: py! + tx! * baselineOffset };
  }

  /** 行里的位置 → 离路径起点多远。strict 时落在路径以外返回 null，否则夹到两头 */
  private distance(x: number, strict: boolean): number | null {
    if (!this.contour || this.length <= 0) return strict ? null : 0;
    let s = this.offset + x;
    if (this.closed) {
      // 闭合的路径从起点（加偏移）绕一圈：超过一圈的不画，偏移是负的时候从后面绕回来
      if (strict && (x < 0 || x > this.length)) return null;
      s = ((s % this.length) + this.length) % this.length;
      return s;
    }
    if (s < 0 || s > this.length) return strict ? null : Math.min(Math.max(s, 0), this.length);
    return s;
  }

  /** 路径上最高的那一点（y 最小）离起点多远：在路径上取 400 个点比 */
  topDistance(): number {
    if (!this.contour || this.length <= 0) return 0;
    let best = 0;
    let bestY = Infinity;
    const steps = 400;
    for (let i = 0; i < steps; i++) {
      const s = (this.length * i) / steps;
      const y = this.contour.getPosTan(s)[1]!;
      if (y < bestY - 1e-9) {
        bestY = y;
        best = s;
      }
    }
    return best;
  }

  dispose(): void {
    this.contour?.delete();
  }
}
