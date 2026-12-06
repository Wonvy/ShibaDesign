import type { Image, Surface } from 'canvaskit-wasm';
import {
  rasterizeLasso,
  type NodeId,
  type PixelBounds,
  type PixelSelectionOp,
  type Point,
  type PoissonBlendMode,
} from '@shiba/core';
import type { Editor } from '../editor';
import type { Tool } from './tool';
import {
  RetouchAssetCollector,
  commitRetouchSurface,
  createRetouchSurface,
  imageCoordMapping,
  pickImageToolTarget,
  readComposedPixels,
  type ImageCoordMapping,
  type ImageToolTarget,
} from './image-retouch';

/**
 * 修补工具（J）：PS 风格的无缝修补工具，由泊松图像融合驱动，结果写入无损修补层（ImageFill.retouch）。
 *
 * 两种自然衔接的操作：
 * 1. 在图片上自由拖动画封闭套索圈选区域（或直接复用魔棒 / 快速选择建好的像素选区）；
 * 2. 光标落进选区内部按下并拖动到目标纹理处：拖动过程实时预览对准后的纹理效果，
 *    松手瞬间由泊松求解器（浏览器端走后台 Web Worker）把源纹理无缝融合进目标边界光影里。
 *
 * 模式：
 * - source（源，默认）：框选瑕疵，拖到干净区域采样来覆盖修补原选区；
 * - destination（目标）：框选干净纹理，拖到新位置无缝贴过去，选区同步跟随移动到新位置。
 */

interface LassoState {
  kind: 'lasso';
  nodeId: NodeId;
  width: number;
  height: number;
  mapping: ImageCoordMapping;
  op: PixelSelectionOp;
  points: Point[];
  startScreen: Point;
  moved: boolean;
}

interface PatchDragState {
  kind: 'drag-patch';
  target: ImageToolTarget;
  mapping: ImageCoordMapping;
  mode: 'source' | 'destination';
  blend: PoissonBlendMode;
  diffusion: number;
  /** 拖动前读出的合成像素（供预览与松手泊松融合复用） */
  composed: Uint8Array;
  /** 选区掩码副本 */
  mask: Uint8Array;
  bounds: PixelBounds;
  /** 拖动起点（图片像素坐标） */
  startPixel: Point;
  /** 当前位移（图片像素坐标） */
  dx: number;
  dy: number;
  /** 用于拖动中实时展示未融合纹理对齐效果的离屏 Surface */
  previewSurface: Surface;
  beforeRetouch: Image;
  preview: Image | null;
}

type ToolModeState = LassoState | PatchDragState | null;

/** 把选区掩码平移 (dx, dy) 像素（destination 模式用） */
function shiftMask(mask: Uint8Array, w: number, h: number, dx: number, dy: number): Uint8Array {
  const out = new Uint8Array(w * h);
  const ix = Math.round(dx);
  const iy = Math.round(dy);
  for (let y = 0; y < h; y++) {
    const sy = y - iy;
    if (sy < 0 || sy >= h) continue;
    for (let x = 0; x < w; x++) {
      const sx = x - ix;
      if (sx < 0 || sx >= w) continue;
      out[y * w + x] = mask[sy * w + sx]!;
    }
  }
  return out;
}

