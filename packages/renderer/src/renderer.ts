import type {
  Canvas,
  CanvasKit,
  GrDirectContext,
  Image,
  Paint,
  PathEffect,
  Shader,
  SkPicture,
  Surface,
} from 'canvaskit-wasm';
import {
  isExtraBlendMode,
  miterLimitOf,
  DEFAULT_MITER_LIMIT,
  IDENTITY,
  activeEffects,
  blurSigma,
  dashPattern,
  effectOutset,
  hasShapeStyle,
  knockoutBoost,
  strokeAlignOf,
  invert,
  maskParts,
  multiply,
  rectsIntersect,
  transformRect,
  unionRects,
  worldTransform,
  type Color,
  type Stroke,
  type DocStore,
  type ImageFill,
  type Matrix,
  type NodeId,
  type Rect,
  type SceneNode,
} from '@shiba/core';
import { adjustmentMatrix } from './adjust';
import { lookPlan, makeLookShader, sharpenSource } from './image-look';
import type { GeometryCache } from './geometry';
import { drawGradient, makeGradientShader } from './gradient';
import { makeImageShader, placeImage, type ImageCache } from './images';
import { arrowPaths } from './arrows';
import { buildEffectFilter, type EffectPart } from './effects';
import {
  clipsChildren,
  isPlainShape,
  type DrawContext,
  type NodeTypeDef,
  type NodeTypeRegistry,
  type ShapeParts,
} from './node-types';
import { toSkBlendMode, toSkColor, toSkMatrix } from './skia';
import { applyDissolve, extraBlender } from './blend';
import { activeMatteId, applyMatte } from './matte';

export interface ThumbnailOptions {
  /** 即使节点自身隐藏（visible === false）也照常渲染内容（图层面板缩略图用） */
  forceVisible?: boolean;
  /** 按画出来的范围（含描边与效果）计算外框，避免直线（localBounds 高或宽为 0）和粗描边被切掉 */
  useDrawnBounds?: boolean;
}

/** 屏幕坐标 = 世界坐标 × zoom + (x, y)，单位是 CSS 像素 */
export interface Camera {
  x: number;
  y: number;
  zoom: number;
}

export interface FrameOptions {
  background: Color;
  /** 只绘制这些节点及其后代。幻灯片视图里就是当前画板 */
  roots: readonly NodeId[];
  /** 半透明地画出被裁掉的部分，见 Ghost */
  ghost?: Ghost | null;
  /**
   * 相机正在连续缩放（触控板捏合、滚轮的平滑缩放）。上一次完整地画一帧花的时间太长（内容很多）时，
   * 这一帧不再重画场景，而是把上一帧的画面按新的相机缩放着贴上去（Figma 的做法），停下以后编辑器再请求一帧画清楚
   */
  quick?: boolean;
  /**
   * 换掉某些节点画出来的样子（不改文档）：在时间轴上看动画的某个时刻时，动画碰到的对象按那个时刻的位置、
   * 旋转、缩放、不透明度画，藏起来的不画。posesKey 标识这一组（同一组不用重画，场景缓存按它分）
   */
  poses?: ReadonlyMap<NodeId, NodePose>;
  posesKey?: string;
}

/**
 * 一个节点换上的样子：本地坐标 → 父节点坐标的变换（代替节点自己的）、乘在不透明度上的值、藏不藏，
 * 以及换上画的节点（关键帧改了宽高、圆角、颜色时，见 core 的 paintNode；它的变换不用，用 transform）
 */
export interface NodePose {
  transform: Matrix;
  opacity: number;
  hidden: boolean;
  node?: SceneNode;
}

/** 场景缓存、上一帧画面按什么区分：画哪些节点，加上换了样子的那一组 */
function sceneKey(options: FrameOptions): string {
  const roots = options.roots.join(',');
  return options.poses && options.poses.size > 0 ? `${roots}|${options.posesKey ?? ''}` : roots;
}

/** 完整地画一帧超过这么多毫秒就算慢：连续缩放时改用上一帧的画面凑合（60 帧每秒一帧 16 毫秒，留出叠加层和浏览器的时间） */
export const QUICK_FRAME_MS = 12;
/** 上一帧的画面最多放大、缩小这么多倍还拿来凑合；再多就太糊（或者四周空出太多），老老实实重画一帧 */
const QUICK_MAX_RATIO = 4;

/**
 * 上一帧（相机 from）画出来的像素换到这一帧（相机 to）的位置：屏幕坐标 = 相机平移 + 世界坐标 × 缩放，
 * 两帧之间是一个缩放加平移。单位是设备像素（画面的像素），返回 3 × 3 矩阵（按行）
 */
export function reprojectMatrix(from: Camera, to: Camera, dpr: number): number[] {
  const s = to.zoom / from.zoom;
  return [s, 0, dpr * (to.x - from.x * s), 0, s, dpr * (to.y - from.y * s), 0, 0, 1];
}

/**
 * 正在调整的东西被裁掉的部分，半透明地叠在画面上面，看得出整张图片、整个内容有多大（Figma 的做法）：
 * - image：在画布上调整图片填充时，整张图片在形状外面的部分
 * - masked：选中蒙版组里的内容时，它在蒙版外面的部分（按蒙版的轮廓算，透明度、亮度蒙版也一样）
 */
export type Ghost = { kind: 'image'; id: NodeId } | { kind: 'masked'; id: NodeId };

/** 被裁掉的部分画多深 */
const GHOST_ALPHA = 0.3;

export interface FrameStats {
  /** 实际绘制的节点数（被视口裁掉的不算） */
  drawn: number;
  /** 这一帧在 JS 侧花的时间，毫秒 */
  ms: number;
  /** 这一帧是否直接回放了场景缓存 */
  cached: boolean;
  /** 这一帧是不是把上一帧的画面缩放着贴上去的（见 FrameOptions.quick） */
  quick?: boolean;
}

export interface Bitmap {
  width: number;
  height: number;
  /** RGBA，未预乘 */
  data: Uint8ClampedArray<ArrayBuffer>;
}

/**
 * 场景渲染器。只负责把文档画到画布上，不知道选区、工具这些编辑概念。
 * 节点怎么画由 NodeTypeRegistry 决定。
 */
