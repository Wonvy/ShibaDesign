import { strFromU8, strToU8, unzipSync, unzlibSync } from 'fflate';

/**
 * 兼容格式里嵌入的原始 .shiba 文档数据：
 * 把文档另存为 .ai / .pdf / .svg / .pptx / .psd 时，除了写出目标软件能正常打开和编辑的画面与图层，
 * 同时按各格式自己的扩展机制把完整的 .shiba 包附在文件里，并带上画面部分的指纹校验：
 * - 没被别的软件改动过：再次用 ShibaDesign 打开时直接还原完整无损的文档（组件、变量、自动布局、动画、无损修图全部都在）；
 * - 被 Illustrator / Photoshop / PowerPoint 等软件改过并重存：指纹对不上（或私有块已被清掉），退回常规格式导入，读出对方改过的内容。
 *
 * 所有输入一律按不可信数据处理，格式不对或越界时返回 null，由调用方退回常规导入，不抛错。
 */

/** 嵌入的 .shiba 源数据最大允许字节数（256 MB） */
export const MAX_EMBEDDED_SHIBA_BYTES = 256 * 1024 * 1024;

/** PSD 图像资源块 ID（4000–4999 为 Adobe 预留给插件/扩展的私有资源段） */
export const PSD_SHIBA_RESOURCE_ID = 4050;
export const PSD_SHIBA_RESOURCE_NAME = 'ShibaDesign';

/** PPTX 内嵌源数据的包内路径与关系类型 */
export const PPTX_SHIBA_DATA_PATH = 'ppt/shiba/document.shiba';
export const PPTX_SHIBA_META_PATH = 'ppt/shiba/meta.json';
export const PPTX_SHIBA_DATA_REL = 'http://schemas.shibadesign.app/2026/relationships/document';
export const PPTX_SHIBA_META_REL = 'http://schemas.shibadesign.app/2026/relationships/meta';

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;

function isZipBytes(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes.length <= MAX_EMBEDDED_SHIBA_BYTES &&
    bytes[0] === ZIP_MAGIC[0] &&
    bytes[1] === ZIP_MAGIC[1] &&
    bytes[2] === ZIP_MAGIC[2] &&
    bytes[3] === ZIP_MAGIC[3]
  );
}

/** 双 32 位 FNV-1a + 字节长度，用于快速检测文件是否被外部软件修改过 */
export function bytesDigest(bytes: Uint8Array): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9747b28c;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ b, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}:${bytes.length}`;
}

/** 多个字节段按顺序拼在一起算指纹（带每段的名字与长度，防止边界混淆） */
export function namedPartsDigest(parts: readonly { name: string; bytes: Uint8Array }[]): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9747b28c;
  let total = 0;
  const feed = (data: Uint8Array): void => {
    for (let i = 0; i < data.length; i++) {
      const b = data[i]!;
      h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ b, 0x85ebca6b) >>> 0;
    }
  };
  for (const part of parts) {
    feed(strToU8(`${part.name}\0${part.bytes.length}\0`));
    feed(part.bytes);
    total += part.bytes.length;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}:${total}`;
}

// ───────────── Base64（不经由 String.fromCharCode(...bytes)，大文件不爆栈） ─────────────

const B64_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_DECODE = new Int16Array(128).fill(-1);
for (let i = 0; i < B64_ALPHA.length; i++) B64_DECODE[B64_ALPHA.charCodeAt(i)] = i;

function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const chunkSize = 3 * 8192;
  for (let start = 0; start < bytes.length; start += chunkSize) {
    const end = Math.min(bytes.length, start + chunkSize);
    let chunk = '';
    for (let i = start; i < end; i += 3) {
      const a = bytes[i]!;
      const b = i + 1 < end ? bytes[i + 1]! : 0;
      const c = i + 2 < end ? bytes[i + 2]! : 0;
      const n = (a << 16) | (b << 8) | c;
      chunk +=
        B64_ALPHA[(n >> 18) & 63]! +
        B64_ALPHA[(n >> 12) & 63]! +
        (i + 1 < end ? B64_ALPHA[(n >> 6) & 63]! : '=') +
        (i + 2 < end ? B64_ALPHA[n & 63]! : '=');
    }
    parts.push(chunk);
  }
  return parts.join('');
}

