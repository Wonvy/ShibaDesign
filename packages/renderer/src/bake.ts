import type { CanvasKit, Image } from 'canvaskit-wasm';
import type { ImageFill } from '@shiba/core';
import { adjustmentMatrix } from './adjust';
import { lookPlan, makeLookShader, sharpenSource, type LookPlan, type VignetteBox } from './image-look';
import type { ImageCache, LutTexture } from './images';
import { activeLocalAdjustments, composeLocalAdjustments, localAdjustmentsKey } from './local-adjust';
import { activeMatteId, applyMatte } from './matte';
import { activeRetouchId, applyRetouch, composeRetouchImage } from './retouch';

/**
 * 把图片填充的调色、锐化、滤镜、曲线、去背景的蒙版和模糊"烤"进像素，导出 PDF、SVG（以及网页、视频，它们用 SVG 图层）时用：
 * 这些格式里没有和画布完全一样的效果，先在像素上做好再放进去，样子和画布上一致。
 */

export interface BakedImage {
  /** 调整后的图片；没有调整时就是原来那张。用完调用 dispose */
  image: Image;
  /** 释放烤出来的图片（没有调整时什么都不做，原图归图片缓存管） */
  dispose(): void;
  /** 加上留白之后的大小（像素） */
  width: number;
  height: number;
  /** 模糊之后图片边缘会向外扩散（"适应"铺放时尤其明显），所以四周留出一圈空白，这是它的宽度（像素） */
  pad: number;
  /** 同样的图片和调整得到同样的值，用来去重 */
  key: string;
}

/**
 * 有没有需要烤进像素的调整，以及烤出来的图片四周要留多宽的空白。
 * matte 是正在用的蒙版资源 id：有它时图片一定要烤（原样嵌入 JPEG、PNG 就带不上蒙版了）
 */
export function bakePlan(
  fill: ImageFill,
  image: { width(): number; height(): number },
  scale: number,
): {
  matrix: number[] | null;
  look: LookPlan | null;
  sigma: number;
  pad: number;
  matte: string | null;
  retouch: string | null;
  hasLocal: boolean;
  key: string;
} {
  const hasLocal = activeLocalAdjustments(fill).length > 0;
  const matrix = adjustmentMatrix(fill.adjust);
  const look = lookPlan(fill, hasLocal);
  const sigma = Math.max(0, fill.adjust?.blur ?? 0) / 2 / Math.max(scale, 1e-6);
  const blurred = sigma > 0.01;
  const pad = blurred && fill.fit === 'contain' ? Math.ceil(sigma * 3) : 0;
  // 锐化的半径是文档单位，换算成图片像素之后才是烤出来的样子，所以 key 里带上倍率
  const lookKey = look ? `${look.key}@${look.sharpen > 0 ? scale.toFixed(4) : ''}` : '';
  const matte = activeMatteId(fill);
  // 蒙版按图片的边缘延伸还是透明，跟着铺放方式走，所以 key 里带上铺放
  const matteKey = matte ? `${matte}|${fill.fit === 'contain' ? 'decal' : 'clamp'}` : '';
  const retouch = activeRetouchId(fill);
  const retouchKey = retouch ? `${retouch}|${fill.fit === 'contain' ? 'decal' : 'clamp'}` : '';
  const localKey = hasLocal ? localAdjustmentsKey(fill, scale) : '';
  const key = `${fill.assetId}|${retouchKey}|${matrix?.join(',') ?? ''}|${blurred ? `${sigma.toFixed(2)}|${fill.fit}` : ''}|${lookKey}|${localKey}|${matteKey}`;
  return { matrix, look, sigma: blurred ? sigma : 0, pad, matte, retouch, hasLocal, key };
}

/**
 * @param scale 图片的一个像素在本地坐标里有多大，用来把模糊半径换算成像素
 * @param cube 查找表（ImageCache.lut），填充里有查找表时要给
 * @param matte 去背景的蒙版图片（ImageCache.get(fill.matte.assetId)），填充里有正在用的蒙版时要给
 * @param retouch 无损修补层图片（ImageCache.get(fill.retouch.assetId)），填充里有正在用的修补层时要给
 * @param images 图片缓存（有局部调整时用来取各条局部蒙版与查找表）
 */
