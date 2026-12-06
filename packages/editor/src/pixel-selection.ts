import {
  applyToPoint,
  combineSelectionMasks,
  expandSelectionMask,
  featherSelectionMask,
  invertSelectionMask,
  selectionBounds,
  traceSelectionContours,
  worldTransform,
  type DocStore,
  type NodeId,
  type PixelBounds,
  type PixelSelectionOp,
  type Point,
} from '@shiba/core';
import { placeImage } from '@shiba/renderer';
import type { Editor } from './editor';
import type { PixelSelectionSummary } from './types';

/** 当前挂在某张图片上的临时像素选区（不存进 .shiba 文档，切走节点或按 Esc / 取消选区时清空） */
export interface PixelSelectionData {
  nodeId: NodeId;
  width: number;
  height: number;
  /** 单通道 0 到 255 选区掩码 */
  mask: Uint8Array;
  bounds: PixelBounds;
  /** 预先提取好的闭合像素格网轮廓（图片像素坐标），画蚂蚁线时直接投影到屏幕 */
  contours: Point[][];
  version: number;
}

/**
 * 编辑器里的临时像素选区管理器：魔棒、快速选择、修补工具共享这一份选区，
 * 仿制图章在存在选区时自动按选区掩码裁剪笔迹，属性面板可对选区做反选、羽化、扩缩、边缘细化、转蒙版或提取图层。
 */
export class PixelSelectionManager {
  private data: PixelSelectionData | null = null;
  private seq = 0;
  private readonly listeners = new Set<() => void>();

  get current(): PixelSelectionData | null {
    return this.data;
  }

  get summary(): PixelSelectionSummary | null {
    const d = this.data;
    return d ? { nodeId: d.nodeId, width: d.width, height: d.height, bounds: d.bounds, version: d.version } : null;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }

  /** 直接设置（替换）某张图片的选区掩码；掩码全为 0 时自动清空 */
  set(nodeId: NodeId, width: number, height: number, mask: Uint8Array): boolean {
    const bounds = selectionBounds(mask, width, height);
    if (!bounds) {
      if (!this.data) return false;
      this.data = null;
      this.emit();
      return true;
    }
    const contours = traceSelectionContours(mask, width, height);
    this.data = {
      nodeId,
      width,
      height,
      mask,
      bounds,
      contours,
      version: ++this.seq,
    };
    this.emit();
    return true;
  }

  /** 按指定运算（替换/加选/减选/交集）把新掩码合进当前选区 */
  apply(nodeId: NodeId, width: number, height: number, incoming: Uint8Array, op: PixelSelectionOp): boolean {
    const same = this.data && this.data.nodeId === nodeId && this.data.width === width && this.data.height === height;
    const base = same ? this.data!.mask : null;
    const merged = combineSelectionMasks(base, incoming, op);
    return this.set(nodeId, width, height, merged);
  }

  /** 平移当前选区（修补工具"目标"模式松手后，选区跟着移动到新位置） */
  translate(dx: number, dy: number): boolean {
    const d = this.data;
    if (!d) return false;
    const ix = Math.round(dx);
    const iy = Math.round(dy);
    if (ix === 0 && iy === 0) return false;
    const next = new Uint8Array(d.width * d.height);
    for (let y = 0; y < d.height; y++) {
      const sy = y - iy;
      if (sy < 0 || sy >= d.height) continue;
      for (let x = 0; x < d.width; x++) {
        const sx = x - ix;
        if (sx < 0 || sx >= d.width) continue;
        next[y * d.width + x] = d.mask[sy * d.width + sx]!;
      }
    }
    return this.set(d.nodeId, d.width, d.height, next);
  }

  invert(): boolean {
    const d = this.data;
    if (!d) return false;
    return this.set(d.nodeId, d.width, d.height, invertSelectionMask(d.mask));
  }

  feather(radius: number): boolean {
    const d = this.data;
    if (!d || !(radius > 0)) return false;
    return this.set(d.nodeId, d.width, d.height, featherSelectionMask(d.mask, d.width, d.height, radius));
  }

  expand(delta: number): boolean {
    const d = this.data;
    if (!d || Math.abs(delta) < 1e-3) return false;
    return this.set(d.nodeId, d.width, d.height, expandSelectionMask(d.mask, d.width, d.height, delta));
  }

  clear(): boolean {
    if (!this.data) return false;
    this.data = null;
    this.emit();
    return true;
  }