export class Renderer {
  private surface: Surface | null = null;
  private grContext: GrDirectContext | null = null;
  private triedGL = false;
  private dpr = 1;
  private readonly paint: Paint;
  private readonly layerPaint: Paint;
  /** 烤"连同下面的东西"的图时画到哪个节点为止（renderComposite），画完它以后 stopped 变成 true，后面的都不画 */
  private stopAfter: NodeId | null = null;
  private stopped = false;
  private drawn = 0;
  private cache: { version: number; roots: string; picture: SkPicture; count: number } | null = null;
  /** 只画某个节点的一部分效果（导出 PDF 时把投影、内阴影烤成图片用）；这个节点自己的不透明度和混合模式也不算 */
  private isolated: { id: NodeId; part: EffectPart } | null = null;
  /** 只画这个容器自己（填充、描边、效果），不画里面的东西：原型里会滚动的画框，外壳和内容分开放（renderShellToPng） */
  private shellOnly: NodeId | null = null;
  /** 导出 PSD 时强制绘制隐藏的图层、忽略图层自身透明度与混合模式、或剥离已写入 lfx2 的投影/内阴影 */
  private forceVisibleNode: NodeId | null = null;
  private stripOwnStyleNode: NodeId | null = null;
  private skipShadowEffectsNode: NodeId | null = null;
  /**
   * 只画一部分节点（renderFilteredToPng）：all 画自己和里面的东西，children 不画自己、只往里面找，
   * open 同 children 但不按自己的轮廓裁里面的东西，skip 整个跳过。
   * 编组、画框里的对象单独加了动画时，编译演示稿把外面那一层拆成几块分别画（见 compile.ts）
   */
  private paintFilter: ((node: SceneNode) => PaintPart) | null = null;
  private lastVersion = -1;
  private lastRoots = '';
  /** 这一帧换掉样子的节点（见 FrameOptions.poses），只在画的时候有 */
  private poses: ReadonlyMap<NodeId, NodePose> | null = null;
  /** 最后一次完整地画出来的画面（只在画得慢时留，见 FrameOptions.quick）和当时的相机 */
  private snapshot: { image: Image; camera: Camera; version: number; roots: string; dpr: number } | null = null;
  /** WebGL 后端生成快速缩放快照用的离屏纹理表面（绝不对主屏幕 FBO 0 调用 makeImageSnapshot） */
  private snapshotTarget: Surface | null = null;
  /** 最近一次完整重绘场景的耗时，毫秒 */
  private lastFullMs = 0;
  stats: FrameStats = { drawn: 0, ms: 0, cached: false };
  /** 'webgl' 或 'software'，在第一次 resize 之后才有值 */
  backend: 'webgl' | 'software' | null = null;

  constructor(
    private readonly ck: CanvasKit,
    private readonly element: HTMLCanvasElement,
    private readonly store: DocStore,
    private readonly registry: NodeTypeRegistry,
    private readonly geometry: GeometryCache,
    private readonly images: ImageCache | null = null,
  ) {
    this.paint = new ck.Paint();
    this.paint.setAntiAlias(true);
    this.layerPaint = new ck.Paint();
  }

