import type { CanvasKit, Image, RuntimeEffect, Shader } from 'canvaskit-wasm';
import { channelTables, hasCurves, imagePreset, type ImageCurves, type ImageFill } from '@shiba/core';
import { adjustmentMatrix } from './adjust';
import { makeImageShader, placeImage, type LutTexture } from './images';

/**
 * 图片的锐化、滤镜预设、曲线：颜色矩阵做不了这几样，用一个 SkSL 着色器包住图片着色器来做。
 * 在 GPU 上逐像素算，拖滑块时实时；导出时用同一个着色器把效果烤进像素（bake.ts），画布和导出一致。
 *
 * 顺序：锐化 → 滤镜（预设的调色、预设的曲线，再按强度和原图混合）→ 导入的查找表（按强度混合）→ 自己调的颜色（亮度、对比度等）→ 自己调的曲线。
 * 和 Lightroom 一样，曲线在基本调色之后。只调了颜色、没有这几样时不用这个着色器，颜色还是走颜色矩阵。
 *
 * 锐化是"原图 + (原图 − 模糊过的原图) × 强度"（USM）。模糊过的原图是先按半径做好的一张图（sharpenSource），
 * 不在着色器里稀疏地取样：以前按 5 × 5 取样、间隔就是半径，半径比像素大很多时会出现格子状的痕迹。
 */

/** 着色器要的参数，同样的参数得到同样的 key（导出时用来给烤好的图片去重） */
export interface LookPlan {
  /** 锐化强度：细节的反差加几倍，0 表示不锐化 */
  sharpen: number;
  /** 锐化的半径，文档单位 */
  radius: number;
  /** 滤镜：预设的颜色矩阵和曲线、强度（0–1）；没有滤镜时是 null */
  filter: { amount: number; matrix: number[] | null; curves: ImageCurves | undefined } | null;
  /** 自己调的颜色矩阵 */
  matrix: number[] | null;
  /** 自己调的曲线（起作用的） */
  curves: ImageCurves | undefined;
  /** 导入的查找表（资源 id）和强度（0–1）；没有时是 null */
  lut: { assetId: string; amount: number } | null;
  key: string;
}

/** 图片填充要不要这个着色器；只有颜色矩阵、模糊时返回 null */
export function lookPlan(fill: ImageFill): LookPlan | null {
  const amount = Math.max(0, Math.min(200, fill.adjust?.sharpen ?? 0)) / 100;
  const radius = Math.max(0.1, Math.min(10, fill.adjust?.sharpenRadius ?? 1));
  const preset = fill.filter ? imagePreset(fill.filter.preset) : undefined;
  const strength = Math.max(0, Math.min(100, fill.filter?.amount ?? 0)) / 100;
  const filter =
    preset && strength > 0
      ? {
          amount: strength,
          matrix: adjustmentMatrix({
            brightness: 0,
            contrast: 0,
            saturation: 0,
            temperature: 0,
            tint: 0,
            hue: 0,
            blur: 0,
            ...preset.adjust,
          }),
          curves: hasCurves(preset.curves) ? preset.curves : undefined,
        }
      : null;
  const curves = hasCurves(fill.curves) ? fill.curves : undefined;
  const lutAmount = Math.max(0, Math.min(100, fill.lut?.amount ?? 0)) / 100;
  const lut = fill.lut && lutAmount > 0 ? { assetId: fill.lut.assetId, amount: lutAmount } : null;
  if (amount === 0 && !filter && !curves && !lut) return null;
  const matrix = adjustmentMatrix(fill.adjust);
  const key = JSON.stringify([
    amount,
    amount > 0 ? radius : 0,
    filter ? [fill.filter!.preset, strength] : null,
    matrix,
    curves ?? null,
    lut ? [lut.assetId, lut.amount] : null,
  ]);
  return { sharpen: amount, radius, filter, matrix, curves, lut, key };
}

