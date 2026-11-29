import { asAxisRect } from './geometry';
import { CLOSE, CUBIC, LINE, MOVE, QUAD, type Box, type PdfGroupItem, type PdfItem, type PdfTextItem } from './ir';

/**
 * 认出画了格子线的表格（Word、Excel、网页打印出来的表格大多是这样）：横线、竖线围成一个完整的格子，
 * 每一行字都正好落在某一格里。认出来以后，格子线和格子里的字放进一个编组（表格），每一行的字再放进一个编组（这一行），
 * 格子里的字宽度固定成格子的宽度，改字时在格子里折行（见 build.ts 的 groupNode）。
 *
 * 只认完整的格子：有合并单元格（某条格子线缺一段）、有字压在格子线上、格子线和别的图形画在同一条路径里的，
 * 都不认，照旧是一条条线和一段段字。没有格子线、只靠对齐排出来的表格也不认。
 */

/** 线宽、位置的容差（页面单位） */
const TOLERANCE = 1.5;
/** 填充的细长矩形当线：短边不超过这么多 */
const THIN = 2.5;

interface Segment {
  /** 横线：y 和 x 的范围；竖线：x 和 y 的范围 */
  at: number;
  from: number;
  to: number;
  item: number;
}

/** 一个对象里的横线、竖线；不是只有横平竖直的线的对象返回 null */
function segmentsOf(item: PdfItem, index: number): { h: Segment[]; v: Segment[] } | null {
  if (item.kind !== 'path' || item.softMask || item.gradient) return null;
  const h: Segment[] = [];
  const v: Segment[] = [];
  const add = (x0: number, y0: number, x1: number, y1: number): boolean => {
    if (Math.abs(y1 - y0) <= 0.01) h.push({ at: y0, from: Math.min(x0, x1), to: Math.max(x0, x1), item: index });
    else if (Math.abs(x1 - x0) <= 0.01) v.push({ at: x0, from: Math.min(y0, y1), to: Math.max(y0, y1), item: index });
    else return false;
    return true;
  };
  const rect = asAxisRect(item.data);
  // 填充的细长矩形：一条线
  if (rect && item.fill && !item.stroke) {
    const w = rect.x1 - rect.x0;
    const hgt = rect.y1 - rect.y0;
    if (Math.min(w, hgt) > THIN) return null;
    if (w >= hgt) h.push({ at: (rect.y0 + rect.y1) / 2, from: rect.x0, to: rect.x1, item: index });
    else v.push({ at: (rect.x0 + rect.x1) / 2, from: rect.y0, to: rect.y1, item: index });
    return { h, v };
  }
  // 描边的线（一条路径里可以有好几段）
  if (!item.stroke || item.fill || item.stroke.width > THIN * 2) return null;
  const data = item.data;
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  for (let i = 0; i < data.length;) {
    const op = data[i]!;
    if (op === MOVE) {
      x = startX = data[i + 1]!;
      y = startY = data[i + 2]!;
      i += 3;
    } else if (op === LINE) {
      const nx = data[i + 1]!;
      const ny = data[i + 2]!;
      if (!add(x, y, nx, ny)) return null;
      x = nx;
      y = ny;
      i += 3;
    } else if (op === CLOSE) {
      if ((x !== startX || y !== startY) && !add(x, y, startX, startY)) return null;
      x = startX;
      y = startY;
      i += 1;
    } else if (op === CUBIC || op === QUAD) {
      return null;
    } else return null;
  }
  return h.length + v.length > 0 ? { h, v } : null;
}

/** 把相近的数并成一个（取平均），从小到大 */
function cluster(values: number[]): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const out: number[][] = [];
  for (const value of sorted) {
    const last = out[out.length - 1];
    if (last && value - last[last.length - 1]! <= TOLERANCE) last.push(value);
    else out.push([value]);
  }
  return out.map((group) => group.reduce((sum, v) => sum + v, 0) / group.length);
}

/** 某个位置上的几段线能不能把 [from, to] 整段盖住 */
function covers(segments: readonly Segment[], at: number, from: number, to: number): boolean {
  const pieces = segments
    .filter((s) => Math.abs(s.at - at) <= TOLERANCE)
    .map((s) => [s.from, s.to] as const)
    .sort((a, b) => a[0] - b[0]);
  let reached = from;
  for (const [a, b] of pieces) {
    if (a > reached + TOLERANCE) break;
    reached = Math.max(reached, b);
    if (reached >= to - TOLERANCE) return true;
  }
  return reached >= to - TOLERANCE;
}

/** 一行字占的框（页面坐标，y 向下）：基线往上 0.8 个字号、往下 0.2 个字号 */
function textBox(item: PdfTextItem): Box {
  return {
    x0: item.x,
    y0: item.y - item.size * 0.8,
    x1: item.x + item.length,
    y1: item.y + item.size * 0.2,
  };
}

/**
 * 认出 items 里的表格，换成编组；没有表格时原样返回。
 * 表格编组放在它的第一个对象原来的位置，里面先是格子线，再是每一行（带着这一行每一格的范围，见 PdfGroupItem.cells）
 */
