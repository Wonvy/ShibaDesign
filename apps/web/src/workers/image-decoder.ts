import type { ProxyDecoder } from '@shiba/renderer';

interface QueuedDecode {
  id: number;
  bytes: Uint8Array;
  maxSide: number;
  seq: number;
  resolve: (result: Awaited<ReturnType<ProxyDecoder>>) => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: QueuedDecode | null;
}

/**
 * 大图与多级代理图（LOD）在 Worker 池里解码（见 image-decoder.worker.ts）：
 * - 最多并发 2 个 Worker，用到时才按需启动；
 * - 队列按 `maxSide` 从小到大排序（512px 快速预览档永远优先，先让画布全亮出来再补高清），
 *   同档位按最新请求优先（LIFO：用户刚拖到眼前的图最先解）；
 * - 真正派发给 Worker 时才拷贝字节并用 Transferable 移交，避免排队期间囤积几十份大字节数组。
 */
export function createImageDecoder(): ProxyDecoder | null {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;
  const maxWorkers = typeof navigator !== 'undefined' && navigator.hardwareConcurrency >= 4 ? 2 : 1;
  const slots: WorkerSlot[] = [];
  const queue: QueuedDecode[] = [];
  let nextId = 1;
  let seq = 0;

  const spawn = (): WorkerSlot => {
    const worker = new Worker(new URL('./image-decoder.worker.ts', import.meta.url), { type: 'module' });
    const slot: WorkerSlot = { worker, busy: null };
    worker.onmessage = (event: MessageEvent) => {
      const data = event.data as { id: number; error?: true; width: number; height: number; pixels: Uint8ClampedArray };
      const task = slot.busy;
      slot.busy = null;
      if (task && task.id === data.id) {
        task.resolve(data.error ? null : { width: data.width, height: data.height, pixels: data.pixels });
      }
      pump();
    };
    // 单个 Worker 出错（比如单张超大像素 OOM）：只失败当前这一项并移掉这个坏 Worker，不连坐队列里别的正常图
    worker.onerror = () => {
      const task = slot.busy;
      slot.busy = null;
      worker.terminate();
      const index = slots.indexOf(slot);
      if (index >= 0) slots.splice(index, 1);
      task?.resolve(null);
      pump();
    };
    slots.push(slot);
    return slot;
  };

  const hasLargeInFlight = (): boolean => slots.some((s) => s.busy !== null && s.busy.maxSide > 1536);

  const pickNext = (allowLarge: boolean): QueuedDecode | null => {
    if (queue.length === 0) return null;
    let best = -1;
    for (let i = 0; i < queue.length; i++) {
      const cur = queue[i]!;
      if (!allowLarge && cur.maxSide > 1536) continue;
      if (best < 0) {
        best = i;
        continue;
      }
      const top = queue[best]!;
      // 先小档位（快速出图），同档位后进先出（刚拖到眼前的图优先）
      if (cur.maxSide < top.maxSide || (cur.maxSide === top.maxSide && cur.seq > top.seq)) {
        best = i;
      }
    }
    return best >= 0 ? queue.splice(best, 1)[0]! : null;
  };

  const pump = (): void => {
    while (queue.length > 0) {
      let slot = slots.find((s) => s.busy === null);
      if (!slot && slots.length < maxWorkers) slot = spawn();
      if (!slot) return;
      // 超大档位（>1536）同时只允许 1 个 Worker 跑，防止多张 4K 像素同时回传造成主线程 WASM 内存尖峰
      const task = pickNext(!hasLargeInFlight());
      if (!task) return;
      slot.busy = task;
      // 拷一份并通过 Transferable 移交：资源库里的原始字节还要留着保存和导出
      const copy = task.bytes.slice();
      slot.worker.postMessage({ id: task.id, bytes: copy, maxSide: task.maxSide }, [copy.buffer]);
    }
  };

  return (bytes, maxSide) =>
    new Promise((resolve) => {
      queue.push({ id: nextId++, bytes, maxSide, seq: ++seq, resolve });
      pump();
    });
}
