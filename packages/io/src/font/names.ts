/** 读字体文件的名字表（name）。几处都要用：读家族名和样式名、按 PostScript 名找字体、可变字体命名实例的名字、字体详情 */

/** 名字表里的一条：哪个平台、哪种语言、第几号名字 */
export interface NameRecord {
  /** 0 是 Unicode 平台，1 是 Mac，3 是 Windows */
  platform: number;
  /** 语言编号：Windows 平台是 0x0409（美式英文）、0x0804（简体中文）这种；Mac 的英文是 0 */
  language: number;
  id: number;
  text: string;
}

/**
 * 名字表里我们读得懂的记录：Windows 和 Unicode 平台的（UTF-16），Mac 平台的只认英文（Mac Roman，按单字节读）。
 * 别的编码（Mac 平台的中文是 GB2312）不认。控制字符去掉，太长的截断，空的不要
 */
export function readNameRecords(
  bytes: Uint8Array,
  view: DataView,
  table: { offset: number; length: number } | undefined,
  ids: readonly number[],
): NameRecord[] {
  const out: NameRecord[] = [];
  if (!table || table.length < 6 || table.offset + 6 > bytes.length) return out;
  const count = view.getUint16(table.offset + 2);
  const strings = table.offset + view.getUint16(table.offset + 4);
  for (let i = 0; i < count; i++) {
    const at = table.offset + 6 + i * 12;
    if (at + 12 > table.offset + table.length || at + 12 > bytes.length) break;
    const platform = view.getUint16(at);
    const encoding = view.getUint16(at + 2);
    const language = view.getUint16(at + 4);
    const id = view.getUint16(at + 6);
    if (!ids.includes(id)) continue;
    const length = view.getUint16(at + 8);
    const offset = strings + view.getUint16(at + 10);
    if (offset + length > bytes.length) continue;
    let text = '';
    if (platform === 3 || platform === 0) {
      for (let k = 0; k + 1 < length; k += 2) text += String.fromCharCode(view.getUint16(offset + k));
    } else if (platform === 1 && encoding === 0 && language === 0) {
      for (let k = 0; k < length; k++) text += String.fromCharCode(bytes[offset + k]!);
    } else continue;
    // 控制字符去掉，名字不该有；太长的截断
    // eslint-disable-next-line no-control-regex
    text = text
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 128);
    if (text) out.push({ platform, language, id, text });
  }
  return out;
}

/**
 * name 表：编号 → 这个编号的各种写法，按我们想用的先后排：Windows 平台的美式英文最先（各系统、各软件写字体名
 * 最常用它），然后是 Mac 平台的英文（苹果自带的字体常常只在这里有英文的样式名）、Unicode 平台，
 * 最后是 Windows 平台的其他语言（中文名在这里，当别名用）
 */
export function readNames(
  bytes: Uint8Array,
  view: DataView,
  table: { offset: number; length: number } | undefined,
  ids: readonly number[] = [1, 2, 16, 17],
) {
  const found = new Map<number, { rank: number; text: string }[]>();
  for (const record of readNameRecords(bytes, view, table, ids)) {
    const rank = record.platform === 3 ? (record.language === 0x409 ? 0 : 3) : record.platform === 1 ? 1 : 2;
    const list = found.get(record.id) ?? [];
    if (!list.some((n) => n.text === record.text)) list.push({ rank, text: record.text });
    found.set(record.id, list);
  }
  const out = new Map<number, string[]>();
  for (const [id, list] of found)
    out.set(
      id,
      list.sort((a, b) => a.rank - b.rank).map((n) => n.text),
    );
  return out;
}
