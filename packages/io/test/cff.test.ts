import { describe, expect, it } from 'vitest';
import { FontFormatError, GlyphOutlines, buildSfnt, parseSfnt } from '../src/font/index';

// 依赖里没有 .otf 字体，这里按 CFF 规范现拼一个小字体。拿真字体对照过：本机 38 个 .otf、
// 字体集合里的 5 个 CFF 字体（其中 3 个是 CID 字体，中日韩那种），逐个字形和 CanvasKit 画的比，
// 外框差不到一个像素，像素差和 TrueType 字体一个水平（见 architecture.md"生成路径"）

/** 字形程序里的数 */
function num(v: number): number[] {
  if (v >= -107 && v <= 107) return [v + 139];
  if (v >= 108 && v <= 1131) return [247 + ((v - 108) >> 8), (v - 108) & 255];
  if (v >= -1131 && v <= -108) return [251 + ((-v - 108) >> 8), (-v - 108) & 255];
  return [28, (v >> 8) & 255, v & 255];
}

/** 一段字形程序：数和指令混着写，指令写成 { op } */
function cs(...items: (number | { op: number | [12, number] })[]): number[] {
  const out: number[] = [];
  for (const item of items) {
    if (typeof item === 'number') out.push(...num(item));
    else if (Array.isArray(item.op)) out.push(...item.op);
    else out.push(item.op);
  }
  return out;
}

const OP = {
  hstemhm: { op: 18 },
  hintmask: { op: 19 },
  rmoveto: { op: 21 },
  hmoveto: { op: 22 },
  rlineto: { op: 5 },
  hlineto: { op: 6 },
  vlineto: { op: 7 },
  rrcurveto: { op: 8 },
  hvcurveto: { op: 31 },
  callsubr: { op: 10 },
  callgsubr: { op: 29 },
  return: { op: 11 },
  endchar: { op: 14 },
  flex1: { op: [12, 37] as [12, number] },
};

