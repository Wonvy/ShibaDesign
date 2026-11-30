import { PATH_CLOSE, PATH_CUBIC, PATH_LINE, PATH_MOVE } from '@shiba/core';
import { encodePng } from '../pdf/png';

/**
 * EMF（Windows 的增强型图元文件，#197）：PowerPoint 里从 Office、Visio 贴过来的图常常是它。按记录一条条读，
 * 画出来的东西变成路径、文字和位图，导入成能改的对象（不是一张图）。
 *
 * 认的记录：坐标映射（窗口、视口的原点和范围，世界变换，保存和恢复设备环境），笔和刷子（实线、空笔、实心刷、空刷，
 * 系统自带的几种），多边形、折线、贝塞尔曲线（16 位、32 位坐标），矩形、圆角矩形、椭圆，路径（BEGINPATH 到
 * FILLPATH / STROKEPATH），字（EXTTEXTOUTW，字体按 LOGFONT 的名字、大小、粗细、斜体，颜色、对齐），
 * 位图（STRETCHDIBITS、BITBLT、STRETCHBLT、SETDIBITSTODEVICE 里的 DIB：1、4、8、16、24、32 位，或者直接嵌的 PNG、JPEG）。
 * 不认的（裁剪区域、光栅操作、渐变填充、阴影线刷子、EMF+ 的记录）跳过；只有 EMF+、没有 GDI 记录的文件画不出东西。
 *
 * 坐标：记录里是逻辑坐标，先过世界变换，再按窗口、视口换到设备坐标；文件头的 frame（0.01 毫米）按参考设备
 * 换成设备坐标，就是图片框里显示的那一块。文件是不可信的输入：每条记录检查长度，越界的跳过，点数、记录数有上限
 */

export interface EmfColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export type EmfShape =
  | {
      kind: 'path';
      /** 路径数据（PATH_MOVE 这些），设备坐标 */
      data: number[];
      fill: EmfColor | null;
      stroke: { color: EmfColor; width: number } | null;
      evenOdd: boolean;
    }
  | {
      kind: 'text';
      text: string;
      /** 参考点（设备坐标），按 align、baseline 摆 */
      x: number;
      y: number;
      size: number;
      color: EmfColor;
      font: string;
      weight: number;
      italic: boolean;
      align: 'left' | 'center' | 'right';
      /** 参考点是基线（不然是字的顶上；bottom 是字的底下） */
      vertical: 'top' | 'baseline' | 'bottom';
    }
  | {
      kind: 'image';
      bytes: Uint8Array;
      mime: string;
      width: number;
      height: number;
      x: number;
      y: number;
      w: number;
      h: number;
    };

export interface EmfDrawing {
  /** 图片框显示的那一块（设备坐标） */
  frame: { x: number; y: number; w: number; h: number };
  shapes: EmfShape[];
}

const MAX_RECORDS = 500_000;
const MAX_POINTS = 2_000_000;

/** 是不是 EMF：第一条记录是文件头（类型 1），偏移 40 是 " EMF" */
export function isEmf(bytes: Uint8Array): boolean {
  if (bytes.length < 88) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(0, true) === 1 && view.getUint32(40, true) === 0x464d4520;
}

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

interface Pen {
  color: EmfColor;
  width: number;
  none: boolean;
}
interface Brush {
  color: EmfColor;
  none: boolean;
}
interface Font {
  height: number;
  weight: number;
  italic: boolean;
  face: string;
  escapement: number;
}

interface State {
  windowOrg: [number, number];
  windowExt: [number, number];
  viewportOrg: [number, number];
  viewportExt: [number, number];
  mapMode: number;
  world: Matrix;
  pen: Pen;
  brush: Brush;
  font: Font;
  textColor: EmfColor;
  textAlign: number;
  evenOdd: boolean;
}

const rgb = (r: number, g: number, b: number): EmfColor => ({ r: r / 255, g: g / 255, b: b / 255, a: 1 });
const BLACK = rgb(0, 0, 0);
const WHITE = rgb(255, 255, 255);

