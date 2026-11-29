import { hasLiveAppearance, type TextNode } from '@shiba/core';
import type { NodeTypeDef } from '../node-types';
import { makeGradientShader } from '../gradient';
import { toSkColor } from '../skia';
import type { TextAppearances } from '../text/appearance';
import { drawTextLayout, type TextLayouts } from '../text/layout';

/**
 * 文本节点。排版结果来自 TextLayouts，所以这个类型要带着它创建，
 * 不在 registerBuiltinNodeTypes 里，而是由编辑器在准备好字体之后单独注册。
 *
 * 有保真外观（从 PDF 导入、还没改过的文字）时按原文件的字形画，见 core 的 text-appearance.ts。
 */
export function createTextNodeType(layouts: TextLayouts, appearances: TextAppearances): NodeTypeDef<TextNode> {
  /** 按保真外观显示时的字形路径（按颜色分组）；该正常排版时返回 null */
  const frozen = (node: TextNode) => (hasLiveAppearance(node) ? appearances.paths(node) : null);

  return {
    type: 'text',
    children: 'none',
    // 轮廓是整个文本框：用于选区框和命中测试，点在字与字之间的空白处也算点中。
    // 竖排时原点在右上角，文本框在原点左边；沿路径时是字和路径的外框（见排版的 TextLayout.left、top）
    outline(node, { ck }) {
      const box = frozen(node) ? { width: node.size[0], height: node.size[1], left: 0, top: 0 } : layouts.get(node);
      const builder = new ck.PathBuilder();
      builder.addRect(ck.XYWHRect(box.left, box.top, Math.max(box.width, 1), Math.max(box.height, 1)));
      const path = builder.detach();
      builder.delete();
      return path;
    },
    draw(node, { ck, canvas, paint, opacity, blendMode, bounds }) {
      if (!node.fill) return;
      // 渐变文字：字照常画在一个单独的层里，再用渐变按"只留在已经画了的地方"（SrcIn）盖一遍，字的形状不变、颜色换成渐变。
      // 不透明度和混合模式由外面那一层管（文字有 draw，不透明或者混合模式不是正常时渲染器会给它单独一层）
      const gradient = node.fillGradient;
      if (gradient) canvas.saveLayer();
      const glyphs = frozen(node);
      // 带着内嵌字体的：直接用字体画（有字形缓存，快得多），不行时按轮廓拼成的路径画
      const blobs = glyphs ? appearances.blobs(node) : null;
      if (blobs) {
        paint.setStyle(ck.PaintStyle.Fill);
        paint.setBlendMode(blendMode);
        paint.setAntiAlias(true);
        for (const { color, blob } of blobs) {
          paint.setColor(toSkColor(ck, color ?? node.fill.color, opacity));
          canvas.drawTextBlob(blob, 0, 0, paint);
        }
      } else if (glyphs) {
        paint.setStyle(ck.PaintStyle.Fill);
        paint.setBlendMode(blendMode);
        for (const { color, path } of glyphs) {
          paint.setColor(toSkColor(ck, color ?? node.fill.color, opacity));
          canvas.drawPath(path, paint);
        }
      } else {
        drawTextLayout(canvas, layouts.get(node));
      }
      if (gradient) {
        const shader = makeGradientShader(ck, gradient, bounds());
        const tint = new ck.Paint();
        tint.setShader(shader);
        tint.setAlphaf(opacity);
        tint.setBlendMode(ck.BlendMode.SrcIn);
        canvas.drawPaint(tint);
        tint.delete();
        shader.delete();
        canvas.restore();
      }
    },
  };
}
