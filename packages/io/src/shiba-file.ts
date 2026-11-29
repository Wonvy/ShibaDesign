import { strFromU8, strToU8, unzipSync, zipSync, type Zippable } from 'fflate';
import {
  DocumentError,
  AUDIO_ASSET_TYPES,
  FONT_ASSET_MIMES,
  GLYPH_LIBRARY_MIME,
  validateDocument,
  type Asset,
  type AssetMeta,
  type DocumentData,
} from '@shiba/core';

/**
 * .shiba 文件格式。
 *
 * 一个 .shiba 文件是一个 ZIP 包：
 *
 *   manifest.json    格式标识、格式版本、资源清单
 *   document.json    文档数据（节点表）
 *   assets/<id>.png  文档引用的图片，文件名是内容的哈希
 *   thumbnail.png    封面（第一页幻灯片或第一张画板）的缩略图，可选：不用打开整份文档就能显示预览
 *
 * 用 ZIP 是因为图片本身已经压缩过，原样存进去最快；
 * 用户把扩展名改成 .zip 也能直接解开，拿回自己的图片。
 *
 * 打开文件时所有内容都按不可信输入处理：只读取认识的条目，限制总大小，文档结构要过校验。
 */

export const SHIBA_EXTENSION = '.shiba';
export const SHIBA_MIME = 'application/vnd.shibadesign';

const FORMAT = 'shibadesign';
const FORMAT_VERSION = 1;
/** 解压后的总大小上限，防止恶意构造的压缩包把内存撑爆 */
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024;
const MAX_JSON_BYTES = 256 * 1024 * 1024;
const THUMBNAIL = 'thumbnail.png';
/** 缩略图最大多少字节（几百像素见方的 PNG 通常几十 KB）；超过的不认 */
const MAX_THUMBNAIL_BYTES = 4 * 1024 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function isPng(bytes: Uint8Array): boolean {
  return bytes.length > PNG_SIGNATURE.length && PNG_SIGNATURE.every((b, i) => bytes[i] === b);
}

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/bmp': 'bmp',
  'image/webp': 'webp',
  // 从 PDF 导入的文字用到的字形库
  [GLYPH_LIBRARY_MIME]: 'json',
  // 从 PDF 带来的内嵌字体（以前漏了这两种：存成文件再打开时字体被丢掉，改过的字换成了别的字体）
  ...Object.fromEntries(FONT_ASSET_MIMES.map((mime) => [mime, mime.slice('font/'.length)])),
  // 背景音乐、幻灯片的声音
  ...AUDIO_ASSET_TYPES,
};

export interface ShibaFile {
  document: DocumentData;
  assets: Asset[];
  /** 封面的缩略图（PNG）。可选：旧文件没有，读到的不是 PNG、太大时也当作没有 */
  thumbnail?: Uint8Array;
}

export type ShibaFileErrorReason = 'notZip' | 'noManifest' | 'notShiba' | 'newerVersion' | 'badDocument' | 'tooLarge';

export class ShibaFileError extends Error {
  constructor(
    readonly reason: ShibaFileErrorReason,
    detail = '',
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
  }
}

interface Manifest {
  format: string;
  formatVersion: number;
  savedAt: string;
  assets: AssetMeta[];
}

function assetPath(meta: AssetMeta): string {
  return `assets/${meta.id}.${EXTENSIONS[meta.mime] ?? 'bin'}`;
}

/** 把文档和资源打成 .shiba 文件的字节 */
export function packShiba(file: ShibaFile, savedAt: Date = new Date()): Uint8Array {
  const manifest: Manifest = {
    format: FORMAT,
    formatVersion: FORMAT_VERSION,
    savedAt: savedAt.toISOString(),
    assets: file.assets.map((a) => a.meta),
  };
  const entries: Zippable = {
    'manifest.json': strToU8(JSON.stringify(manifest, null, 2)),
    'document.json': strToU8(JSON.stringify(file.document)),
  };
  // 图片已经是压缩格式，再压一遍几乎没有收益，只存不压
  for (const asset of file.assets) entries[assetPath(asset.meta)] = [asset.bytes, { level: 0 }];
  if (file.thumbnail && isPng(file.thumbnail) && file.thumbnail.length <= MAX_THUMBNAIL_BYTES) {
    entries[THUMBNAIL] = [file.thumbnail, { level: 0 }];
  }
  return zipSync(entries, { level: 6 });
}

