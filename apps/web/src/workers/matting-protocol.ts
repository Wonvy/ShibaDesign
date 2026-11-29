/** 去背景的 Worker（matting.worker.ts）和主线程（matting.ts）之间传的消息 */

/** 模型的输入是 MODEL_SIDE × MODEL_SIDE 的图 */
export const MODEL_SIDE = 1024;

export interface MattingRequest {
  id: number;
  /** MODEL_SIDE × MODEL_SIDE 的不预乘 RGBA */
  pixels: Uint8Array;
  /** 蒙版大小 */
  width: number;
  height: number;
  modelUrl: string;
}

export type MattingStage = 'download' | 'prepare' | 'run';

export type MattingMessage =
  | { id: number; type: 'progress'; stage: MattingStage; loaded?: number; total?: number }
  | { id: number; type: 'done'; alpha: Uint8Array; milliseconds: number }
  | { id: number; type: 'error'; reason: 'modelMissing' | 'failed'; message: string };
