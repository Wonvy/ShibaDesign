/**
 * 导出 PDF/A（长期存档）、PDF/X（印刷）要用到的两样东西：sRGB 的色彩配置文件（ICC）和 XMP 元数据。
 *
 * sRGB 的配置文件按 IEC 61966-2.1 的数值自己生成（ICC 2.1 版的显示器配置：三原色换到 D50 的 XYZ、
 * 白点、1024 个点的传递曲线），不用随应用带一个有版权的文件。
 */

const ascii = (text: string): number[] => Array.from(text, (c) => c.charCodeAt(0) & 0x7f);

/** sRGB 的 ICC 配置文件（2.1 版，显示器类，RGB → XYZ） */
export function srgbProfile(): Uint8Array {
  const tags: { sig: string; data: Uint8Array }[] = [];
  const fixed = (v: number): number[] => {
    const n = Math.round(v * 65536) | 0;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  };
  const u32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const u16 = (n: number): number[] => [(n >>> 8) & 255, n & 255];
  const xyz = (x: number, y: number, z: number): Uint8Array =>
    Uint8Array.from([...ascii('XYZ '), 0, 0, 0, 0, ...fixed(x), ...fixed(y), ...fixed(z)]);

  const name = 'sRGB IEC61966-2.1';
  // textDescriptionType：ASCII 描述，Unicode、Mac 脚本描述都空着（67 字节的占位）
  tags.push({
    sig: 'desc',
    data: Uint8Array.from([
      ...ascii('desc'),
      0,
      0,
      0,
      0,
      ...u32(name.length + 1),
      ...ascii(name),
      0,
      ...u32(0),
      ...u32(0),
      ...u16(0),
      0,
      ...new Array<number>(67).fill(0),
    ]),
  });
  tags.push({
    sig: 'cprt',
    data: Uint8Array.from([...ascii('text'), 0, 0, 0, 0, ...ascii('No copyright, use freely'), 0]),
  });
  // 显示器的白点是 D65；三原色是换到 D50（ICC 的连接空间）以后的值
  tags.push({ sig: 'wtpt', data: xyz(0.9505, 1, 1.089) });
  tags.push({ sig: 'rXYZ', data: xyz(0.4360747, 0.2225045, 0.0139322) });
  tags.push({ sig: 'gXYZ', data: xyz(0.3850649, 0.7168786, 0.0971045) });
  tags.push({ sig: 'bXYZ', data: xyz(0.1430804, 0.0606169, 0.7141733) });
  // sRGB 的传递曲线：暗部是一段直线，其余是 2.4 次方
  const points = 1024;
  const curve: number[] = [...ascii('curv'), 0, 0, 0, 0, ...u32(points)];
  for (let i = 0; i < points; i++) {
    const v = i / (points - 1);
    const linear = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    curve.push(...u16(Math.round(linear * 65535)));
  }
  const trc = Uint8Array.from(curve);
  tags.push({ sig: 'rTRC', data: trc }, { sig: 'gTRC', data: trc }, { sig: 'bTRC', data: trc });

  // 排布：头 128 字节，标签表，再是各个标签的数据（4 字节对齐，三条曲线共用一份）
  const tableSize = 4 + tags.length * 12;
  let offset = 128 + tableSize;
  const placed = new Map<Uint8Array, number>();
  const entries: { sig: string; offset: number; size: number }[] = [];
  const blobs: { at: number; data: Uint8Array }[] = [];
  for (const tag of tags) {
    let at = placed.get(tag.data);
    if (at === undefined) {
      at = offset;
      placed.set(tag.data, at);
      blobs.push({ at, data: tag.data });
      offset += (tag.data.length + 3) & ~3;
    }
    entries.push({ sig: tag.sig, offset: at, size: tag.data.length });
  }
  const out = new Uint8Array(offset);
  const view = new DataView(out.buffer);
  view.setUint32(0, offset);
  view.setUint32(8, 0x02100000);
  out.set(ascii('mntr'), 12);
  out.set(ascii('RGB '), 16);
  out.set(ascii('XYZ '), 20);
  // 日期：2026-01-01
  view.setUint16(24, 2026);
  view.setUint16(26, 1);
  view.setUint16(28, 1);
  out.set(ascii('acsp'), 36);
  // 连接空间的光源 D50
  out.set(fixed(0.9642), 68);
  out.set(fixed(1), 72);
  out.set(fixed(0.8249), 76);
  view.setUint32(128, entries.length);
  entries.forEach((entry, i) => {
    const at = 132 + i * 12;
    out.set(ascii(entry.sig), at);
    view.setUint32(at + 4, entry.offset);
    view.setUint32(at + 8, entry.size);
  });
  for (const blob of blobs) out.set(blob.data, blob.at);
  return out;
}

