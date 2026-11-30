import { FontFormatError, buildSfnt, parseSfnt, toSfnt } from './sfnt';

/**
 * 读字体文件里的名字和样式：用户自己加的字体文件、本机字体（系统给的往往是整个字体集合 .ttc）。
 *
 * 文档里的文字按家族名找字体，每个家族里按字重和正斜体分开。字体文件自己的分法更细（同一个家族里还有窄体、
 * 宽体、不同的光学尺寸），这些我们并成"家族名 + 变体"当作另一个家族，比如 Helvetica Neue 的 Condensed Bold
 * 是 "Helvetica Neue Condensed" 家族的 700。
 *
 * 字体文件来自用户，按不可信输入处理：读不了时抛 FontFormatError。
 */

export interface FontFaceInfo {
  /** 在字体集合（.ttc）里是第几个；单个字体文件是 0 */
  index: number;
  /** 我们用的家族名（已经并进了变体，见 parseFontStyle） */
  family: string;
  /** 字体文件里写的家族名（优先"排版用的家族名"，名字表 16 号） */
  fileFamily: string;
  /** 字体文件里写的样式名，比如 "Bold Italic" */
  style: string;
  postscriptName: string;
  /** 家族名的其他写法（中文系统上的"微软雅黑"这种本地化的名字），打开别的文件时按它们也能认出来 */
  aliases: string[];
  weight: number;
  italic: boolean;
  /** 可变字体（有 fvar 表）：我们只用它默认的那个样子 */
  variable: boolean;
}

const TTC = 0x74746366; // 'ttcf'
const NAME_TAG = 0x6e616d65; // 'name'
/** 一个字体集合里最多认多少个字体（系统的苹方是十几个，留足余量） */
const MAX_COLLECTION = 256;

/** 字体文件里的每个字体（.ttc 里有好几个）。不是 TrueType / OpenType / WOFF 时抛错 */
export function readFontFaces(input: Uint8Array): FontFaceInfo[] {
  const bytes = unwrap(input);
  const offsets = collectionOffsets(bytes);
  if (!offsets) return [faceInfo(bytes, 0)];
  const out: FontFaceInfo[] = [];
  offsets.forEach((_, index) => {
    try {
      out.push(faceInfo(extractFace(bytes, index), index));
    } catch (error) {
      // 集合里有一个读不了的，别的照样用
      if (!(error instanceof FontFormatError)) throw error;
    }
  });
  if (out.length === 0) throw new FontFormatError('no usable face in collection');
  return out;
}

/** 字体集合里第几个字体拆成单独的字体文件；不是集合时原样返回（WOFF 先解开） */
export function extractFace(input: Uint8Array, index: number): Uint8Array {
  const bytes = unwrap(input);
  const offsets = collectionOffsets(bytes);
  if (!offsets) return bytes;
  const start = offsets[index];
  if (start === undefined) throw new FontFormatError('no such face in collection');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (start + 12 > bytes.length) throw new FontFormatError('bad collection offset');
  const flavor = view.getUint32(start);
  const count = view.getUint16(start + 4);
  const tables: { tag: string; data: Uint8Array }[] = [];
  for (let i = 0; i < count; i++) {
    const at = start + 12 + i * 16;
    if (at + 16 > bytes.length) throw new FontFormatError('bad table directory');
    const tag = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
    const offset = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    if (offset + length > bytes.length) throw new FontFormatError('table out of range');
    // DSIG 是整个集合的签名，拆出来以后对不上了，去掉
    if (tag === 'DSIG') continue;
    tables.push({ tag, data: bytes.slice(offset, offset + length) });
  }
  return buildSfnt(flavor, tables);
}

/**
 * 字形轮廓是什么格式：TrueType（glyf）、CFF、CFF2；都没有时 null。没有的字体排版引擎画不出来，
 * 比如 macOS 26 的苹方（轮廓在苹果自己的 hvgl 表里）、只有位图的表情字体。只看单个字体文件（先拆开集合）
 */
export function outlineFormat(input: Uint8Array): 'truetype' | 'cff' | 'cff2' | null {
  const bytes = toSfnt(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tags = new Set<string>();
  const count = view.getUint16(4);
  for (let i = 0; i < count && 16 + i * 16 <= bytes.length; i++) {
    const at = 12 + i * 16;
    tags.add(String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!));
  }
  if (tags.has('glyf') && tags.has('loca')) return 'truetype';
  if (tags.has('CFF ')) return 'cff';
  if (tags.has('CFF2')) return 'cff2';
  return null;
}