  /** 画布尺寸变化时调用；宽高是 CSS 像素 */
  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    const width = Math.max(1, Math.round(cssWidth * dpr));
    const height = Math.max(1, Math.round(cssHeight * dpr));
    this.dpr = dpr;
    if (this.surface && this.element.width === width && this.element.height === height) return;
    this.element.width = width;
    this.element.height = height;
    this.snapshot?.image.delete();
    this.snapshot = null;
    this.snapshotTarget?.delete();
    this.snapshotTarget = null;
    this.surface?.delete();
    this.surface = this.createSurface(width, height);
  }

  render(camera: Camera, options: FrameOptions): void {
    const surface = this.surface;
    if (!surface) return;
    const start = performance.now();
    this.drawn = 0;
    const canvas = surface.getCanvas();
    if (options.quick && this.drawQuick(canvas, camera, options)) {
      surface.flush();
      this.stats = { drawn: 0, ms: performance.now() - start, cached: true, quick: true };
      return;
    }

    // 释放旧快照放在新帧绘制之前，保证 surface.flush() 始终是每帧最后的 GL 操作
    this.snapshot?.image.delete();
    this.snapshot = null;

    if (options.quick && this.backend === 'webgl' && this.lastFullMs > QUICK_FRAME_MS && this.grContext) {
      const target = (this.snapshotTarget ??= this.ck.MakeRenderTarget(
        this.grContext,
        this.element.width,
        this.element.height,
      ));
      if (target) {
        const { cached, version, rootsKey } = this.drawScene(target.getCanvas(), camera, options);
        target.flush();
        const image = target.makeImageSnapshot();
        this.snapshot = { image, camera: { ...camera }, version, roots: rootsKey, dpr: this.dpr };
        canvas.clear(toSkColor(this.ck, options.background));
        canvas.drawImage(image, 0, 0, null);
        surface.flush();
        const ms = performance.now() - start;
        this.lastFullMs = ms;
        this.stats = { drawn: this.drawn, ms, cached };
        return;
      }
    }

    const { cached, version, rootsKey } = this.drawScene(canvas, camera, options);
    const ms = performance.now() - start;
    this.lastFullMs = ms;
    this.stats = { drawn: this.drawn, ms, cached };
    // 仅在软件表面保留快照（且在 flush 前取走 CPU 像素）；WebGL 走上面的离屏 RenderTarget
    if (this.backend === 'software' && ms > QUICK_FRAME_MS) {
      this.snapshot = {
        image: surface.makeImageSnapshot(),
        camera: { ...camera },
        version,
        roots: rootsKey,
        dpr: this.dpr,
      };
    }
    surface.flush();
  }

  /** 把当前场景绘制到指定的 Canvas 上（不调用 flush） */
  private drawScene(
    canvas: Canvas,
    camera: Camera,
    options: FrameOptions,
  ): { cached: boolean; version: number; rootsKey: string } {
    canvas.clear(toSkColor(this.ck, options.background));
    canvas.save();
    canvas.scale(this.dpr, this.dpr);
    canvas.translate(camera.x, camera.y);
    canvas.scale(camera.zoom, camera.zoom);
    // 只在这一帧里换样子，画完马上清掉（导出、缩略图用同一个渲染器时不带）
    this.poses = options.poses && options.poses.size > 0 ? options.poses : null;

    const rootsKey = sceneKey(options);
    const version = this.store.version;
    const cached = this.cache?.version === version && this.cache.roots === rootsKey ? this.cache : null;
    const stable = this.lastVersion === version && this.lastRoots === rootsKey;
    this.lastVersion = version;
    this.lastRoots = rootsKey;

    try {
      // 场景缓存。只动相机（平移、缩放）时文档没变，直接回放上次录好的图片，
      // 省掉逐节点遍历的全部 JS 开销；录制时让 Skia 建好空间索引，回放时自动跳过视口外的内容。
      // 文档正在连续变化（比如拖动对象）时不录制，否则每帧都要白录一次。
      if (cached) {
        canvas.drawPicture(cached.picture);
        this.drawn = cached.count;
      } else if (stable) {
        const recorder = new this.ck.PictureRecorder();
        this.drawRoots(recorder.beginRecording(this.ck.LTRBRect(-1e7, -1e7, 1e7, 1e7), true), options.roots, null);
        const picture = recorder.finishRecordingAsPicture();
        recorder.delete();
        this.cache?.picture.delete();
        this.cache = { version, roots: rootsKey, picture, count: this.drawn };
        canvas.drawPicture(picture);
      } else {
        this.drawRoots(canvas, options.roots, {
          x: -camera.x / camera.zoom,
          y: -camera.y / camera.zoom,
          w: this.element.width / this.dpr / camera.zoom,
          h: this.element.height / this.dpr / camera.zoom,
        });
      }

      if (options.ghost) this.drawGhost(canvas, options.ghost);
    } finally {
      this.poses = null;
      canvas.restore();
    }
    return { cached: cached !== null, version, rootsKey };
  }

  /** 把上一帧的画面按新的相机贴上去（见 FrameOptions.quick）。没有能用的画面时返回 false，照常画 */
  private drawQuick(canvas: Canvas, camera: Camera, options: FrameOptions): boolean {
    const shot = this.snapshot;
    if (!shot || shot.version !== this.store.version || shot.roots !== sceneKey(options) || shot.dpr !== this.dpr) {
      return false;
    }
    const ratio = camera.zoom / shot.camera.zoom;
    if (ratio > QUICK_MAX_RATIO || ratio < 1 / QUICK_MAX_RATIO) return false;
    const { ck } = this;
    canvas.clear(toSkColor(ck, options.background));
    canvas.save();
    canvas.concat(reprojectMatrix(shot.camera, camera, this.dpr));
    // 线性插值：放大时糊一点但不出锯齿，停下后马上画清楚
    canvas.drawImageOptions(shot.image, 0, 0, ck.FilterMode.Linear, ck.MipmapMode.None, null);
    canvas.restore();
    return true;
  }

  /**
   * 画被裁掉的部分（叠在场景上面，只画在裁剪范围外面，半透明），见 Ghost。
   * canvas 已经换到世界坐标（render 里相机变换之后）；公开出来是为了测试能画在一张位图上看结果
   */
  drawGhost(canvas: Canvas, ghost: Ghost): void {
    const { ck } = this;
    const node = this.store.get(ghost.id);
    if (!node?.visible) return;
    const layer = new ck.Paint();
    layer.setAlphaf(GHOST_ALPHA);
    if (ghost.kind === 'image') {
      const fill = 'fill' in node ? node.fill : null;
      const image = fill?.type === 'image' ? this.images?.get(fill.assetId) : null;
      if (fill?.type === 'image' && image) {
        const bounds = this.geometry.localBounds(node);
        const place = placeImage(image.width(), image.height(), bounds, fill);
        const builder = new ck.PathBuilder();
        builder.addRect(ck.XYWHRect(place.tx, place.ty, image.width() * place.sx, image.height() * place.sy));
        const whole = builder.detach();
        builder.delete();
        canvas.save();
        canvas.concat(toSkMatrix(worldTransform(this.store, node.id)));
        canvas.clipPath(this.geometry.outlineOf(node), ck.ClipOp.Difference, true);
        canvas.saveLayer(layer);
        // 整张图片：用画填充的同一个函数（调色、滤镜都一样），只是画的范围换成整张图片
        drawImageFill(fill, image, {
          ck,
          canvas,
          outline: whole,
          paint: this.paint,
          opacity: 1,
          blendMode: ck.BlendMode.SrcOver,
          images: this.images,
          bounds: () => bounds,
        });
        canvas.restore();
        canvas.restore();
        whole.delete();
      }
    } else {
      const group = node.parent ? this.store.get(node.parent) : undefined;
      const mask = group ? maskParts(this.store, group).mask : null;
      if (group && mask?.visible && mask.id !== node.id) {
        const groupWorld = worldTransform(this.store, group.id);
        const builder = new ck.PathBuilder(this.geometry.outlineOf(mask));
        builder.transform(toSkMatrix(mask.transform));
        const maskOutline = builder.detach();
        builder.delete();
        canvas.save();
        canvas.concat(toSkMatrix(groupWorld));
        canvas.clipPath(maskOutline, ck.ClipOp.Difference, true);
        canvas.saveLayer(layer);
        this.drawNode(canvas, node, groupWorld, null);
        canvas.restore();
        canvas.restore();
        maskOutline.delete();
      }
    }
    layer.delete();
  }

  private drawRoots(canvas: Canvas, roots: readonly NodeId[], viewport: Rect | null): void {
    for (const id of roots) {
      const node = this.store.get(id);
      if (!node) continue;
      const parentWorld = node.parent ? worldTransform(this.store, node.parent) : IDENTITY;
      canvas.save();
      canvas.concat(toSkMatrix(parentWorld));
      this.drawNode(canvas, node, parentWorld, viewport);
      canvas.restore();
    }
  }

  /**
   * 屏幕上某一点画出来是什么颜色（取色器在画布上取色用，没有浏览器吸管的 Safari、Firefox 靠它）。
   * 不读屏幕上的画布：WebGL 的画面交给浏览器合成以后可能已经清掉了，而且读 GPU 要等它画完。
   * 这里在一个 1 × 1 的离屏位图上把那一点重新画一遍，背景、相机、设备像素比都和画布一样，
   * 所以取到的就是画布上那个物理像素的颜色（叠加层的选区框、参考线不算）。
   * @param x 屏幕坐标，CSS 像素
   */
  sampleColor(camera: Camera, options: FrameOptions, x: number, y: number, dpr = this.dpr): Color | null {
    const { ck } = this;
    const surface = ck.MakeSurface(1, 1);
    if (!surface) return null;
    const canvas = surface.getCanvas();
    canvas.clear(toSkColor(ck, options.background));
    // 物理像素 (⌊x·dpr⌋, ⌊y·dpr⌋) 挪到位图的 (0, 0)，其余和 render 一样
    canvas.translate(-Math.floor(x * dpr), -Math.floor(y * dpr));
    canvas.scale(dpr, dpr);
    canvas.translate(camera.x, camera.y);
    canvas.scale(camera.zoom, camera.zoom);
    const pad = 2 / camera.zoom;
    const world = { x: (x - camera.x) / camera.zoom, y: (y - camera.y) / camera.zoom };
    this.poses = options.poses && options.poses.size > 0 ? options.poses : null;
    this.drawRoots(canvas, options.roots, { x: world.x - pad, y: world.y - pad, w: pad * 2, h: pad * 2 });
    this.poses = null;
    const pixels = canvas.readPixels(0, 0, {
      width: 1,
      height: 1,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    });
    surface.delete();
    if (!pixels || pixels.length < 4) return null;
    const [r, g, b, a] = [...pixels.slice(0, 4)].map((v) => v / 255) as [number, number, number, number];
    return { r, g, b, a };
  }

  /**
   * 把一个节点单独画成位图（缩略图用）。
   * 节点被放在原点，等比缩放到不超过给定尺寸。
   */
  renderToBitmap(id: NodeId, maxWidth: number, maxHeight: number, options: ThumbnailOptions = {}): Bitmap | null {
    const node = this.store.get(id);
    if (!node) return null;
    const local = this.geometry.localBounds(node);
    const drawn = options.useDrawnBounds && node.type !== 'artboard' ? this.geometry.drawnBounds(node) : null;
    const bounds = drawn && drawn.w > 0 && drawn.h > 0 ? drawn : local;
    if (bounds.w <= 0 || bounds.h <= 0) return null;
    const prevForceVisible = this.forceVisibleNode;
    if (options.forceVisible) this.forceVisibleNode = id;
    let raster: { surface: Surface; width: number; height: number } | null;
    try {
      raster = this.rasterize(node, bounds, Math.min(maxWidth / bounds.w, maxHeight / bounds.h));
    } finally {
      this.forceVisibleNode = prevForceVisible;
    }
    if (!raster) return null;
    const { ck } = this;
    const image = raster.surface.makeImageSnapshot();
    const pixels = image.readPixels(0, 0, {
      width: raster.width,
      height: raster.height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    });
    image.delete();
    raster.surface.delete();
    if (!pixels) return null;
    return { width: raster.width, height: raster.height, data: new Uint8ClampedArray(pixels) };
  }

  /**
   * 把一个画板完整渲染成非预乘 RGBA 字节数组（导出 PSD 的合并图像用）。
   */
  renderArtboardToRgba(artboardId: NodeId, scale = 1): { width: number; height: number; rgba: Uint8Array } | null {
    const board = this.store.get(artboardId);
    if (!board || board.type !== 'artboard') return null;
    const width = Math.max(1, Math.round(board.size[0] * scale));
    const height = Math.max(1, Math.round(board.size[1] * scale));
    if (width > MAX_EXPORT_SIZE || height > MAX_EXPORT_SIZE) return null;
    const { ck } = this;
    const surface = ck.MakeSurface(width, height);
    if (!surface) return null;
    const canvas = surface.getCanvas();
    canvas.clear(ck.TRANSPARENT);
    canvas.scale(scale, scale);
    const inv = invert(board.transform);
    if (inv) canvas.concat(toSkMatrix(inv));
    this.drawNode(canvas, board, IDENTITY, null);
    const image = surface.makeImageSnapshot();
    const pixels = image.readPixels(0, 0, {
      width,
      height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    });
    image.delete();
    surface.delete();
    if (!pixels) return null;
    return { width, height, rgba: new Uint8Array(pixels) };
  }

  /**
   * 在画板坐标系下单独渲染一个节点（或仅外壳）成非预乘 RGBA，用于导出 PSD 图层通道。
   * 支持忽略自身透明度/混合模式（由 PSD 图层记录保存）、跳过阴影效果（由 lfx2 保存）、强制渲染隐藏图层。
   */
  renderLayerToRgba(
    nodeId: NodeId,
    artboardId: NodeId,
    scale = 1,
    options: {
      skipShadowEffects?: boolean;
      ignoreOwnStyle?: boolean;
      forceVisible?: boolean;
      shellOnly?: boolean;
    } = {},
  ): { left: number; top: number; width: number; height: number; rgba: Uint8Array } | null {
    const node = this.store.get(nodeId);
    const board = this.store.get(artboardId);
    if (!node || !board) return null;
    const invBoard = invert(worldTransform(this.store, artboardId)) ?? IDENTITY;
    const parentWorld = node.parent ? worldTransform(this.store, node.parent) : IDENTITY;
    const parentToBoard = multiply(invBoard, parentWorld);
    const nodeToBoard = multiply(parentToBoard, node.transform);

    const effects = activeEffects(node).filter(
      (e) => !(options.skipShadowEffects && (e.type === 'dropShadow' || e.type === 'innerShadow')),
    );
    const baseBox = options.shellOnly
      ? this.geometry.localBounds(node)
      : options.skipShadowEffects
        ? this.geometry.localBounds(node)
        : this.geometry.drawnBounds(node);
    const pad =
      options.skipShadowEffects || options.shellOnly
        ? (hasShapeStyle(node) && node.stroke ? node.stroke.width * (strokeAlignOf(node) === 'outside' ? 2 : 1) : 0) +
          Math.max(
            effectOutset(effects).left,
            effectOutset(effects).top,
            effectOutset(effects).right,
            effectOutset(effects).bottom,
          )
        : 0;
    const localArea: Rect = {
      x: baseBox.x - pad - 1,
      y: baseBox.y - pad - 1,
      w: baseBox.w + pad * 2 + 2,
      h: baseBox.h + pad * 2 + 2,
    };
    const boardBox = transformRect(nodeToBoard, localArea);
    if (!(boardBox.w > 0 && boardBox.h > 0)) return null;
    const left = Math.floor(boardBox.x * scale);
    const top = Math.floor(boardBox.y * scale);
    const right = Math.ceil((boardBox.x + boardBox.w) * scale);
    const bottom = Math.ceil((boardBox.y + boardBox.h) * scale);
    const width = right - left;
    const height = bottom - top;
    if (width <= 0 || height <= 0 || width > MAX_EXPORT_SIZE || height > MAX_EXPORT_SIZE) return null;

    const { ck } = this;
    const surface = ck.MakeSurface(width, height);
    if (!surface) return null;
    const canvas = surface.getCanvas();
    canvas.clear(ck.TRANSPARENT);
    canvas.translate(-left, -top);
    canvas.scale(scale, scale);
    canvas.concat(toSkMatrix(parentToBoard));

    this.forceVisibleNode = options.forceVisible ? nodeId : null;
    this.stripOwnStyleNode = options.ignoreOwnStyle ? nodeId : null;
    this.skipShadowEffectsNode = options.skipShadowEffects ? nodeId : null;
    this.shellOnly = options.shellOnly ? nodeId : null;
    try {
      this.drawNode(canvas, node, IDENTITY, null);
    } finally {
      this.forceVisibleNode = null;
      this.stripOwnStyleNode = null;
      this.skipShadowEffectsNode = null;
      this.shellOnly = null;
    }

    const image = surface.makeImageSnapshot();
    const pixels = image.readPixels(0, 0, {
      width,
      height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    });
    image.delete();
    surface.delete();
    if (!pixels) return null;
    return { left, top, width, height, rgba: new Uint8Array(pixels) };
  }

  /**
   * 把一个节点导出成 PNG 文件的字节。
   * @param scale 导出倍率，1 表示一个文档单位对应一个像素
   * @param area 导出哪一块（本地坐标）。给数字时是在几何边界外多留出的一圈，文档单位：描边会画到边界外面，需要靠它容纳；
   *   也可以直接给一个范围，比如 GeometryCache.drawnBounds 算出来的
   * @returns 节点为空、或导出尺寸超过上限时返回 null
   */
  renderToPng(id: NodeId, scale: number, area: number | Rect = 0): Uint8Array | null {
    const node = this.store.get(id);
    if (!node) return null;
    let bounds: Rect;
    if (typeof area === 'number') {
      const tight = this.geometry.localBounds(node);
      bounds = { x: tight.x - area, y: tight.y - area, w: tight.w + area * 2, h: tight.h + area * 2 };
    } else {
      bounds = area;
    }
    if (bounds.w <= 0 || bounds.h <= 0) return null;
    if (bounds.w * scale > MAX_EXPORT_SIZE || bounds.h * scale > MAX_EXPORT_SIZE) return null;
    const raster = this.rasterize(node, bounds, scale);
    if (!raster) return null;
    const image = raster.surface.makeImageSnapshot();
    const bytes = image.encodeToBytes();
    image.delete();
    raster.surface.delete();
    // 编码结果在 WASM 内存里，拷出来再返回，免得之后被覆盖
    return bytes ? bytes.slice() : null;
  }

  /**
   * 同 renderToPng，画的是给的这个节点（不从文档里取）：编译演示稿时按关键帧改了宽高、圆角、颜色的样子（core 的 paintNode）
   * 一格格画成胶片。里面的东西照常从文档里取。area 是这个节点本地坐标里的范围
   */
  renderNodeToPng(node: SceneNode, scale: number, area: Rect): Uint8Array | null {
    if (area.w <= 0 || area.h <= 0) return null;
    if (area.w * scale > MAX_EXPORT_SIZE || area.h * scale > MAX_EXPORT_SIZE) return null;
    const raster = this.rasterize(node, area, scale);
    if (!raster) return null;
    const image = raster.surface.makeImageSnapshot();
    const bytes = image.encodeToBytes();
    image.delete();
    raster.surface.delete();
    return bytes ? bytes.slice() : null;
  }

  /**
   * 把几个对象合成一张 PNG（导出、复制选中的几个对象时用），画面正好框住它们画出来的范围（世界坐标）。
   * 每个对象按自己在世界里的位置画，不画它们下面和上面的别的东西。ids 按从下到上的顺序给。
   * @returns 没有能画的对象、或尺寸超过上限时返回 null
   */
  renderNodesToPng(ids: readonly NodeId[], scale: number): { png: Uint8Array; box: Rect } | null {
    const nodes = ids.map((id) => this.store.get(id)).filter((node): node is SceneNode => !!node?.visible);
    const box = unionRects(
      nodes.map((node) => transformRect(worldTransform(this.store, node.id), this.geometry.drawnBounds(node))),
    );
    if (!box || box.w <= 0 || box.h <= 0) return null;
    const width = Math.max(1, Math.round(box.w * scale));
    const height = Math.max(1, Math.round(box.h * scale));
    if (width > MAX_EXPORT_SIZE || height > MAX_EXPORT_SIZE) return null;
    const { ck } = this;
    const surface = ck.MakeSurface(width, height);
    if (!surface) return null;
    const canvas = surface.getCanvas();
    canvas.clear(ck.TRANSPARENT);
    canvas.scale(scale, scale);
    canvas.translate(-box.x, -box.y);
    this.drawRoots(
      canvas,
      nodes.map((node) => node.id),
      null,
    );
    const image = surface.makeImageSnapshot();
    const bytes = image.encodeToBytes();
    image.delete();
    surface.delete();
    return bytes ? { png: bytes.slice(), box } : null;
  }

  /**
   * 把一个节点的效果画成 PNG（导出 PDF 时用）：below 只有投影，above 只有内阴影，all 是带着全部效果的整个节点
   * （背景模糊除外，它要模糊下面的东西）。都不算这个节点自己的不透明度和混合模式，由调用方另外处理
   */
  renderEffectsToPng(id: NodeId, part: EffectPart, scale: number, area: Rect): Uint8Array | null {
    this.isolated = { id, part };
    try {
      return this.renderToPng(id, scale, area);
    } finally {
      this.isolated = null;
    }
  }

  /** 同 renderToPng，只画 filter 选中的那些节点（见 paintFilter） */
  renderFilteredToPng(
    id: NodeId,
    scale: number,
    area: Rect,
    filter: (node: SceneNode) => PaintPart,
    overrides?: ReadonlyMap<NodeId, SceneNode>,
  ): Uint8Array | null {
    this.paintFilter = filter;
    // 换成给的样子画的节点（编组里的对象按关键帧改了宽高、颜色，#205）：借画布上"某个时刻的样子"那一套
    if (overrides && overrides.size > 0) {
      this.poses = new Map(
        [...overrides].map(([key, node]) => [key, { transform: node.transform, opacity: 1, hidden: false, node }]),
      );
    }
    try {
      return this.renderToPng(id, scale, area);
    } finally {
      this.paintFilter = null;
      this.poses = null;
    }
  }

  /** 同 renderToPng，只是不画容器里面的东西（原型里会滚动的画框的外壳） */
  renderShellToPng(id: NodeId, scale: number, area: number | Rect = 0): Uint8Array | null {
    this.shellOnly = id;
    try {
      return this.renderToPng(id, scale, area);
    } finally {
      this.shellOnly = null;
    }
  }

  private rasterize(
    node: SceneNode,
    bounds: Rect,
    scale: number,
  ): { surface: Surface; width: number; height: number } | null {
    const width = Math.max(1, Math.round(bounds.w * scale));
    const height = Math.max(1, Math.round(bounds.h * scale));
    const surface = this.ck.MakeSurface(width, height);
    if (!surface) return null;
    const canvas = surface.getCanvas();
    canvas.clear(this.ck.TRANSPARENT);
    canvas.scale(scale, scale);
    canvas.translate(-bounds.x, -bounds.y);
    const inverse = invert(node.transform);
    if (inverse) canvas.concat(toSkMatrix(inverse));
    this.drawNode(canvas, node, IDENTITY, null);
    return { surface, width, height };
  }

  /** 丢弃场景缓存。文档没变但画面该变的时候调用，比如字体加载完成 */
  invalidate(): void {
    this.cache?.picture.delete();
    this.cache = null;
    this.lastVersion = -1;
  }

  dispose(): void {
    this.cache?.picture.delete();
    this.cache = null;
    this.snapshot?.image.delete();
    this.snapshot = null;
    this.snapshotTarget?.delete();
    this.snapshotTarget = null;
    this.surface?.delete();
    this.surface = null;
    this.grContext?.delete();
    this.grContext = null;
    this.paint.delete();
    this.layerPaint.delete();
  }

  private createSurface(width: number, height: number): Surface | null {
    const { ck } = this;
    if (!this.triedGL) {
      this.triedGL = true;
      try {
        // 保留绘图缓冲区，避免合成或快速缩放切换间隙帧缓冲被清空成全黑
        const handle = ck.GetWebGLContext(this.element, { preserveDrawingBuffer: 1 });
        this.grContext = handle ? ck.MakeWebGLContext(handle) : null;
      } catch {
        this.grContext = null;
      }
    }
    if (this.grContext) {
      const surface = ck.MakeOnScreenGLSurface(this.grContext, width, height, ck.ColorSpace.SRGB);
      if (surface) {
        this.backend = 'webgl';
        return surface;
      }
    }
    this.backend = 'software';
    return ck.MakeSWCanvasSurface(this.element);
  }

  /** 蒙版组能不能直接按蒙版的轮廓裁剪：形状模式，并且蒙版是普通的形状（文字、编组没有可用的轮廓，按透明度遮） */
  private clipsByOutline(group: SceneNode, mask: SceneNode): boolean {
    return group.type === 'group' && group.mask === 'shape' && isPlainShape(this.registry, mask);
  }

  /**
   * 画蒙版组的内容。按轮廓裁剪时直接裁；按透明度或亮度遮时，内容已经在单独的层里，
   * 再把蒙版画到一个"只保留重叠部分"（DstIn）的层里盖上去：内容的透明度乘上蒙版的透明度（或亮度）
   */
  private drawMasked(
    canvas: Canvas,
    group: SceneNode,
    mask: SceneNode,
    contents: readonly SceneNode[],
    world: Matrix,
    viewport: Rect | null,
  ): void {
    const { ck } = this;
    if (this.clipsByOutline(group, mask)) {
      canvas.save();
      canvas.concat(toSkMatrix(mask.transform));
      canvas.clipPath(this.geometry.outlineOf(mask), ck.ClipOp.Intersect, true);
      const inverse = invert(mask.transform);
      if (inverse) canvas.concat(toSkMatrix(inverse));
      for (const child of contents) this.drawNode(canvas, child, world, viewport);
      canvas.restore();
      return;
    }
    for (const child of contents) this.drawNode(canvas, child, world, viewport);
    const paint = new ck.Paint();
    paint.setBlendMode(ck.BlendMode.DstIn);
    const luma = group.type === 'group' && group.mask === 'luminance' ? ck.ColorFilter.MakeLuma() : null;
    paint.setColorFilter(luma);
    canvas.saveLayer(paint);
    this.drawNode(canvas, mask, world, null);
    canvas.restore();
    paint.delete();
    luma?.delete();
  }

  /**
   * @param parentWorld 父节点的世界变换，只用来做视口裁剪
   * @param viewport 世界坐标下的可见区域；为 null 时不裁剪
   */
  private drawNode(canvas: Canvas, node: SceneNode, parentWorld: Matrix, viewport: Rect | null): void {
    if ((!node.visible && node.id !== this.forceVisibleNode) || this.stopped) return;
    const def = this.registry.get(node.type);
    if (!def) return;
    const part = this.paintFilter ? this.paintFilter(node) : 'all';
    if (part === 'skip') return;
    const pose = this.poses?.get(node.id);
    if (pose?.hidden) return;
    if (pose?.node) node = pose.node;
    const transform = pose ? pose.transform : node.transform;
    const drawSelf = part === 'all';
    const world = multiply(parentWorld, transform);
    const isContainer = def.children === 'draw' || def.children === 'clip';

    const isolated = this.isolated?.id === node.id ? this.isolated.part : null;
    const effects =
      node.id === this.skipShadowEffectsNode
        ? activeEffects(node).filter((e) => e.type !== 'dropShadow' && e.type !== 'innerShadow')
        : activeEffects(node);
    // 不裁剪的容器（编组、关了裁剪的画框）里的东西可以伸出自己的范围，不按自己的范围剔除
    const culls = def.children === 'none' || def.children === 'consume' || clipsChildren(def, node);
    if (viewport && culls) {
      const local = this.geometry.localBounds(node);
      // 外侧描边全在外面，多留一倍
      const pad =
        hasShapeStyle(node) && node.stroke ? node.stroke.width * (strokeAlignOf(node) === 'outside' ? 2 : 1) : 0;
      const out = effectOutset(effects);
      const padded = {
        x: local.x - pad - out.left,
        y: local.y - pad - out.top,
        w: local.w + pad * 2 + out.left + out.right,
        h: local.h + pad * 2 + out.top + out.bottom,
      };
      if (!rectsIntersect(transformRect(world, padded), viewport)) return;
    }

    const { ck } = this;
    canvas.save();
    canvas.concat(toSkMatrix(transform));

    const stripStyle = node.id === this.stripOwnStyleNode;
    const opacity = isolated || stripStyle ? 1 : node.opacity * (pose?.opacity ?? 1);
    const blendMode = isolated || stripStyle ? 'normal' : node.blendMode;
    // 背景模糊：先把对象轮廓里、已经画好的下面的东西模糊掉
    const backdrop = isolated ? undefined : effects.find((e) => e.type === 'backgroundBlur');
    if (drawSelf && backdrop?.type === 'backgroundBlur' && backdrop.radius > 0) {
      this.blurBackdrop(canvas, node, backdrop.radius);
    }
    const effectFilter =
      effects.length > 0 ? buildEffectFilter(ck, effects, isolated ?? 'all', knockoutBoost(node)) : null;

    const special = opacity < 1 || blendMode !== 'normal';
    // Photoshop 独有的混合模式只能在合回层的时候用自定义的混合着色器做，所以总要单独一层（见 blend.ts）
    const extra = isExtraBlendMode(blendMode);
    const { mask, contents } = maskParts(this.store, node);
    const masked = mask?.visible ? mask : null;
    // 按透明度或亮度遮的蒙版要在一个单独的层里做，免得把下面的东西也遮掉
    const maskLayer = masked !== null && !this.clipsByOutline(node, masked);
    const layered =
      (special && (isContainer || def.draw !== undefined || paintCount(node) > 1)) ||
      maskLayer ||
      effectFilter !== null ||
      extra;
    if (layered) {
      // 溶解的不透明度在层里按噪点算（applyDissolve），层本身完全不透明地合回去
      this.layerPaint.setAlphaf(blendMode === 'dissolve' ? 1 : opacity);
      this.layerPaint.setBlendMode(toSkBlendMode(ck, blendMode));
      if (extra && blendMode !== 'dissolve') {
        const blender = extraBlender(ck, blendMode);
        if (blender) this.layerPaint.setBlender(blender);
      }
      // 投影、内阴影、图层模糊：层里画对象本身，合回去的时候经过滤镜
      this.layerPaint.setImageFilter(effectFilter?.filter ?? null);
      canvas.saveLayer(this.layerPaint);
      this.layerPaint.setImageFilter(null);
    }

    const outline = this.geometry.outlineOf(node);
    const ctx: DrawContext = {
      ck,
      canvas,
      outline,
      paint: this.paint,
      opacity: layered ? 1 : opacity,
      blendMode: layered ? ck.BlendMode.SrcOver : toSkBlendMode(ck, blendMode),
      images: this.images,
      bounds: () => this.geometry.localBounds(node),
    };
    this.drawn += 1;
    if (!drawSelf) {
      // 只画里面的东西
    } else if (def.draw) (def as NodeTypeDef).draw!(node, ctx);
    else drawShape(node, ctx, def.strokeOver ? 'fill' : 'all');

    if (isContainer && node.id !== this.shellOnly) {
      const clip = clipsChildren(def, node) && part !== 'open';
      if (clip) {
        canvas.save();
        canvas.clipPath(outline, ck.ClipOp.Intersect, true);
      }
      if (masked) this.drawMasked(canvas, node, masked, contents, world, viewport);
      else for (const child of this.store.children(node.id)) this.drawNode(canvas, child, world, viewport);
      if (clip) canvas.restore();
    }
    if (drawSelf && def.strokeOver && !def.draw) drawShape(node, ctx, 'stroke');

    if (blendMode === 'dissolve') applyDissolve(ck, canvas, this.geometry.drawnBounds(node), opacity);
    if (layered) canvas.restore();
    canvas.restore();
    effectFilter?.dispose();
    // 烤"连同下面的东西"的图时，画完这个节点就停（见 renderComposite）
    if (node.id === this.stopAfter) this.stopped = true;
  }

  /**
   * 把一个节点画出来的范围里、连同它下面的东西一起画成 PNG（画到这个节点为止，上面的东西不画），返回图片和它在画布上的范围。
   * Photoshop 独有的混合模式在 PDF、SVG 里没有写法，导出时用它把混合以后的样子烤成图片盖在原处
   * @param scale 一个文档单位画成几个像素
   */
  renderComposite(id: NodeId, scale: number): { png: Uint8Array; box: Rect } | null {
    const node = this.store.get(id);
    if (!node) return null;
    const drawn = this.geometry.drawnBounds(node);
    const box = transformRect(worldTransform(this.store, id), {
      x: drawn.x - 1,
      y: drawn.y - 1,
      w: drawn.w + 2,
      h: drawn.h + 2,
    });
    const width = Math.max(1, Math.ceil(box.w * scale));
    const height = Math.max(1, Math.ceil(box.h * scale));
    if (width > MAX_EXPORT_SIZE || height > MAX_EXPORT_SIZE) return null;
    const { ck } = this;
    const surface = ck.MakeSurface(width, height);
    if (!surface) return null;
    const canvas = surface.getCanvas();
    canvas.clear(ck.TRANSPARENT);
    canvas.scale(scale, scale);
    canvas.translate(-box.x, -box.y);
    this.stopAfter = id;
    this.stopped = false;
    try {
      for (const child of this.store.children(this.store.root.id)) this.drawNode(canvas, child, IDENTITY, null);
    } finally {
      this.stopAfter = null;
      this.stopped = false;
    }
    const image = surface.makeImageSnapshot();
    const bytes = image.encodeToBytes();
    image.delete();
    surface.delete();
    return bytes ? { png: bytes.slice(), box } : null;
  }

  /** 背景模糊：按对象的轮廓裁剪（没有轮廓的编组、文字按范围），开一个带背景滤镜的空层，下面画好的东西就被模糊了 */
  private blurBackdrop(canvas: Canvas, node: SceneNode, radius: number): void {
    const { ck } = this;
    const outline = this.geometry.outlineOf(node);
    const empty = outline.isEmpty();
    canvas.save();
    if (empty) {
      const b = this.geometry.localBounds(node);
      canvas.clipRect(ck.XYWHRect(b.x, b.y, b.w, b.h), ck.ClipOp.Intersect, true);
    } else canvas.clipPath(outline, ck.ClipOp.Intersect, true);
    const sigma = blurSigma(radius);
    const blur = ck.ImageFilter.MakeBlur(sigma, sigma, ck.TileMode.Clamp, null);
    canvas.saveLayer(undefined, null, blur);
    canvas.restore();
    canvas.restore();
    blur.delete();
  }
}

