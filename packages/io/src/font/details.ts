import { FontFormatError, toSfnt } from './sfnt';
import { readNameRecords, type NameRecord } from './names';

/**
 * 字体的详细信息：名字表里的中英文家族名、版本、厂商、设计师、版权，有没有可变轴。
 *
 * 系统给的本机字体只有英文家族名（"FZShuTi"），中文界面要显示"方正舒体"得读字体文件自己的名字表；
 * 字体列表里悬停时也显示这些。只读名字表和表目录，不拆字体集合（系统的中文字体一个文件几十兆），
 * 字体文件按不可信输入处理：读不了时抛 FontFormatError。
 */

/** 一个名字的英文写法和中文写法（没有的是 null） */
export interface LocalizedName {
  english: string | null;
  chinese: string | null;
}

export interface FontDetails {
  /** 家族名：先是 16 号"排版用的家族名"，然后 1 号家族名（有的字体只有 1 号） */
  families: LocalizedName[];
  /** 版本，去掉了开头的 "Version " */
  version: string | null;
  manufacturer: LocalizedName;
  designer: LocalizedName;
  copyright: LocalizedName;
  /** 可变字体（有 fvar 表） */
  variable: boolean;
}

const TTC = 0x74746366; // 'ttcf'
const NAME = 0x6e616d65; // 'name'
const FVAR = 0x66766172; // 'fvar'
const MAX_COLLECTION = 256;
/** 中文名按这个先后找：简体（大陆、新加坡），然后繁体（台湾、香港、澳门） */
const CHINESE = [0x0804, 0x1004, 0x0404, 0x0c04, 0x1404];

/**
 * 读一个字体的详细信息。字体集合（.ttc）里按 PostScript 名找那一个，找不到或者没给时用第一个
 */
export function readFontDetails(input: Uint8Array, postscriptName?: string): FontDetails {
  const isCollection = input.length >= 4 && new DataView(input.buffer, input.byteOffset, 4).getUint32(0) === TTC;
  const bytes = isCollection ? input : toSfnt(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const starts = isCollection ? collectionStarts(bytes, view) : [0];
  const faces = starts.map((start) => faceTables(bytes, view, start));
  let face = faces[0]!;
  if (postscriptName && faces.length > 1) {
    const safe = (name: string): string => name.replace(/[^A-Za-z0-9._-]/g, '');
    const wanted = safe(postscriptName);
    face =
      faces.find((f) => readNameRecords(bytes, view, f.name, [6]).some((record) => safe(record.text) === wanted)) ??
      face;
  }
  const records = readNameRecords(bytes, view, face.name, [0, 1, 5, 8, 9, 16]);
  const families = [16, 1]
    .map((id) => localized(records, id))
    .filter((name) => name.english !== null || name.chinese !== null);
  const version = pickEnglish(records, 5);
  return {
    families,
    version: version ? version.replace(/^version\s*/i, '') || version : null,
    manufacturer: localized(records, 8),
    designer: localized(records, 9),
    copyright: localized(records, 0),
    variable: face.variable,
  };
}

/**
 * 我们这边的家族名（系统给的英文名，可能并进了 "Condensed" 这种变体词，见 parseFontStyle）对应的中文名：
 * 先找英文写法完全一样的那个名字，再找"英文名 + 变体"的，变体词照抄在中文名后面。对上的那个名字没有中文写法时 null
 */
export function chineseFamilyName(details: FontDetails, family: string): string | null {
  const lower = family.trim().toLowerCase();
  const named = details.families.filter((name): name is { english: string; chinese: string | null } =>
    Boolean(name.english),
  );
  const exact = named.find((name) => name.english.toLowerCase() === lower);
  if (exact) return exact.chinese;
  const prefixed = named.find((name) => lower.startsWith(`${name.english.toLowerCase()} `));
  if (prefixed?.chinese) return `${prefixed.chinese}${family.trim().slice(prefixed.english.length)}`;
  return null;
}

function collectionStarts(bytes: Uint8Array, view: DataView): number[] {
  if (bytes.length < 12) throw new FontFormatError('font too short');
  const count = view.getUint32(8);
  if (count === 0 || count > MAX_COLLECTION || 12 + count * 4 > bytes.length) {
    throw new FontFormatError('bad collection header');
  }
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(view.getUint32(12 + i * 4));
  return out;
}

/** 一个字体的表目录里找名字表和 fvar（集合里表的位置是从文件开头算的） */
function faceTables(
  bytes: Uint8Array,
  view: DataView,
  start: number,
): { name: { offset: number; length: number } | undefined; variable: boolean } {
  if (start + 12 > bytes.length) throw new FontFormatError('bad table directory');
  const count = view.getUint16(start + 4);
  let name: { offset: number; length: number } | undefined;
  let variable = false;
  for (let i = 0; i < count; i++) {
    const at = start + 12 + i * 16;
    if (at + 16 > bytes.length) throw new FontFormatError('bad table directory');
    const tag = view.getUint32(at);
    if (tag === FVAR) variable = true;
    if (tag !== NAME) continue;
    const offset = view.getUint32(at + 8);
    const length = view.getUint32(at + 12);
    if (offset + length > bytes.length) throw new FontFormatError('table out of range');
    name = { offset, length };
  }
  return { name, variable };
}

function localized(records: readonly NameRecord[], id: number): LocalizedName {
  const english = pickEnglish(records, id);
  const chinese = pickChinese(records, id);
  // 有的字体在中文那几条里写的还是英文名：不算有中文名
  return { english, chinese: chinese && chinese !== english ? chinese : null };
}

/** 英文写法：Windows 平台的美式英文，然后 Mac 平台的英文、Unicode 平台的，最后 Windows 平台的随便哪种语言 */
function pickEnglish(records: readonly NameRecord[], id: number): string | null {
  const of = records.filter((record) => record.id === id);
  const rank = (record: NameRecord): number =>
    record.platform === 3 ? (record.language === 0x409 ? 0 : 3) : record.platform === 1 ? 1 : 2;
  const best = of.sort((a, b) => rank(a) - rank(b))[0];
  return best?.text ?? null;
}

function pickChinese(records: readonly NameRecord[], id: number): string | null {
  for (const language of CHINESE) {
    const record = records.find((r) => r.id === id && r.platform === 3 && r.language === language);
    if (record) return record.text;
  }
  return null;
}
