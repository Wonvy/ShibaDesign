import type { CanvasKit, Image, RuntimeEffect, Shader } from 'canvaskit-wasm';
import {
  channelTables,
  hasCurves,
  hasHsl,
  hslLookupTable,
  imagePreset,
  type ImageCurves,
  type ImageFill,
  type ImageHsl,
} from '@shiba/core';
import { adjustmentMatrix } from './adjust';
import { makeImageShader, placeImage, type LutTexture } from './images';
import { applyRetouch, composeRetouchImage } from './retouch';

/**
 * 图片的锐化、滤镜预设、3D LUT、高光/阴影/白色/黑色、HSL 分色、曲线、暗角：
 * 颜色矩阵做不了这几样，统一用一个 SkSL 着色器包住图片着色器来做。
 * 在 GPU 上逐像素算，拖滑块时 60fps 实时；导出时用同一个着色器烤进像素（bake.ts），画布和导出一致。
 *
 * 顺序：锐化 → 滤镜（预设调色+曲线，按强度混合）→ 3D 查找表 → 基本调色矩阵 → 高光/阴影/白色/黑色 → HSL 分色 → 用户曲线 → 暗角。
 * 只调了基本颜色（亮度/对比度/饱和度/色温/色调/色相）和模糊时不用这个着色器，走原来的颜色矩阵，零额外开销。
 */

/** 着色器要的参数，同样的参数得到同样的 key（导出和离屏缓存用来去重） */
export interface LookPlan {
  /** 锐化强度：细节的反差加几倍，0 表示不锐化 */
  sharpen: number;
  /** 锐化的半径，文档单位 */
  radius: number;
  /** 滤镜：预设的颜色矩阵和曲线、强度（0–1）；没有滤镜时是 null */
  filter: { amount: number; matrix: number[] | null; curves: ImageCurves | undefined } | null;
  /** 自己调的颜色矩阵 */
  matrix: number[] | null;
  /** 高光、阴影、白色、黑色（归一化到 -1..1） */
  highlights: number;
  shadows: number;
  whites: number;
  blacks: number;
  /** 暗角（-1..1，负值压暗四周、正值提亮四周） */
  vignette: number;
  /** HSL 分色调整（起作用的） */
  hsl: ImageHsl | undefined;
  /** 自己调的曲线（起作用的） */
  curves: ImageCurves | undefined;
  /** 导入的查找表（资源 id）和强度（0–1）；没有时是 null */
  lut: { assetId: string; amount: number } | null;
  key: string;
}

/** 图片填充要不要这个着色器；只有基本颜色矩阵、模糊且 force=false 时返回 null */
export function lookPlan(fill: ImageFill, force = false): LookPlan | null {
  const amount = Math.max(0, Math.min(200, fill.adjust?.sharpen ?? 0)) / 100;
  const radius = Math.max(0.1, Math.min(10, fill.adjust?.sharpenRadius ?? 1));
  const highlights = Math.max(-100, Math.min(100, fill.adjust?.highlights ?? 0)) / 100;
  const shadows = Math.max(-100, Math.min(100, fill.adjust?.shadows ?? 0)) / 100;
  const whites = Math.max(-100, Math.min(100, fill.adjust?.whites ?? 0)) / 100;
  const blacks = Math.max(-100, Math.min(100, fill.adjust?.blacks ?? 0)) / 100;
  const vignette = Math.max(-100, Math.min(100, fill.adjust?.vignette ?? 0)) / 100;
  const hasTone = highlights !== 0 || shadows !== 0 || whites !== 0 || blacks !== 0;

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
  const hsl = hasHsl(fill.hsl) ? fill.hsl : undefined;
  const lutAmount = Math.max(0, Math.min(100, fill.lut?.amount ?? 0)) / 100;
  const lut = fill.lut && lutAmount > 0 ? { assetId: fill.lut.assetId, amount: lutAmount } : null;
  const matrix = adjustmentMatrix(fill.adjust);
  if (!force && amount === 0 && !filter && !curves && !hsl && !lut && !hasTone && vignette === 0) return null;
  if (force && !matrix && amount === 0 && !filter && !curves && !hsl && !lut && !hasTone && vignette === 0) return null;

  const key = JSON.stringify([
    amount,
    amount > 0 ? radius : 0,
    filter ? [fill.filter!.preset, strength] : null,
    matrix,
    hasTone ? [highlights, shadows, whites, blacks] : null,
    vignette || null,
    hsl ?? null,
    curves ?? null,
    lut ? [lut.assetId, lut.amount] : null,
  ]);
  return {
    sharpen: amount,
    radius,
    filter,
    matrix,
    highlights,
    shadows,
    whites,
    blacks,
    vignette,
    hsl,
    curves,
    lut,
    key,
  };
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
uniform float useTone;
uniform float4 toneParams;
uniform float useHsl;
uniform float vignette;
uniform float4 vignetteRect;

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

float3 rgbToHsl(float3 c) {
  float mx = max(c.r, max(c.g, c.b));
  float mn = min(c.r, min(c.g, c.b));
  float l = (mx + mn) * 0.5;
  float d = mx - mn;
  if (d < 1e-5) return float3(0.0, 0.0, l);
  float s = l > 0.5 ? d / max(1e-5, 2.0 - mx - mn) : d / max(1e-5, mx + mn);
  float h = 0.0;
  if (mx == c.r) h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0);
  else if (mx == c.g) h = (c.b - c.r) / d + 2.0;
  else h = (c.r - c.g) / d + 4.0;
  return float3(h / 6.0, s, l);
}

