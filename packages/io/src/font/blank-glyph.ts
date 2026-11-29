import { buildCmap, readCmap } from './cmap';
import { FontFormatError, buildSfnt, parseSfnt } from './sfnt';

/**
 * 给 TrueType 字体补上空格：PDF 里内嵌的字体子集常常没有空格（PDF 里不画空格，靠位置隔开；我们自己导出的也是），
 * 打开以后改字时，打的空格在这个字体里找不到，落到别的字体，宽度、行高跟着变。这里在字体末尾加一个空白的字形
 * （没有轮廓，宽度给定），字符映射表里把空格、不换行的空格（和全角空格，按一个字宽）指过去。
 *
 * 只处理 TrueType 轮廓（glyf / loca）的字体；CFF 的、本来就有空格的原样返回。字体是不可信的输入，读不懂时抛
 * FontFormatError，调用方放弃
 * @param advance 空格的宽度（字体单位）；省略时取四分之一个字
 */
export function addSpaceGlyphs(bytes: Uint8Array, advance?: number): Uint8Array {
  const font = parseSfnt(bytes);
  if (font.outlines !== 'truetype') return bytes;
  const cmap = readCmap(font.bytes);
  const wanted = [0x20, 0xa0, 0x3000].filter((c) => !cmap.has(c));
  if (!wanted.includes(0x20)) return bytes;
  const view = new DataView(font.bytes.buffer, font.bytes.byteOffset, font.bytes.byteLength);
  const table = (tag: string) => {
    const t = font.tables.get(tag);
    if (!t) throw new FontFormatError(`missing ${tag}`);
    return { ...t, data: font.bytes.slice(t.offset, t.offset + t.length) };
  };
  const head = table('head');
  const hhea = table('hhea');
  const maxp = table('maxp');
  const loca = table('loca');
  const hmtx = table('hmtx');
  const numGlyphs = font.numGlyphs;
  const numberOfHMetrics = view.getUint16(hhea.offset + 34);
  const longLoca = view.getInt16(head.offset + 50) === 1;
  if (loca.length < (numGlyphs + 1) * (longLoca ? 4 : 2)) throw new FontFormatError('bad loca');
  if (hmtx.length < numberOfHMetrics * 4 + (numGlyphs - numberOfHMetrics) * 2) throw new FontFormatError('bad hmtx');
  if (numGlyphs + 2 > 0xffff) return bytes;

  const em = font.unitsPerEm;
  const space = Math.max(1, Math.round(advance ?? em / 4));
  // 新加的字形：空格（还有不换行的空格共用它），全角空格要的话再加一个一个字宽的
  const added = [space, ...(wanted.includes(0x3000) ? [em] : [])];
  const total = numGlyphs + added.length;

  // loca：空白字形没有数据，偏移和最后一个一样
  const locaOut = new Uint8Array((total + 1) * (longLoca ? 4 : 2));
  locaOut.set(loca.data.subarray(0, (numGlyphs + 1) * (longLoca ? 4 : 2)));
  const locaView = new DataView(locaOut.buffer);
  const end = longLoca ? view.getUint32(loca.offset + numGlyphs * 4) : view.getUint16(loca.offset + numGlyphs * 2);
  for (let i = numGlyphs + 1; i <= total; i++) {
    if (longLoca) locaView.setUint32(i * 4, end);
    else locaView.setUint16(i * 2, end);
  }

  // hmtx：每个字形都写成"宽度 + 左边距"（新字形要有自己的宽度，numberOfHMetrics 要盖住它）
  const hmtxOut = new Uint8Array(total * 4);
  const hmtxView = new DataView(hmtxOut.buffer);
  const lastAdvance = view.getUint16(hmtx.offset + (numberOfHMetrics - 1) * 4);
  for (let g = 0; g < numGlyphs; g++) {
    const width = g < numberOfHMetrics ? view.getUint16(hmtx.offset + g * 4) : lastAdvance;
    const lsb =
      g < numberOfHMetrics
        ? view.getInt16(hmtx.offset + g * 4 + 2)
        : view.getInt16(hmtx.offset + numberOfHMetrics * 4 + (g - numberOfHMetrics) * 2);
    hmtxView.setUint16(g * 4, width);
    hmtxView.setInt16(g * 4 + 2, lsb);
  }
  added.forEach((width, k) => hmtxView.setUint16((numGlyphs + k) * 4, width));

  const hheaOut = hhea.data.slice();
  new DataView(hheaOut.buffer).setUint16(34, total);
  const maxpOut = maxp.data.slice();
  new DataView(maxpOut.buffer).setUint16(4, total);

  // 字符映射表：原来的照留，空格、不换行的空格指向新的空白字形，全角空格指向一个字宽的
  const merged = new Map(cmap);
  merged.set(0x20, numGlyphs);
  if (wanted.includes(0xa0)) merged.set(0xa0, numGlyphs);
  if (wanted.includes(0x3000)) merged.set(0x3000, numGlyphs + 1);

  // 竖排的度量（vmtx）：新字形排在"只有上边距"的那一段里，各补一个 0
  const vhea = font.tables.get('vhea');
  const vmtx = font.tables.get('vmtx');
  const vertical = vhea && vmtx && vhea.length >= 36 ? { long: view.getUint16(vhea.offset + 34), table: vmtx } : null;

  // hdmx、LTSH 按字形数记着各字号的宽度、换行提示，是可选的缓存：字形多了就对不上，去掉
  const dropped = new Set(['hdmx', 'LTSH']);
  if (vertical && vertical.table.length < vertical.long * 4 + (numGlyphs - vertical.long) * 2) {
    dropped.add('vhea');
    dropped.add('vmtx');
  }
  const tables = [...font.tables]
    .filter(([tag]) => !dropped.has(tag))
    .map(([tag, t]) => {
      let data: Uint8Array = font.bytes.slice(t.offset, t.offset + t.length);
      if (tag === 'vmtx' && vertical) {
        const out = new Uint8Array(vertical.long * 4 + (total - vertical.long) * 2);
        out.set(data.subarray(0, vertical.long * 4 + (numGlyphs - vertical.long) * 2));
        return { tag, data: out };
      }
      if (tag === 'loca') data = locaOut;
      else if (tag === 'hmtx') data = hmtxOut;
      else if (tag === 'hhea') data = hheaOut;
      else if (tag === 'maxp') data = maxpOut;
      else if (tag === 'cmap') data = buildCmap(merged);
      else if (tag === 'post' && data.length >= 32) {
        // 2 版的 post 表按字形数记名字，字形多了就对不上：换成 3 版（不记名字）
        data = data.slice(0, 32);
        new DataView(data.buffer).setUint32(0, 0x00030000);
      }
      return { tag, data };
    });
  return buildSfnt(view.getUint32(0), tables);
}
