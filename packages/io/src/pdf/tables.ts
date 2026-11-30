import { asAxisRect } from './geometry';
import type { Color } from '@shiba/core';
import {
  CLOSE,
  CUBIC,
  LINE,
  MOVE,
  QUAD,
  type Box,
  type PdfGroupItem,
  type PdfItem,
  type PdfTableCell,
  type PdfTableGrid,
  type PdfTextItem,
} from './ir';

/**
 * 认出画了格子线的表格（Word、Excel、网页打印出来的表格大多是这样）：横线、竖线围成一个完整的格子，
 * 每一行字都正好落在某一格里。认出来以后，格子线和格子里的字放进一个编组（表格），每一行的字再放进一个编组（这一行），
 * 格子里的字宽度固定成格子的宽度，改字时在格子里折行（见 build.ts 的 groupNode）。
 *
 * 外框要完整；里面的格子线缺一段的地方是合并单元格（缺的那一段两边的格子合成一格，合出来要是矩形）。
 * 没有跨行的合并格子时还记下网格（PdfGroupItem.grid）：生成节点时换成自动布局的行和格子，格子线变成格子的描边，
 * 正好铺在几个格子上的底色矩形收进那几格（tableGrid），改字时这一行跟着变高、下面的行往下挪。
 * 有字压在格子线上、格子线和别的图形画在同一条路径里的不认，照旧是一条条线和一段段字。
 * 没有格子线、只靠对齐排出来的表格见 detectAlignedTables。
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

/**
 * 合并单元格：格子是 xs × ys 的网格，两个相邻的小格之间那段格子线不在（没被线盖住），这两格就是同一格。
 * 每一格是合起来的那几个小格的外框，要正好是个矩形（L 形之类的不认，返回 null）。
 * row、column 是这一格左上角那个小格的行、列
 */