/** 系统自带的对象（SELECTOBJECT 的编号最高位是 1） */
function stockObject(index: number): { pen?: Pen; brush?: Brush } | null {
  switch (index) {
    case 0:
      return { brush: { color: WHITE, none: false } };
    case 1:
      return { brush: { color: rgb(192, 192, 192), none: false } };
    case 2:
      return { brush: { color: rgb(128, 128, 128), none: false } };
    case 3:
      return { brush: { color: rgb(64, 64, 64), none: false } };
    case 4:
      return { brush: { color: BLACK, none: false } };
    case 5:
      return { brush: { color: BLACK, none: true } };
    case 6:
      return { pen: { color: WHITE, width: 0, none: false } };
    case 7:
      return { pen: { color: BLACK, width: 0, none: false } };
    case 8:
      return { pen: { color: BLACK, width: 0, none: true } };
    default:
      return null;
  }
}

function multiply(a: Matrix, b: Matrix): Matrix {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}

/** 读一个 EMF；不是 EMF、读不出东西时返回 null */
export function readEmf(bytes: Uint8Array): EmfDrawing | null {
  if (!isEmf(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const i32 = (at: number): number => view.getInt32(at, true);
  const u32 = (at: number): number => view.getUint32(at, true);

  // 文件头：frame 是 0.01 毫米，参考设备的像素数和毫米数用来换算
  const frameMm = [i32(24), i32(28), i32(32), i32(36)];
  const devW = i32(72);
  const devH = i32(76);
  const mmW = i32(80);
  const mmH = i32(84);
  const pxPerMmX = mmW > 0 && devW > 0 ? devW / mmW : 96 / 25.4;
  const pxPerMmY = mmH > 0 && devH > 0 ? devH / mmH : 96 / 25.4;
  const frame = {
    x: (frameMm[0]! / 100) * pxPerMmX,
    y: (frameMm[1]! / 100) * pxPerMmY,
    w: ((frameMm[2]! - frameMm[0]!) / 100) * pxPerMmX,
    h: ((frameMm[3]! - frameMm[1]!) / 100) * pxPerMmY,
  };
  if (!(frame.w > 0) || !(frame.h > 0)) {
    // frame 没写对时用 bounds（设备坐标）
    frame.x = i32(8);
    frame.y = i32(12);
    frame.w = i32(16) - i32(8);
    frame.h = i32(20) - i32(12);
  }

  let state: State = {
    windowOrg: [0, 0],
    windowExt: [1, 1],
    viewportOrg: [0, 0],
    viewportExt: [1, 1],
    mapMode: 1,
    world: IDENTITY,
    pen: { color: BLACK, width: 0, none: false },
    brush: { color: WHITE, none: false },
    font: { height: 12, weight: 400, italic: false, face: '', escapement: 0 },
    textColor: BLACK,
    textAlign: 0,
    evenOdd: true,
  };
  const saved: State[] = [];
  const objects = new Map<number, { pen?: Pen; brush?: Brush; font?: Font }>();
  const shapes: EmfShape[] = [];
  let current: [number, number] = [0, 0];
  let pathData: number[] | null = null;
  let points = 0;

  /** 逻辑坐标 → 设备坐标 */
  const device = (x: number, y: number): [number, number] => {
    const w = state.world;
    const lx = x * w[0] + y * w[2] + w[4];
    const ly = x * w[1] + y * w[3] + w[5];
    if (state.mapMode === 7 || state.mapMode === 8) {
      const sx = state.windowExt[0] !== 0 ? state.viewportExt[0] / state.windowExt[0] : 1;
      const sy = state.windowExt[1] !== 0 ? state.viewportExt[1] / state.windowExt[1] : 1;
      return [
        (lx - state.windowOrg[0]) * sx + state.viewportOrg[0],
        (ly - state.windowOrg[1]) * sy + state.viewportOrg[1],
      ];
    }
    return [lx - state.windowOrg[0] + state.viewportOrg[0], ly - state.windowOrg[1] + state.viewportOrg[1]];
  };
  /** 逻辑长度 → 设备长度（按 x 方向的缩放） */
  const scale = (): number => {
    const [x0, y0] = device(0, 0);
    const [x1, y1] = device(1, 0);
    return Math.hypot(x1 - x0, y1 - y0) || 1;
  };
  const penStroke = (): { color: EmfColor; width: number } | null =>
    state.pen.none ? null : { color: state.pen.color, width: Math.max(1, state.pen.width * scale()) };
  const brushFill = (): EmfColor | null => (state.brush.none ? null : state.brush.color);
  const emit = (data: number[], closed: boolean, fill: boolean, stroke: boolean): void => {
    if (data.length === 0) return;
    const f = fill && closed ? brushFill() : null;
    const s = stroke ? penStroke() : null;
    if (!f && !s) return;
    shapes.push({ kind: 'path', data, fill: f, stroke: s, evenOdd: state.evenOdd });
  };
  const color = (at: number): EmfColor => rgb(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!);

  /** 读一串点（16 位或 32 位） */
  const readPoints = (at: number, count: number, small: boolean, end: number): [number, number][] | null => {
    const step = small ? 4 : 8;
    if (count < 0 || at + count * step > end || points + count > MAX_POINTS) return null;
    points += count;
    const out: [number, number][] = [];
    for (let i = 0; i < count; i++) {
      const p = at + i * step;
      const x = small ? view.getInt16(p, true) : i32(p);
      const y = small ? view.getInt16(p + 2, true) : i32(p + 4);
      out.push(device(x, y));
    }
    return out;
  };
  const target = (): number[] => pathData ?? [];
  const polyTo = (pts: [number, number][], kind: 'line' | 'bezier', data: number[]): void => {
    if (kind === 'line') {
      for (const p of pts) data.push(PATH_LINE, ...p);
      current = pts[pts.length - 1] ?? current;
    } else {
      for (let i = 0; i + 2 < pts.length; i += 3) data.push(PATH_CUBIC, ...pts[i]!, ...pts[i + 1]!, ...pts[i + 2]!);
      current = pts[pts.length - 1] ?? current;
    }
  };
  const rectPath = (l: number, t: number, r: number, b: number, rx = 0, ry = 0): number[] => {
    const corners = [device(l, t), device(r, t), device(r, b), device(l, b)];
    if (rx <= 0 || ry <= 0) {
      return [
        PATH_MOVE,
        ...corners[0]!,
        PATH_LINE,
        ...corners[1]!,
        PATH_LINE,
        ...corners[2]!,
        PATH_LINE,
        ...corners[3]!,
        PATH_CLOSE,
      ];
    }
    return ellipseLike(l, t, r, b, Math.min(rx, (r - l) / 2), Math.min(ry, (b - t) / 2));
  };
  /** 圆角矩形（半径为一半时就是椭圆）：四段直线加四个四分之一圆 */
  const ellipseLike = (l: number, t: number, r: number, b: number, rx: number, ry: number): number[] => {
    const k = 0.5522847498;
    const d: number[] = [];
    const P = (x: number, y: number) => device(x, y);
    d.push(PATH_MOVE, ...P(l + rx, t));
    d.push(PATH_LINE, ...P(r - rx, t));
    d.push(PATH_CUBIC, ...P(r - rx + rx * k, t), ...P(r, t + ry - ry * k), ...P(r, t + ry));
    d.push(PATH_LINE, ...P(r, b - ry));
    d.push(PATH_CUBIC, ...P(r, b - ry + ry * k), ...P(r - rx + rx * k, b), ...P(r - rx, b));
    d.push(PATH_LINE, ...P(l + rx, b));
    d.push(PATH_CUBIC, ...P(l + rx - rx * k, b), ...P(l, b - ry + ry * k), ...P(l, b - ry));
    d.push(PATH_LINE, ...P(l, t + ry));
    d.push(PATH_CUBIC, ...P(l, t + ry - ry * k), ...P(l + rx - rx * k, t), ...P(l + rx, t));
    d.push(PATH_CLOSE);
    return d;
  };

  /** 位图（DIB）→ PNG；直接嵌的 PNG、JPEG 原样用 */
  const dib = (
    bmiAt: number,
    bmiSize: number,
    bitsAt: number,
    bitsSize: number,
  ): { bytes: Uint8Array; mime: string; width: number; height: number } | null => {
    if (bmiSize < 40 || bmiAt + bmiSize > bytes.length || bitsAt + bitsSize > bytes.length) return null;
    const width = i32(bmiAt + 4);
    const rawHeight = i32(bmiAt + 8);
    const height = Math.abs(rawHeight);
    const bitCount = view.getUint16(bmiAt + 14, true);
    const compression = u32(bmiAt + 16);
    if (width <= 0 || height <= 0 || width * height > 50_000_000) return null;
    const bits = bytes.subarray(bitsAt, bitsAt + bitsSize);
    if (compression === 4 || compression === 5) {
      return { bytes: bits.slice(), mime: compression === 4 ? 'image/jpeg' : 'image/png', width, height };
    }
    if (compression !== 0 && compression !== 3) return null;
    const headerSize = u32(bmiAt);
    const used = u32(bmiAt + 32);
    const paletteCount = bitCount <= 8 ? used || 1 << bitCount : 0;
    const palette: [number, number, number][] = [];
    const paletteAt = bmiAt + headerSize + (compression === 3 && headerSize === 40 ? 12 : 0);
    for (let i = 0; i < paletteCount && paletteAt + i * 4 + 3 < bmiAt + bmiSize; i++) {
      const p = paletteAt + i * 4;
      palette.push([bytes[p + 2]!, bytes[p + 1]!, bytes[p]!]);
    }
    const stride = Math.ceil((width * bitCount) / 32) * 4;
    if (stride * height > bits.length) return null;
    const out = new Uint8Array(width * height * 4);
    // 带透明的 32 位：有一个像素的 alpha 不是 0 时才算透明度（不然当成不透明）
    let alphaUsed = false;
    if (bitCount === 32) for (let i = 3; i < bits.length; i += 4) if (bits[i] !== 0) alphaUsed = true;
    for (let y = 0; y < height; y++) {
      const row = rawHeight > 0 ? height - 1 - y : y;
      const src = row * stride;
      for (let x = 0; x < width; x++) {
        const o = (y * width + x) * 4;
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 255;
        if (bitCount === 24 || bitCount === 32) {
          const p = src + x * (bitCount / 8);
          b = bits[p]!;
          g = bits[p + 1]!;
          r = bits[p + 2]!;
          if (bitCount === 32 && alphaUsed) a = bits[p + 3]!;
        } else if (bitCount === 16) {
          const v = bits[src + x * 2]! | (bits[src + x * 2 + 1]! << 8);
          r = ((v >> 10) & 31) * 8.226;
          g = ((v >> 5) & 31) * 8.226;
          b = (v & 31) * 8.226;
        } else if (bitCount <= 8) {
          const bitPos = x * bitCount;
          const byte = bits[src + (bitPos >> 3)]!;
          const index = (byte >> (8 - bitCount - (bitPos & 7))) & ((1 << bitCount) - 1);
          [r, g, b] = palette[index] ?? [0, 0, 0];
        } else return null;
        out[o] = r;
        out[o + 1] = g;
        out[o + 2] = b;
        out[o + 3] = a;
      }
    }
    return { bytes: encodePng(width, height, out, 4), mime: 'image/png', width, height };
  };
  const image = (
    rec: number,
    end: number,
    x: number,
    y: number,
    w: number,
    h: number,
    bmi: number,
    cbBmi: number,
    bitsOff: number,
    cbBits: number,
  ): void => {
    if (cbBmi === 0 || cbBits === 0 || rec + bmi + cbBmi > end || rec + bitsOff + cbBits > end) return;
    const decoded = dib(rec + bmi, cbBmi, rec + bitsOff, cbBits);
    if (!decoded) return;
    const [x0, y0] = device(x, y);
    const [x1, y1] = device(x + w, y + h);
    shapes.push({
      kind: 'image',
      ...decoded,
      x: Math.min(x0, x1),
      y: Math.min(y0, y1),
      w: Math.abs(x1 - x0),
      h: Math.abs(y1 - y0),
    });
  };

  let at = 0;
  for (let count = 0; at + 8 <= bytes.length && count < MAX_RECORDS; count++) {
    const type = u32(at);
    const size = u32(at + 8 - 4);
    if (size < 8 || size % 4 !== 0 || at + size > bytes.length) break;
    const end = at + size;
    const p = at + 8;
    const has = (n: number): boolean => p + n <= end;
    switch (type) {
      case 14: // EOF
        at = bytes.length;
        continue;
      case 9: // SETWINDOWEXTEX
        if (has(8)) state.windowExt = [i32(p), i32(p + 4)];
        break;
      case 10: // SETWINDOWORGEX
        if (has(8)) state.windowOrg = [i32(p), i32(p + 4)];
        break;
      case 11: // SETVIEWPORTEXTEX
        if (has(8)) state.viewportExt = [i32(p), i32(p + 4)];
        break;
      case 12: // SETVIEWPORTORGEX
        if (has(8)) state.viewportOrg = [i32(p), i32(p + 4)];
        break;
      case 17: // SETMAPMODE
        if (has(4)) state.mapMode = u32(p);
        break;
      case 19: // SETPOLYFILLMODE：1 交替（奇偶），2 绕数
        if (has(4)) state.evenOdd = u32(p) !== 2;
        break;
      case 24: // SETTEXTCOLOR
        if (has(4)) state.textColor = color(p);
        break;
      case 22: // SETTEXTALIGN
        if (has(4)) state.textAlign = u32(p);
        break;
      case 33: // SAVEDC
        saved.push({ ...state });
        break;
      case 34: {
        // RESTOREDC：负数是往回第几个
        const n = has(4) ? i32(p) : -1;
        const index = n < 0 ? saved.length + n : n - 1;
        if (index >= 0 && index < saved.length) {
          state = saved[index]!;
          saved.length = index;
        }
        break;
      }
      case 35: // SETWORLDTRANSFORM
      case 36: {
        // MODIFYWORLDTRANSFORM
        if (!has(24)) break;
        const f = (k: number) => view.getFloat32(p + k * 4, true);
        const m: Matrix = [f(0), f(1), f(2), f(3), f(4), f(5)];
        if (!m.every(Number.isFinite)) break;
        if (type === 35) state.world = m;
        else {
          const mode = has(28) ? u32(p + 24) : 1;
          state.world =
            mode === 1 ? IDENTITY : mode === 2 ? multiply(m, state.world) : mode === 3 ? multiply(state.world, m) : m;
        }
        break;
      }
      case 38: // CREATEPEN
        if (has(20)) objects.set(u32(p), { pen: { none: u32(p + 4) === 5, width: i32(p + 8), color: color(p + 16) } });
        break;
      case 95: // EXTCREATEPEN
        if (has(36)) {
          const style = u32(p + 20);
          objects.set(u32(p), {
            pen: { none: (style & 0xf) === 5 || u32(p + 28) === 1, width: u32(p + 24), color: color(p + 32) },
          });
        }
        break;
      case 39: // CREATEBRUSHINDIRECT：0 实心，1 空，2 阴影线（按实心近似）
        if (has(16)) objects.set(u32(p), { brush: { none: u32(p + 4) === 1, color: color(p + 8) } });
        break;
      case 82: {
        // EXTCREATEFONTINDIRECTW
        if (!has(4 + 92)) break;
        const lf = p + 4;
        let face = '';
        for (let i = 0; i < 32; i++) {
          const c = view.getUint16(lf + 28 + i * 2, true);
          if (c === 0) break;
          face += String.fromCharCode(c);
        }
        objects.set(u32(p), {
          font: {
            height: i32(lf),
            escapement: i32(lf + 8),
            weight: i32(lf + 16) || 400,
            italic: bytes[lf + 20] !== 0,
            face,
          },
        });
        break;
      }
      case 37: {
        // SELECTOBJECT
        if (!has(4)) break;
        const id = u32(p);
        const obj: { pen?: Pen; brush?: Brush; font?: Font } | null | undefined =
          id & 0x80000000 ? stockObject(id & 0x7fffffff) : objects.get(id);
        if (obj?.pen) state.pen = obj.pen;
        if (obj?.brush) state.brush = obj.brush;
        if (obj?.font) state.font = obj.font;
        break;
      }
      case 40: // DELETEOBJECT
        if (has(4)) objects.delete(u32(p));
        break;
      case 27: // MOVETOEX
        if (has(8)) {
          current = device(i32(p), i32(p + 4));
          if (pathData) pathData.push(PATH_MOVE, ...current);
        }
        break;
      case 54: {
        // LINETO
        if (!has(8)) break;
        const to = device(i32(p), i32(p + 4));
        if (pathData) pathData.push(PATH_LINE, ...to);
        else emit([PATH_MOVE, ...current, PATH_LINE, ...to], false, false, true);
        current = to;
        break;
      }
      case 43: // RECTANGLE
      case 42: // ELLIPSE
      case 44: {
        // ROUNDRECT
        if (!has(16)) break;
        const [l, t, r, b] = [i32(p), i32(p + 4), i32(p + 8), i32(p + 12)];
        const data =
          type === 42
            ? ellipseLike(l, t, r, b, (r - l) / 2, (b - t) / 2)
            : type === 44 && has(24)
              ? rectPath(l, t, r, b, i32(p + 16) / 2, i32(p + 20) / 2)
              : rectPath(l, t, r, b);
        if (pathData) pathData.push(...data);
        else emit(data, true, true, true);
        break;
      }
      case 3: // POLYGON
      case 4: // POLYLINE
      case 2: // POLYBEZIER
      case 86: // POLYGON16
      case 87: // POLYLINE16
      case 88: {
        // POLYBEZIER16
        if (!has(20)) break;
        const small = type >= 86;
        const pts = readPoints(p + 20, u32(p + 16), small, end);
        if (!pts || pts.length === 0) break;
        const data: number[] = [PATH_MOVE, ...pts[0]!];
        polyTo(pts.slice(1), type === 2 || type === 88 ? 'bezier' : 'line', data);
        const closed = type === 3 || type === 86;
        if (closed) data.push(PATH_CLOSE);
        if (pathData) pathData.push(...data);
        else emit(data, closed, closed, true);
        break;
      }
      case 5: // POLYBEZIERTO
      case 6: // POLYLINETO
      case 89: // POLYBEZIERTO16
      case 90: {
        // POLYLINETO16
        if (!has(20)) break;
        const small = type >= 89;
        const pts = readPoints(p + 20, u32(p + 16), small, end);
        if (!pts || pts.length === 0) break;
        const kind = type === 5 || type === 89 ? 'bezier' : 'line';
        if (pathData) polyTo(pts, kind, pathData);
        else {
          const data: number[] = [PATH_MOVE, ...current];
          polyTo(pts, kind, data);
          emit(data, false, false, true);
        }
        break;
      }
      case 7: // POLYPOLYLINE
      case 8: // POLYPOLYGON
      case 91: // POLYPOLYLINE16
      case 92: {
        // POLYPOLYGON16
        if (!has(24)) break;
        const small = type >= 91;
        const polys = u32(p + 16);
        const total = u32(p + 20);
        if (polys > 100_000 || !has(24 + polys * 4)) break;
        const pts = readPoints(p + 24 + polys * 4, total, small, end);
        if (!pts) break;
        const closed = type === 8 || type === 92;
        const data: number[] = [];
        let k = 0;
        for (let i = 0; i < polys; i++) {
          const n = u32(p + 24 + i * 4);
          const part = pts.slice(k, k + n);
          k += n;
          if (part.length === 0) continue;
          data.push(PATH_MOVE, ...part[0]!);
          for (const q of part.slice(1)) data.push(PATH_LINE, ...q);
          if (closed) data.push(PATH_CLOSE);
        }
        if (pathData) pathData.push(...data);
        else emit(data, closed, closed, true);
        break;
      }
      case 59: // BEGINPATH
        pathData = [];
        break;
      case 61: // CLOSEFIGURE
        pathData?.push(PATH_CLOSE);
        break;
      case 68: // ABORTPATH
        pathData = null;
        break;
      case 60: // ENDPATH：路径留着等 FILLPATH 这些
        break;
      case 62: // FILLPATH
      case 63: // STROKEANDFILLPATH
      case 64: {
        // STROKEPATH
        const data = target();
        pathData = null;
        if (data.length === 0) break;
        // FILLPATH 时没闭合的子路径也当闭合的填
        emit(data, true, type !== 64, type !== 62);
        break;
      }
      case 67: // SELECTCLIPPATH：裁剪不做，路径丢掉
        pathData = null;
        break;
      case 84: {
        // EXTTEXTOUTW
        if (!has(68)) break;
        const refX = i32(p + 28);
        const refY = i32(p + 32);
        const chars = u32(p + 36);
        const offString = u32(p + 40);
        if (chars === 0 || chars > 100_000 || at + offString + chars * 2 > end) break;
        let text = '';
        for (let i = 0; i < chars; i++) text += String.fromCharCode(view.getUint16(at + offString + i * 2, true));
        text = text.replace(/\0/g, '');
        if (!text.trim()) break;
        const align = state.textAlign;
        const updateCp = (align & 1) !== 0;
        const [x, y] = updateCp ? current : device(refX, refY);
        const height = Math.abs(state.font.height) * scale() * (state.font.height > 0 ? 0.8 : 1);
        shapes.push({
          kind: 'text',
          text,
          x,
          y,
          size: Math.max(1, height || 12),
          color: state.textColor,
          font: state.font.face,
          weight: state.font.weight,
          italic: state.font.italic,
          align: (align & 6) === 6 ? 'center' : (align & 6) === 2 ? 'right' : 'left',
          vertical: (align & 24) === 24 ? 'baseline' : (align & 8) === 8 ? 'bottom' : 'top',
        });
        break;
      }
      case 81: // STRETCHDIBITS
        if (has(72))
          image(
            at,
            end,
            i32(p + 16),
            i32(p + 20),
            i32(p + 64),
            i32(p + 68),
            u32(p + 40),
            u32(p + 44),
            u32(p + 48),
            u32(p + 52),
          );
        break;
      case 80: // SETDIBITSTODEVICE
        if (has(68))
          image(
            at,
            end,
            i32(p + 16),
            i32(p + 20),
            i32(p + 32),
            i32(p + 36),
            u32(p + 40),
            u32(p + 44),
            u32(p + 48),
            u32(p + 52),
          );
        break;
      case 76: // BITBLT
      case 77: // STRETCHBLT
        if (has(92))
          image(
            at,
            end,
            i32(p + 16),
            i32(p + 20),
            i32(p + 24),
            i32(p + 28),
            u32(p + 76),
            u32(p + 80),
            u32(p + 84),
            u32(p + 88),
          );
        break;
      default:
        break;
    }
    at = end;
  }
  if (shapes.length === 0) return null;
  return { frame, shapes };
}
