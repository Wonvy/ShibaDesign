import { IDENTITY, multiply, type Matrix } from '@shiba/core';
import { CLOSE, CUBIC, LINE, MOVE, QUAD, type PathData } from '../pdf/ir';

/**
 * SVG 的几何：路径数据（d 属性）、变换（transform）、viewBox 和 preserveAspectRatio、带单位的长度。
 * 都是不可信的输入：写错的地方按规范的做法处理——路径数据读到出错的地方为止，前面的照画；变换写错整条不用
 */

// ───────────── 路径数据 ─────────────

/** 路径数据最多多少个数：再多的多半是坏数据，后面的不要 */
const MAX_PATH_NUMBERS = 4_000_000;

/** 把 d 属性读成路径数据（和 core 的 path-data 同一种写法），圆弧换成三次曲线 */
export function parsePathData(d: string): PathData {
  const out: PathData = [];
  const length = d.length;
  let at = 0;
  let command = '';
  // 当前点、子路径起点、上一段曲线的控制点（S、T 要用它的对称点）
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let lastCubic: [number, number] | null = null;
  let lastQuad: [number, number] | null = null;
  let open = false;
  let numbers = 0;

  const skip = (): void => {
    while (at < length) {
      const c = d.charCodeAt(at);
      // 空白和逗号
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 44) at++;
      else break;
    }
  };
  const number = (): number | null => {
    skip();
    const match = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(d.slice(at, at + 64));
    if (!match) return null;
    at += match[0].length;
    const value = Number(match[0]);
    return Number.isFinite(value) ? value : null;
  };
  // 圆弧的两个标志可以紧挨着写（"a10 10 0 0110 10"）
  const flag = (): number | null => {
    skip();
    const c = d[at];
    if (c === '0' || c === '1') {
      at++;
      return c === '1' ? 1 : 0;
    }
    return null;
  };
  const read = (count: number): number[] | null => {
    const values: number[] = [];
    for (let i = 0; i < count; i++) {
      const v = number();
      if (v === null) return null;
      values.push(v);
    }
    return values;
  };
  const moveTo = (nx: number, ny: number): void => {
    out.push(MOVE, nx, ny);
    x = startX = nx;
    y = startY = ny;
    open = true;
  };
  const ensureOpen = (): void => {
    // 闭合以后直接画线：从子路径的起点重新开始
    if (!open) {
      out.push(MOVE, x, y);
      startX = x;
      startY = y;
      open = true;
    }
  };

  while (at < length && numbers < MAX_PATH_NUMBERS) {
    skip();
    if (at >= length) break;
    const c = d[at]!;
    if (/[MmLlHhVvCcSsQqTtAaZz]/.test(c)) {
      command = c;
      at++;
      if (c === 'Z' || c === 'z') {
        if (open) out.push(CLOSE);
        open = false;
        x = startX;
        y = startY;
        lastCubic = lastQuad = null;
        continue;
      }
    } else if (!command || command === 'Z' || command === 'z') {
      break;
    }
    const relative = command === command.toLowerCase();
    const ox = relative ? x : 0;
    const oy = relative ? y : 0;
    switch (command.toUpperCase()) {
      case 'M': {
        const v = read(2);
        if (!v) return out;
        moveTo(ox + v[0]!, oy + v[1]!);
        // M 后面接着的坐标对是 L
        command = relative ? 'l' : 'L';
        lastCubic = lastQuad = null;
        break;
      }
      case 'L': {
        const v = read(2);
        if (!v) return out;
        ensureOpen();
        x = ox + v[0]!;
        y = oy + v[1]!;
        out.push(LINE, x, y);
        lastCubic = lastQuad = null;
        break;
      }
      case 'H': {
        const v = number();
        if (v === null) return out;
        ensureOpen();
        x = ox + v;
        out.push(LINE, x, y);
        lastCubic = lastQuad = null;
        break;
      }
      case 'V': {
        const v = number();
        if (v === null) return out;
        ensureOpen();
        y = oy + v;
        out.push(LINE, x, y);
        lastCubic = lastQuad = null;
        break;
      }
      case 'C': {
        const v = read(6);
        if (!v) return out;
        ensureOpen();
        const c2: [number, number] = [ox + v[2]!, oy + v[3]!];
        out.push(CUBIC, ox + v[0]!, oy + v[1]!, c2[0], c2[1], ox + v[4]!, oy + v[5]!);
        x = ox + v[4]!;
        y = oy + v[5]!;
        lastCubic = c2;
        lastQuad = null;
        break;
      }
      case 'S': {
        const v = read(4);
        if (!v) return out;
        ensureOpen();
        const c1: [number, number] = lastCubic ? [2 * x - lastCubic[0], 2 * y - lastCubic[1]] : [x, y];
        const c2: [number, number] = [ox + v[0]!, oy + v[1]!];
        out.push(CUBIC, c1[0], c1[1], c2[0], c2[1], ox + v[2]!, oy + v[3]!);
        x = ox + v[2]!;
        y = oy + v[3]!;
        lastCubic = c2;
        lastQuad = null;
        break;
      }
      case 'Q': {
        const v = read(4);
        if (!v) return out;
        ensureOpen();
        const q: [number, number] = [ox + v[0]!, oy + v[1]!];
        out.push(QUAD, q[0], q[1], ox + v[2]!, oy + v[3]!);
        x = ox + v[2]!;
        y = oy + v[3]!;
        lastQuad = q;
        lastCubic = null;
        break;
      }
      case 'T': {
        const v = read(2);
        if (!v) return out;
        ensureOpen();
        const q: [number, number] = lastQuad ? [2 * x - lastQuad[0], 2 * y - lastQuad[1]] : [x, y];
        out.push(QUAD, q[0], q[1], ox + v[0]!, oy + v[1]!);
        x = ox + v[0]!;
        y = oy + v[1]!;
        lastQuad = q;
        lastCubic = null;
        break;
      }
      case 'A': {
        const radii = read(3);
        const large = radii ? flag() : null;
        const sweep = large !== null ? flag() : null;
        const end = sweep !== null ? read(2) : null;
        if (!radii || large === null || sweep === null || !end) return out;
        ensureOpen();
        const nx = ox + end[0]!;
        const ny = oy + end[1]!;
        appendArc(out, x, y, radii[0]!, radii[1]!, radii[2]!, large === 1, sweep === 1, nx, ny);
        x = nx;
        y = ny;
        lastCubic = lastQuad = null;
        break;
      }
      default:
        return out;
    }
    numbers = out.length;
  }
  return out;
}

