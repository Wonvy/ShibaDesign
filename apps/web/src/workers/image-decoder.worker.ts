/// <reference lib="webworker" />

/**
 * 在 Worker 里解码大图并缩小（见渲染器 images.ts 的 ProxyDecoder）：主线程不用停下来等解码。
 * 收到 { id, bytes, maxSide }，解码（按 EXIF 里的拍摄方向转正，和渲染引擎一样），长边超过 maxSide 时按比例缩小，
 * 回传不预乘的 RGBA 像素（转移所有权，不拷贝）。解不出来时回传 { id, error: true }
 */

interface DecodeRequest {
  id: number;
  bytes: Uint8Array;
  maxSide: number;
}

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = async (event: MessageEvent<DecodeRequest>) => {
  const { id, bytes, maxSide } = event.data;
  try {
    const bitmap = await createImageBitmap(new Blob([bytes as BlobPart]), { imageOrientation: 'from-image' });
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no 2d context');
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const pixels = context.getImageData(0, 0, width, height).data;
    scope.postMessage({ id, width, height, pixels }, [pixels.buffer]);
  } catch {
    scope.postMessage({ id, error: true });
  }
};
