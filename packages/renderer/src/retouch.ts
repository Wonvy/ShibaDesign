import type { CanvasKit, Image, Shader } from 'canvaskit-wasm';
import type { ImageFill } from '@shiba/core';

/**
 * 图片的无损修补层（ImageFill.retouch）：画布、缩略图、导出时烤像素都用这里把修补层叠在原图上面，样子一致。
 *
 * 修补层是一张透明底的 RGBA PNG，盖住整张图片，叠在锐化、滤镜、查找表、调色、曲线和蒙版之前：
 * 所以修补完瑕疵后再调色或套滤镜，修补处会跟着整体色调一起变，不会穿帮。
 * 隐藏或去掉修补层即可随时对比或恢复原图。
 */

/** 正在用的修补层资源 id：有修补层而且没隐藏时才有 */
export function activeRetouchId(fill: ImageFill): string | null {
  return fill.retouch && !fill.retouch.hidden ? fill.retouch.assetId : null;
}

/**
 * 把修补层叠到原图着色器上面（SrcOver），返回新的着色器（调用方用完 delete；base 仍归调用方管）。
 * @param image 原图（只用它的宽高，和画内容用的是同一张，代理图也行）
 * @param matrix 原图像素 → 目标坐标（3 × 3，按行）
 * @param decal 图片外面是不是透明（"适应"铺放）；否则按边缘延伸
 */
export function applyRetouch(
  ck: CanvasKit,
  base: Shader,
  retouch: Image,
  image: { width(): number; height(): number },
  matrix: readonly number[],
  decal: boolean,
): Shader {
  const kx = image.width() / Math.max(1, retouch.width());
  const ky = image.height() / Math.max(1, retouch.height());
  const m = [matrix[0]! * kx, matrix[1]! * ky, matrix[2]!, matrix[3]! * kx, matrix[4]! * ky, matrix[5]!, 0, 0, 1];
  const tile = decal ? ck.TileMode.Decal : ck.TileMode.Clamp;
  const overlay = retouch.makeShaderOptions(tile, tile, ck.FilterMode.Linear, ck.MipmapMode.None, m);
  // MakeBlend(模式, dst, src)：SrcOver 把修补层（src）盖在原图（dst）上面
  const out = ck.Shader.MakeBlend(ck.BlendMode.SrcOver, base, overlay);
  overlay.delete();
  return out;
}

/**
 * 把原图与修补层合成一张临时图片（用完由调用方 delete）。
 * 仅在同时开启锐化（USM）与修补层时使用，保证模糊参考图同样包含修补后的内容，不把原瑕疵边缘反锐化出来。
 */
export function composeRetouchImage(ck: CanvasKit, image: Image, retouch: Image): Image | null {
  const w = image.width();
  const h = image.height();
  const surface = ck.MakeSurface(w, h);
  if (!surface) return null;
  const canvas = surface.getCanvas();
  canvas.clear(ck.TRANSPARENT);
  canvas.drawImage(image, 0, 0, null);
  const paint = new ck.Paint();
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
  const snapshot = surface.makeImageSnapshot();
  surface.delete();
  return snapshot;
}
