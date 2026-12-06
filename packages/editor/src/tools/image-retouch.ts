import type { Image, Surface } from 'canvaskit-wasm';
import {
  applyToPoint,
  assetIdsOf,
  invert,
  rectContainsPoint,
  retouchSize,
  worldTransform,
  type ContentAwareOptions,
  type ImageFill,
  type NodeId,
  type Point,
  type PoissonBlendOptions,
  type PoissonPatchResult,
  type SceneNode,
} from '@shiba/core';
import { activeRetouchId, placeImage } from '@shiba/renderer';
import type { Editor } from '../editor';

/**
 * 魔棒、快速选择、仿制图章、修补工具共用的图像读写与坐标工具。
 *
 * - 支持自动拾取：已选中图片时直接改选中的（多选时取点中最上面那张）；没选中图片时，
 *   直接点画布上任意一张未锁定的图片也会自动选中它并开始操作，减少切回选择工具的来回。
 * - 所有工具统一在"工作分辨率"（长边 ≤ 4096，与代理图对齐）上运算像素，
 *   并读取"原图 + 未隐藏修补层"的合成像素，这样多次修补、仿制后再魔棒/快速选择看到的是修补后的真实画面。
 */

export interface ImageToolTarget {
  node: SceneNode;
  fill: ImageFill;
  image: Image;
  /** 当前正在生效的修补层图片（隐藏或没有时为 null） */
  retouch: Image | null;
  workWidth: number;
  workHeight: number;
}

/** 异步泊松融合求解器接口（浏览器端接入 Web Worker，Node/无 Worker 时同步回退 core.poissonBlend） */
export type PoissonSolver = (
  targetRgba: Uint8Array,
  sourceRgba: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  offsetX: number,
  offsetY: number,
  options?: PoissonBlendOptions,
) => Promise<PoissonPatchResult | null>;

/** 异步内容识别填充求解器接口（浏览器端走 Web Worker，Node/无 Worker 时同步回退 core.contentAwareFill） */
export type InpaintSolver = (
  rgba: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
  options?: ContentAwareOptions,
) => Promise<PoissonPatchResult | null>;

/** 从节点取出可用的图片填充目标（图片已解码且节点未锁定、可见） */
export function imageTargetOf(editor: Editor, node: SceneNode | undefined): ImageToolTarget | null {
  if (!node || !node.visible || node.locked) return null;
  const fill = 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
  if (!fill) return null;
  const image = editor.images.get(fill.assetId);
  if (!image) return null;
  const retouchId = activeRetouchId(fill);
  const retouch = retouchId ? (editor.images.get(retouchId) ?? null) : null;
  const size = retouchSize(image.width(), image.height());
  return { node, fill, image, retouch, workWidth: size.width, workHeight: size.height };
}

/**
 * 查找当前可操作的一张图片：
 * 1. 先在当前选中的节点里找（选多张且给了 at 时取盖住该位置的最上面那张）；
 * 2. 若当前没选中任何图片且给了点击位置 at，且 allowPick=true，自动点选光标下方的图片节点。
 */
export function pickImageToolTarget(editor: Editor, at?: Point, allowPick = true): ImageToolTarget | null {
  const selected = editor.selectedNodes().flatMap((node) => imageTargetOf(editor, node) ?? []);
  if (selected.length === 1 && (!at || rectContainsPoint(editor.geometry.worldBounds(selected[0]!.node), at.x, at.y))) {
    return selected[0]!;
  }
  if (selected.length > 1 && at) {
    for (let i = selected.length - 1; i >= 0; i--) {
      if (rectContainsPoint(editor.geometry.worldBounds(selected[i]!.node), at.x, at.y)) return selected[i]!;
    }
  }
  if (selected.length === 1 && !at) return selected[0]!;
  if (at && allowPick) {
    const hit = editor.pickDeep(at) ?? editor.pick(at).node;
    const picked = imageTargetOf(editor, hit ?? undefined);
    if (picked) {
      editor.select([picked.node.id]);
      return picked;
    }
  }
  return selected.length === 1 ? selected[0]! : null;
}

