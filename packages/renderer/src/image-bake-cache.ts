import type { CanvasKit, GrDirectContext, Image, Shader } from 'canvaskit-wasm';
import type { ImageFill } from '@shiba/core';
import { adjustmentMatrix } from './adjust';
import { lookPlan, makeLookShader, sharpenSource, type VignetteBox } from './image-look';
import type { ImageCache, LutTexture } from './images';
import { activeLocalAdjustments, composeLocalAdjustments, localAdjustmentsKey } from './local-adjust';
import { applyMatte } from './matte';
import { applyRetouch, composeRetouchImage } from './retouch';

/** 烘焙后的单张纹理长边上限：交互画布预览足够清晰，同时限制显存占用 */
const BAKE_MAX_SIDE = 2048;
/** 只有像素数超过这个门槛的大图才值得进离屏烘焙缓存 */
const BAKE_MIN_PIXELS = 256 * 256;
/** 最多同时保留几张烘焙好的重效果大图 */
const BAKE_LIMIT = 8;
/** 重效果烘焙缓存总显存/内存预算（64 MB） */
const BAKE_MAX_BYTES = 64 * 1024 * 1024;

interface BakeEntry {
  key: string;
  image: Image;
  /** GPU RenderTarget 纹理不带 Mipmap，绘制时按 Linear + MipmapMode.None 采样 */
  gpuBacked: boolean;
  bytes: number;
  /** 记录源图片引用，源图被释放/更换时方便校验 */
  source: Image;
  matte: Image | null;
  retouch: Image | null;
  cube: Image | null;
}

export interface BakeInput {
  image: Image;
  fill: ImageFill;
  /** 锐化半径换算成当前图片像素后的高斯标准差；不锐化时传 0 */
  sharpenSigma: number;
  /** 图片一个像素对应的文档单位（供局部调整的锐化/模糊换算半径） */
  pixelScale?: number;
  cube: LutTexture | null;
  matte: Image | null;
  retouch: Image | null;
  images?: ImageCache | null;
}

export interface BakedImage {
  image: Image;
  gpuBacked: boolean;
}

/**
 * 大图重效果离屏烘焙缓存（仅用于交互画布渲染，绝不跨后端复用到导出或 CPU 缩略图）。
 *
 * 当大尺寸图片开启了 SkSL 调色/滤镜/曲线/3D LUT/锐化、抠图蒙版或无损修补层时，
 * 直接在图片自身像素空间一次性把这些效果烤成一张纹理缓存下来，之后平移、缩放、
 * 拖动其他图层重绘时都退化为一次普通图片采样，不再逐帧重跑多级着色器。
 */
export class ImageEffectCache {
  private entries: BakeEntry[] = [];
  private totalBytes = 0;
  private objectIds = new WeakMap<object, number>();
  private nextObjectId = 1;

  constructor(private readonly ck: CanvasKit) {}

  /** 当前缓存的条目数（用于测试与观察） */
  get size(): number {
    return this.entries.length;
  }

  /** 当前估算占用的字节数（用于测试与观察） */
  get bytes(): number {
    return this.totalBytes;
  }

