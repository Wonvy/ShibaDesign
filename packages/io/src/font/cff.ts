import { FontFormatError, type SfntFont } from './sfnt';

/**
 * 从 OpenType/CFF 字体（.otf 常见的那种，轮廓存在 CFF 表里）读出字形的轮廓，用于文字转轮廓。
 * 输出和 glyf.ts 一样：以字号为 1 个单位、y 向上，编码同导入器的路径数据（0 移动、1 直线、2 三次曲线、4 闭合）。
 *
 * 做法：解析 CFF 表（头、名字、顶层字典、字符串、全局子程序、字形程序、私有字典和它的局部子程序；
 * CID 字体还有 FDArray / FDSelect，每个字形用自己那个字典的局部子程序），再执行 Type 2 字形程序。
 * 提示（hstem、vstem、hintmask 这些）不影响轮廓，只按规矩跳过它们的参数和字节。
 * 字体按不可信输入处理：越界、栈太深、子程序套得太深、指令太多时抛 FontFormatError。
 * 不支持 CFF2（可变字体的那一版）
 */
export class CffOutlines {
  private readonly data: Uint8Array;
  private readonly charStrings: Index;
  private readonly globalSubrs: Index;
  /** 每个字形用哪组局部子程序（CID 字体按 FDSelect，普通字体都是第 0 组） */
  private readonly localSubrs: Index[];
  private readonly fdSelect: ((glyph: number) => number) | null;
  private readonly scale: number;
  private readonly cache = new Map<number, number[]>();

  constructor(font: SfntFont) {
    const table = font.tables.get('CFF ');
    if (!table) throw new FontFormatError('no CFF table');
    this.data = font.bytes.subarray(table.offset, table.offset + table.length);
    const data = this.data;
    if (data.length < 4 || data[0] !== 1) throw new FontFormatError('unsupported CFF version');
    const names = readIndex(data, data[2]!);
    const topDicts = readIndex(data, names.end);
    const strings = readIndex(data, topDicts.end);
    this.globalSubrs = readIndex(data, strings.end);
    if (topDicts.count < 1) throw new FontFormatError('no top dict');
    const top = parseDict(data, ...topDicts.range(0));
    const charStringsAt = number(top, 17);
    if (charStringsAt === null) throw new FontFormatError('no CharStrings');
    if ((top.get(1206)?.[0] ?? 2) !== 2) throw new FontFormatError('only Type 2 charstrings are supported');
    this.charStrings = readIndex(data, charStringsAt);
    // 字形坐标按字体单位：一般是 FontMatrix 的倒数（默认 1000），和 head 表里的 unitsPerEm 一致
    this.scale = 1 / (font.unitsPerEm || 1000);

    const privateSubrs = (dict: Dict): Index => {
      const priv = dict.get(18);
      if (!priv || priv.length < 2) return EMPTY_INDEX;
      const [size, offset] = [priv[0]!, priv[1]!];
      if (offset < 0 || size < 0 || offset + size > data.length) throw new FontFormatError('bad Private');
      const privateDict = parseDict(data, offset, offset + size);
      const subrs = number(privateDict, 19);
      return subrs === null ? EMPTY_INDEX : readIndex(data, offset + subrs);
    };

    if (top.has(1230)) {
      // CID 字体：每个字形按 FDSelect 找它的字典，用那个字典的私有字典里的局部子程序
      const fdArrayAt = number(top, 1236);
      const fdSelectAt = number(top, 1237);
      if (fdArrayAt === null || fdSelectAt === null) throw new FontFormatError('bad CID font');
      const fdArray = readIndex(data, fdArrayAt);
      this.localSubrs = [];
      for (let i = 0; i < fdArray.count; i++) this.localSubrs.push(privateSubrs(parseDict(data, ...fdArray.range(i))));
      this.fdSelect = readFdSelect(data, fdSelectAt, this.charStrings.count);
    } else {
      this.localSubrs = [privateSubrs(top)];
      this.fdSelect = null;
    }
  }

  /** 一个字形的轮廓；编号超出范围时是空的 */
  get(glyph: number): number[] {
    let outline = this.cache.get(glyph);
    if (!outline) {
      outline = glyph >= 0 && glyph < this.charStrings.count ? this.run(glyph) : [];
      this.cache.set(glyph, outline);
    }
    return outline;
  }

