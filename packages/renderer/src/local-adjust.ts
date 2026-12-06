import type { CanvasKit, GrDirectContext, Image, RuntimeEffect, Shader, Surface } from 'canvaskit-wasm';
import type { ImageFill, ImageLocalAdjustment } from '@shiba/core';
import { lookPlan, makeLookShader, type VignetteBox } from './image-look';
import type { LutTexture } from './images';

/**
 * 基于羽化选区的无损局部调整渲染管线：
 * 每条未隐藏的 ImageLocalAdjustment 复用同一套 SkSL（调色、高光阴影、HSL、曲线、滤镜、LUT、锐化），
 * 并支持局部模糊（如选出背景做局部虚化），然后按该项的灰度蒙版平滑混合（mix）回主画面。
 *
 * 为什么用"逐层离屏扁平合成"（composeLocalAdjustments）而不是把多层 LOOK_SKSL 树形嵌套？
 * 1. WebGL 后端对单个片元着色器的纹理采样器数量有严格上限（常见 GPU/ANGLE 为 16 个）：
 *    每层 LOOK_SKSL 含 4 个采样器，MASK_MIX_SKSL 同时采样 base 与 adjusted；一旦全局调色与局部调整
 *    树形嵌套，单个着色器就会超过采样器上限导致 WebGL 编译失败、图片渲染成空白；
 * 2. 多条局部调整树形嵌套会产生 2^N 指数级重复求值，逐层离屏合成把复杂度压成 O(N)，
 *    每一遍绘制永远只运行 1 层 LOOK_SKSL + 1 个蒙版（≤ 6 个纹理采样器），稳定支持 16 条局部调整；
 * 3. 画布缓存（ImageEffectCache）、直接渲染（Renderer）、缩略图/直方图与 PDF/SVG/PPTX 导出烘焙
 *    全部调用同一个逐层合成函数，保证所见即所得、逐像素一致。
 */

const MASK_MIX_SKSL = `
uniform shader base;
uniform shader adjusted;
uniform shader mask;
uniform float invert;

half4 main(float2 p) {
  half4 a = base.eval(p);
  half4 b = adjusted.eval(p);
  float m = float(mask.eval(p).a);
  if (invert > 0.5) m = 1.0 - m;
  return mix(a, b, half(clamp(m, 0.0, 1.0)));
}
`;

const BLUR_MAX_SIDE = 2048;

const mixEffects = new WeakMap<CanvasKit, RuntimeEffect | null>();

function mixEffectFor(ck: CanvasKit): RuntimeEffect | null {
  if (!mixEffects.has(ck)) {
    const effect = ck.RuntimeEffect.Make(MASK_MIX_SKSL, (err) =>
      console.error(`[shiba] 局部调整混合着色器编译失败：${err}`),
    );
    mixEffects.set(ck, effect);
  }
  return mixEffects.get(ck) ?? null;
}

/** 构造仅表达单条局部调整参数的虚拟 ImageFill，复用 lookPlan / makeLookShader */
function localAsFill(fill: ImageFill, item: ImageLocalAdjustment): ImageFill {
  return {
    type: 'image',
    assetId: fill.assetId,
    fit: fill.fit,
    ...(item.adjust ? { adjust: item.adjust } : {}),
    ...(item.curves ? { curves: item.curves } : {}),
    ...(item.hsl ? { hsl: item.hsl } : {}),
    ...(item.filter ? { filter: item.filter } : {}),
    ...(item.lut ? { lut: item.lut } : {}),
  };
}

/** 挑出图片填充上正在生效（未隐藏、且至少调了一项参数）的局部调整 */
export function activeLocalAdjustments(fill: ImageFill): ImageLocalAdjustment[] {
  const list = fill.localAdjustments;
  if (!list || list.length === 0) return [];
  const out: ImageLocalAdjustment[] = [];
  for (const item of list) {
    if (item.hidden) continue;
    const plan = lookPlan(localAsFill(fill, item), true);
    const blur = Math.max(0, item.adjust?.blur ?? 0);
    if (plan || blur > 0.01) out.push(item);
  }
  return out;
}

