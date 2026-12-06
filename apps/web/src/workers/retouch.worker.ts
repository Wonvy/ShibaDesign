/// <reference lib="webworker" />
import {
  contentAwareFill,
  poissonBlend,
  type ContentAwareOptions,
  type PoissonBlendOptions,
} from '@shiba/core/retouch';

/**
 * 后台跑修补工具的泊松无缝融合与内容识别填充（PatchMatch + 泊松融合），不卡住画布和界面。
 * 只从 @shiba/core/retouch 引入纯 TypedArray 像素算法，不拖入文档模型或第三方库，启动极快。
 * 输入的像素数组和掩码通过 Transferable 传进来，算完的局部补丁同样零拷贝传回主线程。
 */

interface PoissonRequest {
  kind: 'poisson';
  id: number;
  targetRgba: Uint8Array;
  sourceRgba: Uint8Array;
  mask: Uint8Array;
  width: number;
  height: number;
  offsetX: number;
  offsetY: number;
  options?: PoissonBlendOptions;
}

interface InpaintRequest {
  kind: 'inpaint';
  id: number;
  rgba: Uint8Array;
  mask: Uint8Array;
  width: number;
  height: number;
  options?: ContentAwareOptions;
}

type RetouchRequest = PoissonRequest | InpaintRequest;

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (event: MessageEvent<RetouchRequest>) => {
  const req = event.data;
  try {
    const result =
      req.kind === 'inpaint'
        ? contentAwareFill(req.rgba, req.mask, req.width, req.height, req.options)
        : poissonBlend(
            req.targetRgba,
            req.sourceRgba,
            req.mask,
            req.width,
            req.height,
            req.offsetX,
            req.offsetY,
            req.options,
          );
    if (!result) {
      scope.postMessage({ id: req.id, result: null });
      return;
    }
    const { bounds, rgba } = result;
    scope.postMessage({ id: req.id, result: { bounds, rgba } }, [rgba.buffer]);
  } catch {
    scope.postMessage({ id: req.id, result: null });
  }
};