/**
 * 一段椭圆弧换成几段三次曲线（SVG 规范附录里的"端点写法换成圆心写法"，每段不超过 90°）。
 * 半径太小时按规范放大到正好够得着终点；半径是 0 时就是直线
 */
export function appendArc(
  out: PathData,
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  angle: number,
  large: boolean,
  sweep: boolean,
  x2: number,
  y2: number,
): void {
  if (x1 === x2 && y1 === y2) return;
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx === 0 || ry === 0) {
    out.push(LINE, x2, y2);
    return;
  }
  const phi = (angle * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const px = cos * dx + sin * dy;
  const py = -sin * dx + cos * dy;
  const lambda = (px * px) / (rx * rx) + (py * py) / (ry * ry);
  if (lambda > 1) {
    const k = Math.sqrt(lambda);
    rx *= k;
    ry *= k;
  }
  const num = rx * rx * ry * ry - rx * rx * py * py - ry * ry * px * px;
  const den = rx * rx * py * py + ry * ry * px * px;
  let coef = den > 0 ? Math.sqrt(Math.max(0, num / den)) : 0;
  if (large === sweep) coef = -coef;
  const cxp = (coef * rx * py) / ry;
  const cyp = (-coef * ry * px) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
  const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const vectorAngle = (ux: number, uy: number, vx: number, vy: number): number => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    let a = Math.acos(Math.max(-1, Math.min(1, len > 0 ? dot / len : 1)));
    if (ux * vy - uy * vx < 0) a = -a;
    return a;
  };
  const theta1 = vectorAngle(1, 0, (px - cxp) / rx, (py - cyp) / ry);
  let delta = vectorAngle((px - cxp) / rx, (py - cyp) / ry, (-px - cxp) / rx, (-py - cyp) / ry);
  if (!sweep && delta > 0) delta -= 2 * Math.PI;
  else if (sweep && delta < 0) delta += 2 * Math.PI;
  const segments = Math.max(1, Math.ceil(Math.abs(delta) / (Math.PI / 2) - 1e-9));
  const step = delta / segments;
  const k = (4 / 3) * Math.tan(step / 4);
  const point = (t: number): [number, number] => {
    const ex = rx * Math.cos(t);
    const ey = ry * Math.sin(t);
    return [cos * ex - sin * ey + cx, sin * ex + cos * ey + cy];
  };
  const derivative = (t: number): [number, number] => {
    const ex = -rx * Math.sin(t);
    const ey = ry * Math.cos(t);
    return [cos * ex - sin * ey, sin * ex + cos * ey];
  };
  let t = theta1;
  for (let i = 0; i < segments; i++) {
    const t2 = t + step;
    const p1 = point(t);
    const d1 = derivative(t);
    const p2 = i === segments - 1 ? ([x2, y2] as [number, number]) : point(t2);
    const d2 = derivative(t2);
    out.push(CUBIC, p1[0] + k * d1[0], p1[1] + k * d1[1], p2[0] - k * d2[0], p2[1] - k * d2[1], p2[0], p2[1]);
    t = t2;
  }
}