/** 生成用于烘焙去重和效果缓存的局部调整签名；没有生效项时返回空串 */
export function localAdjustmentsKey(fill: ImageFill, scale: number): string {
  const items = activeLocalAdjustments(fill);
  if (items.length === 0) return '';
  return items
    .map((item) => {
      const plan = lookPlan(localAsFill(fill, item), true);
      const blur = Math.max(0, item.adjust?.blur ?? 0);
      const scaleTag = (plan && plan.sharpen > 0) || blur > 0.01 ? `@${scale.toFixed(4)}` : '';
      return `${item.id}:${item.maskAssetId}:${item.invert ? 1 : 0}:${plan?.key ?? ''}:${blur.toFixed(2)}${scaleTag}`;
    })
    .join(';');
}

function makeStageSurface(
  ck: CanvasKit,
  grContext: GrDirectContext | null,
  width: number,
  height: number,
): { surface: Surface; gpuBacked: boolean } | null {
  const gpu = grContext ? ck.MakeRenderTarget(grContext, width, height) : null;
  if (gpu) return { surface: gpu, gpuBacked: true };
  const cpu = ck.MakeSurface(width, height);
  return cpu ? { surface: cpu, gpuBacked: false } : null;
}

/** 在与 stageImage 相同的 GPU/CPU 后端上生成模糊后的着色器（绝不把 GPU 纹理丢进 CPU Surface） */
function blurStage(
  ck: CanvasKit,
  grContext: GrDirectContext | null,
  stage: Image,
  sigma: number,
): { image: Image; shader: Shader } | null {
  const key = Math.max(0.05, sigma);
  const w = stage.width();
  const h = stage.height();
  const factor = Math.min(1, 3 / key, BLUR_MAX_SIDE / Math.max(w, h));
  const bw = Math.max(1, Math.round(w * factor));
  const bh = Math.max(1, Math.round(h * factor));
  const created = makeStageSurface(ck, grContext, bw, bh);
  if (!created) return null;
  const { surface, gpuBacked } = created;
  const canvas = surface.getCanvas();
  canvas.clear(ck.TRANSPARENT);
  const srcShader = stage.makeShaderOptions(
    ck.TileMode.Clamp,
    ck.TileMode.Clamp,
    ck.FilterMode.Linear,
    ck.MipmapMode.None,
    [bw / w, 0, 0, 0, bh / h, 0, 0, 0, 1],
  );
  const blurFilter = ck.ImageFilter.MakeBlur(key * (bw / w), key * (bh / h), ck.TileMode.Clamp, null);
  const paint = new ck.Paint();
  paint.setShader(srcShader);
  paint.setImageFilter(blurFilter);
  canvas.drawRect(ck.LTRBRect(0, 0, bw, bh), paint);
  paint.delete();
  blurFilter.delete();
  srcShader.delete();
  if (gpuBacked) surface.flush();
  const blurredImage = surface.makeImageSnapshot();
  surface.delete();
  if (!blurredImage) return null;
  const shader = blurredImage.makeShaderOptions(
    ck.TileMode.Clamp,
    ck.TileMode.Clamp,
    ck.FilterMode.Linear,
    ck.MipmapMode.None,
    [w / bw, 0, 0, 0, h / bh, 0, 0, 0, 1],
  );
  return { image: blurredImage, shader };
}

export interface ComposeLocalOptions {
  /** WebGL 渲染时传入 GrDirectContext，全程留在 GPU 显存逐层合成；CPU / 导出时省略或传 null */
  grContext?: GrDirectContext | null;
  /** stageImage 上 1 个像素对应的文档坐标长度（用于把局部模糊与局部锐化半径换算成 stage 像素） */
  stagePixelToDoc: number;
  /** 按资产 id 取解码好的蒙版图片 */
  getImage(assetId: string): Image | null;
  /** 按资产 id 取 3D 查找表 */
  getLut(assetId: string): LutTexture | null;
}

