import { matteSize, matteToRgba, type ImageFill, type NodeId } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import type { Image } from 'canvaskit-wasm';
import { i18n } from './i18n';
import { toast } from './ui/toast';
import { MODEL_SIDE, type MattingMessage, type MattingRequest, type MattingStage } from './workers/matting-protocol';

/**
 * 去背景（"日常编辑和修图"里的抠图）：用 ISNet 模型认出图片的主体，生成一张蒙版（ImageFill.matte），原图不动。
 * 模型在 Worker 里跑（matting.worker.ts），这里负责准备输入、把结果存成 PNG 资源、写进文档（一步撤销）。
 *
 * 模型文件不进仓库：npm run fetch-models 下载到 apps/web/public/models/ 并校验 SHA-256，构建时跟着拷进产物。
 * 第一次去背景时浏览器下载它（约 44 MB），存进 Cache Storage，之后离线也能用。
 */

const MODEL_URL = `${import.meta.env.BASE_URL}models/isnet-general-use-int8.onnx`;

const t = (key: string, options: Record<string, unknown> = {}): string => i18n.t(key, options);

export interface MattingStatus {
  busy: boolean;
  stage: MattingStage | null;
  /** 下载进度 0 到 1；不知道总大小或者不在下载时是 null */
  progress: number | null;
}

let status: MattingStatus = { busy: false, stage: null, progress: null };
const listeners = new Set<() => void>();

function setStatus(next: MattingStatus): void {
  status = next;
  for (const listener of [...listeners]) listener();
}

export function mattingStatus(): MattingStatus {
  return status;
}

export function subscribeMatting(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

// ───────────── Worker ─────────────

let worker: Worker | null = null;
let nextId = 1;
const waiting = new Map<
  number,
  {
    resolve: (result: { alpha: Uint8Array; milliseconds: number; refineMilliseconds: number }) => void;
    reject: (error: MattingError) => void;
  }
>();

class MattingError extends Error {
  constructor(
    readonly reason: 'modelMissing' | 'failed',
    message: string,
  ) {
    super(message);
  }
}

function startWorker(): Worker {
  const created = new Worker(new URL('./workers/matting.worker.ts', import.meta.url), { type: 'module' });
  created.onmessage = (event: MessageEvent<MattingMessage>) => {
    const message = event.data;
    const pending = waiting.get(message.id);
    if (!pending) return;
    if (message.type === 'progress') {
      const progress =
        message.stage === 'download' && message.total ? Math.min(1, (message.loaded ?? 0) / message.total) : null;
      setStatus({ busy: true, stage: message.stage, progress });
      return;
    }
    waiting.delete(message.id);
    if (message.type === 'done') pending.resolve(message);
    else pending.reject(new MattingError(message.reason, message.message));
  };
  // Worker 整个出错（比如内存不够）：等着的全部失败，下次重新启动
  created.onerror = (event) => {
    for (const pending of waiting.values()) pending.reject(new MattingError('failed', event.message));
    waiting.clear();
    created.terminate();
    if (worker === created) worker = null;
  };
  return created;
}

function inferMatte(
  pixels: Uint8Array,
  guide: Uint8Array | null,
  width: number,
  height: number,
): Promise<{ alpha: Uint8Array; milliseconds: number; refineMilliseconds: number }> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    worker ??= startWorker();
    const request: MattingRequest = { id, pixels, width, height, modelUrl: MODEL_URL, ...(guide ? { guide } : {}) };
    worker.postMessage(request, guide ? [pixels.buffer, guide.buffer] : [pixels.buffer]);
  });
}

// ───────────── 准备输入、存结果 ─────────────

/**
 * 把图片拉伸成 width × height（不保持宽高比），读出不预乘的 RGBA。
 * 模型的输入是 MODEL_SIDE × MODEL_SIDE（和模型训练时一样）；边缘细化用的原图是蒙版大小
 */
function resized(editor: Editor, image: Image, width: number, height: number): Uint8Array | null {
  const { ck } = editor;
  const surface = ck.MakeSurface(width, height);
  if (!surface) return null;
  const canvas = surface.getCanvas();
  canvas.clear(ck.TRANSPARENT);
  const paint = new ck.Paint();
  const shader = image.makeShaderOptions(
    ck.TileMode.Clamp,
    ck.TileMode.Clamp,
    ck.FilterMode.Linear,
    ck.MipmapMode.Linear,
    [width / image.width(), 0, 0, 0, height / image.height(), 0, 0, 0, 1],
  );
  paint.setShader(shader);
  canvas.drawRect(ck.LTRBRect(0, 0, width, height), paint);
  paint.delete();
  shader.delete();
  const snapshot = surface.makeImageSnapshot();
  const pixels = snapshot.readPixels(0, 0, {
    width,
    height,
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  });
  snapshot.delete();
  surface.delete();
  return pixels ? new Uint8Array(pixels) : null;
}