const SKSL = `
uniform shader image;
uniform shader lut;
uniform shader blurred;
uniform shader cube;
uniform float sharpen;
uniform float filterAmount;
uniform float3x3 filterMatrix;
uniform float3 filterOffset;
uniform float filterCurves;
uniform float useMatrix;
uniform float3x3 userMatrix;
uniform float3 userOffset;
uniform float useCurves;
uniform float cubeSize;
uniform float cubeAmount;
uniform float3 cubeMin;
uniform float3 cubeScale;

// 3D 查找表：两层（蓝色的上下两格）各取一次，层内的红绿由取样的线性插值做，再按蓝色插值
half3 cubeLookup(half3 c) {
  float n = cubeSize;
  float3 s = clamp((float3(c) - cubeMin) * cubeScale, 0.0, 1.0) * (n - 1.0);
  float z0 = floor(s.b);
  float z1 = min(z0 + 1.0, n - 1.0);
  float2 uv = float2(s.r + 0.5, s.g + 0.5);
  half3 a = cube.eval(float2(z0 * n + uv.x, uv.y)).rgb;
  half3 b = cube.eval(float2(z1 * n + uv.x, uv.y)).rgb;
  return mix(a, b, half(s.b - z0));
}

half3 lookup(half3 c, float row) {
  return half3(
    lut.eval(float2(float(c.r) * 255.0 + 0.5, row)).r,
    lut.eval(float2(float(c.g) * 255.0 + 0.5, row)).g,
    lut.eval(float2(float(c.b) * 255.0 + 0.5, row)).b);
}

half4 main(float2 p) {
  half4 c = image.eval(p);
  if (sharpen > 0.0) {
    half4 b = blurred.eval(p);
    c = clamp(c + (c - b) * half(sharpen), 0.0, 1.0);
    c.rgb = min(c.rgb, half3(c.a));
  }
  half4 u = unpremul(c);
  half3 rgb = u.rgb;
  if (filterAmount > 0.0) {
    half3 f = half3(clamp(filterMatrix * float3(rgb) + filterOffset, 0.0, 1.0));
    if (filterCurves > 0.0) f = lookup(f, 0.5);
    rgb = mix(rgb, f, half(filterAmount));
  }
  if (cubeAmount > 0.0) rgb = mix(rgb, cubeLookup(rgb), half(cubeAmount));
  if (useMatrix > 0.0) rgb = half3(clamp(userMatrix * float3(rgb) + userOffset, 0.0, 1.0));
  if (useCurves > 0.0) rgb = lookup(rgb, 1.5);
  return half4(rgb * u.a, u.a);
}
`;

/** 编译好的着色器，每个 CanvasKit 实例编译一次。编译失败时是 null（不该发生，发生了就不做这几样效果） */
const effects = new WeakMap<CanvasKit, RuntimeEffect | null>();

function effectFor(ck: CanvasKit): RuntimeEffect | null {
  if (!effects.has(ck)) {
    const effect = ck.RuntimeEffect.Make(SKSL, (error) => console.error(`[shiba] 图片着色器编译失败：${error}`));
    effects.set(ck, effect);
  }
  return effects.get(ck) ?? null;
}

/** 4 × 5 的颜色矩阵（行主序）→ 着色器要的 3 × 3 矩阵（列主序）和偏移 */
function splitMatrix(m: number[] | null): number[] {
  if (!m) return [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0];
  return [m[0]!, m[5]!, m[10]!, m[1]!, m[6]!, m[11]!, m[2]!, m[7]!, m[12]!, m[4]!, m[9]!, m[14]!];
}

/** 256 × 2 的查找表：第 0 行是滤镜的曲线，第 1 行是自己调的曲线；没有的那行是不变的直线 */
function lookupTable(ck: CanvasKit, filter: ImageCurves | undefined, own: ImageCurves | undefined): Image | null {
  const pixels = new Uint8Array(256 * 2 * 4);
  [filter, own].forEach((curves, row) => {
    const tables = channelTables(curves);
    for (let i = 0; i < 256; i++) {
      const at = (row * 256 + i) * 4;
      pixels[at] = tables ? Math.round(tables.red[i]! * 255) : i;
      pixels[at + 1] = tables ? Math.round(tables.green[i]! * 255) : i;
      pixels[at + 2] = tables ? Math.round(tables.blue[i]! * 255) : i;
      pixels[at + 3] = 255;
    }
  });
  return ck.MakeImage(
    {
      width: 256,
      height: 2,
      alphaType: ck.AlphaType.Unpremul,
      colorType: ck.ColorType.RGBA_8888,
      colorSpace: ck.ColorSpace.SRGB,
    },
    pixels,
    256 * 4,
  );
}