/** 椭圆（圆）的路径：四段三次曲线，从最右边的点顺时针 */
export function ellipseData(cx: number, cy: number, rx: number, ry: number): PathData {
  const k = 0.5522847498;
  return [
    MOVE,
    cx + rx,
    cy,
    CUBIC,
    cx + rx,
    cy + ry * k,
    cx + rx * k,
    cy + ry,
    cx,
    cy + ry,
    CUBIC,
    cx - rx * k,
    cy + ry,
    cx - rx,
    cy + ry * k,
    cx - rx,
    cy,
    CUBIC,
    cx - rx,
    cy - ry * k,
    cx - rx * k,
    cy - ry,
    cx,
    cy - ry,
    CUBIC,
    cx + rx * k,
    cy - ry,
    cx + rx,
    cy - ry * k,
    cx + rx,
    cy,
    CLOSE,
  ];
}

/** 矩形的路径；rx、ry 是圆角（椭圆的圆角也行），已经按规范夹到一半宽高以内 */
export function rectData(x: number, y: number, w: number, h: number, rx: number, ry: number): PathData {
  if (rx <= 0 || ry <= 0) return [MOVE, x, y, LINE, x + w, y, LINE, x + w, y + h, LINE, x, y + h, CLOSE];
  const k = 0.5522847498;
  const kx = rx * k;
  const ky = ry * k;
  const r = x + w;
  const b = y + h;
  return [
    MOVE,
    x + rx,
    y,
    LINE,
    r - rx,
    y,
    CUBIC,
    r - rx + kx,
    y,
    r,
    y + ry - ky,
    r,
    y + ry,
    LINE,
    r,
    b - ry,
    CUBIC,
    r,
    b - ry + ky,
    r - rx + kx,
    b,
    r - rx,
    b,
    LINE,
    x + rx,
    b,
    CUBIC,
    x + rx - kx,
    b,
    x,
    b - ry + ky,
    x,
    b - ry,
    LINE,
    x,
    y + ry,
    CUBIC,
    x,
    y + ry - ky,
    x + rx - kx,
    y,
    x + rx,
    y,
    CLOSE,
  ];
}

/** points 属性（polyline、polygon）：一串坐标对，多出来的半对不要 */
export function parsePoints(text: string): [number, number][] {
  const values = (text.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g) ?? []).map(Number);
  const points: [number, number][] = [];
  for (let i = 0; i + 1 < values.length && points.length < MAX_PATH_NUMBERS / 2; i += 2) {
    if (Number.isFinite(values[i]) && Number.isFinite(values[i + 1])) points.push([values[i]!, values[i + 1]!]);
  }
  return points;
}

// ───────────── 变换 ─────────────

/** transform 属性："translate(10 20) rotate(45) scale(2)"。写错时返回 null（规范说整条不用） */
export function parseTransform(text: string | undefined): Matrix | null {
  if (!text || !text.trim()) return IDENTITY;
  let m: Matrix = IDENTITY;
  const pattern = /\s*(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)\s*,?/gy;
  let consumed = 0;
  for (const match of text.matchAll(pattern)) {
    consumed = (match.index ?? 0) + match[0].length;
    const values = (match[2]!.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g) ?? []).map(Number);
    if (!values.every(Number.isFinite)) return null;
    let step: Matrix;
    switch (match[1]) {
      case 'matrix':
        if (values.length !== 6) return null;
        step = values as unknown as Matrix;
        break;
      case 'translate':
        if (values.length < 1 || values.length > 2) return null;
        step = [1, 0, 0, 1, values[0]!, values[1] ?? 0];
        break;
      case 'scale':
        if (values.length < 1 || values.length > 2) return null;
        step = [values[0]!, 0, 0, values[1] ?? values[0]!, 0, 0];
        break;
      case 'rotate': {
        if (values.length !== 1 && values.length !== 3) return null;
        const a = (values[0]! * Math.PI) / 180;
        const cos = Math.cos(a);
        const sin = Math.sin(a);
        const [cx, cy] = values.length === 3 ? [values[1]!, values[2]!] : [0, 0];
        step = [cos, sin, -sin, cos, cx - cos * cx + sin * cy, cy - sin * cx - cos * cy];
        break;
      }
      case 'skewX':
        if (values.length !== 1) return null;
        step = [1, 0, Math.tan((values[0]! * Math.PI) / 180), 1, 0, 0];
        break;
      default:
        if (values.length !== 1) return null;
        step = [1, Math.tan((values[0]! * Math.PI) / 180), 0, 1, 0, 0];
    }
    m = multiply(m, step);
  }
  return text.slice(consumed).trim() === '' ? m : null;
}

