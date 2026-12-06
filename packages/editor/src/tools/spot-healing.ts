import { featherSelectionMask, type NodeId, type Point } from '@shiba/core';
import type { Editor } from '../editor';
import type { Tool } from './tool';
import {
  commitRetouchSurface,
  createRetouchSurface,
  imageCoordMapping,
  pickImageToolTarget,
  readComposedPixels,
  sharedRetouchCollector,
  type ImageCoordMapping,
  type ImageToolTarget,
} from './image-retouch';

/**
 * 污点修复画笔（Shift+J）：不用先框选、也不用 Alt 取样，直接用笔刷涂抹痘痘、灰尘、水印、电线，
 * 松手后自动把笔迹作为选区送进多尺度 PatchMatch + 泊松无缝融合，写入无损修补层（ImageFill.retouch）。
 *
 * - 拖动时在画布覆盖层画半透明深色标记笔迹，一眼看清涂抹范围；
 * - [ ] 改画笔大小，Esc 取消当前笔触或退出；
 * - 若图片当前有像素选区，笔迹自动受选区裁剪；每笔一步撤销，随时隐藏对比或恢复原图。
 */

interface ActiveSpotStroke {
  target: ImageToolTarget;
  nodeId: NodeId;
  mapping: ImageCoordMapping;
  radius: number;
  screenRadius: number;
  soft: number;
  /** 本笔涂抹的像素掩码（0..255） */
  mask: Uint8Array;
  selectionMask: Uint8Array | null;
  /** 屏幕预览路径点（图片像素坐标） */
  points: Point[];
  last: Point;
  touched: boolean;
}