/** 做好的模糊图（按图片和模糊量），最近用过的几张留着：拖别的滑块时不用重新模糊 */
const blurCache: { image: Image; sigma: number; copy: Image; factor: number }[] = [];
const BLUR_CACHE_LIMIT = 6;
/** 模糊图的长边最多这么多像素：模糊过的图很平滑，缩小了做看不出差别，大图也不会太慢 */
const BLUR_MAX_SIDE = 2048;

/**
 * 锐化要的"模糊过的原图"：和原图摆放一样的着色器，调用方用完要 delete。
 * 模糊量大时缩小了做（缩小的倍数让模糊量在缩小的图上还有 3 个像素以上），再放大回来取样
 * @param matrix 图片像素 → 着色器坐标的变换（和原图的图片着色器一样，3 × 3 行主序）
 * @param sigma 模糊量（高斯的标准差），图片像素
 */
export function sharpenSource(
  ck: CanvasKit,
  image: Image,
  matrix: readonly number[],
  sigma: number,
  tile: 'clamp' | 'decal' = 'clamp',
): Shader | null {
  const key = Math.round(Math.max(0.05, sigma) * 20) / 20;
  let entry = blurCache.find((e) => e.image === image && e.sigma === key);
  if (entry) {
    blurCache.splice(blurCache.indexOf(entry), 1);
    blurCache.push(entry);
  } else {
    const factor = Math.min(1, 3 / key, BLUR_MAX_SIDE / Math.max(image.width(), image.height()));
    const width = Math.max(1, Math.round(image.width() * factor));
    const height = Math.max(1, Math.round(image.height() * factor));
    const surface = ck.MakeSurface(width, height);
    if (!surface) return null;
    const canvas = surface.getCanvas();
    canvas.clear(ck.TRANSPARENT);
    const source = image.makeShaderOptions(
      ck.TileMode.Clamp,
      ck.TileMode.Clamp,
      ck.FilterMode.Linear,
      ck.MipmapMode.Linear,
      [width / image.width(), 0, 0, 0, height / image.height(), 0, 0, 0, 1],
    );
    const blur = ck.ImageFilter.MakeBlur(key * factor, key * factor, ck.TileMode.Clamp, null);
    const paint = new ck.Paint();
    paint.setShader(source);
    paint.setImageFilter(blur);
    canvas.drawRect(ck.LTRBRect(0, 0, width, height), paint);
    paint.delete();
    blur.delete();
    source.delete();
    const copy = surface.makeImageSnapshot();
    surface.delete();
    entry = { image, sigma: key, copy, factor: width / image.width() };
    blurCache.push(entry);
    while (blurCache.length > BLUR_CACHE_LIMIT) blurCache.shift()!.copy.delete();
  }
  // 缩小的图上的一个像素是原图的 1 / factor 个像素
  const f = entry.factor;
  const scaled = [matrix[0]! / f, matrix[1]! / f, matrix[2]!, matrix[3]! / f, matrix[4]! / f, matrix[5]!, 0, 0, 1];
  const mode = tile === 'decal' ? ck.TileMode.Decal : ck.TileMode.Clamp;
  return entry.copy.makeShaderOptions(mode, mode, ck.FilterMode.Linear, ck.MipmapMode.None, scaled);
}

/**
 * 包住图片着色器的着色器，调用方用完要 delete（图片着色器还是调用方的）。
 * @param blurred 锐化时模糊过的原图（sharpenSource），和原图摆放一样；不锐化时不用给，给了也是调用方的
 * @param cube 查找表（ImageCache.lut）；没有或者还没解码好时不做这一步
 * @returns 着色器编译失败时返回 null，调用方照常画原图
 */