/** 解开一个 .shiba 文件并校验。文件不合格时抛出 ShibaFileError */
export function unpackShiba(bytes: Uint8Array): ShibaFile {
  let total = 0;
  let oversized = false;
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, {
      filter(entry) {
        if (entry.name === THUMBNAIL) return entry.originalSize <= MAX_THUMBNAIL_BYTES;
        const known =
          entry.name === 'manifest.json' ||
          entry.name === 'document.json' ||
          /^assets\/[a-f0-9]{8,64}\.[a-z0-9]{1,5}$/.test(entry.name);
        if (!known) return false;
        total += entry.originalSize;
        if (total > MAX_UNPACKED_BYTES) oversized = true;
        if (entry.name.endsWith('.json') && entry.originalSize > MAX_JSON_BYTES) oversized = true;
        return !oversized;
      },
    });
  } catch {
    throw new ShibaFileError('notZip');
  }
  if (oversized) throw new ShibaFileError('tooLarge');

  const manifestBytes = entries['manifest.json'];
  const documentBytes = entries['document.json'];
  if (!manifestBytes || !documentBytes) throw new ShibaFileError('noManifest');

  const manifest = parseJson(manifestBytes);
  if (!isObject(manifest) || manifest.format !== FORMAT) throw new ShibaFileError('notShiba');
  if (typeof manifest.formatVersion !== 'number') throw new ShibaFileError('notShiba');
  if (manifest.formatVersion > FORMAT_VERSION) throw new ShibaFileError('newerVersion', String(manifest.formatVersion));

  let document: DocumentData;
  try {
    document = validateDocument(parseJson(documentBytes));
  } catch (error) {
    if (error instanceof DocumentError && error.reason === 'newerVersion') {
      throw new ShibaFileError('newerVersion', error.message);
    }
    throw new ShibaFileError('badDocument', error instanceof Error ? error.message : '');
  }

  const assets: Asset[] = [];
  for (const raw of Array.isArray(manifest.assets) ? manifest.assets : []) {
    const meta = parseAssetMeta(raw);
    if (!meta) continue;
    // 清单里有但包里没有的图片就跳过，画布上会显示占位，不影响打开文件
    const data = entries[assetPath(meta)];
    if (data) assets.push({ meta: { ...meta, size: data.byteLength }, bytes: data });
  }
  const thumbnail = entries[THUMBNAIL];
  return { document, assets, ...(thumbnail && isPng(thumbnail) ? { thumbnail } : {}) };
}

/**
 * 只取出 .shiba 文件里的缩略图，不解开、不校验文档（列表里显示预览用，很快）。
 * 不是 ZIP、没有缩略图、缩略图不是 PNG 或太大时返回 null
 */
export function readShibaThumbnail(bytes: Uint8Array): Uint8Array | null {
  try {
    const entries = unzipSync(bytes, {
      filter: (entry) => entry.name === THUMBNAIL && entry.originalSize <= MAX_THUMBNAIL_BYTES,
    });
    const thumbnail = entries[THUMBNAIL];
    return thumbnail && isPng(thumbnail) ? thumbnail : null;
  } catch {
    return null;
  }
}

function parseJson(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(strFromU8(bytes));
  } catch {
    throw new ShibaFileError('badDocument', 'invalid JSON');
  }
}

function parseAssetMeta(raw: unknown): AssetMeta | null {
  if (!isObject(raw)) return null;
  const { id, mime, width, height, name } = raw;
  if (typeof id !== 'string' || !/^[a-f0-9]{8,64}$/.test(id)) return null;
  if (typeof mime !== 'string' || !(mime in EXTENSIONS)) return null;
  // 图片要有尺寸；字形库这类非图片资源的尺寸是 0
  const image = mime.startsWith('image/');
  if (image ? !isPositive(width) || !isPositive(height) : width !== 0 || height !== 0) return null;
  return {
    id,
    mime,
    width: width as number,
    height: height as number,
    size: 0,
    ...(typeof name === 'string' ? { name: name.slice(0, 255) } : {}),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
