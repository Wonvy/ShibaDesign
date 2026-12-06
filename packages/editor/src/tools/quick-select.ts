import { computeEdgeGradient, quickSelectStroke, refineMatte, type NodeId, type Point } from '@shiba/core';
import type { Editor } from '../editor';
import type { Tool } from './tool';
import {
  imageCoordMapping,
  pickImageToolTarget,
  readComposedPixels,
  targetPixelKey,
  type ImageCoordMapping,
} from './image-retouch';

/**
 * 快速选择工具（Shift+W）：像画笔一样涂抹，自动按颜色相近度扩张并在物体强边界处刹停。
 *
 * - 拖动时实时扩张选区并更新蚂蚁线，按住 Alt 临时减选，X 切换加/减选，[ ] 改画笔大小；
 * - 缓存当前图片的像素和 Sobel 边缘梯度图，拖动每帧只跑增量测地扩张，流畅跟手；
 * - 开启"自动细化边缘"时，松手后用引导滤波（refineMatte）顺滑贴合原图边界。
 */
export function createQuickSelectTool(): Tool {
  let cache: { key: string; width: number; height: number; rgba: Uint8Array; gradient: Float32Array } | null = null;
  let hover: Point | null = null;
  let activeStroke: {
    nodeId: NodeId;
    width: number;
    height: number;
    mapping: ImageCoordMapping;
    radius: number;
    mode: 'add' | 'subtract';
    sensitivity: number;
    beforeMask: Uint8Array | null;
    last: Point;
  } | null = null;

  const ensureCache = (
    editor: Editor,
    target: NonNullable<ReturnType<typeof pickImageToolTarget>>,
  ): NonNullable<typeof cache> | null => {
    const key = targetPixelKey(target);
    if (cache && cache.key === key) return cache;
    const rgba = readComposedPixels(editor, target);
    if (!rgba) return null;
    const gradient = computeEdgeGradient(rgba, target.workWidth, target.workHeight);
    cache = { key, width: target.workWidth, height: target.workHeight, rgba, gradient };
    return cache;
  };

  const applySegment = (editor: Editor, from: Point, to: Point): void => {
    if (!activeStroke || !cache) return;
    const current = editor.pixelSelection.maskFor(activeStroke.nodeId, activeStroke.width, activeStroke.height);
    const next = quickSelectStroke(cache.rgba, activeStroke.width, activeStroke.height, current, [from, to], {
      mode: activeStroke.mode,
      radius: activeStroke.radius,
      sensitivity: activeStroke.sensitivity,
      gradient: cache.gradient,
    });
    editor.pixelSelection.set(activeStroke.nodeId, activeStroke.width, activeStroke.height, next);
  };

  return {
    id: 'quick-select',
    cursor: 'none',

    onDeactivate() {
      activeStroke = null;
      hover = null;
      cache = null;
    },

    onCancel(editor) {
      if (!activeStroke) return;
      if (activeStroke.beforeMask) {
        editor.pixelSelection.set(
          activeStroke.nodeId,
          activeStroke.width,
          activeStroke.height,
          activeStroke.beforeMask,
        );
      } else {
        editor.pixelSelection.clear();
      }
      activeStroke = null;
      editor.requestRender();
    },

    onPointerDown(e, editor) {
      if (e.button !== 0 || activeStroke) return;
      hover = { x: e.x, y: e.y };
      const target = pickImageToolTarget(editor, e.world, true);
      if (!target) return;
      const mapping = imageCoordMapping(editor, target);
      if (!mapping) return;
      const p = mapping.worldToPixel(e.world);
      if (p.x < 0 || p.y < 0 || p.x >= target.workWidth || p.y >= target.workHeight) return;
      const data = ensureCache(editor, target);
      if (!data) return;

      const settings = editor.getState().quickSelect;
      const mode: 'add' | 'subtract' = (settings.mode === 'subtract') !== e.alt ? 'subtract' : 'add';
      const radius = mapping.screenRadiusToPixel(settings.size / 2, e.world);
      const existing = editor.pixelSelection.maskFor(target.node.id, target.workWidth, target.workHeight);
      activeStroke = {
        nodeId: target.node.id,
        width: target.workWidth,
        height: target.workHeight,
        mapping,
        radius,
        mode,
        sensitivity: settings.sensitivity,
        beforeMask: existing ? new Uint8Array(existing) : null,
        last: p,
      };
      applySegment(editor, p, p);
      editor.requestRender();
    },

    onPointerMove(e, editor) {
      hover = { x: e.x, y: e.y };
      if (!activeStroke || !e.down) {
        editor.requestRender();
        return;
      }
      const p = activeStroke.mapping.worldToPixel(e.world);
      const minStep = Math.max(1.5, activeStroke.radius * 0.25);
      if (Math.hypot(p.x - activeStroke.last.x, p.y - activeStroke.last.y) < minStep) {
        editor.requestRender();
        return;
      }
      applySegment(editor, activeStroke.last, p);
      activeStroke.last = p;
      editor.requestRender();
    },

    onPointerUp(_e, editor) {
      if (!activeStroke) return;
      const finished = activeStroke;
      activeStroke = null;
      // 自动增强边缘：借现有的引导滤波（refineMatte）让边缘顺滑贴合原图轮廓
      if (editor.getState().quickSelect.autoEnhance && cache) {
        const cur = editor.pixelSelection.maskFor(finished.nodeId, finished.width, finished.height);
        if (cur) {
          const refined = refineMatte(cur, cache.rgba, finished.width, finished.height);
          editor.pixelSelection.set(finished.nodeId, finished.width, finished.height, refined);
        }
      }
      editor.requestRender();
    },

    onKeyDown(event, editor) {
      if (event.metaKey || event.ctrlKey) return false;
      const { size, mode } = editor.getState().quickSelect;
      if (event.key === '[' || event.key === ']') {
        const step = Math.max(1, Math.round(size * 0.15));
        editor.setQuickSelect({ size: size + (event.key === ']' ? step : -step) });
        editor.requestRender();
        return true;
      }
      if (event.key === 'x' || event.key === 'X') {
        editor.setQuickSelect({ mode: mode === 'add' ? 'subtract' : 'add' });
        editor.requestRender();
        return true;
      }
      if (event.key === 'Escape' && !activeStroke) {
        if (editor.pixelSelection.clear()) return true;
        editor.setTool('select');
        return true;
      }
      return false;
    },

    dragHint() {
      return activeStroke ? 'quick-select' : null;
    },

    drawOverlay(ctx, editor) {
      if (!hover) return;
      const { size, mode } = editor.getState().quickSelect;
      const effectiveSubtract = activeStroke ? activeStroke.mode === 'subtract' : mode === 'subtract';
      const r = Math.max(3, size / 2);
      ctx.save();
      ctx.beginPath();
      ctx.arc(hover.x, hover.y, r, 0, Math.PI * 2);
      // 中心画 + 或 - 区分加选 / 减选
      ctx.moveTo(hover.x - 4, hover.y);
      ctx.lineTo(hover.x + 4, hover.y);
      if (!effectiveSubtract) {
        ctx.moveTo(hover.x, hover.y - 4);
        ctx.lineTo(hover.x, hover.y + 4);
      }
      ctx.setLineDash(effectiveSubtract ? [4, 3] : []);
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)';
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
      ctx.stroke();
      ctx.restore();
    },
  };
}
