import { CLOSE, CUBIC, LINE, MOVE, QUAD, type PathData } from '../pdf/ir';

/**
 * 标记放在哪里（#200）：路径的每个顶点（起点、中间的拐点、终点）和那里的方向（度）。
 * 方向按 SVG 的规则：起点是出去的方向，终点是进来的方向，中间的是进来和出去两个方向的平分线；
 * 曲线的方向是控制点的切线（控制点和端点重合时用下一个）。每条子路径的起点、终点都算顶点
 */

export interface MarkerVertex {
  x: number;
  y: number;
  /** 方向，度，0 是向右，顺时针为正（y 向下） */
  angle: number;
  kind: 'start' | 'mid' | 'end';
}

interface Segment {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** 出发、到达时的方向（单位向量不重要，只要方向） */
  inDir: [number, number];
  outDir: [number, number];
}

const angleOf = (d: [number, number]): number => (Math.atan2(d[1], d[0]) * 180) / Math.PI;

function direction(...pairs: [number, number][]): [number, number] {
  for (const p of pairs) if (Math.hypot(p[0], p[1]) > 1e-9) return p;
  return [1, 0];
}

/** 两个方向的平分线的角度（进来的方向和出去的方向，按 SVG：取两个角度的平均，跨过 180° 时取短的那边） */
function bisector(a: [number, number], b: [number, number]): number {
  const ia = angleOf(a);
  let ib = angleOf(b);
  while (ib - ia > 180) ib -= 360;
  while (ib - ia < -180) ib += 360;
  return (ia + ib) / 2;
}

export function markerVertices(data: PathData): MarkerVertex[] {
  // 先拆成段，每条子路径一组
  const subpaths: { segments: Segment[]; closed: boolean }[] = [];
  let current: { segments: Segment[]; closed: boolean } | null = null;
  let x = 0;
  let y = 0;
  let sx = 0;
  let sy = 0;
  let i = 0;
  while (i < data.length) {
    const cmd = data[i++]!;
    if (cmd === MOVE) {
      x = sx = data[i++]!;
      y = sy = data[i++]!;
      current = { segments: [], closed: false };
      subpaths.push(current);
    } else if (cmd === LINE) {
      const nx = data[i++]!;
      const ny = data[i++]!;
      const d: [number, number] = [nx - x, ny - y];
      current?.segments.push({ x0: x, y0: y, x1: nx, y1: ny, inDir: d, outDir: d });
      x = nx;
      y = ny;
    } else if (cmd === CUBIC) {
      const [c1x, c1y, c2x, c2y, nx, ny] = data.slice(i, i + 6) as [number, number, number, number, number, number];
      i += 6;
      current?.segments.push({
        x0: x,
        y0: y,
        x1: nx,
        y1: ny,
        outDir: direction([c1x - x, c1y - y], [c2x - x, c2y - y], [nx - x, ny - y]),
        inDir: direction([nx - c2x, ny - c2y], [nx - c1x, ny - c1y], [nx - x, ny - y]),
      });
      x = nx;
      y = ny;
    } else if (cmd === QUAD) {
      const [cx, cy, nx, ny] = data.slice(i, i + 4) as [number, number, number, number];
      i += 4;
      current?.segments.push({
        x0: x,
        y0: y,
        x1: nx,
        y1: ny,
        outDir: direction([cx - x, cy - y], [nx - x, ny - y]),
        inDir: direction([nx - cx, ny - cy], [nx - x, ny - y]),
      });
      x = nx;
      y = ny;
    } else if (cmd === CLOSE) {
      if (current) {
        if (Math.hypot(x - sx, y - sy) > 1e-9) {
          const d: [number, number] = [sx - x, sy - y];
          current.segments.push({ x0: x, y0: y, x1: sx, y1: sy, inDir: d, outDir: d });
        }
        current.closed = true;
      }
      x = sx;
      y = sy;
    } else break;
  }

  const vertices: MarkerVertex[] = [];
  const list = subpaths.filter((s) => s.segments.length > 0);
  list.forEach((sub, si) => {
    const segs = sub.segments;
    const isFirst = si === 0;
    const isLast = si === list.length - 1;
    // 起点：闭合的子路径起点按进来（最后一段）和出去（第一段）的平分线
    const startAngle = sub.closed ? bisector(segs[segs.length - 1]!.inDir, segs[0]!.outDir) : angleOf(segs[0]!.outDir);
    vertices.push({ x: segs[0]!.x0, y: segs[0]!.y0, angle: startAngle, kind: isFirst ? 'start' : 'mid' });
    for (let k = 1; k < segs.length; k++) {
      vertices.push({
        x: segs[k]!.x0,
        y: segs[k]!.y0,
        angle: bisector(segs[k - 1]!.inDir, segs[k]!.outDir),
        kind: 'mid',
      });
    }
    const tail = segs[segs.length - 1]!;
    const endAngle = sub.closed ? startAngle : angleOf(tail.inDir);
    vertices.push({ x: tail.x1, y: tail.y1, angle: endAngle, kind: isLast ? 'end' : 'mid' });
  });
  return vertices;
}