/** 按 PostScript 名找集合里的那个字体；找不到时 -1。不是集合时总是 0 */
export function findFaceIndex(input: Uint8Array, postscriptName: string): number {
  const bytes = unwrap(input);
  const offsets = collectionOffsets(bytes);
  if (!offsets) return 0;
  const safe = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, '');
  const wanted = safe(postscriptName);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // 直接在集合里读每个字体的名字表，不拆出来（系统的苹方一个文件几十兆，拆一遍太费）
  for (let index = 0; index < offsets.length; index++) {
    const start = offsets[index]!;
    if (start + 12 > bytes.length) continue;
    const count = view.getUint16(start + 4);
    for (let i = 0; i < count; i++) {
      const at = start + 12 + i * 16;
      if (at + 16 > bytes.length || view.getUint32(at) !== NAME_TAG) continue;
      const table = { offset: view.getUint32(at + 8), length: view.getUint32(at + 12) };
      if (table.offset + table.length > bytes.length) break;
      if ((readNames(bytes, view, table, [6]).get(6) ?? []).some((n) => safe(n) === wanted)) return index;
      break;
    }
  }
  return -1;
}

/** 字体集合原样返回，WOFF 解开，别的交给 toSfnt 判断 */
function unwrap(input: Uint8Array): Uint8Array {
  if (input.length >= 4 && new DataView(input.buffer, input.byteOffset, 4).getUint32(0) === TTC) return input;
  return toSfnt(input);
}

function collectionOffsets(bytes: Uint8Array): number[] | null {
  if (bytes.length < 12) throw new FontFormatError('font too short');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== TTC) return null;
  const count = view.getUint32(8);
  if (count === 0 || count > MAX_COLLECTION || 12 + count * 4 > bytes.length) {
    throw new FontFormatError('bad collection header');
  }
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(view.getUint32(12 + i * 4));
  return out;
}

function faceInfo(bytes: Uint8Array, index: number): FontFaceInfo {
  const font = parseSfnt(bytes);
  const view = new DataView(font.bytes.buffer, font.bytes.byteOffset, font.bytes.byteLength);
  const names = readNames(font.bytes, view, font.tables.get('name'));
  const fileFamily = names.get(16)?.[0] ?? names.get(1)?.[0] ?? font.postscriptName;
  const style = names.get(17)?.[0] ?? names.get(2)?.[0] ?? 'Regular';
  const parsed = parseFontStyle(style);
  let italic = parsed.italic || font.italicAngle !== 0;
  const os2 = font.tables.get('OS/2');
  // fsSelection 的第 0 位是斜体，第 9 位是倾斜体
  if (os2 && os2.length >= 64 && view.getUint16(os2.offset + 62) & 0x0201) italic = true;
  const weight = font.weight >= 1 && font.weight <= 1000 ? font.weight : parsed.weight;
  const family = withVariant(fileFamily, parsed.variant);
  const aliases = new Set<string>();
  for (const id of [16, 1]) for (const name of names.get(id) ?? []) aliases.add(withVariant(name, parsed.variant));
  aliases.delete(family);
  return {
    index,
    family,
    fileFamily,
    style,
    postscriptName: font.postscriptName,
    aliases: [...aliases],
    weight,
    italic,
    variable: font.tables.has('fvar'),
  };
}

function withVariant(family: string, variant: string): string {
  if (!variant) return family;
  // 家族名本来就带着这个词（"Arial Narrow" 的 "Narrow Bold"）时不再加
  return family.toLowerCase().endsWith(variant.toLowerCase()) ? family : `${family} ${variant}`;
}

/**
 * name 表：编号 → 这个编号的各种写法，按我们想用的先后排：Windows 平台的美式英文最先（各系统、各软件写字体名
 * 最常用它），然后是 Mac 平台的英文（苹果自带的字体常常只在这里有英文的样式名）、Unicode 平台，
 * 最后是 Windows 平台的其他语言（中文名在这里，当别名用）
 */