function mergedCells(
  xs: readonly number[],
  ys: readonly number[],
  hs: readonly Segment[],
  vs: readonly Segment[],
): { row: number; column: number; box: Box }[] | null {
  const rows = ys.length - 1;
  const columns = xs.length - 1;
  const parent = Array.from({ length: rows * columns }, (_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const union = (a: number, b: number): void => {
    parent[find(a)] = find(b);
  };
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < columns; c++) {
      // 右边那条竖线这一段不在：和右边那格合并；下边那条横线这一段不在：和下面那格合并
      if (c + 1 < columns && !covers(vs, xs[c + 1]!, ys[r]!, ys[r + 1]!)) union(r * columns + c, r * columns + c + 1);
      if (r + 1 < rows && !covers(hs, ys[r + 1]!, xs[c]!, xs[c + 1]!)) union(r * columns + c, (r + 1) * columns + c);
    }
  }
  const groups = new Map<number, number[]>();
  for (let i = 0; i < rows * columns; i++) groups.set(find(i), [...(groups.get(find(i)) ?? []), i]);
  if (groups.size < 2) return null;
  const out: { row: number; column: number; box: Box }[] = [];
  for (const members of groups.values()) {
    const rs = members.map((i) => Math.floor(i / columns));
    const cs = members.map((i) => i % columns);
    const r0 = Math.min(...rs);
    const r1 = Math.max(...rs);
    const c0 = Math.min(...cs);
    const c1 = Math.max(...cs);
    if ((r1 - r0 + 1) * (c1 - c0 + 1) !== members.length) return null;
    out.push({ row: r0, column: c0, box: { x0: xs[c0]!, y0: ys[r0]!, x1: xs[c1 + 1]!, y1: ys[r1 + 1]! } });
  }
  return out.sort((a, b) => a.row - b.row || a.column - b.column);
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
  if (horizontal.length < 3 || vertical.length < 3) return detectAlignedTables(items);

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
    // 外框完整：最上、最下的横线盖住整个宽度，最左、最右的竖线盖住整个高度
    const top = ys[0]!;
    const bottom = ys[ys.length - 1]!;
    const left = xs[0]!;
    const right = xs[xs.length - 1]!;
    if (
      !covers(hs, top, left, right) ||
      !covers(hs, bottom, left, right) ||
      !covers(vs, left, top, bottom) ||
      !covers(vs, right, top, bottom)
    ) {
      continue;
    }
    const cellBoxes = mergedCells(xs, ys, hs, vs);
    if (!cellBoxes) continue;
    const lineItems = new Set([...hs, ...vs].map((s) => s.item));
    // 线所在的对象里不能有不属于这个格子的线（同一条路径里还画了别的）
    if ([...lineItems].some((index) => used.has(index))) continue;
    const bounds: Box = { x0: xs[0]!, y0: ys[0]!, x1: xs[xs.length - 1]!, y1: ys[ys.length - 1]! };
    const grid = tableGrid(items, xs, ys, cellBoxes, [...hs, ...vs], used);

    // 格子里的字：每一行字落在某一格里，压线的不认这个表格。合并的格子算在它最上面那一行
    const rows: { items: { index: number; column: number }[]; cells: Box[] }[] = [];
    for (let r = 0; r + 1 < ys.length; r++) {
      rows.push({
        items: [],
        cells: cellBoxes.filter((cell) => cell.row === r).map((cell) => cell.box),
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
      const cell = cellBoxes.find((c) => cx >= c.box.x0 && cx <= c.box.x1 && cy >= c.box.y0 && cy <= c.box.y1);
      if (!cell || box.x0 < cell.box.x0 - TOLERANCE || box.x1 > cell.box.x1 + TOLERANCE) {
        ok = false;
        return;
      }
      // 同一格里两段字并排（在同一行上）：多半不是真的合并单元格（缺的那段线另有原因），不认
      const sameCell = rows[cell.row]!.items.filter((other) => other.column === cell.column);
      if (
        sameCell.some((other) => {
          const o = textBox(items[other.index] as PdfTextItem);
          return Math.min(o.y1, box.y1) - Math.max(o.y0, box.y0) > 0.5 * Math.min(o.y1 - o.y0, box.y1 - box.y0);
        })
      ) {
        ok = false;
        return;
      }
      rows[cell.row]!.items.push({ index, column: cell.column });
      textIndices.push(index);
    });
    if (!ok || textIndices.length === 0) continue;

    for (const index of [...lineItems, ...textIndices, ...(grid?.fills ?? [])]) used.add(index);
    const group: PdfGroupItem = {
      kind: 'group',
      opacity: 1,
      blendMode: 'normal',
      clip: null,
      items: [
        ...[...lineItems].sort((a, b) => a - b).map((index) => items[index]!),
        ...rows
          .filter((row) => row.cells.length > 0)
          .map((row): PdfGroupItem => ({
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
      ...(grid ? { grid: grid.grid } : {}),
    };
    tables.push({
      at: Math.min(...lineItems, ...textIndices, ...(grid?.fills ?? [])),
      group,
      members: new Set([...lineItems, ...textIndices, ...(grid?.fills ?? [])]),
    });
  }
  if (tables.length === 0) return detectAlignedTables(items);

  const out: PdfItem[] = [];
  items.forEach((item, index) => {
    const table = tables.find((t) => t.at === index);
    if (table) out.push(table.group);
    if (!used.has(index)) out.push(item);
  });
  return detectAlignedTables(out);
}

/** 格子线的样式：描边的线是描边的颜色和粗细，填充的细长矩形是填充色和短边 */
function lineStyle(item: PdfItem): { color: Color; width: number } | null {
  if (item.kind !== 'path') return null;
  if (item.stroke) return { color: item.stroke.color, width: item.stroke.width };
  const rect = asAxisRect(item.data);
  if (!rect || !item.fill) return null;
  return { color: item.fill, width: Math.min(rect.x1 - rect.x0, rect.y1 - rect.y0) };
}

/**
 * 网格（见 PdfTableGrid）：有跨行的合并格子时 null（排不进一行一行的自动布局，照旧是格子线加字）。
 * 格子线的样式取总长最长的那种。正好铺在几格上（四边对得上格子线）的填充矩形当这几格的底色，返回它们在 items 里的位置
 */
function tableGrid(
  items: readonly PdfItem[],
  xs: readonly number[],
  ys: readonly number[],
  cellBoxes: readonly { row: number; column: number; box: Box }[],
  segments: readonly Segment[],
  used: ReadonlySet<number>,
): { grid: PdfTableGrid; fills: number[] } | null {
  const near = (values: readonly number[], v: number): number => values.findIndex((x) => Math.abs(x - v) <= TOLERANCE);
  const cells: PdfTableCell[] = [];
  for (const { row, column, box } of cellBoxes) {
    const rows = near(ys, box.y1) - row;
    const columns = near(xs, box.x1) - column;
    if (rows !== 1 || columns < 1) return null;
    cells.push({ row, column, rows, columns, box });
  }
  // 格子线的样式：按长度投票
  const votes = new Map<string, { style: { color: Color; width: number }; length: number }>();
  for (const s of segments) {
    const style = lineStyle(items[s.item]!);
    if (!style) continue;
    const c = style.color;
    const key = `${c.r},${c.g},${c.b},${c.a}|${Math.round(style.width * 100)}`;
    const vote = votes.get(key) ?? { style, length: 0 };
    vote.length += s.to - s.from;
    votes.set(key, vote);
  }
  const line = [...votes.values()].sort((a, b) => b.length - a.length)[0]?.style;
  if (!line) return null;
  // 底色：填充的矩形，四边落在格子线上，盖住的是整格
  const fills: number[] = [];
  items.forEach((item, index) => {
    if (item.kind !== 'path' || used.has(index) || !item.fill || item.stroke || item.gradient || item.softMask) return;
    if (item.blendMode !== 'normal' || (item.clip && !item.clip.exact)) return;
    const rect = asAxisRect(item.data);
    if (!rect || Math.min(rect.x1 - rect.x0, rect.y1 - rect.y0) <= THIN) return;
    const c0 = near(xs, rect.x0);
    const c1 = near(xs, rect.x1);
    const r0 = near(ys, rect.y0);
    const r1 = near(ys, rect.y1);
    if (c0 < 0 || c1 <= c0 || r0 < 0 || r1 <= r0) return;
    const covered = cells.filter(
      (cell) => cell.column >= c0 && cell.column + cell.columns <= c1 && cell.row >= r0 && cell.row < r1,
    );
    const area = covered.reduce((sum, cell) => sum + (cell.box.x1 - cell.box.x0) * (cell.box.y1 - cell.box.y0), 0);
    if (
      covered.length === 0 ||
      Math.abs(area - (rect.x1 - rect.x0) * (rect.y1 - rect.y0)) >
        TOLERANCE * 4 * (rect.x1 - rect.x0 + rect.y1 - rect.y0)
    )
      return;
    for (const cell of covered) cell.fill = item.fill;
    fills.push(index);
  });
  return { grid: { xs: [...xs], ys: [...ys], cells, line }, fills };
}

/** 只靠对齐的表格：最少几行、几列 */
const MIN_ALIGNED_ROWS = 3;
const MIN_ALIGNED_COLUMNS = 2;

/**
 * 没有格子线、只靠对齐排出来的表格（很多报告、简历里的"项目　数量　金额"）：连着好几行，每行都分成几段字，
 * 每段的左边都对在同样的几个位置上，就当成一个表格（编组，每行一个编组，每格的范围是这一列到下一列开始）。
 * 条件定得严：至少 3 行、2 列，每行每段都对得上某一列，行距差不多，字号差不多；一段字不能占到这一列宽度的八成以上，
 * 一列里的字一般不到列宽的六成——两栏排的正文每行也是左右两段、左边对齐，但每段都差不多占满一栏，靠这两条和表格分开
 */
export function detectAlignedTables(items: readonly PdfItem[]): PdfItem[] {
  // 一行一行：同一条基线上的几段横排的字（只看连着的、普通的字）
  type Line = { y: number; size: number; parts: { index: number; x0: number; x1: number }[] };
  const lines: Line[] = [];
  items.forEach((item, index) => {
    if (item.kind !== 'text' || item.vertical || Math.abs(item.dirY) > 1e-3 || item.dirX <= 0 || item.softMask) return;
    if (item.clip && !item.clip.exact) return;
    const line = lines.find((l) => Math.abs(l.y - item.y) <= 1 && Math.abs(l.size - item.size) <= item.size * 0.2);
    const part = { index, x0: item.x, x1: item.x + item.length };
    if (line) line.parts.push(part);
    else lines.push({ y: item.y, size: item.size, parts: [part] });
  });
  lines.sort((a, b) => a.y - b.y);
  for (const line of lines) line.parts.sort((a, b) => a.x0 - b.x0);

  const tables: { members: Set<number>; at: number; group: PdfGroupItem }[] = [];
  let start = 0;
  while (start < lines.length) {
    // 从这一行开始，往下找连着的、每段都对得上同一套列的几行
    const first = lines[start]!;
    if (first.parts.length < MIN_ALIGNED_COLUMNS) {
      start++;
      continue;
    }
    const columns = first.parts.map((p) => p.x0);
    const block: Line[] = [first];
    for (let k = start + 1; k < lines.length; k++) {
      const line = lines[k]!;
      const prev = block[block.length - 1]!;
      const pitch = line.y - prev.y;
      if (pitch > prev.size * 3 || pitch < prev.size * 0.9) break;
      if (block.length >= 2) {
        const usual = block[1]!.y - block[0]!.y;
        if (pitch > usual * 1.6 || pitch < usual * 0.6) break;
      }
      if (Math.abs(line.size - first.size) > first.size * 0.2 || line.parts.length < MIN_ALIGNED_COLUMNS) break;
      if (!line.parts.every((p) => columns.some((x) => Math.abs(x - p.x0) <= 2))) break;
      block.push(line);
    }
    const width = (c: number): number => (c + 1 < columns.length ? columns[c + 1]! - columns[c]! : Infinity);
    const columnOf = (x: number): number => columns.findIndex((cx) => Math.abs(cx - x) <= 2);
    const fits =
      block.length >= MIN_ALIGNED_ROWS &&
      columns.length >= MIN_ALIGNED_COLUMNS &&
      block.every((line) =>
        line.parts.every((p, i) => {
          const c = columnOf(p.x0);
          const next = line.parts[i + 1];
          // 一段字不能伸进下一列，也不能占满这一列（两栏的正文）
          return c >= 0 && (!next || p.x1 < next.x0 - line.size * 0.5) && p.x1 - p.x0 <= width(c) * 0.8;
        }),
      ) &&
      // 每一列都要有字（不是只有偶尔两段）
      columns.every((_, c) => block.filter((line) => line.parts.some((p) => columnOf(p.x0) === c)).length >= 2) &&
      // 表格的格子里多半是短短的几个字：除了最后一列，每列的字一般（中位数）不到列宽的六成。
      // 两栏的正文每行都差不多占满一栏，靠这一条排除
      columns.slice(0, -1).every((_, c) => {
        const ratios = block
          .flatMap((line) => line.parts.filter((p) => columnOf(p.x0) === c))
          .map((p) => (p.x1 - p.x0) / width(c))
          .sort((a, b) => a - b);
        return ratios.length > 0 && ratios[Math.floor(ratios.length / 2)]! <= 0.6;
      });
    if (!fits) {
      start++;
      continue;
    }
    // 每格的范围：这一列开始到下一列开始（最后一列到这一列最长的那段字的右边），这一行的上下
    const lastRight = Math.max(
      ...block.flatMap((line) => line.parts.filter((p) => columnOf(p.x0) === columns.length - 1).map((p) => p.x1)),
    );
    const members = new Set<number>();
    const rows = block.map((line): PdfGroupItem => {
      for (const p of line.parts) members.add(p.index);
      const top = line.y - line.size * 0.8;
      const bottom = line.y + line.size * 0.2;
      return {
        kind: 'group',
        opacity: 1,
        blendMode: 'normal',
        clip: null,
        items: line.parts.map((p) => items[p.index]!),
        cells: columns.map((x, c) => ({
          x0: x,
          y0: top,
          x1: c + 1 < columns.length ? columns[c + 1]! - line.size * 0.5 : lastRight,
          y1: bottom,
        })),
      };
    });
    tables.push({
      members,
      at: Math.min(...members),
      group: { kind: 'group', opacity: 1, blendMode: 'normal', clip: null, items: rows, table: true },
    });
    start += block.length;
  }
  if (tables.length === 0) return [...items];
  const taken = new Set(tables.flatMap((t) => [...t.members]));
  const out: PdfItem[] = [];
  items.forEach((item, index) => {
    const table = tables.find((t) => t.at === index);
    if (table) out.push(table.group);
    if (!taken.has(index)) out.push(item);
  });
  return out;
}