  /**
   * 尝试获取或生成一张烘焙好的重效果图片；不符合烘焙条件（小图、没有重效果）或创建离屏表面失败时返回 null。
   * 返回的 Image 由本缓存持有，调用方不要 delete。
   */
  getOrBake(grContext: GrDirectContext | null, input: BakeInput): BakedImage | null {
    const { image, fill, sharpenSigma, cube, matte, retouch, images } = input;
    const iw = image.width();
    const ih = image.height();
    const hasLocal = activeLocalAdjustments(fill).length > 0;
    // 带局部调整的图片无论大小都走逐层离屏烘焙，避免 WebGL 单片元着色器嵌套多层 SkSL 超过采样器上限
    if (!hasLocal && iw * ih < BAKE_MIN_PIXELS) return null;

    const plan = lookPlan(fill, hasLocal);
    // 只有包含 SkSL（锐化/滤镜/曲线/HSL/光影/LUT）、局部调整、抠图蒙版或无损修补层时才需要烘焙；纯颜色矩阵单次采样已足够快
    if (!plan && !matte && !retouch && !hasLocal) return null;

    const sigmaKey = plan && plan.sharpen > 0 ? Math.round(Math.max(0.05, sharpenSigma) * 20) / 20 : 0;
    const adjustKey = plan ? '' : JSON.stringify(adjustmentMatrix(fill.adjust));
    const localKey = hasLocal ? localAdjustmentsKey(fill, input.pixelScale ?? 1) : '';
    const localMaskIds =
      hasLocal && images
        ? activeLocalAdjustments(fill)
            .map((it) => {
              const m = images.get(it.maskAssetId);
              return m ? this.idOf(m) : 0;
            })
            .join(',')
        : '';
    const key = [
      this.idOf(image),
      plan ? plan.key : adjustKey,
      sigmaKey,
      matte ? this.idOf(matte) : 0,
      retouch ? this.idOf(retouch) : 0,
      cube ? this.idOf(cube.image) : 0,
      localKey,
      localMaskIds,
    ].join('|');

    const hitIndex = this.entries.findIndex((e) => e.key === key);
    if (hitIndex >= 0) {
      const hit = this.entries[hitIndex]!;
      if (hitIndex !== this.entries.length - 1) {
        this.entries.splice(hitIndex, 1);
        this.entries.push(hit);
      }
      return { image: hit.image, gpuBacked: hit.gpuBacked };
    }

    const baked = this.bake(grContext, input, plan, sigmaKey);
    if (!baked) return null;

    const bytes = baked.image.width() * baked.image.height() * 4;
    const entry: BakeEntry = {
      key,
      image: baked.image,
      gpuBacked: baked.gpuBacked,
      bytes,
      source: image,
      matte,
      retouch,
      cube: cube?.image ?? null,
    };
    this.entries.push(entry);
    this.totalBytes += bytes;
    this.evict();
    return baked;
  }

  /** 当 ImageCache 发生淘汰/替换或渲染器重设时清空，防止持有过期纹理 */
  clear(): void {
    for (const entry of this.entries) entry.image.delete();
    this.entries = [];
    this.totalBytes = 0;
  }

  dispose(): void {
    this.clear();
  }

  private idOf(obj: object): number {
    let id = this.objectIds.get(obj);
    if (id === undefined) {
      id = this.nextObjectId++;
      this.objectIds.set(obj, id);
    }
    return id;
  }

  private evict(): void {
    while (this.entries.length > 1 && (this.entries.length > BAKE_LIMIT || this.totalBytes > BAKE_MAX_BYTES)) {
      const oldest = this.entries.shift()!;
      this.totalBytes -= oldest.bytes;
      oldest.image.delete();
    }
    if (this.totalBytes < 0) this.totalBytes = 0;
  }