/** 蒙版的透明度 → PNG（白色，透明度是蒙版） */
function encodeMatte(editor: Editor, alpha: Uint8Array, width: number, height: number): Uint8Array | null {
  const { ck } = editor;
  const image = ck.MakeImage(
    {
      width,
      height,
      alphaType: ck.AlphaType.Unpremul,
      colorType: ck.ColorType.RGBA_8888,
      colorSpace: ck.ColorSpace.SRGB,
    },
    matteToRgba(alpha),
    width * 4,
  );
  if (!image) return null;
  const bytes = image.encodeToBytes();
  image.delete();
  return bytes ? bytes.slice() : null;
}

function imageFillOf(editor: Editor, id: NodeId): ImageFill | null {
  const node = editor.store.get(id);
  return node && 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
}

/** 认出过的图片 → 蒙版资源：同一张图再去背景（比如修坏了想重来）不用再跑一遍模型 */
const recognized = new Map<string, string>();

/** 一张图片的自动蒙版：认过的直接用，没认过的跑模型。返回蒙版资源 id */
async function matteFor(editor: Editor, assetId: string): Promise<string> {
  const known = recognized.get(assetId);
  if (known && editor.assets.has(known)) return known;
  const image = editor.images.get(assetId);
  const meta = editor.assets.meta(assetId);
  if (!image || !meta) throw new MattingError('failed', t('matte.notReady'));
  const pixels = resized(editor, image, MODEL_SIDE, MODEL_SIDE);
  if (!pixels) throw new MattingError('failed', 'no surface');
  const size = matteSize(meta.width, meta.height);
  const guide = resized(editor, image, size.width, size.height);
  const { alpha, milliseconds, refineMilliseconds } = await inferMatte(pixels, guide, size.width, size.height);
  console.info(
    `[shiba] 去背景：${meta.width} × ${meta.height}，模型跑了 ${milliseconds} 毫秒，边缘细化 ${refineMilliseconds} 毫秒`,
  );
  const png = encodeMatte(editor, alpha, size.width, size.height);
  if (!png) throw new MattingError('failed', 'encode');
  const matte = await editor.assets.add(png, { mime: 'image/png', ...size });
  recognized.set(assetId, matte.id);
  return matte.id;
}

/**
 * 给这些对象的图片去背景：每张不同的图片跑一次模型，最后一次写进文档（一步撤销）。
 * 已经有蒙版的会换成自动识别的结果（画笔修过的部分不要了）。同一时间只做一批
 */
export async function removeBackground(editor: Editor, ids: readonly NodeId[]): Promise<void> {
  if (status.busy) return;
  const targets = ids.flatMap((id) => {
    const fill = imageFillOf(editor, id);
    return fill ? [{ id, assetId: fill.assetId }] : [];
  });
  if (targets.length === 0) return;
  setStatus({ busy: true, stage: 'prepare', progress: null });
  const mattes = new Map<string, string>();
  try {
    for (const { assetId } of targets) {
      if (!mattes.has(assetId)) mattes.set(assetId, await matteFor(editor, assetId));
    }
  } catch (error) {
    const reason =
      error instanceof MattingError && error.reason === 'modelMissing'
        ? t('matte.modelMissing')
        : error instanceof Error
          ? error.message
          : String(error);
    console.error('[shiba] 去背景失败', error);
    toast(t('matte.failed', { reason }), 'error');
    return;
  } finally {
    setStatus({ busy: false, stage: null, progress: null });
  }
  editor.store.transact('remove background', (tx) => {
    for (const { id, assetId } of targets) {
      const fill = imageFillOf(editor, id);
      // 跑模型期间对象被删了、图片换了：不管它
      const matte = mattes.get(assetId);
      if (fill && fill.assetId === assetId && matte) tx.update(id, { fill: { ...fill, matte: { assetId: matte } } });
    }
  });
  editor.store.sealHistory();
  toast(t('matte.done'));
}

/** 不跑模型，给图片配一张全部留下的蒙版，再用画笔手动擦（模型认错了主体，或者只想擦掉一块） */
export async function startManualMatte(editor: Editor, id: NodeId): Promise<void> {
  const fill = imageFillOf(editor, id);
  const meta = fill ? editor.assets.meta(fill.assetId) : undefined;
  if (!fill || !meta) return;
  if (!fill.matte) {
    const size = matteSize(meta.width, meta.height);
    const png = encodeMatte(editor, new Uint8Array(size.width * size.height).fill(255), size.width, size.height);
    if (!png) return;
    const matte = await editor.assets.add(png, { mime: 'image/png', ...size });
    editor.commands.run('image.matte', { ids: [id], matte: { assetId: matte.id } });
  } else if (fill.matte.hidden) {
    editor.commands.run('image.matte', { ids: [id], matte: { ...fill.matte, hidden: undefined } });
  }
  editor.select([id]);
  editor.setTool('matte-brush');
}