/**
 * 只画一部分节点时每个节点怎么画：见 Renderer 的 paintFilter。open 和 children 一样不画自己、只往里面找，
 * 只是不按自己的轮廓裁里面的东西（单独加了动画的对象飞出画框时，裁剪另外做、不跟着它挪）
 */
export type PaintPart = 'all' | 'children' | 'open' | 'skip';

const MAX_EXPORT_SIZE = 8192;
const MISSING_IMAGE_COLOR: Color = { r: 0.82, g: 0.83, b: 0.85, a: 1 };

function paintCount(node: SceneNode): number {
  if (!hasShapeStyle(node)) return 0;
  return (node.fill ? 1 : 0) + (node.stroke && node.stroke.width > 0 ? 1 : 0);
}

/** 用图片填充节点的轮廓，带上调色、锐化、滤镜、曲线、模糊和画面内的缩放平移 */
function drawImageFill(fill: ImageFill, image: Image, ctx: DrawContext): void {
  const { ck, canvas, outline, paint } = ctx;
  const bounds = ctx.bounds();
  // 着色器决定每个点的颜色，画笔的颜色只贡献不透明度
  const shader = makeImageShader(ck, image, bounds, fill);
  // 有锐化、滤镜、曲线时用着色器包一层，调色也在里面做；否则调色走颜色矩阵
  const plan = lookPlan(fill);
  // 锐化的模糊图：半径是文档单位，换算成图片像素
  let blurred: Shader | null = null;
  if (plan && plan.sharpen > 0) {
    const { sx, sy, tx, ty } = placeImage(image.width(), image.height(), bounds, fill);
    blurred = sharpenSource(
      ck,
      image,
      [sx, 0, tx, 0, sy, ty, 0, 0, 1],
      plan.radius / Math.max(sx, 1e-6),
      fill.fit === 'contain' ? 'decal' : 'clamp',
    );
  }
  const cube = plan?.lut ? (ctx.images?.lut(plan.lut.assetId) ?? null) : null;
  const look = plan ? makeLookShader(ck, shader, plan, blurred, cube) : null;
  blurred?.delete();
  // 去背景的蒙版：蒙版还没解码好（或者坏了）时先按原图画
  const matteId = activeMatteId(fill);
  const matte = matteId ? (ctx.images?.get(matteId) ?? null) : null;
  let masked: Shader | null = null;
  if (matte) {
    const { sx, sy, tx, ty } = placeImage(image.width(), image.height(), bounds, fill);
    masked = applyMatte(ck, look ?? shader, matte, image, [sx, 0, tx, 0, sy, ty], fill.fit === 'contain');
  }
  const matrix = look ? null : adjustmentMatrix(fill.adjust);
  const colorFilter = matrix ? ck.ColorFilter.MakeMatrix(matrix) : null;
  paint.setColor(ck.Color4f(1, 1, 1, ctx.opacity));
  paint.setShader(masked ?? look ?? shader);
  paint.setColorFilter(colorFilter);

  const sigma = Math.max(0, fill.adjust?.blur ?? 0) / 2;
  if (sigma > 0) {
    // 只模糊图片内容，形状的边缘要保持清晰：
    // 先按轮廓裁剪，再画一个比形状大一圈的矩形来模糊。如果直接模糊轮廓本身，边缘会一起糊成半透明。
    const blur = ck.ImageFilter.MakeBlur(sigma, sigma, ck.TileMode.Clamp, null);
    const pad = sigma * 3;
    canvas.save();
    canvas.clipPath(outline, ck.ClipOp.Intersect, true);
    paint.setImageFilter(blur);
    canvas.drawRect(
      ck.LTRBRect(bounds.x - pad, bounds.y - pad, bounds.x + bounds.w + pad, bounds.y + bounds.h + pad),
      paint,
    );
    paint.setImageFilter(null);
    canvas.restore();
    blur.delete();
  } else {
    canvas.drawPath(outline, paint);
  }

  paint.setShader(null);
  paint.setColorFilter(null);
  masked?.delete();
  look?.delete();
  shader.delete();
  colorFilter?.delete();
}

