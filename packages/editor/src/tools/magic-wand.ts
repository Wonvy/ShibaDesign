import { magicWandSelect, type PixelSelectionOp } from '@shiba/core';
import type { Editor } from '../editor';
import type { Tool } from './tool';
import { imageCoordMapping, pickImageToolTarget, readComposedPixels, targetPixelKey } from './image-retouch';

/**
 * 魔棒工具（W）：在图片上单击，按颜色容差选出相近颜色的区域（支持连续/非连续、抗锯齿、加选/减选/交集）。
 * 连续点击同一张图时缓存合成后的像素，避免重复从 GPU 读回整张图。
 */
export function createMagicWandTool(): Tool {
  let pixelCache: { key: string; width: number; height: number; rgba: Uint8Array } | null = null;

  const ensurePixels = (
    editor: Editor,
    target: NonNullable<ReturnType<typeof pickImageToolTarget>>,
  ): Uint8Array | null => {
    const key = targetPixelKey(target);
    if (pixelCache && pixelCache.key === key) return pixelCache.rgba;
    const rgba = readComposedPixels(editor, target);
    if (!rgba) return null;
    pixelCache = { key, width: target.workWidth, height: target.workHeight, rgba };
    return rgba;
  };

  return {
    id: 'magic-wand',
    cursor: 'crosshair',

    onDeactivate() {
      pixelCache = null;
    },

    onPointerDown(e, editor) {
      if (e.button !== 0) return;
      const settings = editor.getState().magicWand;
      // 修饰键临时覆盖选区模式（与 Photoshop 一致）：Shift+Alt 交集、Shift 加选、Alt 减选
      const op: PixelSelectionOp =
        e.shift && e.alt ? 'intersect' : e.shift ? 'add' : e.alt ? 'subtract' : settings.mode;

      const target = pickImageToolTarget(editor, e.world, true);
      if (!target) {
        if (op === 'replace') editor.pixelSelection.clear();
        return;
      }
      const mapping = imageCoordMapping(editor, target);
      if (!mapping) return;
      const px = mapping.worldToPixel(e.world);
      if (px.x < 0 || px.y < 0 || px.x >= target.workWidth || px.y >= target.workHeight) {
        if (op === 'replace') editor.pixelSelection.clear();
        return;
      }
      const rgba = ensurePixels(editor, target);
      if (!rgba) return;
      const incoming = magicWandSelect(rgba, target.workWidth, target.workHeight, px.x, px.y, {
        tolerance: settings.tolerance,
        contiguous: settings.contiguous,
        antiAlias: settings.antiAlias,
      });
      editor.pixelSelection.apply(target.node.id, target.workWidth, target.workHeight, incoming, op);
      editor.requestRender();
    },

    onKeyDown(event, editor) {
      if (event.metaKey || event.ctrlKey) return false;
      if (event.key === 'Escape') {
        if (editor.pixelSelection.clear()) return true;
        editor.setTool('select');
        return true;
      }
      return false;
    },

    dragHint() {
      return 'magic-wand';
    },
  };
}