  /** 执行一个字形程序 */
  private run(glyph: number): number[] {
    const { data, scale } = this;
    const fd = this.fdSelect ? this.fdSelect(glyph) : 0;
    const local = this.localSubrs[fd] ?? EMPTY_INDEX;
    const out: number[] = [];
    const stack: number[] = [];
    let x = 0;
    let y = 0;
    let stems = 0;
    let open = false;
    let budget = MAX_OPERATIONS;
    let widthSeen = false;

    const moveTo = (dx: number, dy: number): void => {
      if (open) out.push(4);
      x += dx;
      y += dy;
      out.push(0, x * scale, y * scale);
      open = true;
    };
    const lineTo = (dx: number, dy: number): void => {
      x += dx;
      y += dy;
      out.push(1, x * scale, y * scale);
    };
    const curveTo = (dx1: number, dy1: number, dx2: number, dy2: number, dx3: number, dy3: number): void => {
      const x1 = x + dx1;
      const y1 = y + dy1;
      const x2 = x1 + dx2;
      const y2 = y1 + dy2;
      x = x2 + dx3;
      y = y2 + dy3;
      out.push(2, x1 * scale, y1 * scale, x2 * scale, y2 * scale, x * scale, y * scale);
    };
    /** 第一个清栈的指令前面可能多一个参数（字宽），轮廓用不到，丢掉 */
    const dropWidth = (expectedEven: boolean): void => {
      if (widthSeen) return;
      widthSeen = true;
      if (stack.length % 2 === (expectedEven ? 1 : 0)) stack.shift();
    };

    const exec = (code: Uint8Array, depth: number): boolean => {
      if (depth > MAX_SUBR_DEPTH) throw new FontFormatError('subroutines nested too deep');
      let i = 0;
      while (i < code.length) {
        if (--budget < 0) throw new FontFormatError('charstring too long');
        const b0 = code[i++]!;
        if (b0 >= 32 || b0 === 28) {
          // 数
          let value: number;
          if (b0 === 28) {
            if (i + 2 > code.length) throw new FontFormatError('bad charstring');
            value = ((code[i]! << 24) >> 16) | code[i + 1]!;
            i += 2;
          } else if (b0 <= 246) value = b0 - 139;
          else if (b0 <= 250) value = (b0 - 247) * 256 + code[i++]! + 108;
          else if (b0 <= 254) value = -(b0 - 251) * 256 - code[i++]! - 108;
          else {
            if (i + 4 > code.length) throw new FontFormatError('bad charstring');
            value = ((code[i]! << 24) | (code[i + 1]! << 16) | (code[i + 2]! << 8) | code[i + 3]!) / 65536;
            i += 4;
          }
          if (stack.length >= MAX_STACK) throw new FontFormatError('charstring stack overflow');
          stack.push(value);
          continue;
        }
        switch (b0) {
          case 1: // hstem
          case 3: // vstem
          case 18: // hstemhm
          case 23: // vstemhm
            dropWidth(true);
            stems += stack.length >> 1;
            stack.length = 0;
            break;
          case 19: // hintmask
          case 20: // cntrmask：前面的参数是隐含的 vstem，后面跟着按提示数算的掩码字节
            dropWidth(true);
            stems += stack.length >> 1;
            stack.length = 0;
            i += (stems + 7) >> 3;
            break;
          case 21: // rmoveto
            dropWidth(true);
            moveTo(stack[0] ?? 0, stack[1] ?? 0);
            stack.length = 0;
            break;
          case 22: // hmoveto
            dropWidth(false);
            moveTo(stack[0] ?? 0, 0);
            stack.length = 0;
            break;
          case 4: // vmoveto
            dropWidth(false);
            moveTo(0, stack[0] ?? 0);
            stack.length = 0;
            break;
          case 5: // rlineto
            for (let k = 0; k + 1 < stack.length; k += 2) lineTo(stack[k]!, stack[k + 1]!);
            stack.length = 0;
            break;
          case 6: // hlineto
          case 7: {
            // vlineto：横竖交替
            let horizontal = b0 === 6;
            for (const d of stack) {
              if (horizontal) lineTo(d, 0);
              else lineTo(0, d);
              horizontal = !horizontal;
            }
            stack.length = 0;
            break;
          }
          case 8: // rrcurveto
            for (let k = 0; k + 5 < stack.length; k += 6) {
              curveTo(stack[k]!, stack[k + 1]!, stack[k + 2]!, stack[k + 3]!, stack[k + 4]!, stack[k + 5]!);
            }
            stack.length = 0;
            break;
          case 24: {
            // rcurveline：几条曲线，最后一条直线
            let k = 0;
            for (; k + 7 < stack.length; k += 6) {
              curveTo(stack[k]!, stack[k + 1]!, stack[k + 2]!, stack[k + 3]!, stack[k + 4]!, stack[k + 5]!);
            }
            lineTo(stack[k] ?? 0, stack[k + 1] ?? 0);
            stack.length = 0;
            break;
          }
          case 25: {
            // rlinecurve：几条直线，最后一条曲线
            let k = 0;
            for (; k + 7 < stack.length; k += 2) lineTo(stack[k]!, stack[k + 1]!);
            curveTo(stack[k]!, stack[k + 1]!, stack[k + 2]!, stack[k + 3]!, stack[k + 4]!, stack[k + 5]!);
            stack.length = 0;
            break;
          }
          case 26: {
            // vvcurveto
            let k = 0;
            let dx1 = 0;
            if (stack.length % 4 === 1) dx1 = stack[k++]!;
            for (; k + 3 < stack.length; k += 4) {
              curveTo(dx1, stack[k]!, stack[k + 1]!, stack[k + 2]!, 0, stack[k + 3]!);
              dx1 = 0;
            }
            stack.length = 0;
            break;
          }
          case 27: {
            // hhcurveto
            let k = 0;
            let dy1 = 0;
            if (stack.length % 4 === 1) dy1 = stack[k++]!;
            for (; k + 3 < stack.length; k += 4) {
              curveTo(stack[k]!, dy1, stack[k + 1]!, stack[k + 2]!, stack[k + 3]!, 0);
              dy1 = 0;
            }
            stack.length = 0;
            break;
          }
          case 30: // vhcurveto
          case 31: {
            // hvcurveto：开头横（竖）着出去，交替；最后剩一个参数时是最后一条的另一个方向
            let horizontal = b0 === 31;
            let k = 0;
            while (k + 3 < stack.length) {
              const last = stack.length - k === 5;
              const extra = last ? stack[k + 4]! : 0;
              if (horizontal) curveTo(stack[k]!, 0, stack[k + 1]!, stack[k + 2]!, extra, stack[k + 3]!);
              else curveTo(0, stack[k]!, stack[k + 1]!, stack[k + 2]!, stack[k + 3]!, extra);
              k += last ? 5 : 4;
              horizontal = !horizontal;
            }
            stack.length = 0;
            break;
          }
          case 10: // callsubr
          case 29: {
            // callgsubr
            const subrs = b0 === 10 ? local : this.globalSubrs;
            const index = (stack.pop() ?? 0) + bias(subrs.count);
            if (!(index >= 0 && index < subrs.count)) throw new FontFormatError('bad subroutine');
            if (exec(data.subarray(...subrs.range(index)), depth + 1)) return true;
            break;
          }
          case 11: // return
            return false;
          case 14: // endchar（带四个参数的老式重音组合不认，轮廓只画基字）
            dropWidth(true);
            if (open) out.push(4);
            open = false;
            stack.length = 0;
            return true;
          case 12: {
            const op = code[i++];
            const s = stack;
            if (op === 35) {
              // flex
              curveTo(s[0]!, s[1]!, s[2]!, s[3]!, s[4]!, s[5]!);
              curveTo(s[6]!, s[7]!, s[8]!, s[9]!, s[10]!, s[11]!);
            } else if (op === 34) {
              // hflex
              curveTo(s[0]!, 0, s[1]!, s[2]!, s[3]!, 0);
              curveTo(s[4]!, 0, s[5]!, -s[2]!, s[6]!, 0);
            } else if (op === 36) {
              // hflex1
              curveTo(s[0]!, s[1]!, s[2]!, s[3]!, s[4]!, 0);
              curveTo(s[5]!, 0, s[6]!, s[7]!, s[8]!, -(s[1]! + s[3]! + s[7]!));
            } else if (op === 37) {
              // flex1：最后一个参数是横还是竖，看前五对加起来哪个方向走得远
              const dx = s[0]! + s[2]! + s[4]! + s[6]! + s[8]!;
              const dy = s[1]! + s[3]! + s[5]! + s[7]! + s[9]!;
              curveTo(s[0]!, s[1]!, s[2]!, s[3]!, s[4]!, s[5]!);
              if (Math.abs(dx) > Math.abs(dy)) curveTo(s[6]!, s[7]!, s[8]!, s[9]!, s[10]!, -dy);
              else curveTo(s[6]!, s[7]!, s[8]!, s[9]!, -dx, s[10]!);
            }
            // 算术、存取这些很少用的指令不认：清栈继续
            stack.length = 0;
            break;
          }
          default:
            // 保留的指令：清栈继续
            stack.length = 0;
        }
      }
      return false;
    };

    exec(data.subarray(...this.charStrings.range(glyph)), 0);
    if (open) out.push(4);
    if (out.some((v) => !Number.isFinite(v))) throw new FontFormatError('bad charstring numbers');
    return out;
  }
}