/**
 * 默认绘制：先填充，再描边。parts 指定只画其中一部分（画框分两次画）。
 * 内侧、外侧的描边：按两倍宽描，再按形状裁剪（内侧留形状里面的一半，外侧留外面的一半）
 */
function drawShape(node: SceneNode, ctx: DrawContext, parts: ShapeParts = 'all'): void {
  if (!hasShapeStyle(node)) return;
  const { ck, canvas, outline, paint } = ctx;
  paint.setBlendMode(ctx.blendMode);
  if (parts === 'stroke') {
    // 只画描边：下面的填充分支都跳过
  } else if (node.fill?.type === 'solid') {
    paint.setStyle(ck.PaintStyle.Fill);
    paint.setColor(toSkColor(ck, node.fill.color, ctx.opacity));
    canvas.drawPath(outline, paint);
  } else if (node.fill?.type === 'gradient') {
    paint.setStyle(ck.PaintStyle.Fill);
    drawGradient(node.fill, ctx);
  } else if (node.fill?.type === 'image') {
    paint.setStyle(ck.PaintStyle.Fill);
    const image = ctx.images?.get(node.fill.assetId) ?? null;
    if (image) {
      drawImageFill(node.fill, image, ctx);
    } else {
      // 图片还没到，或者文件里缺了这张图：画一块浅灰占位，让用户看得出这里有东西
      paint.setColor(toSkColor(ck, MISSING_IMAGE_COLOR, ctx.opacity));
      canvas.drawPath(outline, paint);
    }
  }
  if (parts !== 'fill' && node.stroke && node.stroke.width > 0) {
    // 开放路径两头有箭头：描缩短过的线，再按描边的颜色填箭头
    const arrows = arrowPaths(ck, node);
    const align = strokeAlignOf(node);
    paint.setStyle(ck.PaintStyle.Stroke);
    paint.setStrokeWidth(align === 'center' ? node.stroke.width : node.stroke.width * 2);
    paint.setColor(toSkColor(ck, node.stroke.color, ctx.opacity));
    // 渐变描边：画笔的颜色只贡献不透明度，颜色来自渐变（相对位置按节点的外框算，箭头也用它）
    const strokeShader = node.stroke.gradient ? makeGradientShader(ck, node.stroke.gradient, ctx.bounds()) : null;
    if (strokeShader) {
      paint.setColor(ck.Color4f(1, 1, 1, ctx.opacity));
      paint.setShader(strokeShader);
    }
    const dash = applyStrokeStyle(ck, paint, node.stroke);
    if (align !== 'center') {
      canvas.save();
      canvas.clipPath(outline, align === 'inside' ? ck.ClipOp.Intersect : ck.ClipOp.Difference, true);
      canvas.drawPath(outline, paint);
      canvas.restore();
    } else {
      canvas.drawPath(arrows?.line ?? outline, paint);
    }
    if (arrows) {
      paint.setStyle(ck.PaintStyle.Fill);
      paint.setPathEffect(null);
      canvas.drawPath(arrows.heads, paint);
      arrows.line.delete();
      arrows.heads.delete();
    }
    // 画笔是共用的，画完把虚线、端点、拐角恢复成默认
    if (dash) {
      paint.setPathEffect(null);
      dash.delete();
    }
    paint.setStrokeCap(ck.StrokeCap.Butt);
    paint.setStrokeJoin(ck.StrokeJoin.Miter);
    paint.setStrokeMiter(DEFAULT_MITER_LIMIT);
    if (strokeShader) {
      paint.setShader(null);
      strokeShader.delete();
    }
  }
}

/** 把描边的端点、拐角、虚线设到画笔上。返回虚线效果（调用方画完要 delete），实线时返回 null */
export function applyStrokeStyle(ck: CanvasKit, paint: Paint, stroke: Stroke): PathEffect | null {
  paint.setStrokeCap(
    stroke.cap === 'round' ? ck.StrokeCap.Round : stroke.cap === 'square' ? ck.StrokeCap.Square : ck.StrokeCap.Butt,
  );
  paint.setStrokeJoin(
    stroke.join === 'round' ? ck.StrokeJoin.Round : stroke.join === 'bevel' ? ck.StrokeJoin.Bevel : ck.StrokeJoin.Miter,
  );
  paint.setStrokeMiter(miterLimitOf(stroke));
  const dash = dashPattern(stroke);
  if (!dash) return null;
  const effect = ck.PathEffect.MakeDash(dash, stroke.dashOffset ?? 0);
  paint.setPathEffect(effect);
  return effect;
}