/**
 * 以扁平的单张 stageImage（已完成原图 + 修补层 + 全局调色）为起点，
 * 逐条把活跃的局部调整离屏合成为新的扁平 Image。
 *
 * 返回新 Image（调用方用完须 delete；传入的 stageImage 仍归调用方管理）；
 * 没有生效项或所有蒙版都还没解码好时返回 null。
 */
export function composeLocalAdjustments(
  ck: CanvasKit,
  stageImage: Image,
  fill: ImageFill,
  options: ComposeLocalOptions,
): Image | null {
  const items = activeLocalAdjustments(fill);
  if (items.length === 0) return null;
  const mixer = mixEffectFor(ck);
  if (!mixer) return null;

  const grContext = options.grContext ?? null;
  const safeScale = Math.max(options.stagePixelToDoc, 1e-6);
  const width = stageImage.width();
  const height = stageImage.height();
  const vignetteBox: VignetteBox = [0, 0, width, height];

  let current: Image = stageImage;
  let ownedCurrent = false;

  for (const item of items) {
    const maskImage = options.getImage(item.maskAssetId);
    if (!maskImage) continue;

    const virtualFill = localAsFill(fill, item);
    const plan = lookPlan(virtualFill, true);
    const blurSigma = Math.max(0, item.adjust?.blur ?? 0) / 2 / safeScale;

    const currentShader = current.makeShaderOptions(
      ck.TileMode.Clamp,
      ck.TileMode.Clamp,
      ck.FilterMode.Linear,
      ck.MipmapMode.None,
    );

    const blurred = blurSigma > 0.05 ? blurStage(ck, grContext, current, blurSigma) : null;
    const sharpenBlur = plan && plan.sharpen > 0 ? blurStage(ck, grContext, current, plan.radius / safeScale) : null;
    const cube = plan?.lut ? options.getLut(plan.lut.assetId) : null;
    const adjusted = plan
      ? makeLookShader(ck, blurred?.shader ?? currentShader, plan, sharpenBlur?.shader ?? null, cube, vignetteBox)
      : null;

    const targetShader = adjusted ?? blurred?.shader ?? null;
    if (!targetShader) {
      adjusted?.delete();
      sharpenBlur?.shader.delete();
      sharpenBlur?.image.delete();
      blurred?.shader.delete();
      blurred?.image.delete();
      currentShader.delete();
      continue;
    }

    const maskMatrix = [
      width / Math.max(1, maskImage.width()),
      0,
      0,
      0,
      height / Math.max(1, maskImage.height()),
      0,
      0,
      0,
      1,
    ];
    const maskShader = maskImage.makeShaderOptions(
      ck.TileMode.Clamp,
      ck.TileMode.Clamp,
      ck.FilterMode.Linear,
      ck.MipmapMode.None,
      maskMatrix,
    );
    const mixed = mixer.makeShaderWithChildren([item.invert ? 1 : 0], [currentShader, targetShader, maskShader]);
    const outCreated = mixed ? makeStageSurface(ck, grContext, width, height) : null;
    let nextImage: Image | null = null;
    if (mixed && outCreated) {
      const { surface, gpuBacked } = outCreated;
      const canvas = surface.getCanvas();
      canvas.clear(ck.TRANSPARENT);
      const paint = new ck.Paint();
      paint.setShader(mixed);
      canvas.drawRect(ck.LTRBRect(0, 0, width, height), paint);
      paint.delete();
      if (gpuBacked) surface.flush();
      nextImage = surface.makeImageSnapshot();
      surface.delete();
    }

    mixed?.delete();
    maskShader.delete();
    adjusted?.delete();
    sharpenBlur?.shader.delete();
    sharpenBlur?.image.delete();
    blurred?.shader.delete();
    blurred?.image.delete();
    currentShader.delete();

    if (!nextImage) continue;
    if (ownedCurrent) current.delete();
    current = nextImage;
    ownedCurrent = true;
  }

  return ownedCurrent ? current : null;
}