export interface AspectRatio {
  /** none：拉伸；否则是对齐方式，比如 xMidYMid */
  align: string;
  slice: boolean;
}

export function parseAspectRatio(text: string | undefined): AspectRatio {
  const parts = (text ?? '').trim().split(/\s+/);
  const align = /^(none|x(Min|Mid|Max)Y(Min|Mid|Max))$/.test(parts[0] ?? '') ? parts[0]! : 'xMidYMid';
  return { align, slice: parts[1] === 'slice' };
}

/** viewBox="x y w h"；写错、宽高不是正数时返回 null */
export function parseViewBox(text: string | undefined): [number, number, number, number] | null {
  if (!text) return null;
  const values = text
    .trim()
    .split(/[\s,]+/)
    .map(Number);
  if (values.length !== 4 || !values.every(Number.isFinite) || values[2]! <= 0 || values[3]! <= 0) return null;
  return values as [number, number, number, number];
}

/** 把 viewBox 放进 width × height 的视口里（按 preserveAspectRatio）的变换 */
export function viewBoxTransform(
  viewBox: [number, number, number, number] | null,
  width: number,
  height: number,
  ratio: AspectRatio,
): Matrix {
  if (!viewBox) return IDENTITY;
  const [vx, vy, vw, vh] = viewBox;
  let sx = width / vw;
  let sy = height / vh;
  if (ratio.align !== 'none') {
    const s = ratio.slice ? Math.max(sx, sy) : Math.min(sx, sy);
    sx = sy = s;
  }
  let tx = -vx * sx;
  let ty = -vy * sy;
  if (ratio.align !== 'none') {
    const xAlign = ratio.align.slice(1, 4);
    const yAlign = ratio.align.slice(5, 8);
    const extraX = width - vw * sx;
    const extraY = height - vh * sy;
    if (xAlign === 'Mid') tx += extraX / 2;
    else if (xAlign === 'Max') tx += extraX;
    if (yAlign === 'Mid') ty += extraY / 2;
    else if (yAlign === 'Max') ty += extraY;
  }
  // 加 0 把 -0 变成 0
  return [sx, 0, 0, sy, tx + 0, ty + 0];
}

// ───────────── 长度 ─────────────

const UNITS: Record<string, number> = {
  '': 1,
  px: 1,
  pt: 4 / 3,
  pc: 16,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
};

/**
 * 带单位的长度换成用户单位（CSS 像素）。percent 是百分之百对应多长，em 是当前字号。
 * 写错、单位不认识时返回 null
 */
export function parseLength(raw: string | undefined, percent: number, em = 16): number | null {
  if (raw === undefined) return null;
  const match = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*(%|[a-zA-Z]*)\s*$/.exec(raw);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const unit = match[2]!.toLowerCase();
  if (unit === '%') return (value / 100) * percent;
  if (unit === 'em') return value * em;
  if (unit === 'ex') return (value * em) / 2;
  if (unit === 'rem') return value * 16;
  const scale = UNITS[unit];
  return scale === undefined ? null : value * scale;
}

/** 一串数字或长度（stroke-dasharray、x="1 2 3"），逗号或空格分开 */
export function parseLengthList(raw: string | undefined, percent: number, em = 16): number[] | null {
  if (raw === undefined) return null;
  const parts = raw
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);
  const values: number[] = [];
  for (const part of parts) {
    const v = parseLength(part, percent, em);
    if (v === null) return null;
    values.push(v);
  }
  return values;
}
