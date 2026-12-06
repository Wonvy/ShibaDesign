import { contentAwareFill, poissonBlend, type PoissonPatchResult } from '@shiba/core/retouch';
import type { InpaintSolver, PoissonSolver } from '@shiba/editor';

interface PendingTask {
  resolve: (result: PoissonPatchResult | null) => void;
  fallback: () => PoissonPatchResult | null;
}

/**
 * 修补工具与内容识别填充共用的后台求解器（见 retouch.worker.ts）：
 * 两个求解器共享同一个懒加载 Worker，用到时才启动；若 Worker 启动或运行异常，
 * 立即用同步算法完成当前待处理任务并降级为同步模式，绝不静默丢弃用户的修补操作。
 */
export function createRetouchSolvers(): { poisson: PoissonSolver | null; inpaint: InpaintSolver | null } {
  if (typeof Worker === 'undefined') return { poisson: null, inpaint: null };
  let worker: Worker | null = null;
  let disabled = false;
  let nextId = 1;
  const waiting = new Map<number, PendingTask>();

  const failToSync = (reason: unknown): void => {
    console.warn('[shiba] 修补后台 Worker 不可用，已自动回退到同步求解', reason);
    disabled = true;
    const pending = [...waiting.values()];
    waiting.clear();
    worker?.terminate();
    worker = null;
    for (const task of pending) {
      try {
        task.resolve(task.fallback());
      } catch {
        task.resolve(null);
      }
    }
  };

  const start = (): Worker => {
    worker = new Worker(new URL('./retouch.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<{ id: number; result: PoissonPatchResult | null }>) => {
      const { id, result } = event.data;
      const task = waiting.get(id);
      waiting.delete(id);
      task?.resolve(result);
    };
    worker.onerror = (event) => failToSync(event.message || event);
    worker.onmessageerror = (event) => failToSync(event);
    return worker;
  };

  const poisson: PoissonSolver = (targetRgba, sourceRgba, mask, width, height, offsetX, offsetY, options) => {
    const runSync = () => poissonBlend(targetRgba, sourceRgba, mask, width, height, offsetX, offsetY, options);
    if (disabled) return Promise.resolve(runSync());
    try {
      return new Promise<PoissonPatchResult | null>((resolve) => {
        const id = nextId++;
        waiting.set(id, { resolve, fallback: runSync });
        const targetCopy = targetRgba.slice();
        const same = targetRgba === sourceRgba;
        const sourceCopy = same ? targetCopy : sourceRgba.slice();
        const maskCopy = mask.slice();
        const transfer: Transferable[] = same
          ? [targetCopy.buffer, maskCopy.buffer]
          : [targetCopy.buffer, sourceCopy.buffer, maskCopy.buffer];
        (worker ?? start()).postMessage(
          {
            kind: 'poisson',
            id,
            targetRgba: targetCopy,
            sourceRgba: sourceCopy,
            mask: maskCopy,
            width,
            height,
            offsetX,
            offsetY,
            options,
          },
          transfer,
        );
      });
    } catch (error) {
      failToSync(error);
      return Promise.resolve(runSync());
    }
  };

  const inpaint: InpaintSolver = (rgba, mask, width, height, options) => {
    const runSync = () => contentAwareFill(rgba, mask, width, height, options);
    if (disabled) return Promise.resolve(runSync());
    try {
      return new Promise<PoissonPatchResult | null>((resolve) => {
        const id = nextId++;
        waiting.set(id, { resolve, fallback: runSync });
        const rgbaCopy = rgba.slice();
        const maskCopy = mask.slice();
        (worker ?? start()).postMessage(
          {
            kind: 'inpaint',
            id,
            rgba: rgbaCopy,
            mask: maskCopy,
            width,
            height,
            options,
          },
          [rgbaCopy.buffer, maskCopy.buffer],
        );
      });
    } catch (error) {
      failToSync(error);
      return Promise.resolve(runSync());
    }
  };

  return { poisson, inpaint };
}

/** 兼容旧调用：只取泊松无缝融合求解器 */
export function createPoissonSolver(): PoissonSolver | null {
  return createRetouchSolvers().poisson;
}
