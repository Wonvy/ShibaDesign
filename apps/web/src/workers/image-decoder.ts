import type { ProxyDecoder } from '@shiba/renderer';

/**
 * 大图的代理图在 Worker 里解码（见 image-decoder.worker.ts）。一个 Worker 一个一个地解，用到时才启动；
 * 浏览器不支持 Worker 或 OffscreenCanvas 时返回 null，由图片缓存同步解码
 */
export function createImageDecoder(): ProxyDecoder | null {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;
  let worker: Worker | null = null;
  let nextId = 1;
  const waiting = new Map<number, (result: Awaited<ReturnType<ProxyDecoder>>) => void>();
  const start = (): Worker => {
    worker = new Worker(new URL('./image-decoder.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent) => {
      const data = event.data as { id: number; error?: true; width: number; height: number; pixels: Uint8ClampedArray };
      const resolve = waiting.get(data.id);
      waiting.delete(data.id);
      resolve?.(data.error ? null : { width: data.width, height: data.height, pixels: data.pixels });
    };
    // Worker 出错（比如内存不够）：等着的全部当作解不出来
    worker.onerror = () => {
      for (const resolve of waiting.values()) resolve(null);
      waiting.clear();
      worker?.terminate();
      worker = null;
    };
    return worker;
  };
  return (bytes, maxSide) =>
    new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      // 拷一份交出去：资源库里的字节还要留着（保存、导出时用原图）
      (worker ?? start()).postMessage({ id, bytes: bytes.slice(), maxSide });
    });
}
