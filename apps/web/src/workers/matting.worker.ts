/// <reference lib="webworker" />
import * as ort from 'onnxruntime-web/wasm';
import wasmUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import glueUrl from 'onnxruntime-web/ort-wasm-simd-threaded.mjs?url';
import { matteFromScores, refineMatte } from '@shiba/core';
import { MODEL_SIDE, type MattingMessage, type MattingRequest } from './matting-protocol';

/**
 * 去背景：在 Worker 里跑 ISNet（DIS，"高精度二值分割"的通用模型，int8 量化版，约 44 MB），不卡界面。
 * 见 matting.ts。
 *
 * - 模型文件在 /models/ 下（npm run fetch-models 下载并校验），第一次用时下载，存进 Cache Storage，以后不再下载
 * - 用 WASM（CPU）跑。试过 WebGPU：onnxruntime-web 1.31.1 的 WebGPU 版 MaxPool 不支持 ceil_mode，ISNet 正好用到，
 *   跑的时候报错，所以不用它（也省得多下载 15 MB 的 WebGPU 版运行时）
 * - 主线程把图片缩放成 1024 × 1024 的 RGBA 传过来，这里按模型的要求归一化：(像素 − 128) ÷ 256，排成 [1, 3, 1024, 1024]
 * - 模型输出 [1, 1, 1024, 1024]（越大越像前景，模型还有 11 个辅助输出，只取主输出），拉伸、缩放成蒙版大小，
 *   再按原图的颜色细化软边（core 的 refineMatte），回传 0–255 的透明度
 * - 页面跨源隔离（有 SharedArrayBuffer）时开多线程，最多 8 个
 */

const scope = self as unknown as DedicatedWorkerGlobalScope;
const CACHE = 'shiba-models';

let session: ort.InferenceSession | null = null;

class ModelMissing extends Error {}

/** 取模型文件：Cache Storage 里有就用，没有就下载（报告进度）再存进去 */
async function loadModel(url: string, report: (loaded: number, total: number) => void): Promise<Uint8Array> {
  const cache = typeof caches !== 'undefined' ? await caches.open(CACHE).catch(() => null) : null;
  const cached = await cache?.match(url);
  if (cached) return new Uint8Array(await cached.arrayBuffer());
  const response = await fetch(url);
  // 开发服务器找不到文件时会回一个网页（单页应用的兜底），不是模型
  const type = response.headers.get('content-type') ?? '';
  if (!response.ok || type.includes('text/html')) throw new ModelMissing(`${response.status} ${url}`);
  const total = Number(response.headers.get('content-length')) || 0;
  const reader = response.body?.getReader();
  let bytes: Uint8Array;
  if (!reader) bytes = new Uint8Array(await response.arrayBuffer());
  else {
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      report(loaded, total);
    }
    bytes = new Uint8Array(loaded);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.byteLength;
    }
  }
  await cache
    ?.put(url, new Response(bytes as BlobPart, { headers: { 'content-type': 'application/octet-stream' } }))
    .catch(() => undefined);
  return bytes;
}

async function createSession(bytes: Uint8Array): Promise<ort.InferenceSession> {
  // 运行时的 JS 胶水也单独给一个文件：多线程时每个线程是一个 Worker，从这个文件启动。不给的话打包后的胶水在这个 Worker
  // 的脚本里，线程会把整个去背景的 Worker 再启动一遍，模型永远准备不好（开发服务器里不打包，看不出来）
  ort.env.wasm.wasmPaths = { wasm: wasmUrl, mjs: glueUrl };
  // 多线程要 SharedArrayBuffer，只有跨源隔离的页面才有；没有时用单线程
  // 512 × 512 的鹦鹉：单线程 6 秒左右，4 个线程 1.9 秒，8 个线程 1.5 秒（10 核的 Mac）
  ort.env.wasm.numThreads = scope.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 1) : 1;
  return ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
}

/** RGBA → [1, 3, 1024, 1024] 的浮点，(像素 − 128) ÷ 256 */
function toInput(pixels: Uint8Array): Float32Array {
  const plane = MODEL_SIDE * MODEL_SIDE;
  const input = new Float32Array(plane * 3);
  for (let i = 0; i < plane; i++) {
    input[i] = (pixels[i * 4]! - 128) / 256;
    input[plane + i] = (pixels[i * 4 + 1]! - 128) / 256;
    input[plane * 2 + i] = (pixels[i * 4 + 2]! - 128) / 256;
  }
  return input;
}

async function run(request: MattingRequest): Promise<MattingMessage> {
  const { id } = request;
  const post = (message: MattingMessage) => scope.postMessage(message);
  if (!session) {
    const bytes = await loadModel(request.modelUrl, (loaded, total) =>
      post({ id, type: 'progress', stage: 'download', loaded, total }),
    );
    post({ id, type: 'progress', stage: 'prepare' });
    session = await createSession(bytes);
  }
  post({ id, type: 'progress', stage: 'run' });
  const started = performance.now();
  const input = new ort.Tensor('float32', toInput(request.pixels), [1, 3, MODEL_SIDE, MODEL_SIDE]);
  const inputName = session.inputNames[0]!;
  const outputName = session.outputNames.includes('output') ? 'output' : session.outputNames[0]!;
  let scores: Float32Array;
  try {
    const results = await session.run({ [inputName]: input }, [outputName]);
    const output = results[outputName]!;
    scores = (await output.getData()) as Float32Array;
    output.dispose();
  } finally {
    input.dispose();
  }
  const raw = matteFromScores(scores, MODEL_SIDE, request.width, request.height);
  const milliseconds = Math.round(performance.now() - started);
  // 边缘细化：按原图的颜色把软边那一圈重新算一遍
  const refineStarted = performance.now();
  const alpha = request.guide ? refineMatte(raw, request.guide, request.width, request.height) : raw;
  return { id, type: 'done', alpha, milliseconds, refineMilliseconds: Math.round(performance.now() - refineStarted) };
}

scope.onmessage = async (event: MessageEvent<MattingRequest>) => {
  const { id } = event.data;
  try {
    const message = await run(event.data);
    scope.postMessage(message, message.type === 'done' ? [message.alpha.buffer] : []);
  } catch (error) {
    const reason = error instanceof ModelMissing ? 'modelMissing' : 'failed';
    const message = error instanceof Error ? error.message : String(error);
    scope.postMessage({ id, type: 'error', reason, message } satisfies MattingMessage);
  }
};