/** XMP 里的日期：2026-11-28T10:00:00Z */
function xmpDate(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function escapeXml(text: string): string {
  return text.replace(
    /[<>&"']/g,
    (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!,
  );
}

export interface XmpFields {
  title?: string;
  date: Date;
  producer: string;
  /** PDF/A：第几部分和符合级别，比如 2 和 B */
  pdfa?: { part: number; conformance: string };
  /** PDF/X：版本，比如 PDF/X-4；还要文档和版本的标识 */
  pdfx?: { version: string; documentId: string; instanceId: string };
  language?: string;
}

/** XMP 元数据（UTF-8 的 XML），放进目录的 Metadata 流。和 Info 字典里的标题、日期、制作工具一致 */
export function xmpMetadata(fields: XmpFields): Uint8Array {
  const date = xmpDate(fields.date);
  const title = fields.title
    ? `<dc:title><rdf:Alt><rdf:li xml:lang="x-default">${escapeXml(fields.title)}</rdf:li></rdf:Alt></dc:title>`
    : '';
  const language = fields.language
    ? `<dc:language><rdf:Bag><rdf:li>${escapeXml(fields.language)}</rdf:li></rdf:Bag></dc:language>`
    : '';
  const parts = [
    '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>',
    '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
    '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
    '<rdf:Description rdf:about=""',
    ' xmlns:dc="http://purl.org/dc/elements/1.1/"',
    ' xmlns:xmp="http://ns.adobe.com/xap/1.0/"',
    ' xmlns:pdf="http://ns.adobe.com/pdf/1.3/"',
    fields.pdfa ? ' xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/"' : '',
    fields.pdfx ? ' xmlns:pdfxid="http://www.npes.org/pdfx/ns/id/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/"' : '',
    '>',
    '<dc:format>application/pdf</dc:format>',
    title,
    language,
    `<xmp:CreateDate>${date}</xmp:CreateDate>`,
    `<xmp:ModifyDate>${date}</xmp:ModifyDate>`,
    `<xmp:MetadataDate>${date}</xmp:MetadataDate>`,
    `<xmp:CreatorTool>${escapeXml(fields.producer)}</xmp:CreatorTool>`,
    `<pdf:Producer>${escapeXml(fields.producer)}</pdf:Producer>`,
    fields.pdfa
      ? `<pdfaid:part>${fields.pdfa.part}</pdfaid:part><pdfaid:conformance>${fields.pdfa.conformance}</pdfaid:conformance>`
      : '',
    fields.pdfx
      ? `<pdfxid:GTS_PDFXVersion>${escapeXml(fields.pdfx.version)}</pdfxid:GTS_PDFXVersion>` +
        `<xmpMM:DocumentID>${fields.pdfx.documentId}</xmpMM:DocumentID>` +
        `<xmpMM:InstanceID>${fields.pdfx.instanceId}</xmpMM:InstanceID>` +
        '<xmpMM:VersionID>1</xmpMM:VersionID><xmpMM:RenditionClass>default</xmpMM:RenditionClass>'
      : '',
    '</rdf:Description>',
    '</rdf:RDF>',
    '</x:xmpmeta>',
    '<?xpacket end="w"?>',
  ];
  return new TextEncoder().encode(parts.join('\n'));
}