  /** 某个像素坐标是否在当前节点的选区内部（mask ≥ 128，用于修补工具判断是否拖选区） */
  containsPixel(nodeId: NodeId, x: number, y: number): boolean {
    const d = this.data;
    if (!d || d.nodeId !== nodeId) return false;
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    if (ix < 0 || iy < 0 || ix >= d.width || iy >= d.height) return false;
    return d.mask[iy * d.width + ix]! >= 128;
  }

  /** 取得某张图片上与给定工作尺寸对齐的选区掩码（没有选区或不属于该节点时返回 null） */
  maskFor(nodeId: NodeId, width: number, height: number): Uint8Array | null {
    const d = this.data;
    if (!d || d.nodeId !== nodeId) return null;
    if (d.width === width && d.height === height) return d.mask;
    // 分辨率不一致时（罕见：代理图刚替换成原图）按最近邻快速对齐
    const out = new Uint8Array(width * height);
    const fx = d.width / width;
    const fy = d.height / height;
    for (let y = 0; y < height; y++) {
      const sy = Math.min(d.height - 1, Math.floor(y * fy));
      for (let x = 0; x < width; x++) {
        const sx = Math.min(d.width - 1, Math.floor(x * fx));
        out[y * width + x] = d.mask[sy * d.width + sx]!;
      }
    }
    return out;
  }

  /** 文档变化后检查选区所属节点是否仍然有效（被删、锁住、换成非图片填充时清掉选区） */
  syncWithStore(store: DocStore): void {
    if (!this.data) return;
    const node = store.get(this.data.nodeId);
    const fill = node && 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
    if (!node || !node.visible || node.locked || !fill) {
      this.clear();
    }
  }
}

/** 快速蒙版红膜缓存：只在选区或局部调整蒙版变化时重建一次 2D 离屏画布，60fps 绘制不卡顿 */
let quickMaskCache: { key: string; width: number; height: number; canvas: HTMLCanvasElement } | null = null;

function buildQuickMaskCanvas(
  key: string,
  width: number,
  height: number,
  alphaMask: Uint8Array,
  invert: boolean,
): HTMLCanvasElement | null {
  if (typeof document === 'undefined' || typeof ImageData === 'undefined') return null;
  if (quickMaskCache && quickMaskCache.key === key) return quickMaskCache.canvas;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    // 未选中的区域盖 52% 半透明宝石红（羽化区按灰度平滑过渡，和 Photoshop 快速蒙版 Q 键完全一致）
    const selected = invert ? 255 - alphaMask[i]! : alphaMask[i]!;
    const cover = 255 - selected;
    if (cover === 0) continue;
    const at = i * 4;
    rgba[at] = 235;
    rgba[at + 1] = 35;
    rgba[at + 2] = 65;
    rgba[at + 3] = Math.round(cover * 0.52);
  }
  ctx.putImageData(new ImageData(rgba, width, height), 0, 0);
  quickMaskCache = { key, width, height, canvas };
  return canvas;
}

/**
 * 在覆盖层上绘制经典黑白动态蚂蚁线（Marching Ants），以及在开启快速蒙版（Q 键）时绘制半透明红膜。
 * 选区轮廓存在图片像素坐标里，这里按节点当前的世界变换与图片铺放实时投影到屏幕，
 * 旋转、缩放、画框缩放平移、圆角形状裁剪后依然精准贴合。
 */