float hue2rgb(float p, float q, float t) {
  if (t < 0.0) t += 1.0;
  if (t > 1.0) t -= 1.0;
  if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
  if (t < 0.5) return q;
  if (t < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
  return p;
}

float3 hslToRgb(float3 hsl) {
  float h = fract(hsl.x);
  float s = clamp(hsl.y, 0.0, 1.0);
  float l = clamp(hsl.z, 0.0, 1.0);
  if (s < 1e-5) return float3(l);
  float q = l < 0.5 ? l * (1.0 + s) : l + s - l * s;
  float p = 2.0 * l - q;
  return float3(hue2rgb(p, q, h + 1.0 / 3.0), hue2rgb(p, q, h), hue2rgb(p, q, h - 1.0 / 3.0));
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
  if (useTone > 0.0) {
    float3 frgb = float3(rgb);
    float lum = dot(frgb, float3(0.2126, 0.7152, 0.0722));
    float wShadow = 1.0 - smoothstep(0.0, 0.65, lum);
    float wHigh = smoothstep(0.35, 1.0, lum);
    float delta = toneParams.y * 0.45 * wShadow * (1.0 - lum)
                + toneParams.x * 0.45 * wHigh * lum;
    float bPoint = clamp(-toneParams.w * 0.18, -0.25, 0.25);
    float wPoint = clamp(1.0 - toneParams.z * 0.18, 0.75, 1.25);
    frgb = clamp((frgb + delta - bPoint) / max(0.05, wPoint - bPoint), 0.0, 1.0);
    rgb = half3(frgb);
  }
  if (useHsl > 0.0) {
    float3 hsl = rgbToHsl(float3(rgb));
    float chromaWeight = smoothstep(0.03, 0.16, hsl.y);
    if (chromaWeight > 0.0) {
      half4 raw = lut.eval(float2(hsl.x * 255.0 + 0.5, 2.5));
      float dh = (float(raw.r) * 255.0 - 128.0) / 127.0;
      float ds = (float(raw.g) * 255.0 - 128.0) / 127.0;
      float dl = (float(raw.b) * 255.0 - 128.0) / 127.0;
      hsl.x = fract(hsl.x + dh * (30.0 / 360.0) * chromaWeight);
      hsl.y = clamp(hsl.y * (1.0 + ds * chromaWeight), 0.0, 1.0);
      hsl.z = clamp(hsl.z + dl * 0.35 * chromaWeight * (1.0 - abs(2.0 * hsl.z - 1.0)), 0.0, 1.0);
      rgb = half3(hslToRgb(hsl));
    }
  }
  if (useCurves > 0.0) rgb = lookup(rgb, 1.5);
  if (vignette != 0.0 && vignetteRect.z > 0.0 && vignetteRect.w > 0.0) {
    float2 uv = (p - vignetteRect.xy) * vignetteRect.zw - 0.5;
    float dist = length(uv) * 1.41421356;
    float v = smoothstep(0.35, 1.15, dist);
    if (vignette < 0.0) rgb = half3(float3(rgb) * (1.0 + vignette * 0.85 * v));
    else rgb = half3(mix(float3(rgb), float3(1.0), vignette * 0.85 * v));
  }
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

/**
 * 256 × 3 的查找表：
 * - 第 0 行：滤镜预设曲线
 * - 第 1 行：用户曲线
 * - 第 2 行：HSL 8 色系平滑分色表（R=色相, G=饱和度, B=明度）
 */
function lookupTable(
  ck: CanvasKit,
  filter: ImageCurves | undefined,
  own: ImageCurves | undefined,
  hsl: ImageHsl | undefined,
): Image | null {
  const pixels = new Uint8Array(256 * 3 * 4);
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
  pixels.set(hslLookupTable(hsl), 2 * 256 * 4);
  return ck.MakeImage(
    {
      width: 256,
      height: 3,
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
 * 锐化（及局部模糊）要的"模糊过的图"：和原图摆放一样的着色器，调用方用完要 delete。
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

/** 图片在着色器坐标里的位置和尺寸：[x, y, width, height]，暗角用它算到图片中心的归一化距离 */
export type VignetteBox = readonly [x: number, y: number, w: number, h: number];

/**
 * 包住图片着色器的着色器，调用方用完要 delete（图片着色器还是调用方的）。
 * @param blurred 锐化时模糊过的原图（sharpenSource），和原图摆放一样；不锐化时不用给，给了也是调用方的
 * @param cube 查找表（ImageCache.lut）；没有或者还没解码好时不做这一步
 * @param vignetteBox 图片在着色器坐标系里的外框 [x, y, w, h]；没有暗角时可省略
 * @returns 着色器编译失败时返回 null，调用方照常画原图
 */
export function makeLookShader(
  ck: CanvasKit,
  image: Shader,
  plan: LookPlan,
  blurred: Shader | null,
  cube: LutTexture | null = null,
  vignetteBox: VignetteBox | null = null,
): Shader | null {
  const effect = effectFor(ck);
  if (!effect) return null;
  const table = lookupTable(ck, plan.filter?.curves, plan.curves, plan.hsl);
  if (!table) return null;
  const lut = table.makeShaderOptions(ck.TileMode.Clamp, ck.TileMode.Clamp, ck.FilterMode.Linear, ck.MipmapMode.None);
  table.delete();
  const filter = splitMatrix(plan.filter?.matrix ?? null);
  const own = splitMatrix(plan.matrix);
  const hasTone = plan.highlights !== 0 || plan.shadows !== 0 || plan.whites !== 0 || plan.blacks !== 0;
  const vRect =
    vignetteBox && vignetteBox[2] > 0 && vignetteBox[3] > 0
      ? [vignetteBox[0], vignetteBox[1], 1 / vignetteBox[2], 1 / vignetteBox[3]]
      : [0, 0, 0, 0];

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
    hasTone ? 1 : 0,
    plan.highlights,
    plan.shadows,
    plan.whites,
    plan.blacks,
    plan.hsl ? 1 : 0,
    plan.vignette,
    ...vRect,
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
 * 把一张图片按填充的调整（不含全局模糊，带可选修补层和局部调整）画成 width × height 的小图，
 * 铺满、居中裁切，返回不预乘的 RGBA 像素。滤镜预设缩略图与直方图用它。画不出来时返回 null
 */
export function renderImagePreview(
  ck: CanvasKit,
  image: Image,
  fill: ImageFill,
  width: number,
  height: number,
  cube: LutTexture | null = null,
  retouch: Image | null = null,
  composeLocals?: (stageImage: Image, stagePixelToDoc: number) => Image | null,
): Uint8ClampedArray<ArrayBuffer> | null {
  const surface = ck.MakeSurface(width, height);
  if (!surface) return null;
  const canvas = surface.getCanvas();
  canvas.clear(ck.TRANSPARENT);
  const box = { x: 0, y: 0, w: width, h: height };
  const placed: ImageFill = { ...fill, fit: 'cover', zoom: undefined, panX: 0, panY: 0 };
  const base = makeImageShader(ck, image, box, placed);
  const { sx, sy, tx, ty } = placeImage(image.width(), image.height(), box, placed);
  const m = [sx, 0, tx, 0, sy, ty];
  const vignetteBox: VignetteBox = [tx, ty, image.width() * sx, image.height() * sy];
  const retouched = retouch ? applyRetouch(ck, base, retouch, image, m, false) : null;
  const content = retouched ?? base;
  const plan = lookPlan(fill);
  // 锐化半径按缩略图的像素算（和以前一样）
  let blurred: Shader | null = null;
  if (plan && plan.sharpen > 0) {
    const composed = retouch ? composeRetouchImage(ck, image, retouch) : null;
    blurred = sharpenSource(ck, composed ?? image, [sx, 0, tx, 0, sy, ty, 0, 0, 1], plan.radius / sx);
    composed?.delete();
  }
  const look = plan ? makeLookShader(ck, content, plan, blurred, cube, vignetteBox) : null;
  blurred?.delete();

  const matrix = look ? null : adjustmentMatrix(fill.adjust);
  const colorFilter = matrix ? ck.ColorFilter.MakeMatrix(matrix) : null;
  const paint = new ck.Paint();
  paint.setShader(look ?? content);
  paint.setColorFilter(colorFilter);
  canvas.drawRect(ck.LTRBRect(0, 0, width, height), paint);
  paint.delete();
  look?.delete();
  retouched?.delete();
  base.delete();
  colorFilter?.delete();
  const globalSnap = surface.makeImageSnapshot();
  surface.delete();
  if (!globalSnap) return null;

  const localSnap = composeLocals ? composeLocals(globalSnap, 1) : null;
  const finalSnap = localSnap ?? globalSnap;
  const pixels = finalSnap.readPixels(0, 0, {
    width,
    height,
    colorType: ck.ColorType.RGBA_8888,
    alphaType: ck.AlphaType.Unpremul,
    colorSpace: ck.ColorSpace.SRGB,
  });
  localSnap?.delete();
  globalSnap.delete();
  return pixels ? Uint8ClampedArray.from(pixels) : null;
}