/** 一个字形程序最多执行多少条指令、子程序最多套几层、栈最多多深（Type 2 规范是 48） */
const MAX_OPERATIONS = 200_000;
const MAX_SUBR_DEPTH = 10;
const MAX_STACK = 48;

/** 子程序编号的偏移，按子程序的个数定（Type 2 规范） */
function bias(count: number): number {
  return count < 1240 ? 107 : count < 33900 ? 1131 : 32768;
}

interface Index {
  count: number;
  /** 紧接着这个 INDEX 的位置 */
  end: number;
  /** 第 i 项的 [开始, 结束) */
  range(i: number): [number, number];
}

const EMPTY_INDEX: Index = {
  count: 0,
  end: 0,
  range: () => {
    throw new FontFormatError('empty index');
  },
};

/** 读一个 INDEX（计数、偏移的字节数、count + 1 个偏移、数据） */
function readIndex(data: Uint8Array, at: number): Index {
  if (at < 0 || at + 2 > data.length) throw new FontFormatError('INDEX out of range');
  const count = (data[at]! << 8) | data[at + 1]!;
  if (count === 0) return { ...EMPTY_INDEX, end: at + 2 };
  const offSize = data[at + 2]!;
  if (offSize < 1 || offSize > 4) throw new FontFormatError('bad INDEX offSize');
  const offsets = at + 3;
  const base = offsets + (count + 1) * offSize - 1;
  if (base > data.length) throw new FontFormatError('INDEX out of range');
  const offset = (i: number): number => {
    let v = 0;
    for (let k = 0; k < offSize; k++) v = v * 256 + data[offsets + i * offSize + k]!;
    return base + v;
  };
  const end = offset(count);
  if (end > data.length) throw new FontFormatError('INDEX out of range');
  return {
    count,
    end,
    range(i) {
      const start = offset(i);
      const stop = offset(i + 1);
      if (start > stop || stop > end || start < base + 1) throw new FontFormatError('bad INDEX entry');
      return [start, stop];
    },
  };
}