function fromBase64(text: string): Uint8Array | null {
  const len = text.length;
  if (len === 0 || (len & 3) !== 0) return null;
  let pad = 0;
  if (text.charCodeAt(len - 1) === 61) pad++;
  if (text.charCodeAt(len - 2) === 61) pad++;
  const outLen = (len >> 2) * 3 - pad;
  if (outLen < 4 || outLen > MAX_EMBEDDED_SHIBA_BYTES) return null;
  const out = new Uint8Array(outLen);
  let pos = 0;
  for (let i = 0; i < len; i += 4) {
    const c0 = text.charCodeAt(i);
    const c1 = text.charCodeAt(i + 1);
    const c2 = text.charCodeAt(i + 2);
    const c3 = text.charCodeAt(i + 3);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return null;
    const v0 = B64_DECODE[c0]!;
    const v1 = B64_DECODE[c1]!;
    const v2 = c2 === 61 ? 0 : B64_DECODE[c2]!;
    const v3 = c3 === 61 ? 0 : B64_DECODE[c3]!;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (pos < outLen) out[pos++] = (n >> 16) & 0xff;
    if (pos < outLen) out[pos++] = (n >> 8) & 0xff;
    if (pos < outLen) out[pos++] = n & 0xff;
  }
  return out;
}

// ───────────── SVG：<metadata id="shiba-source"> ─────────────

const SVG_META_OPEN = '<metadata id="shiba-source"';
const SVG_META_MARKER = strToU8(SVG_META_OPEN);
const SVG_META_RE =
  /\n?<metadata id="shiba-source" data-shiba-format="1" data-shiba-digest="([0-9a-f]{16}:\d+)">([A-Za-z0-9+/=]+)<\/metadata>\n?/;

/** 把 .shiba 源数据作为标准 <metadata> 嵌入 SVG 末尾，同时记录其余 SVG 内容的指纹 */
export function embedShibaInSvg(svg: string, shibaBytes: Uint8Array): string {
  const closeAt = svg.lastIndexOf('</svg>');
  if (closeAt < 0) return svg;
  const normalized = svg.replace(/\r\n/g, '\n');
  const digest = bytesDigest(strToU8(normalized));
  const meta = `\n<metadata id="shiba-source" data-shiba-format="1" data-shiba-digest="${digest}">${toBase64(shibaBytes)}</metadata>\n`;
  return `${svg.slice(0, closeAt)}${meta}${svg.slice(closeAt)}`;
}

/** 从 SVG 字节里提取未受外部改动的 .shiba 源数据；没有或已被别的软件编辑过时返回 null */
export function extractShibaFromSvg(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 32 || bytes.length > Math.ceil(MAX_EMBEDDED_SHIBA_BYTES * 1.4)) return null;
  if (findSubarray(bytes, SVG_META_MARKER) < 0) return null;
  try {
    const normalized = strFromU8(bytes).replace(/\r\n/g, '\n');
    const match = SVG_META_RE.exec(normalized);
    if (!match) return null;
    const [, expectedDigest, b64] = match;
    const stripped = normalized.slice(0, match.index) + normalized.slice(match.index + match[0].length);
    if (bytesDigest(strToU8(stripped)) !== expectedDigest) return null;
    const decoded = fromBase64(b64!);
    return decoded && isZipBytes(decoded) ? decoded : null;
  } catch {
    return null;
  }
}

// ───────────── PDF / AI：Catalog /PieceInfo /ShibaDesign ─────────────

function latin1Slice(bytes: Uint8Array, start: number, end: number): string {
  const clampedStart = Math.max(0, start);
  const clampedEnd = Math.min(bytes.length, end);
  let out = '';
  for (let i = clampedStart; i < clampedEnd; i++) out += String.fromCharCode(bytes[i]!);
  return out;
}