/** 世界坐标 ↔ 工作图像像素坐标 ↔ 屏幕 CSS 像素坐标的双向映射 */
export interface ImageCoordMapping {
  worldToPixel(p: Point): Point;
  pixelToWorld(p: Point): Point;
  pixelToScreen(p: Point): Point;
  /** 把屏幕像素半径换算成工作图像像素半径（节点可能缩放或不等比，横竖各量一次取平均） */
  screenRadiusToPixel(screenRadius: number, atWorld: Point): number;
}

export function imageCoordMapping(editor: Editor, target: ImageToolTarget): ImageCoordMapping | null {
  const world = worldTransform(editor.store, target.node.id);
  const inverse = invert(world);
  if (!inverse) return null;
  const bounds = editor.geometry.localBounds(target.node);
  const place = placeImage(target.image.width(), target.image.height(), bounds, target.fill);
  const kx = target.workWidth / Math.max(1, target.image.width());
  const ky = target.workHeight / Math.max(1, target.image.height());

  const worldToPixel = (p: Point): Point => {
    const [lx, ly] = applyToPoint(inverse, p.x, p.y);
    return {
      x: ((lx - place.tx) / place.sx) * kx,
      y: ((ly - place.ty) / place.sy) * ky,
    };
  };

  const pixelToWorld = (p: Point): Point => {
    const lx = place.tx + (p.x / kx) * place.sx;
    const ly = place.ty + (p.y / ky) * place.sy;
    const [wx, wy] = applyToPoint(world, lx, ly);
    return { x: wx, y: wy };
  };

  const pixelToScreen = (p: Point): Point => {
    const w = pixelToWorld(p);
    return editor.worldToScreen(w.x, w.y);
  };

  const screenRadiusToPixel = (screenRadius: number, atWorld: Point): number => {
    const worldR = screenRadius / Math.max(editor.camera.zoom, 1e-4);
    const o = worldToPixel(atWorld);
    const dx = worldToPixel({ x: atWorld.x + worldR, y: atWorld.y });
    const dy = worldToPixel({ x: atWorld.x, y: atWorld.y + worldR });
    return Math.max(0.5, (Math.hypot(dx.x - o.x, dx.y - o.y) + Math.hypot(dy.x - o.x, dy.y - o.y)) / 2);
  };

  return { worldToPixel, pixelToWorld, pixelToScreen, screenRadiusToPixel };
}

/** 读出目标图片"原图 + 当前未隐藏修补层"的合成不预乘 RGBA 像素（尺寸为 workWidth × workHeight） */
export function readComposedPixels(editor: Editor, target: ImageToolTarget): Uint8Array | null {
  const { ck } = editor;
  const { workWidth: w, workHeight: h, image, retouch } = target;
  const surface = ck.MakeSurface(w, h);
  if (!surface) return null;
  const canvas = surface.getCanvas();
  canvas.clear(ck.TRANSPARENT);

  const drawScaled = (img: Image): void => {
    const paint = new ck.Paint();
    const shader = img.makeShaderOptions(
      ck.TileMode.Clamp,
      ck.TileMode.Clamp,
      ck.FilterMode.Linear,
      ck.MipmapMode.Linear,
      [w / Math.max(1, img.width()), 0, 0, 0, h / Math.max(1, img.height()), 0, 0, 0, 1],
    );
    paint.setShader(shader);
    canvas.drawRect(ck.LTRBRect(0, 0, w, h), paint);
    paint.delete();
    shader.delete();
  };

  drawScaled(image);
  if (retouch) drawScaled(retouch);

  const snapshot = surface.makeImageSnapshot();
  const pixels = snapshot.readPixels(0, 0, {
    width: w,
    height: h,
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  });
  snapshot.delete();
  surface.delete();
  return pixels ? new Uint8Array(pixels) : null;
}