export function bakeImage(
  ck: CanvasKit,
  fill: ImageFill,
  image: Image,
  scale: number,
  cube: LutTexture | null = null,
  matte: Image | null = null,
  retouch: Image | null = null,
  images: ImageCache | null = null,
): BakedImage | null {
  const plan = bakePlan(fill, image, scale);
  const { matrix, look, sigma, pad, key, hasLocal } = plan;
  const width = image.width() + pad * 2;
  const height = image.height() + pad * 2;
  const mask = plan.matte ? matte : null;
  const overlay = plan.retouch ? retouch : null;
  if (!matrix && !look && sigma === 0 && !mask && !overlay && !hasLocal)
    return { image, dispose: () => undefined, width, height, pad, key };

  const surface = ck.MakeSurface(width, height);
  if (!surface) return null;
  const canvas = surface.getCanvas();
  canvas.clear(ck.TRANSPARENT);
  // 和画布上一样用图片着色器填满一个矩形，而不是 drawImage：
  // 实测 drawImage 加模糊时，半透明的边缘颜色会被多乘一次透明度，变成一圈暗边
  const paint = new ck.Paint();
  paint.setColor(ck.Color4f(1, 1, 1, 1));
  const tile = fill.fit === 'contain' ? ck.TileMode.Decal : ck.TileMode.Clamp;
  const m = [1, 0, pad, 0, 1, pad];
  const vignetteBox: VignetteBox = [pad, pad, image.width(), image.height()];
  const baseShader = image.makeShaderOptions(tile, tile, ck.FilterMode.Linear, ck.MipmapMode.None, [
    1,
    0,
    pad,
    0,
    1,
    pad,
    0,
    0,
    1,
  ]);
  const retouchedShader = overlay ? applyRetouch(ck, baseShader, overlay, image, m, fill.fit === 'contain') : null;
  const contentShader = retouchedShader ?? baseShader;
  // 锐化、滤镜、曲线、HSL、高光阴影、暗角和画布上用同一个着色器，取样间隔从文档单位换算成图片像素
  const needComposed = overlay !== null && look !== null && look.sharpen > 0;
  const composed = needComposed ? composeRetouchImage(ck, image, overlay!) : null;

  if (hasLocal && images) {
    // 带局部调整：先在原图像素空间把修补层 + 全局调色扁平化成单张图，再逐条叠加局部调整，最后再套 pad / 蒙版 / 全局模糊
    const iw = image.width();
    const ih = image.height();
    const gSurface = ck.MakeSurface(iw, ih);
    if (!gSurface) {
      composed?.delete();
      retouchedShader?.delete();
      baseShader.delete();
      paint.delete();
      surface.delete();
      return null;
    }
    const gBase = image.makeShaderOptions(
      ck.TileMode.Clamp,
      ck.TileMode.Clamp,
      ck.FilterMode.Linear,
      ck.MipmapMode.None,
    );
    const gRetouched = overlay ? applyRetouch(ck, gBase, overlay, image, [1, 0, 0, 0, 1, 0], false) : null;
    const gContent = gRetouched ?? gBase;
    const gBlurred =
      look && look.sharpen > 0
        ? sharpenSource(
            ck,
            composed ?? image,
            [1, 0, 0, 0, 1, 0, 0, 0, 1],
            look.radius / Math.max(scale, 1e-6),
            'clamp',
          )
        : null;
    const gLook = look ? makeLookShader(ck, gContent, look, gBlurred, cube, [0, 0, iw, ih]) : null;
    gBlurred?.delete();
    composed?.delete();
    const gMatrix = gLook ? null : matrix;
    const gFilter = gMatrix ? ck.ColorFilter.MakeMatrix(gMatrix) : null;
    const gPaint = new ck.Paint();
    gPaint.setShader(gLook ?? gContent);
    gPaint.setColorFilter(gFilter);
    gSurface.getCanvas().clear(ck.TRANSPARENT);
    gSurface.getCanvas().drawRect(ck.LTRBRect(0, 0, iw, ih), gPaint);
    gPaint.delete();
    gFilter?.delete();
    gLook?.delete();
    gRetouched?.delete();
    gBase.delete();
    const globalSnap = gSurface.makeImageSnapshot();
    gSurface.delete();

    const localSnap = composeLocalAdjustments(ck, globalSnap, fill, {
      stagePixelToDoc: scale,
      getImage: (id) => images.get(id),
      getLut: (id) => images.lut(id),
    });
    const combined = localSnap ?? globalSnap;
    const combinedShader = combined.makeShaderOptions(tile, tile, ck.FilterMode.Linear, ck.MipmapMode.None, [
      1,
      0,
      pad,
      0,
      1,
      pad,
      0,
      0,
      1,
    ]);
    const masked = mask ? applyMatte(ck, combinedShader, mask, image, m, fill.fit === 'contain') : null;
    const blur = sigma > 0 ? ck.ImageFilter.MakeBlur(sigma, sigma, tile, null) : null;
    paint.setShader(masked ?? combinedShader);
    paint.setImageFilter(blur);
    canvas.drawRect(ck.LTRBRect(0, 0, width, height), paint);
    paint.delete();
    masked?.delete();
    combinedShader.delete();
    blur?.delete();
    localSnap?.delete();
    globalSnap.delete();
    retouchedShader?.delete();
    baseShader.delete();
    const baked = surface.makeImageSnapshot();
    const dispose = (): void => {
      baked.delete();
      surface.delete();
    };
    return { image: baked, dispose, width, height, pad, key };
  }

  const blurred =
    look && look.sharpen > 0
      ? sharpenSource(
          ck,
          composed ?? image,
          [1, 0, pad, 0, 1, pad, 0, 0, 1],
          look.radius / Math.max(scale, 1e-6),
          fill.fit === 'contain' ? 'decal' : 'clamp',
        )
      : null;
  const lookShader = look ? makeLookShader(ck, contentShader, look, blurred, cube, vignetteBox) : null;
  blurred?.delete();
  composed?.delete();
  const afterGlobal = lookShader ?? contentShader;
  const masked = mask ? applyMatte(ck, afterGlobal, mask, image, m, fill.fit === 'contain') : null;
  const colorFilter = matrix && !lookShader ? ck.ColorFilter.MakeMatrix(matrix) : null;
  const blur = sigma > 0 ? ck.ImageFilter.MakeBlur(sigma, sigma, tile, null) : null;
  paint.setShader(masked ?? afterGlobal);
  paint.setColorFilter(colorFilter);
  paint.setImageFilter(blur);
  canvas.drawRect(ck.LTRBRect(0, 0, width, height), paint);
  paint.delete();
  masked?.delete();
  lookShader?.delete();
  retouchedShader?.delete();
  baseShader.delete();
  colorFilter?.delete();
  blur?.delete();
  const baked = surface.makeImageSnapshot();
  const dispose = (): void => {
    baked.delete();
    surface.delete();
  };
  return { image: baked, dispose, width, height, pad, key };
}