export function drawPixelSelection(ctx: CanvasRenderingContext2D, editor: Editor, dashOffset: number): void {
  const state = editor.getState();
  const sel = editor.pixelSelection.current;

  // 若开启了快速蒙版（Q 键）：优先画当前像素选区红膜；没有像素选区时，若正在编辑某条局部调整，画该条局部调整的羽化红膜！
  if (state.quickMask) {
    let targetNodeId: NodeId | null = sel?.nodeId ?? null;
    let maskWidth = sel?.width ?? 0;
    let maskHeight = sel?.height ?? 0;
    let maskAlpha: Uint8Array | null = sel?.mask ?? null;
    let maskKey = sel ? `sel:${sel.nodeId}:${sel.version}` : '';
    let invertMask = false;

    if (!maskAlpha && state.activeLocalAdjustmentId) {
      const node = editor.selectedNodes().find((n) => 'fill' in n && n.fill?.type === 'image');
      const fill = node && 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
      const local = fill?.localAdjustments?.find((it) => it.id === state.activeLocalAdjustmentId);
      if (node && local) {
        const maskImg = editor.images.get(local.maskAssetId);
        if (maskImg) {
          targetNodeId = node.id;
          maskWidth = maskImg.width();
          maskHeight = maskImg.height();
          maskKey = `local:${node.id}:${local.maskAssetId}:${local.invert ? 1 : 0}`;
          invertMask = Boolean(local.invert);
          if (!quickMaskCache || quickMaskCache.key !== maskKey) {
            const px = maskImg.readPixels(0, 0, {
              width: maskWidth,
              height: maskHeight,
              colorType: editor.ck.ColorType.RGBA_8888,
              alphaType: editor.ck.AlphaType.Unpremul,
              colorSpace: editor.ck.ColorSpace.SRGB,
            });
            if (px) {
              const a = new Uint8Array(maskWidth * maskHeight);
              for (let i = 0; i < a.length; i++) a[i] = px[i * 4 + 3]!;
              maskAlpha = a;
            }
          } else {
            maskAlpha = new Uint8Array(0);
          }
        }
      }
    }

    if (targetNodeId && maskAlpha && maskWidth > 0 && maskHeight > 0) {
      const node = editor.store.get(targetNodeId);
      const fill = node && node.visible && 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
      const image = fill ? editor.images.get(fill.assetId) : null;
      const overlayCanvas = buildQuickMaskCanvas(maskKey, maskWidth, maskHeight, maskAlpha, invertMask);
      if (node && fill && image && overlayCanvas) {
        const world = worldTransform(editor.store, node.id);
        const bounds = editor.geometry.localBounds(node);
        const place = placeImage(image.width(), image.height(), bounds, fill);
        const { camera } = editor;
        ctx.save();
        ctx.transform(
          world[0] * camera.zoom,
          world[1] * camera.zoom,
          world[2] * camera.zoom,
          world[3] * camera.zoom,
          world[4] * camera.zoom + camera.x,
          world[5] * camera.zoom + camera.y,
        );
        if (typeof Path2D !== 'undefined') {
          const svg = editor.geometry.outlineOf(node).toSVGString();
          if (svg) ctx.clip(new Path2D(svg));
        }
        ctx.drawImage(overlayCanvas, place.tx, place.ty, image.width() * place.sx, image.height() * place.sy);
        ctx.restore();
      }
    }
  }

  if (!sel || sel.contours.length === 0) return;
  const node = editor.store.get(sel.nodeId);
  if (!node?.visible) return;
  const fill = 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
  if (!fill) return;
  const image = editor.images.get(fill.assetId);
  if (!image) return;

  const world = worldTransform(editor.store, node.id);
  const bounds = editor.geometry.localBounds(node);
  const place = placeImage(image.width(), image.height(), bounds, fill);
  const scaleX = image.width() / Math.max(1, sel.width);
  const scaleY = image.height() / Math.max(1, sel.height);

  // 先保存当前带 DPR 的屏幕坐标系，借节点世界+相机变换裁剪节点轮廓，再恢复屏幕坐标系画 1px 清晰蚂蚁线
  const baseTransform = ctx.getTransform();
  ctx.save();
  if (typeof Path2D !== 'undefined') {
    const svg = editor.geometry.outlineOf(node).toSVGString();
    if (svg) {
      const { camera } = editor;
      ctx.transform(
        world[0] * camera.zoom,
        world[1] * camera.zoom,
        world[2] * camera.zoom,
        world[3] * camera.zoom,
        world[4] * camera.zoom + camera.x,
        world[5] * camera.zoom + camera.y,
      );
      ctx.clip(new Path2D(svg));
      ctx.setTransform(baseTransform);
    }
  }

  ctx.beginPath();
  for (const loop of sel.contours) {
    if (loop.length < 3) continue;
    for (let i = 0; i < loop.length; i++) {
      const pt = loop[i]!;
      const lx = place.tx + pt.x * scaleX * place.sx;
      const ly = place.ty + pt.y * scaleY * place.sy;
      const [wx, wy] = applyToPoint(world, lx, ly);
      const sp = editor.worldToScreen(wx, wy);
      if (i === 0) ctx.moveTo(sp.x, sp.y);
      else ctx.lineTo(sp.x, sp.y);
    }
    ctx.closePath();
  }

  // 先画白色底线，再画错开相位的黑色虚线：在纯黑、纯白或花哨照片上都一眼看清
  ctx.lineWidth = 1;
  ctx.lineJoin = 'miter';
  ctx.setLineDash([]);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.92)';
  ctx.stroke();

  ctx.setLineDash([4, 4]);
  ctx.lineDashOffset = -dashOffset;
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.92)';
  ctx.stroke();

  ctx.restore();
}