export function createSpotHealingTool(): Tool {
  let active: ActiveSpotStroke | null = null;
  let hover: Point | null = null;
  let seq = 0;

  const stampSegment = (s: ActiveSpotStroke, from: Point, to: Point): void => {
    const { workWidth: w, workHeight: h } = s.target;
    const r = s.radius;
    const x0 = Math.max(0, Math.floor(Math.min(from.x, to.x) - r - 1));
    const y0 = Math.max(0, Math.floor(Math.min(from.y, to.y) - r - 1));
    const x1 = Math.min(w, Math.ceil(Math.max(from.x, to.x) + r + 1));
    const y1 = Math.min(h, Math.ceil(Math.max(from.y, to.y) + r + 1));
    if (x0 >= x1 || y0 >= y1) return;

    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const len2 = dx * dx + dy * dy;
    for (let y = y0; y < y1; y++) {
      const row = y * w;
      for (let x = x0; x < x1; x++) {
        const px = x + 0.5 - from.x;
        const py = y + 0.5 - from.y;
        const t = len2 > 0 ? Math.min(1, Math.max(0, (px * dx + py * dy) / len2)) : 0;
        const d = Math.hypot(px - t * dx, py - t * dy);
        if (d > r) continue;
        const idx = row + x;
        const val = s.selectionMask ? s.selectionMask[idx]! : 255;
        if (val > s.mask[idx]!) {
          s.mask[idx] = val;
          s.touched = true;
        }
      }
    }
  };

  const commit = (editor: Editor, s: ActiveSpotStroke): void => {
    if (!s.touched) return;
    const { target, nodeId, mask, soft } = s;
    const { workWidth: w, workHeight: h } = target;
    const composed = readComposedPixels(editor, target);
    const surface = createRetouchSurface(editor, target);
    if (!composed || !surface) {
      surface?.delete();
      return;
    }
    const featherPx = soft > 0 ? Math.max(1, Math.round(s.radius * soft * 0.25)) : 0;
    const finalMask = featherPx > 0 ? featherSelectionMask(mask, w, h, featherPx) : mask;
    const runId = ++seq;
    editor.setPatchBusy(true);
    editor
      .solveInpaint(composed, finalMask, w, h)
      .then(async (result) => {
        if (runId !== seq || !result) return;
        const { ck } = editor;
        const patchImg = ck.MakeImage(
          {
            width: result.bounds.width,
            height: result.bounds.height,
            alphaType: ck.AlphaType.Unpremul,
            colorType: ck.ColorType.RGBA_8888,
            colorSpace: ck.ColorSpace.SRGB,
          },
          result.rgba,
          result.bounds.width * 4,
        );
        if (!patchImg) return;
        surface.getCanvas().drawImage(patchImg, result.bounds.x, result.bounds.y, null);
        patchImg.delete();
        await commitRetouchSurface(editor, nodeId, surface, w, h, 'spot heal', sharedRetouchCollector);
      })
      .catch((err: unknown) => console.error('[shiba] 污点修复失败', err))
      .finally(() => {
        surface.delete();
        if (runId === seq) editor.setPatchBusy(false);
        editor.requestRender();
      });
  };

  return {
    id: 'spot-healing',
    cursor: 'none',

    onDeactivate(editor) {
      active = null;
      hover = null;
      seq++;
      editor.setPatchBusy(false);
    },

    onCancel(editor) {
      active = null;
      editor.requestRender();
    },

    onPointerDown(e, editor) {
      if (e.button !== 0 || active || editor.getState().patchBusy) return;
      hover = { x: e.x, y: e.y };
      const target = pickImageToolTarget(editor, e.world, true);
      if (!target) return;
      const mapping = imageCoordMapping(editor, target);
      if (!mapping) return;
      const p = mapping.worldToPixel(e.world);
      if (p.x < 0 || p.y < 0 || p.x >= target.workWidth || p.y >= target.workHeight) return;

      const settings = editor.getState().spotHealing;
      const radius = mapping.screenRadiusToPixel(settings.size / 2, e.world);
      active = {
        target,
        nodeId: target.node.id,
        mapping,
        radius,
        screenRadius: Math.max(2, settings.size / 2),
        soft: Math.min(1, Math.max(0, 1 - settings.hardness)),
        mask: new Uint8Array(target.workWidth * target.workHeight),
        selectionMask: editor.pixelSelection.maskFor(target.node.id, target.workWidth, target.workHeight),
        points: [p],
        last: p,
        touched: false,
      };
      stampSegment(active, p, p);
      editor.requestRender();
    },

    onPointerMove(e, editor) {
      hover = { x: e.x, y: e.y };
      if (!active || !e.down) {
        editor.requestRender();
        return;
      }
      const p = active.mapping.worldToPixel(e.world);
      if (Math.hypot(p.x - active.last.x, p.y - active.last.y) < Math.max(0.8, active.radius * 0.15)) {
        editor.requestRender();
        return;
      }
      stampSegment(active, active.last, p);
      active.last = p;
      active.points.push(p);
      editor.requestRender();
    },

    onPointerUp(_e, editor) {
      if (!active) return;
      const finished = active;
      active = null;
      editor.requestRender();
      commit(editor, finished);
    },

    onKeyDown(event, editor) {
      if (event.metaKey || event.ctrlKey) return false;
      const { size } = editor.getState().spotHealing;
      if (event.key === '[' || event.key === ']') {
        const step = Math.max(1, Math.round(size * 0.15));
        editor.setSpotHealing({ size: size + (event.key === ']' ? step : -step) });
        editor.requestRender();
        return true;
      }
      if (event.key === 'Escape' && !active) {
        editor.setTool('select');
        return true;
      }
      return false;
    },

    dragHint() {
      return active ? 'spot-healing' : null;
    },

    drawOverlay(ctx, editor) {
      // 拖动中画出半透明洋红笔触轨迹，标示将要内容识别消除的区域
      if (active && active.points.length > 0) {
        ctx.save();
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = active.screenRadius * 2;
        ctx.strokeStyle = 'rgba(220, 38, 92, 0.45)';
        ctx.beginPath();
        const first = active.mapping.pixelToScreen(active.points[0]!);
        ctx.moveTo(first.x, first.y);
        if (active.points.length === 1) {
          ctx.lineTo(first.x + 0.01, first.y);
        } else {
          for (let i = 1; i < active.points.length; i++) {
            const pt = active.mapping.pixelToScreen(active.points[i]!);
            ctx.lineTo(pt.x, pt.y);
          }
        }
        ctx.stroke();
        ctx.restore();
      }

      if (!hover) return;
      const r = Math.max(3, editor.getState().spotHealing.size / 2);
      ctx.save();
      ctx.beginPath();
      ctx.arc(hover.x, hover.y, r, 0, Math.PI * 2);
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
      ctx.stroke();
      ctx.restore();
    },
  };
}
