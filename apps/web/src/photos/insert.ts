import type { NodeId, Point } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { placeImageFiles } from '../files';
import { allowedUrl, parsePhoto, photoAssetName, photoKey, photoProvider, type Photo } from './providers';

export { parsePhoto, photoAssetName, photoCaption } from './providers';

/** 从"图片"面板拖到画布上时带着的数据（一张图片的信息，JSON） */
export const PHOTO_DRAG_TYPE = 'application/x-shiba-photo';

/** 下载的图片最大多少字节：再大的多半是扫描的大图，下载、编辑都慢，换成缩略图 */
const MAX_BYTES = 40 * 1024 * 1024;

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
};

/** 拖进来的数据（JSON） */
export function photoFromDrag(data: string): Photo | null {
  try {
    return parsePhoto(JSON.parse(data));
  } catch {
    return null;
  }
}

/** 取一张图片：只连这个源允许的主机，不带上任何凭据 */
export async function fetchPhotoBlob(photo: Photo, url: string): Promise<Blob> {
  const provider = photoProvider(photo.provider);
  if (!provider || !allowedUrl(url, provider.hosts)) throw new Error('bad photo url');
  const response = await fetch(url, { mode: 'cors', credentials: 'omit' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  if (!blob.type.startsWith('image/') || blob.size === 0) throw new Error(`not an image: ${blob.type}`);
  if (blob.size > MAX_BYTES) throw new Error('too large');
  return blob;
}

/**
 * Unsplash 的接口条款：用户真的用了一张图时要请求一下它的下载统计地址。失败了不影响插入
 */
async function track(photo: Photo): Promise<void> {
  if (!photo.track) return;
  const key = photoKey(photo.provider);
  if (!key) return;
  try {
    await fetch(photo.track, {
      mode: 'cors',
      credentials: 'omit',
      headers: { Authorization: `Client-ID ${key}`, 'Accept-Version': 'v1' },
    });
  } catch {
    // 统计而已，连不上就算了
  }
}

/**
 * 下载一张在线图片放进文档：先要原图，原图取不到（太大、出错）时用缩略图。
 * 给了 targetIds（拖到了某个形状或已有图片上，或选中形状后双击图片）时直接填进这些形状内部或替换它们的图片；
 * 否则放在 at（世界坐标），不给时放在画布中间。图片的名字带着标题、作者、许可和来源
 */
export async function insertPhoto(
  editor: Editor,
  photo: Photo,
  at?: Point,
  targetIds?: NodeId | readonly NodeId[],
): Promise<void> {
  let blob: Blob;
  try {
    blob = await fetchPhotoBlob(photo, photo.full);
  } catch {
    blob = await fetchPhotoBlob(photo, photo.thumb);
  }
  const extension = EXTENSIONS[blob.type] ?? 'jpg';
  const file = new File([blob], `${photoAssetName(photo)}.${extension}`, { type: blob.type });
  await placeImageFiles(editor, [file], at, targetIds);
  void track(photo);
}
