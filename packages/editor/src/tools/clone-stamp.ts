import type { Image, Surface } from 'canvaskit-wasm';
import type { NodeId, Point } from '@shiba/core';
import type { Editor } from '../editor';
import type { Tool } from './tool';
import {
  RetouchAssetCollector,
  commitRetouchSurface,
  createRetouchSurface,
  imageCoordMapping,
  imageTargetOf,
  pickImageToolTarget,
  readComposedPixels,
  targetPixelKey,
  type ImageCoordMapping,
  type ImageToolTarget,
} from './image-retouch';

/**
 * 仿制图章工具（S）：按住 Alt 单击图片取样，再在需要修补的位置涂抹，把取样处像素柔和地复制到目标处。
 *
 * - 全无损：所有涂抹都画在节点的无损修补层（ImageFill.retouch，透明底 RGBA PNG）上，原图不动，
 *   随时可以隐藏对比或一键清除恢复原图；
 * - 实时预览：拖动时只在局部脏矩形里更新离屏 Surface，并通过 ImageCache.setRetouchPreview 实时回显；
 *   悬停与拖动时画笔圆圈内实时叠加预览将要印上的源画面，并在取样处画出跟随移动的十字准星；
 * - 选区约束：若当前图片上有像素选区（魔棒 / 快速选择 / 套索），笔迹自动按选区掩码裁剪，不串出边界；
 * - 内存有界：每笔编成新 PNG 是一步撤销，撤销栈淘汰的中间修补层自动回收。
 */

interface SourceSample {
  nodeId: NodeId;
  /** Alt 点击定下的源像素坐标 */
  origin: Point;
  /** 正在使用的偏移（src = dst + offset）；aligned 模式下跨笔画保持不变 */
  offset: Point | null;
}

interface Session {
  nodeId: NodeId;
  surface: Surface;
  width: number;
  height: number;
  /** 这份离屏画布对应的最新修补层资源 id（首次新建时为空字符串） */
  assetId: string;
  pending: number;
  preview: Image | null;
}

interface ActiveStroke {
  mapping: ImageCoordMapping;
  radius: number;
  soft: number;
  opacity: number;
  offset: Point;
  /** 本笔开始前读出的"原图 + 已有修补层"不预乘 RGBA，作为取样源 */
  sourceRgba: Uint8Array;
  /** 当前图片的像素选区掩码（若有），用于裁剪笔迹 */
  selectionMask: Uint8Array | null;
  /** 本笔单像素覆盖权重（0 到 255，重叠处取大值，防止半透明涂抹越叠越浓） */
  layer: Uint8Array;
  /** 本笔之前的修补层快照，用于增量脏矩形合成与 Esc 取消恢复 */
  before: Image;
  last: Point;
  touched: boolean;
}

type Box = [number, number, number, number];

/** 从不预乘 RGBA 像素里按双线性插值取样 (sx, sy)；越界返回 null（不往外乱印） */
function sampleBilinear(
  rgba: Uint8Array,
  w: number,
  h: number,
  sx: number,
  sy: number,
): [number, number, number, number] | null {
  if (sx < 0 || sy < 0 || sx > w - 1 || sy > h - 1) return null;
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const tx = sx - x0;
  const ty = sy - y0;
  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;
  const i00 = (y0 * w + x0) * 4;
  const i10 = (y0 * w + x1) * 4;
  const i01 = (y1 * w + x0) * 4;
  const i11 = (y1 * w + x1) * 4;
  return [
    rgba[i00]! * w00 + rgba[i10]! * w10 + rgba[i01]! * w01 + rgba[i11]! * w11,
    rgba[i00 + 1]! * w00 + rgba[i10 + 1]! * w10 + rgba[i01 + 1]! * w01 + rgba[i11 + 1]! * w11,
    rgba[i00 + 2]! * w00 + rgba[i10 + 2]! * w10 + rgba[i01 + 2]! * w01 + rgba[i11 + 2]! * w11,
    rgba[i00 + 3]! * w00 + rgba[i10 + 3]! * w10 + rgba[i01 + 3]! * w01 + rgba[i11 + 3]! * w11,
  ];
}