function findSubarray(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  const limit = haystack.length - needle.length;
  outer: for (let i = Math.max(0, from); i <= limit; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/** 解析标准 PDF xref 表（仅限常规非压缩表，即我们自己写出的格式），返回对象号 → 字节偏移 */
function parseXrefTable(
  bytes: Uint8Array,
  xrefOffset: number,
): { offsets: Map<number, number>; trailerText: string } | null {
  if (xrefOffset < 0 || xrefOffset >= bytes.length) return null;
  // xref 表最多读到文件末尾（几十万个对象也不过几 MB）
  const tailText = latin1Slice(bytes, xrefOffset, Math.min(bytes.length, xrefOffset + 16 * 1024 * 1024));
  if (!tailText.startsWith('xref')) return null;
  const trailerIdx = tailText.indexOf('trailer');
  if (trailerIdx < 0) return null;
  const offsets = new Map<number, number>();
  const lines = tailText.slice(4, trailerIdx).split(/\r?\n/);
  let cursor = 0;
  while (cursor < lines.length) {
    const line = lines[cursor++]!.trim();
    if (!line) continue;
    const header = /^(\d+)\s+(\d+)$/.exec(line);
    if (!header) return null;
    const first = Number(header[1]);
    const count = Number(header[2]);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(count) || count > 2_000_000) return null;
    for (let i = 0; i < count; i++) {
      const entry = lines[cursor++];
      if (!entry) return null;
      const m = /^(\d{10})\s+\d{5}\s+([nf])/.exec(entry.trim());
      if (!m) return null;
      if (m[2] === 'n') offsets.set(first + i, Number(m[1]));
    }
  }
  return { offsets, trailerText: tailText.slice(trailerIdx) };
}

/** 在给定 PDF 对象文本里取一段平衡的 << ... >> 字典 */
function balancedDict(text: string, startIndex: number): string | null {
  const open = text.indexOf('<<', startIndex);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < text.length - 1; i++) {
    const a = text.charCodeAt(i);
    const b = text.charCodeAt(i + 1);
    if (a === 60 && b === 60) {
      depth++;
      i++;
    } else if (a === 62 && b === 62) {
      depth--;
      i++;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return null;
}

/** 读取某个间接对象的非流文本（限 64 KB，只用于 Catalog / PieceInfo 字典） */
function readPdfObjectText(bytes: Uint8Array, offsets: Map<number, number>, objId: number): string | null {
  const offset = offsets.get(objId);
  if (offset === undefined || offset < 0 || offset >= bytes.length) return null;
  const slice = latin1Slice(bytes, offset, Math.min(bytes.length, offset + 65536));
  const prefix = `${objId} 0 obj`;
  if (!slice.startsWith(prefix)) return null;
  const end = slice.indexOf('endobj', prefix.length);
  return end > 0 ? slice.slice(prefix.length, end) : null;
}

/**
 * 从 PDF / PDF 兼容 .ai 中提取未受外部改动的 .shiba 源数据：
 * 检查 trailer 无 /Prev 增量更新、/ID 两端一致、Catalog 里的 /PieceInfo /ShibaDesign /Private /DocId 与 trailer /ID 一致。
 */
export function extractShibaFromPdf(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 64) return null;
  const head = latin1Slice(bytes, 0, Math.min(bytes.length, 1024));
  if (!head.includes('%PDF-')) return null;

  const tail = latin1Slice(bytes, Math.max(0, bytes.length - 4096), bytes.length);
  const startxrefMatches = [...tail.matchAll(/startxref\s+(\d+)\s+%%EOF/g)];
  if (startxrefMatches.length === 0) return null;
  const lastMatch = startxrefMatches[startxrefMatches.length - 1]!;
  const xrefOffset = Number(lastMatch[1]);
  if (!Number.isSafeInteger(xrefOffset) || xrefOffset <= 0 || xrefOffset >= bytes.length) return null;

  const parsed = parseXrefTable(bytes, xrefOffset);
  if (!parsed) return null;
  const { offsets, trailerText } = parsed;

  const trailerDict = balancedDict(trailerText, 0);
  if (!trailerDict) return null;
  // 有 /Prev 说明外部工具做过增量保存，不信任旧的 ShibaDesign 源数据
  if (/\/Prev\b/.test(trailerDict)) return null;

  const rootMatch = /\/Root\s+(\d+)\s+0\s+R\b/.exec(trailerDict);
  const idMatch = /\/ID\s*\[\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\]/.exec(trailerDict);
  if (!rootMatch || !idMatch) return null;
  const id1 = idMatch[1]!.toLowerCase();
  const id2 = idMatch[2]!.toLowerCase();
  if (!id1 || id1 !== id2) return null;

  const catalogText = readPdfObjectText(bytes, offsets, Number(rootMatch[1]));
  if (!catalogText) return null;

  // 解析 /PieceInfo → /ShibaDesign → /Private（允许内联字典或间接引用）
  const resolveDict = (container: string, key: string): string | null => {
    const keyRe = new RegExp(`/${key}\\b\\s*(?:(\\d+)\\s+0\\s+R|<<)`);
    const m = keyRe.exec(container);
    if (!m) return null;
    if (m[1]) {
      const target = readPdfObjectText(bytes, offsets, Number(m[1]));
      return target ? balancedDict(target, 0) : null;
    }
    return balancedDict(container, m.index + key.length + 1);
  };

  const pieceInfo = resolveDict(catalogText, 'PieceInfo');
  if (!pieceInfo) return null;
  const shibaDict = resolveDict(pieceInfo, 'ShibaDesign');
  if (!shibaDict) return null;
  const privDict = resolveDict(shibaDict, 'Private');
  if (!privDict) return null;

  const versionMatch = /\/Version\s+(\d+)\b/.exec(privDict);
  if (!versionMatch || Number(versionMatch[1]) !== 1) return null;
  const docIdMatch = /\/DocId\s*<([0-9a-fA-F]+)>/.exec(privDict);
  if (!docIdMatch || docIdMatch[1]!.toLowerCase() !== id2) return null;
  const dataRefMatch = /\/Data\s+(\d+)\s+0\s+R\b/.exec(privDict);
  if (!dataRefMatch) return null;

  const dataOffset = offsets.get(Number(dataRefMatch[1]));
  if (dataOffset === undefined || dataOffset < 0 || dataOffset >= bytes.length) return null;
  const headerSlice = latin1Slice(bytes, dataOffset, Math.min(bytes.length, dataOffset + 2048));
  const objPrefix = `${Number(dataRefMatch[1])} 0 obj`;
  if (!headerSlice.startsWith(objPrefix)) return null;
  const streamDict = balancedDict(headerSlice, objPrefix.length);
  if (!streamDict) return null;
  const lenMatch = /\/Length\s+(\d+)\b/.exec(streamDict);
  if (!lenMatch) return null;
  const streamLen = Number(lenMatch[1]);
  if (!Number.isSafeInteger(streamLen) || streamLen < 4 || streamLen > MAX_EMBEDDED_SHIBA_BYTES) return null;

  const dictEnd = headerSlice.indexOf(streamDict, objPrefix.length) + streamDict.length;
  const streamKw = headerSlice.indexOf('stream', dictEnd);
  if (streamKw < 0) return null;
  let bodyStart = dataOffset + streamKw + 6;
  if (bytes[bodyStart] === 0x0d && bytes[bodyStart + 1] === 0x0a) bodyStart += 2;
  else if (bytes[bodyStart] === 0x0a) bodyStart += 1;
  else return null;

  if (bodyStart + streamLen > bytes.length) return null;
  const raw = bytes.subarray(bodyStart, bodyStart + streamLen);
  const after = latin1Slice(bytes, bodyStart + streamLen, Math.min(bytes.length, bodyStart + streamLen + 24));
  if (!/^\r?\nendstream\b/.test(after)) return null;

  let payload: Uint8Array;
  const filterMatch = /\/Filter\s*\/([A-Za-z0-9]+)/.exec(streamDict);
  if (!filterMatch) {
    payload = raw;
  } else if (filterMatch[1] === 'FlateDecode') {
    try {
      payload = unzlibSync(raw);
    } catch {
      return null;
    }
  } else {
    return null;
  }
  return isZipBytes(payload) ? payload.slice() : null;
}

// ───────────── PPTX：ppt/shiba/document.shiba + meta.json ─────────────

/** 计算 PPTX 主文稿与各页幻灯片 XML 的指纹，用于检测是否被 PowerPoint 编辑过 */
export function pptxSlidesDigest(entries: Record<string, Uint8Array>): string {
  const keys = Object.keys(entries)
    .filter((name) => name === 'ppt/presentation.xml' || /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort();
  return namedPartsDigest(keys.map((name) => ({ name, bytes: entries[name]! })));
}

/** 从 PPTX 中提取未受外部改动的 .shiba 源数据；没有或已被 PowerPoint 等改过时返回 null */
export function extractShibaFromPptx(bytes: Uint8Array): Uint8Array | null {
  if (!isZipBytes(bytes)) return null;
  try {
    const picked = unzipSync(bytes, {
      filter(file) {
        if (file.originalSize > MAX_EMBEDDED_SHIBA_BYTES) return false;
        return (
          file.name === PPTX_SHIBA_DATA_PATH ||
          file.name === PPTX_SHIBA_META_PATH ||
          file.name === 'ppt/presentation.xml' ||
          /^ppt\/slides\/slide\d+\.xml$/.test(file.name)
        );
      },
    });
    const data = picked[PPTX_SHIBA_DATA_PATH];
    const metaBytes = picked[PPTX_SHIBA_META_PATH];
    if (!data || !metaBytes || !isZipBytes(data)) return null;
    const meta = JSON.parse(strFromU8(metaBytes)) as { version?: unknown; digest?: unknown };
    if (meta.version !== 1 || typeof meta.digest !== 'string') return null;
    if (pptxSlidesDigest(picked) !== meta.digest) return null;
    return data;
  } catch {
    return null;
  }
}

// ───────────── PSD：Image Resource ID 4050 ("ShibaDesign") ─────────────

const PSD_SHIBA_MAGIC = [0x53, 0x48, 0x42, 0x41] as const; // 'SHBA'

/** 组装 PSD 4050 资源块的载荷：SHBA(4) + version(u16) + digestLen(u16) + digest(ascii) + shibaBytes */
export function buildPsdShibaResource(shibaBytes: Uint8Array, tailDigest: string): Uint8Array {
  const digestBytes = strToU8(tailDigest);
  const out = new Uint8Array(8 + digestBytes.length + shibaBytes.length);
  out[0] = PSD_SHIBA_MAGIC[0];
  out[1] = PSD_SHIBA_MAGIC[1];
  out[2] = PSD_SHIBA_MAGIC[2];
  out[3] = PSD_SHIBA_MAGIC[3];
  const view = new DataView(out.buffer);
  view.setUint16(4, 1, false);
  view.setUint16(6, digestBytes.length, false);
  out.set(digestBytes, 8);
  out.set(shibaBytes, 8 + digestBytes.length);
  return out;
}

/** 从 PSD 中提取未受外部改动的 .shiba 源数据；没有或已被 Photoshop 等改过时返回 null */
export function extractShibaFromPsd(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 38) return null;
  // 8BPS + version 1
  if (bytes[0] !== 0x38 || bytes[1] !== 0x42 || bytes[2] !== 0x50 || bytes[3] !== 0x53) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(4, false) !== 1) return null;

  let pos = 26;
  // Color Mode Data
  const colorLen = view.getUint32(pos, false);
  pos += 4 + colorLen;
  if (pos + 4 > bytes.length) return null;

  // Image Resources
  const resLen = view.getUint32(pos, false);
  pos += 4;
  const resEnd = pos + resLen;
  if (resEnd > bytes.length) return null;

  while (pos + 12 <= resEnd) {
    // 8BIM
    if (bytes[pos] !== 0x38 || bytes[pos + 1] !== 0x42 || bytes[pos + 2] !== 0x49 || bytes[pos + 3] !== 0x4d) {
      return null;
    }
    pos += 4;
    const id = view.getUint16(pos, false);
    pos += 2;
    const nameLen = bytes[pos]!;
    pos += 1 + nameLen + ((1 + nameLen) & 1);
    if (pos + 4 > resEnd) return null;
    const size = view.getUint32(pos, false);
    pos += 4;
    const dataEnd = pos + size;
    if (dataEnd > resEnd) return null;

    if (id === PSD_SHIBA_RESOURCE_ID && size > 12 && size <= MAX_EMBEDDED_SHIBA_BYTES + 128) {
      if (
        bytes[pos] === PSD_SHIBA_MAGIC[0] &&
        bytes[pos + 1] === PSD_SHIBA_MAGIC[1] &&
        bytes[pos + 2] === PSD_SHIBA_MAGIC[2] &&
        bytes[pos + 3] === PSD_SHIBA_MAGIC[3]
      ) {
        const version = view.getUint16(pos + 4, false);
        const digestLen = view.getUint16(pos + 6, false);
        if (version === 1 && digestLen > 0 && digestLen <= 128 && pos + 8 + digestLen + 4 <= dataEnd) {
          const expectedDigest = strFromU8(bytes.subarray(pos + 8, pos + 8 + digestLen));
          const actualDigest = bytesDigest(bytes.subarray(resEnd));
          if (actualDigest === expectedDigest) {
            const payload = bytes.subarray(pos + 8 + digestLen, dataEnd);
            if (isZipBytes(payload)) return payload.slice();
          }
        }
      }
    }
    pos = dataEnd + (size & 1);
  }
  return null;
}
