import type { CanvasKit, Image, Shader } from 'canvaskit-wasm';
import type { ImageFill } from '@shiba/core';

/**
 * 去背景的蒙版（ImageFill.matte）：画布、缩略图、导出时烤像素都用这里套蒙版，样子一致。
 * 蒙版盖住整张图片，所以它的摆放就是图片的摆放再按"图片像素 ÷ 蒙版像素"缩放一下；
 * 套的办法是把图片内容（调色、滤镜之后）和蒙版按 DstIn 合起来：颜色是图片的，透明度乘上蒙版的透明度。
 * 模糊在套蒙版之后做，所以模糊一张去了背景的图，主体边缘也会跟着糊开（和模糊一张透明底的 PNG 一样）。
 */

/** 正在用的蒙版资源 id：有蒙版而且没隐藏时才有 */
export function activeMatteId(fill: ImageFill): string | null {
  return fill.matte && !fill.matte.hidden ? fill.matte.assetId : null;
}

/**
 * 给图片内容套上蒙版，返回新的着色器（调用方用完 delete；content 还归调用方管）
 * @param image 图片（只用它的宽高，和画内容用的是同一张，代理图也行）
 * @param matrix 图片像素 → 目标坐标，和图片着色器的矩阵一样（3 × 3，按行）
 * @param decal 图片外面是不是透明（"适应"铺放）；否则蒙版和图片一样按边缘延伸
 */
export function applyMatte(
  ck: CanvasKit,
  content: Shader,
  matte: Image,
  image: { width(): number; height(): number },
  matrix: readonly number[],
  decal: boolean,
): Shader {
  const kx = image.width() / Math.max(1, matte.width());
  const ky = image.height() / Math.max(1, matte.height());
  const m = [matrix[0]! * kx, matrix[1]! * ky, matrix[2]!, matrix[3]! * kx, matrix[4]! * ky, matrix[5]!, 0, 0, 1];
  const tile = decal ? ck.TileMode.Decal : ck.TileMode.Clamp;
  const mask = matte.makeShaderOptions(tile, tile, ck.FilterMode.Linear, ck.MipmapMode.None, m);
  // MakeBlend(模式, dst, src)：DstIn = dst × src 的透明度
  const out = ck.Shader.MakeBlend(ck.BlendMode.DstIn, content, mask);
  mask.delete();
  return out;
}
