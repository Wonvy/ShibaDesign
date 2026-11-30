/** 读字体文件的名字表（name）。几处都要用：读家族名和样式名、按 PostScript 名找字体、可变字体命名实例的名字 */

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