/** 构造一张与目标工作尺寸对齐、载入已有修补层（若有）的离屏 Surface；用完必须 delete */
export function createRetouchSurface(editor: Editor, target: ImageToolTarget): Surface | null {
  const { ck } = editor;
  const { workWidth: w, workHeight: h, retouch } = target;
  const surface = ck.MakeSurface(w, h);
  if (!surface) return null;
  const canvas = surface.getCanvas();
  canvas.clear(ck.TRANSPARENT);
  if (retouch) {
    const paint = new ck.Paint();
    paint.setBlendMode(ck.BlendMode.Src);
    const shader = retouch.makeShaderOptions(
      ck.TileMode.Clamp,
      ck.TileMode.Clamp,
      ck.FilterMode.Linear,
      ck.MipmapMode.None,
      [w / Math.max(1, retouch.width()), 0, 0, 0, h / Math.max(1, retouch.height()), 0, 0, 0, 1],
    );
    paint.setShader(shader);
    canvas.drawRect(ck.LTRBRect(0, 0, w, h), paint);
    paint.delete();
    shader.delete();
  }
  return surface;
}

/** 把画笔/修补产生的中间修补层 PNG 记录下来，文档和撤销历史里都不再引用时从资源库清理，避免连续涂几百笔爆内存 */
export class RetouchAssetCollector {
  private readonly created = new Set<string>();

  track(assetId: string): void {
    this.created.add(assetId);
  }

  collect(editor: Editor, keepId?: string | null): void {
    if (this.created.size === 0) return;
    const used = new Set<string>();
    for (const node of editor.store.all()) for (const id of assetIdsOf(node)) used.add(id);
    for (const node of editor.store.historyNodes()) for (const id of assetIdsOf(node)) used.add(id);
    const unused = [...this.created].filter((id) => !used.has(id) && id !== keepId);
    for (const id of unused) {
      this.created.delete(id);
      editor.images.release(id);
    }
    editor.assets.remove(unused);
  }
}

/** 编辑器共用的修补层中间资源回收器（跨仿制图章、修补、污点修复、内容填充、马赛克画笔共享追踪） */
export const sharedRetouchCollector = new RetouchAssetCollector();

/**
 * 把一张离屏修补层 Surface 编码为 PNG、存进资源库，并原子更新节点的 fill.retouch（一步撤销）。
 * 返回新生成的资源 id（编码失败或节点已被删时返回 null）。
 */
export async function commitRetouchSurface(
  editor: Editor,
  nodeId: NodeId,
  surface: Surface,
  width: number,
  height: number,
  label: string,
  collector: RetouchAssetCollector,
): Promise<string | null> {
  const snapshot = surface.makeImageSnapshot();
  const bytes = snapshot.encodeToBytes();
  snapshot.delete();
  if (!bytes) return null;

  const meta = await editor.assets.add(bytes.slice(), { mime: 'image/png', width, height });
  const node = editor.store.get(nodeId);
  const fill = node && 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
  if (!fill) {
    collector.track(meta.id);
    collector.collect(editor);
    return null;
  }
  const previous = fill.retouch?.assetId;
  editor.store.transact(label, (tx) => {
    tx.update(nodeId, { fill: { ...fill, retouch: { assetId: meta.id } } });
  });
  editor.store.sealHistory();
  if (previous && previous !== meta.id) editor.images.release(previous);
  collector.track(meta.id);
  collector.collect(editor, meta.id);
  return meta.id;
}

/** 构造节点当前图像状态的缓存签名（原图、修补层或工作尺寸任一变化时即失效） */
export function targetPixelKey(target: ImageToolTarget): string {
  const retouchKey = target.fill.retouch && !target.fill.retouch.hidden ? target.fill.retouch.assetId : '';
  return `${target.node.id}|${target.fill.assetId}|${retouchKey}|${target.workWidth}x${target.workHeight}`;
}