/** INDEX：偏移一律用 4 个字节 */
function index(items: number[][]): number[] {
  if (items.length === 0) return [0, 0];
  const out = [(items.length >> 8) & 255, items.length & 255, 4];
  let offset = 1;
  const u32 = (v: number) => [(v >>> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
  out.push(...u32(offset));
  for (const item of items) {
    offset += item.length;
    out.push(...u32(offset));
  }
  for (const item of items) out.push(...item);
  return out;
}

/** 字典里的整数：一律 5 个字节，好提前算出字典多长 */
function int(v: number): number[] {
  return [29, (v >>> 24) & 255, (v >> 16) & 255, (v >> 8) & 255, v & 255];
}

interface CffSpec {
  glyphs: number[][];
  globalSubrs?: number[][];
  /** 普通字体是一组局部子程序；CID 字体每个字典一组 */
  localSubrs?: number[][][];
  /** CID 字体：每个字形用第几个字典（写成 FDSelect 的格式 3） */
  fdSelect?: number[];
}

/** 拼一个 CFF 表 */
function buildCff(spec: CffSpec): Uint8Array {
  const header = [1, 0, 4, 4];
  const names = index([[...'Test'].map((c) => c.charCodeAt(0))]);
  const strings = index([]);
  const globals = index(spec.globalSubrs ?? []);
  const charStrings = index(spec.glyphs);
  const locals = spec.localSubrs ?? [[]];
  const cid = spec.fdSelect !== undefined;

  // 先按占位的长度算布局：顶层字典里的数都是 5 个字节，长度不随数值变
  const topDict = (
    charStringsAt: number,
    privateSize: number,
    privateAt: number,
    fdArrayAt: number,
    fdSelectAt: number,
  ) =>
    cid
      ? [
          ...int(0),
          ...int(0),
          ...int(0),
          12,
          30, // ROS
          ...int(charStringsAt),
          17,
          ...int(fdArrayAt),
          12,
          36,
          ...int(fdSelectAt),
          12,
          37,
        ]
      : [...int(charStringsAt), 17, ...int(privateSize), ...int(privateAt), 18];
  const topLength = index([topDict(0, 0, 0, 0, 0)]).length;
  const start = header.length + names.length + topLength + strings.length + globals.length;
  const charStringsAt = start;
  let at = charStringsAt + charStrings.length;

  // 私有字典（只有 Subrs，偏移相对私有字典本身，紧跟在它后面）和它的局部子程序
  const privates: { dict: number[]; subrs: number[]; at: number }[] = [];
  for (const subrs of locals) {
    const dict = subrs.length > 0 ? [...int(6), 19] : [];
    privates.push({ dict, subrs: subrs.length > 0 ? index(subrs) : [], at });
    at += dict.length + (subrs.length > 0 ? index(subrs).length : 0);
  }

  let tail: number[] = [];
  let top: number[];
  if (cid) {
    const fdDicts = privates.map((p) => [...int(p.dict.length), ...int(p.at), 18]);
    const fdArray = index(fdDicts);
    const fdArrayAt = at;
    const fdSelectAt = fdArrayAt + fdArray.length;
    // 格式 3：每段 [起始字形, 字典]，最后一个哨兵
    const ranges: number[] = [];
    let count = 0;
    spec.fdSelect!.forEach((fd, glyph) => {
      if (glyph === 0 || spec.fdSelect![glyph - 1] !== fd) {
        ranges.push((glyph >> 8) & 255, glyph & 255, fd);
        count++;
      }
    });
    const n = spec.fdSelect!.length;
    tail = [...fdArray, 3, (count >> 8) & 255, count & 255, ...ranges, (n >> 8) & 255, n & 255];
    top = topDict(charStringsAt, 0, 0, fdArrayAt, fdSelectAt);
  } else {
    top = topDict(charStringsAt, privates[0]!.dict.length, privates[0]!.at, 0, 0);
  }

  const out = [...header, ...names, ...index([top]), ...strings, ...globals, ...charStrings];
  for (const p of privates) out.push(...p.dict, ...p.subrs);
  out.push(...tail);
  return new Uint8Array(out);
}

/** 拼一个只有 CFF 轮廓和必需的几张表的 OpenType 字体 */
function buildOtf(cff: Uint8Array, numGlyphs: number): Uint8Array {
  const head = new Uint8Array(54);
  new DataView(head.buffer).setUint16(18, 1000);
  const hhea = new Uint8Array(36);
  new DataView(hhea.buffer).setUint16(34, 1);
  const maxp = new Uint8Array(6);
  new DataView(maxp.buffer).setUint16(4, numGlyphs);
  const hmtx = new Uint8Array(4);
  new DataView(hmtx.buffer).setUint16(0, 600);
  return buildSfnt(0x4f54544f, [
    { tag: 'CFF ', data: cff },
    { tag: 'head', data: head },
    { tag: 'hhea', data: hhea },
    { tag: 'maxp', data: maxp },
    { tag: 'hmtx', data: hmtx },
  ]);
}

function outlines(spec: CffSpec): GlyphOutlines {
  const font = parseSfnt(buildOtf(buildCff(spec), spec.glyphs.length));
  expect(font.outlines).toBe('cff');
  return new GlyphOutlines(font);
}

/** 路径数据按段拆开、坐标换回字体单位，方便比较 */
function segments(data: number[]): (string | number)[][] {
  const arity: Record<number, number> = { 0: 2, 1: 2, 2: 6, 3: 4, 4: 0 };
  const names: Record<number, string> = { 0: 'M', 1: 'L', 2: 'C', 3: 'Q', 4: 'Z' };
  const out: (string | number)[][] = [];
  for (let i = 0; i < data.length;) {
    const verb = data[i++]!;
    const n = arity[verb]!;
    out.push([names[verb]!, ...data.slice(i, i + n).map((v) => Math.round(v * 1000 * 100) / 100)]);
    i += n;
  }
  return out;
}

describe('CFF 字体的字形轮廓', () => {
  it('直线、曲线、局部和全局子程序、提示掩码、字宽参数', () => {
    const o = outlines({
      glyphs: [
        cs(OP.endchar),
        // 字宽 50 在第一个指令前面，要丢掉；一个 500 见方的正方形
        cs(50, 100, 100, OP.rmoveto, 500, OP.hlineto, 500, OP.vlineto, -500, OP.hlineto, OP.endchar),
        // 两个提示（hstemhm 四个参数），hintmask 后面跟一个掩码字节（0xc0 刚好又是"数"的范围，跳错了会读歪）；
        // 曲线放在局部子程序（编号 0 - 107）和全局子程序里，endchar 在全局子程序里
        [
          ...cs(0, 10, 200, 10, OP.hstemhm, OP.hintmask),
          0xc0,
          ...cs(0, 0, OP.rmoveto, -107, OP.callsubr, -107, OP.callgsubr),
        ],
        // hvcurveto：横着出去、竖着进来，最后一条多一个参数
        cs(0, 0, OP.rmoveto, 100, 50, 50, 100, 100, 50, 50, 100, 20, OP.hvcurveto, OP.endchar),
      ],
      localSubrs: [[cs(100, 0, 100, 100, 0, 100, OP.rrcurveto, OP.return)]],
      globalSubrs: [cs(-200, 0, OP.rlineto, OP.endchar)],
    });
    expect(segments(o.get(0))).toEqual([]);
    expect(segments(o.get(1))).toEqual([['M', 100, 100], ['L', 600, 100], ['L', 600, 600], ['L', 100, 600], ['Z']]);
    expect(segments(o.get(2))).toEqual([['M', 0, 0], ['C', 100, 0, 200, 100, 200, 200], ['L', 0, 200], ['Z']]);
    expect(segments(o.get(3))).toEqual([
      ['M', 0, 0],
      ['C', 100, 0, 150, 50, 150, 150],
      ['C', 150, 250, 200, 300, 300, 320],
      ['Z'],
    ]);
    // 超出范围的字形是空的
    expect(o.get(99)).toEqual([]);
  });

  it('flex1：最后一个参数按走得远的方向算', () => {
    const o = outlines({
      glyphs: [
        cs(OP.endchar),
        cs(0, 0, OP.rmoveto, 100, 10, 100, 10, 100, 0, 100, 0, 100, -10, 100, OP.flex1, OP.endchar),
      ],
    });
    // 横向一共走了 500，最后一个参数是横的，纵向回到起点
    expect(segments(o.get(1))).toEqual([
      ['M', 0, 0],
      ['C', 100, 10, 200, 20, 300, 20],
      ['C', 400, 20, 500, 10, 600, 0],
      ['Z'],
    ]);
  });

  it('CID 字体：每个字形用自己那个字典的局部子程序', () => {
    const o = outlines({
      glyphs: [
        cs(OP.endchar),
        cs(0, 0, OP.rmoveto, -107, OP.callsubr, OP.endchar),
        cs(0, 0, OP.rmoveto, -107, OP.callsubr, OP.endchar),
      ],
      fdSelect: [0, 0, 1],
      localSubrs: [[cs(100, OP.hlineto, OP.return)], [cs(300, OP.vlineto, OP.return)]],
    });
    expect(segments(o.get(1))).toEqual([['M', 0, 0], ['L', 100, 0], ['Z']]);
    expect(segments(o.get(2))).toEqual([['M', 0, 0], ['L', 0, 300], ['Z']]);
  });

  it('坏数据报错而不是崩溃或卡住', () => {
    // 子程序调自己：套得太深
    const recursive = outlines({
      glyphs: [cs(OP.endchar), cs(0, 0, OP.rmoveto, -107, OP.callsubr, OP.endchar)],
      localSubrs: [[cs(-107, OP.callsubr, OP.return)]],
    });
    expect(() => recursive.get(1)).toThrow(FontFormatError);
    // 子程序编号越界
    const badSubr = outlines({ glyphs: [cs(OP.endchar), cs(5, OP.callgsubr, OP.endchar)] });
    expect(() => badSubr.get(1)).toThrow(FontFormatError);
    // 栈超过 48 个
    const overflow = outlines({ glyphs: [cs(OP.endchar), cs(...Array<number>(60).fill(1), OP.rlineto, OP.endchar)] });
    expect(() => overflow.get(1)).toThrow(FontFormatError);
    // 数被截断
    const truncated = outlines({ glyphs: [cs(OP.endchar), [255, 0, 1]] });
    expect(() => truncated.get(1)).toThrow(FontFormatError);
    // CFF 表本身被截断：建对象时就报错
    const cff = buildCff({ glyphs: [cs(OP.endchar), cs(0, 0, OP.rmoveto, OP.endchar)] });
    const font = parseSfnt(buildOtf(cff.slice(0, 20), 2));
    expect(() => new GlyphOutlines(font)).toThrow(FontFormatError);
  });
});