function readNames(
  bytes: Uint8Array,
  view: DataView,
  table: { offset: number; length: number } | undefined,
  ids: readonly number[] = [1, 2, 16, 17],
) {
  const found = new Map<number, { rank: number; text: string }[]>();
  if (!table || table.length < 6) return new Map<number, string[]>();
  const count = view.getUint16(table.offset + 2);
  const strings = table.offset + view.getUint16(table.offset + 4);
  for (let i = 0; i < count; i++) {
    const at = table.offset + 6 + i * 12;
    if (at + 12 > table.offset + table.length) break;
    const platform = view.getUint16(at);
    const encoding = view.getUint16(at + 2);
    const language = view.getUint16(at + 4);
    const id = view.getUint16(at + 6);
    if (!ids.includes(id)) continue;
    const length = view.getUint16(at + 8);
    const offset = strings + view.getUint16(at + 10);
    if (offset + length > bytes.length) continue;
    let text = '';
    let rank: number;
    if (platform === 3 || platform === 0) {
      for (let k = 0; k + 1 < length; k += 2) text += String.fromCharCode(view.getUint16(offset + k));
      rank = platform === 3 ? (language === 0x409 ? 0 : 3) : 2;
    } else if (platform === 1 && encoding === 0 && language === 0) {
      for (let k = 0; k < length; k++) text += String.fromCharCode(bytes[offset + k]!);
      rank = 1;
    } else continue;
    // 控制字符去掉，名字不该有；太长的截断
    // eslint-disable-next-line no-control-regex
    text = text
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 128);
    if (!text) continue;
    const list = found.get(id) ?? [];
    if (!list.some((n) => n.text === text)) list.push({ rank, text });
    found.set(id, list);
  }
  const out = new Map<number, string[]>();
  for (const [id, list] of found)
    out.set(
      id,
      list.sort((a, b) => a.rank - b.rank).map((n) => n.text),
    );
  return out;
}

export interface FontStyle {
  weight: number;
  italic: boolean;
  /** 样式名里除了字重、斜体以外的词（"Condensed"、"Display"），我们把它并进家族名；没有时是空字符串 */
  variant: string;
}

const WEIGHT_WORDS: Readonly<Record<string, number>> = {
  hairline: 100,
  thin: 100,
  extralight: 200,
  ultralight: 200,
  light: 300,
  semilight: 350,
  demilight: 350,
  book: 400,
  regular: 400,
  normal: 400,
  roman: 400,
  plain: 400,
  medium: 500,
  semibold: 600,
  demibold: 600,
  demi: 600,
  bold: 700,
  extrabold: 800,
  ultrabold: 800,
  heavy: 800,
  black: 900,
  extrablack: 950,
  ultrablack: 950,
  fat: 900,
};
const ITALIC_WORDS = new Set(['italic', 'oblique', 'it', 'slanted', 'inclined']);
/** 前缀：和后面一个词合起来才是字重（"Extra Light"、"Semi Bold"） */
const PREFIXES = new Set(['extra', 'ultra', 'semi', 'demi']);

/**
 * 样式名（"Bold Italic"、"Condensed Black"、"W6"、"SemiBold"）→ 字重、正斜体，剩下的词是变体。
 * 系统给本机字体时只给家族名和样式名，没有字重的数字，只好按名字猜
 */
export function parseFontStyle(style: string): FontStyle {
  const tokens = style
    // "SemiBoldItalic"、"BoldOblique" 这样连着写的先拆开
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[\s_\-,]+/)
    .filter(Boolean);
  let weight: number | null = null;
  let italic = false;
  const variant: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const lower = token.toLowerCase();
    const next = tokens[i + 1]?.toLowerCase();
    if (PREFIXES.has(lower) && next && WEIGHT_WORDS[lower + next] !== undefined) {
      weight = WEIGHT_WORDS[lower + next]!;
      i++;
      continue;
    }
    // 日文字体常用 W3、W6 这样的写法
    const numbered = /^w([1-9])$/.exec(lower);
    if (numbered) {
      weight = Number(numbered[1]) * 100;
      continue;
    }
    if (WEIGHT_WORDS[lower] !== undefined) {
      // "Regular" 不覆盖已经认出来的字重（"Bold Regular" 这种少见的写法）
      if (weight === null || WEIGHT_WORDS[lower] !== 400) weight = WEIGHT_WORDS[lower]!;
      continue;
    }
    if (ITALIC_WORDS.has(lower)) {
      italic = true;
      continue;
    }
    variant.push(token);
  }
  return { weight: weight ?? 400, italic, variant: variant.join(' ') };
}