/** 字典：指令 → 参数。两字节的指令（12 x）记成 1200 + x */
type Dict = Map<number, number[]>;

function parseDict(data: Uint8Array, start: number, end: number): Dict {
  if (start < 0 || end > data.length || start > end) throw new FontFormatError('DICT out of range');
  const dict: Dict = new Map();
  let operands: number[] = [];
  let i = start;
  while (i < end) {
    const b0 = data[i++]!;
    if (b0 <= 21) {
      const op = b0 === 12 ? 1200 + data[i++]! : b0;
      dict.set(op, operands);
      operands = [];
    } else if (b0 === 28) {
      operands.push(((data[i]! << 24) >> 16) | data[i + 1]!);
      i += 2;
    } else if (b0 === 29) {
      operands.push((data[i]! << 24) | (data[i + 1]! << 16) | (data[i + 2]! << 8) | data[i + 3]!);
      i += 4;
    } else if (b0 === 30) {
      // 实数：每个字节两个半字节，0xf 结束
      let text = '';
      for (let done = false; !done && i < end;) {
        const byte = data[i++]!;
        for (const nibble of [byte >> 4, byte & 15]) {
          if (nibble === 15) {
            done = true;
            break;
          }
          text += nibble <= 9 ? String(nibble) : ['.', 'E', 'E-', '', '-'][nibble - 10];
        }
      }
      operands.push(Number(text) || 0);
    } else if (b0 >= 32 && b0 <= 246) operands.push(b0 - 139);
    else if (b0 >= 247 && b0 <= 250) operands.push((b0 - 247) * 256 + data[i++]! + 108);
    else if (b0 >= 251 && b0 <= 254) operands.push(-(b0 - 251) * 256 - data[i++]! - 108);
    if (operands.length > 48) throw new FontFormatError('DICT operand overflow');
  }
  return dict;
}

function number(dict: Dict, op: number): number | null {
  const v = dict.get(op);
  return v && v.length > 0 ? v[v.length - 1]! : null;
}

/** CID 字体的 FDSelect：格式 0 是每个字形一个字节，格式 3 是一段段区间 */
function readFdSelect(data: Uint8Array, at: number, glyphs: number): (glyph: number) => number {
  if (at < 0 || at >= data.length) throw new FontFormatError('bad FDSelect');
  const format = data[at];
  if (format === 0) {
    if (at + 1 + glyphs > data.length) throw new FontFormatError('bad FDSelect');
    return (glyph) => data[at + 1 + glyph] ?? 0;
  }
  if (format === 3) {
    const count = (data[at + 1]! << 8) | data[at + 2]!;
    if (at + 3 + count * 3 + 2 > data.length) throw new FontFormatError('bad FDSelect');
    const firsts: number[] = [];
    const fds: number[] = [];
    for (let k = 0; k < count; k++) {
      const p = at + 3 + k * 3;
      firsts.push((data[p]! << 8) | data[p + 1]!);
      fds.push(data[p + 2]!);
    }
    return (glyph) => {
      let fd = 0;
      for (let k = 0; k < count && firsts[k]! <= glyph; k++) fd = fds[k]!;
      return fd;
    };
  }
  throw new FontFormatError('unsupported FDSelect format');
}