export function createCloneStampTool(): Tool {
  let session: Session | null = null;
  let stroke: ActiveStroke | null = null;
  let source: SourceSample | null = null;
  let hover: { x: number; y: number; world: Point; alt: boolean } | null = null;
  let active = false;
  const collector = new RetouchAssetCollector();
  /** 浏览器端用来在画笔圆圈内画源画面预览的 2D 离屏画布缓存（Node 环境为 null） */
  let previewCanvasCache: { key: string; width: number; height: number; canvas: HTMLCanvasElement } | null = null;

  const syncPreview = (editor: Editor): void => {
    if (!session) return;
    const show = session.preview && (stroke || session.pending > 0);
    editor.images.setRetouchPreview(session.nodeId, show ? session.preview : null);
    if (!show && session.preview) {
      session.preview.delete();
      session.preview = null;
    }
    editor.requestRender();
  };

  const refreshPreview = (editor: Editor): void => {
    if (!session) return;
    const old = session.preview;
    session.preview = session.surface.makeImageSnapshot();
    syncPreview(editor);
    old?.delete();
  };

  const disposeSession = (editor: Editor): void => {
    if (!session) return;
    editor.images.setRetouchPreview(session.nodeId, null);
    session.preview?.delete();
    session.surface.delete();
    session = null;
    editor.requestRender();
  };

  const ensureSession = (editor: Editor, target: ImageToolTarget): Session | null => {
    const currentId = target.fill.retouch && !target.fill.retouch.hidden ? target.fill.retouch.assetId : '';
    if (session && session.nodeId === target.node.id) {
      if (session.pending > 0 || session.assetId === currentId) return session;
    }
    if (session && session.pending > 0) return null;
    disposeSession(editor);
    const surface = createRetouchSurface(editor, target);
    if (!surface) return null;
    session = {
      nodeId: target.node.id,
      surface,
      width: target.workWidth,
      height: target.workHeight,
      assetId: currentId,
      pending: 0,
      preview: null,
    };
    return session;
  };

  /** 把当前图片的合成像素画到 2D 辅助 canvas，给光标圆圈内的实时源叠加预览用 */
  const ensurePreviewCanvas = (editor: Editor, target: ImageToolTarget): HTMLCanvasElement | null => {
    if (typeof document === 'undefined' || typeof ImageData === 'undefined') return null;
    const key = targetPixelKey(target);
    if (previewCanvasCache && previewCanvasCache.key === key) return previewCanvasCache.canvas;
    const rgba = readComposedPixels(editor, target);
    if (!rgba) return null;
    const canvas = document.createElement('canvas');
    canvas.width = target.workWidth;
    canvas.height = target.workHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.putImageData(new ImageData(Uint8ClampedArray.from(rgba), target.workWidth, target.workHeight), 0, 0);
    previewCanvasCache = { key, width: target.workWidth, height: target.workHeight, canvas };
    return canvas;
  };

  /** 把局部脏矩形 box 内的克隆结果按单笔不透明度合成到 before 之上 */
  const composite = (editor: Editor, box: Box): void => {
    if (!stroke || !session) return;
    const { ck } = editor;
    const [x0, y0, x1, y1] = box;
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0 || h <= 0) return;

    const { width, height } = session;
    const { sourceRgba, layer, offset, opacity } = stroke;
    const patch = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const gy = y0 + y;
      const row = gy * width;
      for (let x = 0; x < w; x++) {
        const gx = x0 + x;
        const weight = layer[row + gx]!;
        if (weight === 0) continue;
        const sampled = sampleBilinear(sourceRgba, width, height, gx + offset.x, gy + offset.y);
        if (!sampled) continue;
        const at = (y * w + x) * 4;
        patch[at] = Math.round(sampled[0]);
        patch[at + 1] = Math.round(sampled[1]);
        patch[at + 2] = Math.round(sampled[2]);
        patch[at + 3] = Math.round(((weight * sampled[3]) / 255) * opacity);
      }
    }

    const img = ck.MakeImage(
      {
        width: w,
        height: h,
        alphaType: ck.AlphaType.Unpremul,
        colorType: ck.ColorType.RGBA_8888,
        colorSpace: ck.ColorSpace.SRGB,
      },
      patch,
      w * 4,
    );
    if (!img) return;
    const canvas = session.surface.getCanvas();
    const rect = ck.LTRBRect(x0, y0, x1, y1);
    canvas.save();
    canvas.clipRect(rect, ck.ClipOp.Intersect, false);
    const copy = new ck.Paint();
    copy.setBlendMode(ck.BlendMode.Src);
    canvas.drawImageRect(stroke.before, rect, rect, copy);
    copy.delete();
    const paint = new ck.Paint();
    paint.setBlendMode(ck.BlendMode.SrcOver);
    canvas.drawImage(img, x0, y0, paint);
    paint.delete();
    canvas.restore();
    img.delete();
  };

  /** 画一段圆头粗线到单笔权重层，返回脏矩形 */
  const dab = (from: Point, to: Point): Box | null => {
    if (!stroke || !session) return null;
    const { radius: r, soft, layer, selectionMask } = stroke;
    const { width, height } = session;
    const x0 = Math.max(0, Math.floor(Math.min(from.x, to.x) - r - 1));
    const y0 = Math.max(0, Math.floor(Math.min(from.y, to.y) - r - 1));
    const x1 = Math.min(width, Math.ceil(Math.max(from.x, to.x) + r + 1));
    const y1 = Math.min(height, Math.ceil(Math.max(from.y, to.y) + r + 1));
    if (x0 >= x1 || y0 >= y1) return null;

    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len2 = dx * dx + dy * dy;
    const inner = r * (1 - soft);
    const band = Math.max(1, r - inner);
    let any = false;

    for (let y = y0; y < y1; y++) {
      const row = y * width;
      for (let x = x0; x < x1; x++) {
        const px = x + 0.5 - from.x;
        const py = y + 0.5 - from.y;
        const t = len2 > 0 ? Math.min(1, Math.max(0, (px * dx + py * dy) / len2)) : 0;
        const d = Math.hypot(px - t * dx, py - t * dy);
        if (d >= r + 0.5) continue;
        let weight: number;
        if (soft <= 0) weight = Math.min(1, Math.max(0, r + 0.5 - d));
        else {
          const k = Math.min(1, Math.max(0, (d - inner) / band));
          weight = 1 - k * k * (3 - 2 * k);
        }
        const idx = row + x;
        if (selectionMask) {
          const sel = selectionMask[idx]! / 255;
          if (sel <= 0) continue;
          weight *= sel;
        }
        const value = Math.round(weight * 255);
        if (value > layer[idx]!) {
          layer[idx] = value;
          any = true;
        }
      }
    }
    if (any) stroke.touched = true;
    return any ? [x0, y0, x1, y1] : null;
  };

  const revertStroke = (editor: Editor): void => {
    if (!stroke || !session) return;
    const canvas = session.surface.getCanvas();
    const paint = new editor.ck.Paint();
    paint.setBlendMode(editor.ck.BlendMode.Src);
    canvas.drawImage(stroke.before, 0, 0, paint);
    paint.delete();
    stroke.before.delete();
    stroke = null;
    refreshPreview(editor);
  };

  const finishStroke = (editor: Editor): void => {
    if (!stroke || !session) return;
    if (!stroke.touched) {
      revertStroke(editor);
      return;
    }
    stroke.before.delete();
    stroke = null;
    const current = session;
    current.pending++;
    commitRetouchSurface(
      editor,
      current.nodeId,
      current.surface,
      current.width,
      current.height,
      'clone stamp',
      collector,
    )
      .then((newId) => {
        if (newId) current.assetId = newId;
        previewCanvasCache = null;
      })
      .catch((err: unknown) => console.error('[shiba] 仿制图章保存修补层失败', err))
      .finally(() => {
        current.pending--;
        if (session === current) {
          if (!active && current.pending === 0) disposeSession(editor);
          else syncPreview(editor);
        }
      });
  };

  return {
    id: 'clone-stamp',
    cursor: 'none',

    onActivate() {
      active = true;
    },

    onDeactivate(editor) {
      active = false;
      hover = null;
      previewCanvasCache = null;
      if (stroke) finishStroke(editor);
      if (session && session.pending === 0) disposeSession(editor);
    },

    onCancel(editor) {
      revertStroke(editor);
    },

    onPointerDown(e, editor) {
      if (e.button !== 0 || stroke) return;
      hover = { x: e.x, y: e.y, world: e.world, alt: e.alt };
      const target = pickImageToolTarget(editor, e.world, true);
      if (!target) return;
      const mapping = imageCoordMapping(editor, target);
      if (!mapping) return;
      const p = mapping.worldToPixel(e.world);
      if (p.x < 0 || p.y < 0 || p.x >= target.workWidth || p.y >= target.workHeight) return;

      // Alt + 单击：设置采样源点
      if (e.alt) {
        source = { nodeId: target.node.id, origin: p, offset: null };
        previewCanvasCache = null;
        editor.notice('cloneStampSampled');
        editor.requestRender();
        return;
      }

      if (!source || source.nodeId !== target.node.id) {
        editor.notice('cloneStampNeedSource');
        return;
      }

      const current = ensureSession(editor, target);
      if (!current) return;
      const sourceRgba = readComposedPixels(editor, target);
      if (!sourceRgba) return;

      const settings = editor.getState().cloneStamp;
      const offset: Point =
        settings.aligned && source.offset
          ? { ...source.offset }
          : { x: source.origin.x - p.x, y: source.origin.y - p.y };
      source.offset = offset;

      const radius = mapping.screenRadiusToPixel(settings.size / 2, e.world);
      const selectionMask = editor.pixelSelection.maskFor(target.node.id, current.width, current.height);

      stroke = {
        mapping,
        radius,
        soft: Math.min(1, Math.max(0, 1 - settings.hardness)),
        opacity: Math.min(1, Math.max(0.01, settings.opacity)),
        offset,
        sourceRgba,
        selectionMask,
        layer: new Uint8Array(current.width * current.height),
        before: current.surface.makeImageSnapshot(),
        last: p,
        touched: false,
      };
      const box = dab(p, p);
      if (box) composite(editor, box);
      refreshPreview(editor);
    },

    onPointerMove(e, editor) {
      hover = { x: e.x, y: e.y, world: e.world, alt: e.alt };
      if (!stroke || !e.down) {
        editor.requestRender();
        return;
      }
      const p = stroke.mapping.worldToPixel(e.world);
      if (Math.hypot(p.x - stroke.last.x, p.y - stroke.last.y) < Math.max(0.5, stroke.radius * 0.1)) {
        editor.requestRender();
        return;
      }
      const box = dab(stroke.last, p);
      stroke.last = p;
      if (box) composite(editor, box);
      refreshPreview(editor);
    },

    onPointerUp(_e, editor) {
      if (stroke) finishStroke(editor);
    },

    onKeyDown(event, editor) {
      if (event.metaKey || event.ctrlKey) return false;
      const { size } = editor.getState().cloneStamp;
      if (event.key === '[' || event.key === ']') {
        const step = Math.max(1, Math.round(size * 0.15));
        editor.setCloneStamp({ size: size + (event.key === ']' ? step : -step) });
        editor.requestRender();
        return true;
      }
      if (event.key === 'Escape' && !stroke) {
        editor.setTool('select');
        return true;
      }
      return false;
    },

    dragHint() {
      return stroke ? 'clone-stamp' : null;
    },

    drawOverlay(ctx, editor) {
      const settings = editor.getState().cloneStamp;
      const r = Math.max(3, settings.size / 2);

      // 计算取样源点在屏幕上的位置（拖动或对齐模式下跟着光标同步平移）
      const activeTarget = source ? imageTargetOf(editor, editor.store.get(source.nodeId)) : null;
      const mapping = activeTarget ? imageCoordMapping(editor, activeTarget) : null;
      let srcPixel: Point | null = null;
      if (source && mapping && hover) {
        const curPixel = mapping.worldToPixel(hover.world);
        if (stroke) {
          srcPixel = { x: curPixel.x + stroke.offset.x, y: curPixel.y + stroke.offset.y };
        } else if (settings.aligned && source.offset) {
          srcPixel = { x: curPixel.x + source.offset.x, y: curPixel.y + source.offset.y };
        } else {
          srcPixel = source.origin;
        }
      } else if (source) {
        srcPixel = source.origin;
      }

      // 1. 悬停且已取样（非 Alt 取样态）：在画笔圆圈内半透明预览将要印上的源图像
      if (hover && !hover.alt && activeTarget && mapping && srcPixel && !stroke) {
        const previewCanvas = ensurePreviewCanvas(editor, activeTarget);
        if (previewCanvas) {
          const pxRadius = mapping.screenRadiusToPixel(r, hover.world);
          ctx.save();
          ctx.beginPath();
          ctx.arc(hover.x, hover.y, r, 0, Math.PI * 2);
          ctx.clip();
          ctx.globalAlpha = 0.55 * settings.opacity;
          ctx.drawImage(
            previewCanvas,
            srcPixel.x - pxRadius,
            srcPixel.y - pxRadius,
            pxRadius * 2,
            pxRadius * 2,
            hover.x - r,
            hover.y - r,
            r * 2,
            r * 2,
          );
          ctx.restore();
        }
      }

      // 2. 在取样源点画清晰的双色十字准星
      if (mapping && srcPixel) {
        const sp = mapping.pixelToScreen(srcPixel);
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(sp.x - 8, sp.y);
        ctx.lineTo(sp.x + 8, sp.y);
        ctx.moveTo(sp.x, sp.y - 8);
        ctx.lineTo(sp.x, sp.y + 8);
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)';
        ctx.stroke();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
        ctx.stroke();
        ctx.restore();
      }

      // 3. 光标本身：按住 Alt 显示取样靶心，否则显示画笔圆圈
      if (!hover) return;
      ctx.save();
      if (hover.alt) {
        ctx.beginPath();
        ctx.arc(hover.x, hover.y, 8, 0, Math.PI * 2);
        ctx.moveTo(hover.x - 12, hover.y);
        ctx.lineTo(hover.x + 12, hover.y);
        ctx.moveTo(hover.x, hover.y - 12);
        ctx.lineTo(hover.x, hover.y + 12);
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
        ctx.stroke();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(hover.x, hover.y, r, 0, Math.PI * 2);
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
        ctx.stroke();
        ctx.lineWidth = 1;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
        ctx.stroke();
      }
      ctx.restore();
    },
  };
}