  private bake(
    grContext: GrDirectContext | null,
    input: BakeInput,
    plan: ReturnType<typeof lookPlan>,
    sigmaKey: number,
  ): BakedImage | null {
    const { ck } = this;
    const { image, fill, cube, matte, retouch, images } = input;
    const iw = image.width();
    const ih = image.height();
    const scale = Math.min(1, BAKE_MAX_SIDE / Math.max(iw, ih));
    const width = Math.max(1, Math.round(iw * scale));
    const height = Math.max(1, Math.round(ih * scale));

    const sx = width / iw;
    const sy = height / ih;
    const matrix = [sx, 0, 0, 0, sy, 0, 0, 0, 1];
    const m6 = [sx, 0, 0, 0, sy, 0];
    const vignetteBox: VignetteBox = [0, 0, width, height];

    // WebGL 模式下优先直接在 GPU 离屏纹理上烘焙，避免 CPU/GPU 像素回传
    const gpuSurface = grContext ? ck.MakeRenderTarget(grContext, width, height) : null;
    const surface = gpuSurface ?? ck.MakeSurface(width, height);
    if (!surface) return null;

    const canvas = surface.getCanvas();
    canvas.clear(ck.TRANSPARENT);

    const base = image.makeShaderOptions(
      ck.TileMode.Clamp,
      ck.TileMode.Clamp,
      ck.FilterMode.Linear,
      ck.MipmapMode.Linear,
      matrix,
    );
    const retouched = retouch ? applyRetouch(ck, base, retouch, image, m6, false) : null;
    const content = retouched ?? base;

    const hasLocal = activeLocalAdjustments(fill).length > 0;
    const needComposed = retouch !== null && plan !== null && plan.sharpen > 0 && sigmaKey > 0;
    const composed = needComposed ? composeRetouchImage(ck, image, retouch!) : null;

    let blurred: Shader | null = null;
    if (plan && plan.sharpen > 0 && sigmaKey > 0) {
      blurred = sharpenSource(ck, composed ?? image, matrix, sigmaKey, 'clamp');
    }
    const look = plan ? makeLookShader(ck, content, plan, blurred, cube, vignetteBox) : null;
    blurred?.delete();
    composed?.delete();

    const afterGlobal = look ?? content;

    // 路径 A：没有活跃局部调整，按原样单遍完成（修补 + 全局调色 + 蒙版）
    if (!hasLocal || !images) {
      const masked = matte ? applyMatte(ck, afterGlobal, matte, image, m6, false) : null;
      const colorMatrix = look ? null : adjustmentMatrix(fill.adjust);
      const colorFilter = colorMatrix ? ck.ColorFilter.MakeMatrix(colorMatrix) : null;

      const paint = new ck.Paint();
      paint.setShader(masked ?? afterGlobal);
      paint.setColorFilter(colorFilter);
      canvas.drawRect(ck.LTRBRect(0, 0, width, height), paint);

      paint.delete();
      masked?.delete();
      look?.delete();
      retouched?.delete();
      base.delete();
      colorFilter?.delete();

      if (gpuSurface) surface.flush();
      const snapshot = surface.makeImageSnapshot();
      surface.delete();
      if (!snapshot) return null;

      if (gpuSurface) return { image: snapshot, gpuBacked: true };
      const withMipmaps = snapshot.makeCopyWithDefaultMipmaps();
      snapshot.delete();
      return { image: withMipmaps, gpuBacked: false };
    }

    // 路径 B：带局部调整 → 先把全局层扁平化为一张纹理，再逐条叠加局部调整（每遍 ≤ 6 个采样器），最后叠去背景蒙版
    const colorMatrix = look ? null : adjustmentMatrix(fill.adjust);
    const colorFilter = colorMatrix ? ck.ColorFilter.MakeMatrix(colorMatrix) : null;
    const globalPaint = new ck.Paint();
    globalPaint.setShader(afterGlobal);
    globalPaint.setColorFilter(colorFilter);
    canvas.drawRect(ck.LTRBRect(0, 0, width, height), globalPaint);
    globalPaint.delete();
    look?.delete();
    retouched?.delete();
    base.delete();
    colorFilter?.delete();

    if (gpuSurface) surface.flush();
    const globalSnap = surface.makeImageSnapshot();
    surface.delete();
    if (!globalSnap) return null;

    const localSnap = composeLocalAdjustments(ck, globalSnap, fill, {
      grContext,
      stagePixelToDoc: (input.pixelScale ?? 1) / Math.max(scale, 1e-6),
      getImage: (id) => images.get(id),
      getLut: (id) => images.lut(id),
    });
    const combined = localSnap ?? globalSnap;

    let finalSnap: Image;
    if (matte) {
      const mGpu = grContext ? ck.MakeRenderTarget(grContext, width, height) : null;
      const mSurface = mGpu ?? ck.MakeSurface(width, height);
      if (!mSurface) {
        localSnap?.delete();
        globalSnap.delete();
        return null;
      }
      const mCanvas = mSurface.getCanvas();
      mCanvas.clear(ck.TRANSPARENT);
      const cShader = combined.makeShaderOptions(
        ck.TileMode.Clamp,
        ck.TileMode.Clamp,
        ck.FilterMode.Linear,
        ck.MipmapMode.None,
      );
      const masked = applyMatte(ck, cShader, matte, image, m6, false);
      const mPaint = new ck.Paint();
      mPaint.setShader(masked ?? cShader);
      mCanvas.drawRect(ck.LTRBRect(0, 0, width, height), mPaint);
      mPaint.delete();
      masked?.delete();
      cShader.delete();
      if (mGpu) mSurface.flush();
      const snapped = mSurface.makeImageSnapshot();
      mSurface.delete();
      localSnap?.delete();
      globalSnap.delete();
      if (!snapped) return null;
      finalSnap = snapped;
    } else {
      if (localSnap) globalSnap.delete();
      finalSnap = combined;
    }

    if (gpuSurface) return { image: finalSnap, gpuBacked: true };
    const withMipmaps = finalSnap.makeCopyWithDefaultMipmaps();
    finalSnap.delete();
    return { image: withMipmaps, gpuBacked: false };
  }
}