export function detectTables(items: readonly PdfItem[]): PdfItem[] {
  const horizontal: Segment[] = [];
  const vertical: Segment[] = [];
  items.forEach((item, index) => {
    const segments = segmentsOf(item, index);
    if (!segments) return;
    horizontal.push(...segments.h);
    vertical.push(...segments.v);
  });
  if (horizontal.length < 3 || vertical.length < 3) return [...items];

  // 连在一起的线分成一组：横线和竖线相交（或者端点挨着）就连上；同一个对象里的线也连上
  const all = [...horizontal.map((s) => ({ s, h: true })), ...vertical.map((s) => ({ s, h: false }))];
  const parent = all.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const union = (a: number, b: number): void => {
    parent[find(a)] = find(b);
  };
  const byItem = new Map<number, number>();
  all.forEach(({ s }, i) => {
    const seen = byItem.get(s.item);
    if (seen === undefined) byItem.set(s.item, i);
    else union(seen, i);
  });
  for (let i = 0; i < horizontal.length; i++) {
    const hs = horizontal[i]!;
    for (let j = 0; j < vertical.length; j++) {
      const vs = vertical[j]!;
      if (
        vs.at >= hs.from - TOLERANCE &&
        vs.at <= hs.to + TOLERANCE &&
        hs.at >= vs.from - TOLERANCE &&
        hs.at <= vs.to + TOLERANCE
      ) {
        union(i, horizontal.length + j);
      }
    }
  }
  const components = new Map<number, number[]>();
  all.forEach((_, i) => {
    const root = find(i);
    components.set(root, [...(components.get(root) ?? []), i]);
  });

  const used = new Set<number>();
  const tables: { at: number; group: PdfGroupItem; members: Set<number> }[] = [];
  for (const members of components.values()) {
    const hs = members.filter((i) => all[i]!.h).map((i) => all[i]!.s);
    const vs = members.filter((i) => !all[i]!.h).map((i) => all[i]!.s);
    const ys = cluster(hs.map((s) => s.at));
    const xs = cluster(vs.map((s) => s.at));
    if (ys.length < 3 || xs.length < 3) continue;
    // 完整的格子：每条横线盖住每一列，每条竖线盖住每一行
    let complete = true;
    for (const y of ys)
      for (let c = 0; c + 1 < xs.length && complete; c++) complete = covers(hs, y, xs[c]!, xs[c + 1]!);
    for (const x of xs)
      for (let r = 0; r + 1 < ys.length && complete; r++) complete = covers(vs, x, ys[r]!, ys[r + 1]!);
    if (!complete) continue;
    const lineItems = new Set([...hs, ...vs].map((s) => s.item));
    // 线所在的对象里不能有不属于这个格子的线（同一条路径里还画了别的）
    if ([...lineItems].some((index) => used.has(index))) continue;
    const bounds: Box = { x0: xs[0]!, y0: ys[0]!, x1: xs[xs.length - 1]!, y1: ys[ys.length - 1]! };

    // 格子里的字：每一行字落在某一格里，压线的不认这个表格
    const rows: { items: { index: number; column: number }[]; cells: Box[] }[] = [];
    for (let r = 0; r + 1 < ys.length; r++) {
      rows.push({
        items: [],
        cells: xs.slice(0, -1).map((x, c) => ({ x0: x, y0: ys[r]!, x1: xs[c + 1]!, y1: ys[r + 1]! })),
      });
    }
    let ok = true;
    const textIndices: number[] = [];
    items.forEach((item, index) => {
      if (!ok || item.kind !== 'text') return;
      const box = textBox(item);
      const cx = (box.x0 + box.x1) / 2;
      const cy = (box.y0 + box.y1) / 2;
      if (cx < bounds.x0 || cx > bounds.x1 || cy < bounds.y0 || cy > bounds.y1) return;
      if (item.vertical || Math.abs(item.dirY) > 1e-3 || item.dirX < 0 || item.softMask) {
        ok = false;
        return;
      }
      const r = ys.findIndex((y, k) => k + 1 < ys.length && cy >= y && cy <= ys[k + 1]!);
      const c = xs.findIndex((x, k) => k + 1 < xs.length && cx >= x && cx <= xs[k + 1]!);
      const cell = rows[r]?.cells[c];
      if (!cell || box.x0 < cell.x0 - TOLERANCE || box.x1 > cell.x1 + TOLERANCE) {
        ok = false;
        return;
      }
      rows[r]!.items.push({ index, column: c });
      textIndices.push(index);
    });
    if (!ok || textIndices.length === 0) continue;

    for (const index of [...lineItems, ...textIndices]) used.add(index);
    const group: PdfGroupItem = {
      kind: 'group',
      opacity: 1,
      blendMode: 'normal',
      clip: null,
      items: [
        ...[...lineItems].sort((a, b) => a - b).map((index) => items[index]!),
        ...rows.map((row): PdfGroupItem => ({
          kind: 'group',
          opacity: 1,
          blendMode: 'normal',
          clip: null,
          // 一格一格地排（同一格里按原来的顺序），拼段落时不会把两格的字拼到一起
          items: [...row.items]
            .sort((a, b) => a.column - b.column || a.index - b.index)
            .map(({ index }) => items[index]!),
          cells: row.cells,
        })),
      ],
      table: true,
    };
    tables.push({
      at: Math.min(...lineItems, ...textIndices),
      group,
      members: new Set([...lineItems, ...textIndices]),
    });
  }
  if (tables.length === 0) return [...items];

  const out: PdfItem[] = [];
  items.forEach((item, index) => {
    const table = tables.find((t) => t.at === index);
    if (table) out.push(table.group);
    if (!used.has(index)) out.push(item);
  });
  return out;
}