export function createPatchTool(): Tool {
  let state: ToolModeState = null;
  const collector = new RetouchAssetCollector();
  let runSeq = 0;

  const clearDragPreview = (editor: Editor, drag: PatchDragState): void => {
    editor.images.setRetouchPreview(drag.target.node.id, null);
    drag.preview?.delete();
    drag.beforeRetouch.delete();
    drag.previewSurface.delete();
  };

  /** 拖动中实时把偏移后的源纹理按选区画到临时预览修补层，方便用户肉眼精准对齐纹理线 */
  const renderDragPreview = (editor: Editor, drag: PatchDragState): void => {
    const { ck } = editor;
    const { workWidth: w, workHeight: h } = drag.target;
    const ix = Math.round(drag.dx);
    const iy = Math.round(drag.dy);
    const canvas = drag.previewSurface.getCanvas();
    const copy = new ck.Paint();
    copy.setBlendMode(ck.BlendMode.Src);
    canvas.drawImage(drag.beforeRetouch, 0, 0, copy);
    copy.delete();

    if (ix !== 0 || iy !== 0) {
      const { bounds, mask, composed, mode } = drag;
      // 目标补丁区域：source 模式在原选区，destination 模式在平移后的选区
      const dstX0 = mode === 'source' ? bounds.x : Math.max(0, bounds.x + ix);
      const dstY0 = mode === 'source' ? bounds.y : Math.max(0, bounds.y + iy);
      const dstX1 = mode === 'source' ? bounds.x + bounds.width : Math.min(w, bounds.x + bounds.width + ix);
      const dstY1 = mode === 'source' ? bounds.y + bounds.height : Math.min(h, bounds.y + bounds.height + iy);
      const pw = dstX1 - dstX0;
      const ph = dstY1 - dstY0;
      if (pw > 0 && ph > 0) {
        const patch = new Uint8Array(pw * ph * 4);
        for (let py = 0; py < ph; py++) {
          const gy = dstY0 + py;
          const maskY = mode === 'source' ? gy : gy - iy;
          const srcY = mode === 'source' ? Math.min(h - 1, Math.max(0, gy + iy)) : maskY;
          for (let px = 0; px < pw; px++) {
            const gx = dstX0 + px;
            const maskX = mode === 'source' ? gx : gx - ix;
            const m = mask[maskY * w + maskX]!;
            if (m === 0) continue;
            const srcX = mode === 'source' ? Math.min(w - 1, Math.max(0, gx + ix)) : maskX;
            const sAt = (srcY * w + srcX) * 4;
            const dAt = (py * pw + px) * 4;
            patch[dAt] = composed[sAt]!;
            patch[dAt + 1] = composed[sAt + 1]!;
            patch[dAt + 2] = composed[sAt + 2]!;
            patch[dAt + 3] = Math.round((m * composed[sAt + 3]!) / 255);
          }
        }
        const img = ck.MakeImage(
          {
            width: pw,
            height: ph,
            alphaType: ck.AlphaType.Unpremul,
            colorType: ck.ColorType.RGBA_8888,
            colorSpace: ck.ColorSpace.SRGB,
          },
          patch,
          pw * 4,
        );
        if (img) {
          canvas.drawImage(img, dstX0, dstY0, null);
          img.delete();
        }
      }
    }

    const old = drag.preview;
    drag.preview = drag.previewSurface.makeImageSnapshot();
    editor.images.setRetouchPreview(drag.target.node.id, drag.preview);
    old?.delete();
    editor.requestRender();
  };

  /** 松手后跑泊松无缝融合，再把融合结果写进无损修补层（一步撤销） */
  const commitPatchDrag = (editor: Editor, drag: PatchDragState): void => {
    const ix = Math.round(drag.dx);
    const iy = Math.round(drag.dy);
    if (Math.abs(ix) < 1 && Math.abs(iy) < 1) {
      clearDragPreview(editor, drag);
      editor.requestRender();
      return;
    }

    const seq = ++runSeq;
    const { target, mode, blend, diffusion, composed, mask } = drag;
    const { workWidth: w, workHeight: h } = target;
    const nodeId = target.node.id;
    // 在后台求解期间保留拖动结束时的预览画面，避免松手瞬间闪回旧画面
    const activeMask = mode === 'source' ? mask : shiftMask(mask, w, h, ix, iy);
    const offsetX = mode === 'source' ? ix : -ix;
    const offsetY = mode === 'source' ? iy : -iy;

    editor.setPatchBusy(true);
    editor
      .solvePoisson(composed, composed, activeMask, w, h, offsetX, offsetY, { mode: blend, diffusion })
      .then(async (result) => {
        if (seq !== runSeq || !result) return;
        const { ck } = editor;
        // 在拖动前的修补层快照上叠入泊松融合补丁（绝不叠进拖动预览图）
        const canvas = drag.previewSurface.getCanvas();
        const copy = new ck.Paint();
        copy.setBlendMode(ck.BlendMode.Src);
        canvas.drawImage(drag.beforeRetouch, 0, 0, copy);
        copy.delete();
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
        canvas.drawImage(patchImg, result.bounds.x, result.bounds.y, null);
        patchImg.delete();

        await commitRetouchSurface(editor, nodeId, drag.previewSurface, w, h, 'patch image', collector);
        if (mode === 'destination' && editor.pixelSelection.current?.nodeId === nodeId) {
          editor.pixelSelection.translate(ix, iy);
        }
      })
      .catch((err: unknown) => console.error('[shiba] 修补工具泊松融合失败', err))
      .finally(() => {
        clearDragPreview(editor, drag);
        if (seq === runSeq) editor.setPatchBusy(false);
        editor.requestRender();
      });
  };

  return {
    id: 'patch',
    cursor: 'crosshair',

    onDeactivate(editor) {
      if (state?.kind === 'drag-patch') clearDragPreview(editor, state);
      state = null;
      runSeq++;
      editor.setPatchBusy(false);
    },

    onCancel(editor) {
      if (state?.kind === 'drag-patch') clearDragPreview(editor, state);
      state = null;
      editor.requestRender();
    },

    onPointerDown(e, editor) {
      if (e.button !== 0 || state || editor.getState().patchBusy) return;
      const target = pickImageToolTarget(editor, e.world, true);
      if (!target) {
        if (!e.shift && !e.alt) editor.pixelSelection.clear();
        return;
      }
      const mapping = imageCoordMapping(editor, target);
      if (!mapping) return;
      const p = mapping.worldToPixel(e.world);
      if (p.x < 0 || p.y < 0 || p.x >= target.workWidth || p.y >= target.workHeight) {
        if (!e.shift && !e.alt) editor.pixelSelection.clear();
        return;
      }

      // 情况 1：没按加减选修饰键且点击落在当前图片的像素选区内部 → 拖动选区做修补！
      const sel = editor.pixelSelection.current;
      if (
        !e.shift &&
        !e.alt &&
        sel &&
        sel.nodeId === target.node.id &&
        sel.width === target.workWidth &&
        sel.height === target.workHeight &&
        editor.pixelSelection.containsPixel(target.node.id, p.x, p.y)
      ) {
        const composed = readComposedPixels(editor, target);
        const previewSurface = createRetouchSurface(editor, target);
        if (!composed || !previewSurface) {
          previewSurface?.delete();
          return;
        }
        const settings = editor.getState().patchTool;
        state = {
          kind: 'drag-patch',
          target,
          mapping,
          mode: settings.mode,
          blend: settings.blend,
          diffusion: settings.diffusion,
          composed,
          mask: new Uint8Array(sel.mask),
          bounds: { ...sel.bounds },
          startPixel: p,
          dx: 0,
          dy: 0,
          previewSurface,
          beforeRetouch: previewSurface.makeImageSnapshot(),
          preview: null,
        };
        editor.requestRender();
        return;
      }

      // 情况 2：在选区外（或按住 Shift/Alt 加减选区）→ 自由手画套索圈选
      const op: PixelSelectionOp = e.shift && e.alt ? 'intersect' : e.shift ? 'add' : e.alt ? 'subtract' : 'replace';
      state = {
        kind: 'lasso',
        nodeId: target.node.id,
        width: target.workWidth,
        height: target.workHeight,
        mapping,
        op,
        points: [p],
        startScreen: { x: e.x, y: e.y },
        moved: false,
      };
      editor.requestRender();
    },

    onPointerMove(e, editor) {
      if (!state) {
        // 悬停在选区内部时把光标切换成移动箭头，暗示可以直接拖动修补
        const sel = editor.pixelSelection.current;
        if (sel) {
          const target = pickImageToolTarget(editor, e.world, false);
          const mapping = target && target.node.id === sel.nodeId ? imageCoordMapping(editor, target) : null;
          const p = mapping ? mapping.worldToPixel(e.world) : null;
          const inside = p !== null && editor.pixelSelection.containsPixel(sel.nodeId, p.x, p.y);
          editor.setCursor(inside ? 'move' : 'crosshair');
        } else {
          editor.setCursor('crosshair');
        }
        return;
      }
      if (!e.down) return;

      if (state.kind === 'lasso') {
        if (!state.moved && Math.hypot(e.x - state.startScreen.x, e.y - state.startScreen.y) >= 3) {
          state.moved = true;
        }
        const p = state.mapping.worldToPixel(e.world);
        const last = state.points[state.points.length - 1]!;
        if (Math.hypot(p.x - last.x, p.y - last.y) >= 1) {
          state.points.push(p);
          editor.requestRender();
        }
        return;
      }

      // drag-patch：更新位移并实时预览纹理对准
      const p = state.mapping.worldToPixel(e.world);
      state.dx = p.x - state.startPixel.x;
      state.dy = p.y - state.startPixel.y;
      renderDragPreview(editor, state);
    },

    onPointerUp(_e, editor) {
      if (!state) return;
      const current = state;
      state = null;

      if (current.kind === 'lasso') {
        if (!current.moved || current.points.length < 3) {
          if (current.op === 'replace') editor.pixelSelection.clear();
          editor.requestRender();
          return;
        }
        const mask = rasterizeLasso(current.points, current.width, current.height, 1);
        editor.pixelSelection.apply(current.nodeId, current.width, current.height, mask, current.op);
        editor.requestRender();
        return;
      }

      commitPatchDrag(editor, current);
    },

    onKeyDown(event, editor) {
      if (event.metaKey || event.ctrlKey) return false;
      if (event.key === 'Escape' && !state) {
        if (editor.pixelSelection.clear()) return true;
        editor.setTool('select');
        return true;
      }
      return false;
    },

    dragHint() {
      return state ? 'patch' : null;
    },

    drawOverlay(ctx, editor) {
      if (!state) return;

      if (state.kind === 'lasso' && state.points.length >= 2) {
        ctx.save();
        ctx.beginPath();
        for (let i = 0; i < state.points.length; i++) {
          const sp = state.mapping.pixelToScreen(state.points[i]!);
          if (i === 0) ctx.moveTo(sp.x, sp.y);
          else ctx.lineTo(sp.x, sp.y);
        }
        ctx.closePath();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.setLineDash([]);
        ctx.stroke();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = editor.theme.accent;
        ctx.setLineDash([5, 3]);
        ctx.stroke();
        ctx.restore();
        return;
      }

      if (state.kind === 'drag-patch') {
        const sel = editor.pixelSelection.current;
        if (!sel || sel.contours.length === 0) return;
        // 在拖动后的新位置画出半透明预览虚线框，方便确认取样（源模式）或粘贴落点（目标模式）
        ctx.save();
        ctx.beginPath();
        for (const loop of sel.contours) {
          if (loop.length < 3) continue;
          for (let i = 0; i < loop.length; i++) {
            const pt = loop[i]!;
            const sp = state.mapping.pixelToScreen({ x: pt.x + state.dx, y: pt.y + state.dy });
            if (i === 0) ctx.moveTo(sp.x, sp.y);
            else ctx.lineTo(sp.x, sp.y);
          }
          ctx.closePath();
        }
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.85)';
        ctx.setLineDash([]);
        ctx.stroke();
        ctx.lineWidth = 1;
        ctx.strokeStyle = editor.theme.accent;
        ctx.setLineDash([4, 4]);
        ctx.stroke();
        ctx.restore();
      }
    },
  };
}