export function makeLookShader(
  ck: CanvasKit,
  image: Shader,
  plan: LookPlan,
  blurred: Shader | null,
  cube: LutTexture | null = null,
): Shader | null {
  const effect = effectFor(ck);
  if (!effect) return null;
  const table = lookupTable(ck, plan.filter?.curves, plan.curves);
  if (!table) return null;
  const lut = table.makeShaderOptions(ck.TileMode.Clamp, ck.TileMode.Clamp, ck.FilterMode.Linear, ck.MipmapMode.None);
  table.delete();
  const filter = splitMatrix(plan.filter?.matrix ?? null);
  const own = splitMatrix(plan.matrix);
  const uniforms = [
    blurred ? plan.sharpen : 0,
    plan.filter?.amount ?? 0,
    ...filter.slice(0, 9),
    ...filter.slice(9),
    plan.filter?.curves ? 1 : 0,
    plan.matrix ? 1 : 0,
    ...own.slice(0, 9),
    ...own.slice(9),
    plan.curves ? 1 : 0,
    cube?.size ?? 2,
    cube && plan.lut ? plan.lut.amount : 0,
    ...(cube?.domainMin ?? [0, 0, 0]),
    ...(cube ? cube.domainMax.map((max, i) => 1 / (max - cube.domainMin[i]!)) : [1, 1, 1]),
  ];
  const cubeShader = cube
    ? cube.image.makeShaderOptions(ck.TileMode.Clamp, ck.TileMode.Clamp, ck.FilterMode.Linear, ck.MipmapMode.None)
    : null;
  const shader = effect.makeShaderWithChildren(uniforms, [image, lut, blurred ?? image, cubeShader ?? image]);
  lut.delete();
  cubeShader?.delete();
  return shader;
}

/**
 * 把一张图片按填充的调整（不含模糊）画成 width × height 的小图，铺满、居中裁切，返回不预乘的 RGBA 像素。
 * 图片面板里滤镜预设的缩略图用它。画不出来时返回 null
 */
export function renderImagePreview(
  ck: CanvasKit,
  image: Image,
  fill: ImageFill,
  width: number,
  height: number,
  cube: LutTexture | null = null,
): Uint8ClampedArray<ArrayBuffer> | null {
  const surface = ck.MakeSurface(width, height);
  if (!surface) return null;
  const canvas = surface.getCanvas();
  canvas.clear(ck.TRANSPARENT);
  const box = { x: 0, y: 0, w: width, h: height };
  const placed: ImageFill = { ...fill, fit: 'cover', zoom: undefined, panX: 0, panY: 0 };
  const base = makeImageShader(ck, image, box, placed);
  const plan = lookPlan(fill);
  // 锐化半径按缩略图的像素算（和以前一样）
  let blurred: Shader | null = null;
  if (plan && plan.sharpen > 0) {
    const { sx, sy, tx, ty } = placeImage(image.width(), image.height(), box, placed);
    blurred = sharpenSource(ck, image, [sx, 0, tx, 0, sy, ty, 0, 0, 1], plan.radius / sx);
  }
  const look = plan ? makeLookShader(ck, base, plan, blurred, cube) : null;
  blurred?.delete();
  const matrix = look ? null : adjustmentMatrix(fill.adjust);
  const colorFilter = matrix ? ck.ColorFilter.MakeMatrix(matrix) : null;
  const paint = new ck.Paint();
  paint.setShader(look ?? base);
  paint.setColorFilter(colorFilter);
  canvas.drawRect(ck.LTRBRect(0, 0, width, height), paint);
  paint.delete();
  look?.delete();
  base.delete();
  colorFilter?.delete();
  const snapshot = surface.makeImageSnapshot();
  const pixels = snapshot.readPixels(0, 0, {
    width,
    height,
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  });
  snapshot.delete();
  surface.delete();
  return pixels ? Uint8ClampedArray.from(pixels) : null;
}
