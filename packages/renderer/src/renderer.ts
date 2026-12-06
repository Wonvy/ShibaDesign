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
  type StoreChange,
} from '@shiba/core';
import { adjustmentMatrix } from './adjust';
import { ImageEffectCache, type BakeInput, type BakedImage } from './image-bake-cache';
import { lookPlan, makeLookShader, sharpenSource } from './image-look';
import type { GeometryCache } from './geometry';
import { drawGradient, makeGradientShader } from './gradient';
import { LOD_TIERS, makeImageShader, placeImage, type ImageCache } from './images';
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
import { activeRetouchId, applyRetouch, composeRetouchImage } from './retouch';
import { activeLocalAdjustments, composeLocalAdjustments } from './local-adjust';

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
   * 相机正在连续平移或缩放（空格/中键拖动、触控板滑动、捏合、滚轮平滑缩放）。
   * 上一次完整地画一帧花的时间太长（内容很多）或当前画面包含大尺寸图片时，
   * 这一帧不再重画场景，而是把离屏 Overscan 快照按新的相机重投影贴上去（Figma 的做法），停下以后编辑器再请求一帧画清楚
   */
  quick?: boolean;
  /**
   * 正在连续拖动/编辑的一组活动节点（如拖动选中的文字或形状）。
   * 在含大图或重场景下，渲染器会把活动节点之外的静态底层和顶层分别拍成离屏快照，
   * 拖动期间每帧只需贴快照再画这几个活动节点，避免重复重绘底层大图
   */
  activeIds?: ReadonlySet<NodeId> | null;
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
function sceneKey(options: FrameOptions, overrideVersion = 0): string {
  const roots = options.roots.join(',');
  const base = options.poses && options.poses.size > 0 ? `${roots}|${options.posesKey ?? ''}` : roots;
  return overrideVersion > 0 ? `${base}|ov:${overrideVersion}` : base;
}

/** 完整地画一帧超过这么多毫秒就算慢：连续缩放/平移时改用离屏快照凑合（60 帧每秒一帧 16 毫秒，留出叠加层和浏览器的时间） */
export const QUICK_FRAME_MS = 12;
/** 上一帧的画面最多放大、缩小这么多倍还拿来凑合；再多就太糊（或者四周空出太多），老老实实重画一帧 */
const QUICK_MAX_RATIO = 4;
/** 离屏快照每条边额外多画多少比例的视口作为余量（平移和轻微缩小期间零露白） */
const SNAPSHOT_OVERSCAN = 0.25;
/** 离屏快照单边最大设备像素，防止 4K 高分屏下 Overscan 超过纹理上限或占太多显存 */
const MAX_SNAPSHOT_SIDE = 4096;
/** 单帧屏幕绘制的图片像素总量达到这个值（约 400 万像素）时视为重图帧，交互平移缩放也启用快照加速 */
const HEAVY_IMAGE_PIXELS = 4_000_000;

/** 按设备内存（GB）计算 Skia WebGL 资源缓存上限：避免几张大图就把默认的 96MB 挤爆导致每帧反复上传纹理 */
export function gpuResourceCacheLimit(deviceMemoryGb?: number): number {
  if (deviceMemoryGb !== undefined && Number.isFinite(deviceMemoryGb)) {
    if (deviceMemoryGb >= 8) return 512 * 1024 * 1024;
    if (deviceMemoryGb >= 4) return 320 * 1024 * 1024;
    return 192 * 1024 * 1024;
  }
  return 256 * 1024 * 1024;
}

/** 根据主画布设备像素尺寸，计算带 Overscan 余量的离屏快照尺寸与偏移 */
export function snapshotOverscan(
  viewWidth: number,
  viewHeight: number,
): { width: number; height: number; offsetX: number; offsetY: number } {
  const w = Math.max(1, Math.round(viewWidth));
  const h = Math.max(1, Math.round(viewHeight));
  const maxPadX = Math.max(0, Math.floor((MAX_SNAPSHOT_SIDE - w) / 2));
  const maxPadY = Math.max(0, Math.floor((MAX_SNAPSHOT_SIDE - h) / 2));
  const offsetX = Math.min(Math.round(w * SNAPSHOT_OVERSCAN), maxPadX);
  const offsetY = Math.min(Math.round(h * SNAPSHOT_OVERSCAN), maxPadY);
  return { width: w + offsetX * 2, height: h + offsetY * 2, offsetX, offsetY };
}

/**
 * 上一帧（相机 from）画出来的像素换到这一帧（相机 to）的位置：屏幕坐标 = 相机平移 + 世界坐标 × 缩放，
 * 两帧之间是一个缩放加平移。offsetX / offsetY 是快照相对主画布向左上多画出的设备像素余量。
 * 单位是设备像素（画面的像素），返回 3 × 3 矩阵（按行）
 */
export function reprojectMatrix(from: Camera, to: Camera, dpr: number, offsetX = 0, offsetY = 0): number[] {
  const s = to.zoom / from.zoom;
  return [s, 0, dpr * (to.x - from.x * s) - offsetX * s, 0, s, dpr * (to.y - from.y * s) - offsetY * s, 0, 0, 1];
}

/** 判断一份离屏快照重投影到当前相机后，是否仍完整覆盖整个主视口（平移超出 Overscan 边界时返回 false 触发重拍） */
export function snapshotCoversViewport(
  shot: { camera: Camera; offsetX: number; offsetY: number; width: number; height: number },
  camera: Camera,
  dpr: number,
  viewWidth: number,
  viewHeight: number,
): boolean {
  const m = reprojectMatrix(shot.camera, camera, dpr, shot.offsetX, shot.offsetY);
  const left = m[2]!;
  const top = m[5]!;
  const right = m[0]! * shot.width + left;
  const bottom = m[4]! * shot.height + top;
  return left <= 0.5 && top <= 0.5 && right >= viewWidth - 0.5 && bottom >= viewHeight - 0.5;
}

/**
 * 计算图片填充在当前屏幕上的实际物理像素长边（用于挑选 LOD 档位）。
 * 综合考虑节点的世界缩放、本地几何范围、图片铺放方式（cover/contain/stretch）、画框内放大 zoom 以及 camera.zoom × dpr。
 */
export function imageDisplaySide(
  world: Matrix,
  bounds: Rect,
  fill: ImageFill,
  cameraScale: number,
  natural?: { width: number; height: number } | null,
): number {
  const scaleX = Math.hypot(world[0], world[1]);
  const scaleY = Math.hypot(world[2], world[3]);
  if (natural && natural.width > 0 && natural.height > 0) {
    const place = placeImage(natural.width, natural.height, bounds, fill);
    return Math.max(natural.width * place.sx * scaleX * cameraScale, natural.height * place.sy * scaleY * cameraScale);
  }
  const zoom = Math.max(1, fill.zoom ?? 1);
  return Math.max(bounds.w * scaleX, bounds.h * scaleY) * zoom * cameraScale;
}

function rectContainsRect(outer: Rect, inner: Rect): boolean {
  return (
    inner.x >= outer.x - 1e-3 &&
    inner.y >= outer.y - 1e-3 &&
    inner.x + inner.w <= outer.x + outer.w + 1e-3 &&
    inner.y + inner.h <= outer.y + outer.h + 1e-3
  );
}

interface ImageDrawHooks {
  resolveImage(fill: ImageFill, bounds: Rect, world: Matrix): Image | null;
  bakeEffect(input: BakeInput, bounds: Rect, world: Matrix): BakedImage | null;
}

interface DragPass {
  mode: 'under' | 'active' | 'over';
  active: ReadonlySet<NodeId>;
  ancestors: ReadonlySet<NodeId>;
  phase: 'under' | 'active' | 'over';
}

interface DragCache {
  underImage: Image;
  overImage: Image | null;
  activeKey: string;
  activeSubtree: Set<NodeId>;
  ancestors: Set<NodeId>;
  roots: string;
  camera: Camera;
  dpr: number;
  imageCacheVersion: number;
  valid: boolean;
}

interface RenderTargetSlot {
  surface: Surface;
  width: number;
  height: number;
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
  /** 这一帧在 JS + flush 侧花的时间，毫秒 */
  ms: number;
  /** 这一帧是否直接回放了场景缓存 */
  cached: boolean;
  /** 这一帧是不是把上一帧的画面缩放/平移着贴上去的（见 FrameOptions.quick） */
  quick?: boolean;
  /** 这一帧是不是走了拖动时的静态/活动分层快照（见 FrameOptions.activeIds） */
  dragLayer?: boolean;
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
  private cache: {
    version: number;
    roots: string;
    picture: SkPicture;
    count: number;
    /** 含大图文档时只录制视口周边一圈（世界坐标），避免一次性解码屏幕外画板的大图；纯矢量文档为 null（全场景录制） */
    viewport: Rect | null;
    /** 录制时的屏幕像素倍率（camera.zoom * dpr），用于判断缩放后是否需要升/降图片 LOD 档位 */
    scale: number;
    /** 录制范围内是否有大图使用了低于最高编辑档的 LOD（为 true 时继续放大需重录升档） */
    canUpgradeLod: boolean;
    /** 录制范围内绘制的图片像素估算总量 */
    imagePixels: number;
  } | null = null;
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
  private lastImageCacheVersion = -1;
  /** 这一帧换掉样子的节点（见 FrameOptions.poses），只在画的时候有 */
  private poses: ReadonlyMap<NodeId, NodePose> | null = null;
  /** 交互画布绘制期间启用图片 LOD 与重效果离屏烘焙；导出、缩略图等离屏调用时为 null */
  private activeImageHooks: ImageDrawHooks | null = null;
  /** 本次绘制/录制中是否有大图使用了低于最高编辑档的 LOD */
  private usedSuboptimalLod = false;
  /** 本次绘制/录制中画到的图片解码像素总量 */
  private frameImagePixels = 0;
  /** 最近一帧是否包含大量大图绘制（即使 JS 侧很快，GPU 侧仍偏重，平移缩放时启用快照保护） */
  private heavyImageFrame = false;
  /** 重效果大图离屏烘焙缓存（按 Renderer 实例独立生命周期） */
  private readonly effectCache: ImageEffectCache;
  /** 最后一次完整地画出来的画面（只在画得慢或重图时留，见 FrameOptions.quick）和当时的相机与 Overscan 偏移 */
  private snapshot: {
    image: Image;
    camera: Camera;
    version: number;
    roots: string;
    dpr: number;
    offsetX: number;
    offsetY: number;
    width: number;
    height: number;
    imageCacheVersion: number;
  } | null = null;
  /** WebGL 后端生成快速缩放/平移 Overscan 快照用的离屏纹理表面（绝不对主屏幕 FBO 0 调用 makeImageSnapshot） */
  private snapshotTarget: RenderTargetSlot | null = null;
  /** 拖动对象期间的静态底层/顶层分层快照，避免每拖一帧都重绘底层大图 */
  private dragCache: DragCache | null = null;
  private dragUnderTarget: RenderTargetSlot | null = null;
  private dragOverTarget: RenderTargetSlot | null = null;
  /** 分层拍摄/绘制时控制 drawNode 仅绘制底层、活动层或顶层 */
  private dragPass: DragPass | null = null;
  private readonly unsubscribeStore: () => void;
  /** 最近一次设置成功的 GPU 资源缓存上限（CanvasKit 0.42 的 getResourceCacheLimitBytes 上游漏写了 return，以此兜底） */
  private configuredGpuCacheLimit = 0;
  /** 最近一次完整重绘场景（含 flush）的耗时，毫秒 */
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
    this.effectCache = new ImageEffectCache(ck);
    this.unsubscribeStore = store.subscribe((change) => this.onStoreChange(change));
  }

  /** 当前 WebGL 显存资源缓存占用字节数（仅 WebGL 后端有效，兼容 CanvasKit 0.42 漏 return 的底层接口） */
  get gpuCacheUsageBytes(): number {
    const gr = this.grContext as (GrDirectContext & { _getResourceCacheUsageBytes?: () => number }) | null;
    if (!gr) return 0;
    return gr.getResourceCacheUsageBytes?.() ?? gr._getResourceCacheUsageBytes?.() ?? 0;
  }

  /** 当前 WebGL 显存资源缓存上限字节数（仅 WebGL 后端有效） */
  get gpuCacheLimitBytes(): number {
    const gr = this.grContext as (GrDirectContext & { _getResourceCacheLimitBytes?: () => number }) | null;
    if (!gr) return 0;
    return gr.getResourceCacheLimitBytes?.() ?? gr._getResourceCacheLimitBytes?.() ?? this.configuredGpuCacheLimit;
  }

  /** 重效果大图离屏烘焙缓存当前条目数（用于测试与观察） */
  get bakedEffectCount(): number {
    return this.effectCache.size;
  }

  /** 监听文档修改：只要改动波及活动子树以外的节点、增删节点或改变父级/层序，立刻标记拖动分层快照失效 */
  private onStoreChange(change: StoreChange): void {
    const drag = this.dragCache;
    if (!drag || !drag.valid) return;
    for (const patch of change.patches) {
      if (!patch.before || !patch.after) {
        drag.valid = false;
        return;
      }
      if (!drag.activeSubtree.has(patch.id)) {
        drag.valid = false;
        return;
      }
      if (patch.before.parent !== patch.after.parent || patch.before.index !== patch.after.index) {
        drag.valid = false;
        return;
      }
    }
  }

  /** 画布尺寸变化时调用；宽高是 CSS 像素 */
  resize(cssWidth: number, cssHeight: number, dpr: number): void {
    const width = Math.max(1, Math.round(cssWidth * dpr));
    const height = Math.max(1, Math.round(cssHeight * dpr));
    this.dpr = dpr;
    if (this.surface && this.element.width === width && this.element.height === height) return;
    this.element.width = width;
    this.element.height = height;
    this.clearSnapshot();
    this.snapshotTarget?.surface.delete();
    this.snapshotTarget = null;
    this.clearDragCache();
    this.dragUnderTarget?.surface.delete();
    this.dragUnderTarget = null;
    this.dragOverTarget?.surface.delete();
    this.dragOverTarget = null;
    this.surface?.delete();
    this.surface = this.createSurface(width, height);
  }

  private clearSnapshot(): void {
    this.snapshot?.image.delete();
    this.snapshot = null;
  }

  private clearDragCache(): void {
    if (!this.dragCache) return;
    this.dragCache.underImage.delete();
    this.dragCache.overImage?.delete();
    this.dragCache = null;
  }

  private ensureTarget(slot: RenderTargetSlot | null, width: number, height: number): RenderTargetSlot | null {
    if (slot && slot.width === width && slot.height === height) return slot;
    slot?.surface.delete();
    const surface =
      this.backend === 'webgl' && this.grContext
        ? this.ck.MakeRenderTarget(this.grContext, width, height)
        : this.ck.MakeSurface(width, height);
    return surface ? { surface, width, height } : null;
  }

  /** 同步 ImageCache 版本：异步图片到位或被 LRU 淘汰后，丢弃旧 SkPicture 和烘焙纹理，真正释放 C++ 引用 */
  private syncImageCacheVersion(): void {
    const current = this.images?.cacheVersion ?? 0;
    if (current === this.lastImageCacheVersion) return;
    this.lastImageCacheVersion = current;
    this.cache?.picture.delete();
    this.cache = null;
    this.effectCache.clear();
  }

  render(camera: Camera, options: FrameOptions): void {
    const surface = this.surface;
    if (!surface) return;
    const start = performance.now();
    this.drawn = 0;
    this.images?.beginFrame();
    this.syncImageCacheVersion();

    const canvas = surface.getCanvas();
    if (options.quick && this.drawQuick(canvas, camera, options)) {
      surface.flush();
      this.stats = { drawn: 0, ms: performance.now() - start, cached: true, quick: true };
      return;
    }

    // 释放旧快照放在新帧绘制之前，保证 surface.flush() 始终是每帧最后的 GL 操作
    this.clearSnapshot();

    // 拖动对象时的动静分层快照（仅在连续拖动、非 quick 且无动画替换时尝试）
    const activeIds = !options.quick && options.activeIds && options.activeIds.size > 0 ? options.activeIds : null;
    if (
      activeIds &&
      this.shouldUseDragLayer() &&
      this.renderWithDragLayer(surface, camera, options, activeIds, start)
    ) {
      return;
    }
    this.clearDragCache();

    // WebGL 连续平移/缩放且上帧偏慢或含大图：拍一份带 Overscan 余量的离屏快照供后续多帧直接重投影
    if (options.quick && this.backend === 'webgl' && this.shouldUseQuickSnapshot() && this.grContext) {
      const spec = snapshotOverscan(this.element.width, this.element.height);
      const slot = (this.snapshotTarget = this.ensureTarget(this.snapshotTarget, spec.width, spec.height));
      if (slot) {
        const paddedCamera: Camera = {
          x: camera.x + spec.offsetX / this.dpr,
          y: camera.y + spec.offsetY / this.dpr,
          zoom: camera.zoom,
        };
        const { cached, version, rootsKey } = this.drawScene(
          slot.surface.getCanvas(),
          paddedCamera,
          options,
          spec.width,
          spec.height,
        );
        slot.surface.flush();
        const image = slot.surface.makeImageSnapshot();
        this.snapshot = {
          image,
          camera: { ...camera },
          version,
          roots: rootsKey,
          dpr: this.dpr,
          offsetX: spec.offsetX,
          offsetY: spec.offsetY,
          width: spec.width,
          height: spec.height,
          imageCacheVersion: this.images?.cacheVersion ?? 0,
        };
        canvas.clear(toSkColor(this.ck, options.background));
        canvas.drawImage(image, -spec.offsetX, -spec.offsetY, null);
        surface.flush();
        const ms = performance.now() - start;
        this.lastFullMs = ms;
        this.stats = { drawn: this.drawn, ms, cached };
        return;
      }
    }

    const { cached, version, rootsKey } = this.drawScene(
      canvas,
      camera,
      options,
      this.element.width,
      this.element.height,
    );
    // 仅在软件表面保留快照（且在 flush 前取走 CPU 像素）；WebGL 走上面的离屏 RenderTarget
    const preFlushMs = performance.now() - start;
    if (this.backend === 'software' && (preFlushMs > QUICK_FRAME_MS || this.heavyImageFrame)) {
      this.snapshot = {
        image: surface.makeImageSnapshot(),
        camera: { ...camera },
        version,
        roots: rootsKey,
        dpr: this.dpr,
        offsetX: 0,
        offsetY: 0,
        width: this.element.width,
        height: this.element.height,
        imageCacheVersion: this.images?.cacheVersion ?? 0,
      };
    }
    surface.flush();
    // 计时放到 flush() 之后：WebGL 纹理上传、Mipmap 与着色器提交耗时全部计入，慢帧判定才准确
    const ms = performance.now() - start;
    this.lastFullMs = ms;
    this.stats = { drawn: this.drawn, ms, cached };
  }

  private shouldUseQuickSnapshot(): boolean {
    return this.lastFullMs > QUICK_FRAME_MS || this.heavyImageFrame;
  }

  private shouldUseDragLayer(): boolean {
    return this.lastFullMs > QUICK_FRAME_MS || this.heavyImageFrame || (this.images?.hasLargeAssets() ?? false);
  }

  /** 构建主画布交互渲染时的图片钩子（LOD 按屏幕尺寸取图 + 重效果离屏烘焙；屏幕外缓冲带限制在 512 预览档且不烘焙） */
  private makeScreenImageHooks(cameraScale: number, visibleViewport: Rect): ImageDrawHooks | null {
    const images = this.images;
    if (!images) return null;
    return {
      resolveImage: (fill, bounds, world) => {
        const onScreen = rectsIntersect(transformRect(world, bounds), visibleViewport);
        const natural = images.dimensions(fill.assetId);
        // 落在屏幕外录制缓冲带的大图封顶在 512 预览档，绝不为屏幕外画板解码 2K/4K 大图
        const desiredSide = onScreen ? imageDisplaySide(world, bounds, fill, cameraScale, natural) : LOD_TIERS[0];
        const img = images.getForDisplay(fill.assetId, desiredSide);
        if (img && onScreen) {
          this.frameImagePixels += img.width() * img.height();
          const maxSide = images.maxDisplaySide(fill.assetId);
          if (maxSide > 0 && Math.max(img.width(), img.height()) < maxSide) {
            this.usedSuboptimalLod = true;
          }
        }
        return img;
      },
      bakeEffect: (input, bounds, world) => {
        if (!rectsIntersect(transformRect(world, bounds), visibleViewport)) return null;
        return this.effectCache.getOrBake(this.grContext, input);
      },
    };
  }

  /** 把当前场景绘制到指定的 Canvas 上（不调用 flush） */
  private drawScene(
    canvas: Canvas,
    camera: Camera,
    options: FrameOptions,
    surfaceWidth: number,
    surfaceHeight: number,
  ): { cached: boolean; version: number; rootsKey: string } {
    canvas.clear(toSkColor(this.ck, options.background));
    canvas.save();
    canvas.scale(this.dpr, this.dpr);
    canvas.translate(camera.x, camera.y);
    canvas.scale(camera.zoom, camera.zoom);
    // 只在这一帧里换样子，画完马上清掉（导出、缩略图用同一个渲染器时不带）
    this.poses = options.poses && options.poses.size > 0 ? options.poses : null;

    const rootsKey = sceneKey(options, this.images?.overrideVersion ?? 0);
    const version = this.store.version;
    const viewRect: Rect = {
      x: -camera.x / camera.zoom,
      y: -camera.y / camera.zoom,
      w: surfaceWidth / this.dpr / camera.zoom,
      h: surfaceHeight / this.dpr / camera.zoom,
    };
    const scale = camera.zoom * this.dpr;
    const hasLarge = this.images?.hasLargeAssets() ?? false;

    const cached = this.usablePictureCache(version, rootsKey, viewRect, scale);
    const stable = this.lastVersion === version && this.lastRoots === rootsKey;
    this.lastVersion = version;
    this.lastRoots = rootsKey;

    this.usedSuboptimalLod = false;
    this.frameImagePixels = 0;
    this.activeImageHooks = this.makeScreenImageHooks(scale, viewRect);

    try {
      // 场景缓存。只动相机（平移、缩放）时文档没变，直接回放上次录好的图片，
      // 省掉逐节点遍历的全部 JS 开销；录制时让 Skia 建好空间索引，回放时自动跳过视口外的内容。
      // 文档含大图时只录制视口及周边 25% 余量，屏幕外余量只拿 512 预览档，避免一次性解码屏幕外画板的 4K 大图。
      if (cached) {
        canvas.drawPicture(cached.picture);
        this.drawn = cached.count;
        this.heavyImageFrame = cached.imagePixels >= HEAVY_IMAGE_PIXELS;
      } else if (stable) {
        const recordViewport: Rect | null = hasLarge
          ? {
              x: viewRect.x - viewRect.w * 0.25,
              y: viewRect.y - viewRect.h * 0.25,
              w: viewRect.w * 1.5,
              h: viewRect.h * 1.5,
            }
          : null;
        const recorder = new this.ck.PictureRecorder();
        const cullBounds = recordViewport
          ? this.ck.XYWHRect(recordViewport.x, recordViewport.y, recordViewport.w, recordViewport.h)
          : this.ck.LTRBRect(-1e7, -1e7, 1e7, 1e7);
        this.drawRoots(recorder.beginRecording(cullBounds, true), options.roots, recordViewport);
        const picture = recorder.finishRecordingAsPicture();
        recorder.delete();
        this.cache?.picture.delete();
        this.cache = {
          version,
          roots: rootsKey,
          picture,
          count: this.drawn,
          viewport: recordViewport,
          scale,
          canUpgradeLod: this.usedSuboptimalLod,
          imagePixels: this.frameImagePixels,
        };
        this.heavyImageFrame = this.frameImagePixels >= HEAVY_IMAGE_PIXELS;
        canvas.drawPicture(picture);
      } else {
        this.drawRoots(canvas, options.roots, viewRect);
        this.heavyImageFrame = this.frameImagePixels >= HEAVY_IMAGE_PIXELS;
      }

      if (options.ghost) this.drawGhost(canvas, options.ghost);
    } finally {
      this.activeImageHooks = null;
      this.poses = null;
      canvas.restore();
    }
    return { cached: cached !== null, version, rootsKey };
  }

  /** 判断场景 SkPicture 缓存是否仍然有效（版本、视口覆盖、以及含大图时的 LOD 缩放档位） */
  private usablePictureCache(version: number, rootsKey: string, viewRect: Rect, scale: number) {
    const c = this.cache;
    if (!c || c.version !== version || c.roots !== rootsKey) return null;
    if (c.viewport) {
      if (!rectContainsRect(c.viewport, viewRect)) return null;
      const ratio = scale / Math.max(1e-6, c.scale);
      // 还有更高 LOD 档位可升时，放大超过 1.35× 就重录升档；大幅缩小超过一半也重录降档省显存
      if (c.canUpgradeLod && ratio > 1.35) return null;
      if (ratio < 0.45) return null;
    }
    return c;
  }

  /**
   * 拖动对象时的动静分层渲染：
   * 把活动节点之前的静态场景拍成 underImage，之后的静态场景拍成透明 overImage（无遮挡物时省略），
   * 拖动期间每帧只需贴快照再画这几个活动节点。
   */
  private renderWithDragLayer(
    surface: Surface,
    camera: Camera,
    options: FrameOptions,
    activeIds: ReadonlySet<NodeId>,
    start: number,
  ): boolean {
    if (options.poses && options.poses.size > 0) return false;
    const rootsKey = sceneKey(options, this.images?.overrideVersion ?? 0);
    const activeKey = [...activeIds].sort().join(',');
    const imgVer = this.images?.cacheVersion ?? 0;

    let drag = this.dragCache;
    const usable =
      drag !== null &&
      drag.valid &&
      drag.activeKey === activeKey &&
      drag.roots === rootsKey &&
      drag.dpr === this.dpr &&
      drag.imageCacheVersion === imgVer &&
      drag.camera.x === camera.x &&
      drag.camera.y === camera.y &&
      drag.camera.zoom === camera.zoom;

    const w = this.element.width;
    const h = this.element.height;
    const viewRect: Rect = {
      x: -camera.x / camera.zoom,
      y: -camera.y / camera.zoom,
      w: w / this.dpr / camera.zoom,
      h: h / this.dpr / camera.zoom,
    };
    const scale = camera.zoom * this.dpr;

    if (!drag || !usable) {
      this.clearDragCache();
      const plan = this.planDragLayer(options.roots, activeIds);
      if (!plan) return false;

      const underSlot = (this.dragUnderTarget = this.ensureTarget(this.dragUnderTarget, w, h));
      if (!underSlot) return false;

      this.activeImageHooks = this.makeScreenImageHooks(scale, viewRect);
      let underImage: Image | null = null;
      let overImage: Image | null = null;
      try {
        // 1. 拍静态底层（背景色 + 活动节点之前的全部内容）
        const uCanvas = underSlot.surface.getCanvas();
        uCanvas.clear(toSkColor(this.ck, options.background));
        uCanvas.save();
        uCanvas.scale(this.dpr, this.dpr);
        uCanvas.translate(camera.x, camera.y);
        uCanvas.scale(camera.zoom, camera.zoom);
        this.dragPass = { mode: 'under', active: activeIds, ancestors: plan.ancestors, phase: 'under' };
        this.drawRoots(uCanvas, options.roots, viewRect);
        uCanvas.restore();
        underSlot.surface.flush();
        underImage = underSlot.surface.makeImageSnapshot();

        // 2. 如有排在活动节点之上的静态遮挡物，再拍透明底的顶层快照
        if (plan.hasOver) {
          const overSlot = (this.dragOverTarget = this.ensureTarget(this.dragOverTarget, w, h));
          if (!overSlot) {
            underImage.delete();
            return false;
          }
          const oCanvas = overSlot.surface.getCanvas();
          oCanvas.clear(this.ck.TRANSPARENT);
          oCanvas.save();
          oCanvas.scale(this.dpr, this.dpr);
          oCanvas.translate(camera.x, camera.y);
          oCanvas.scale(camera.zoom, camera.zoom);
          this.dragPass = { mode: 'over', active: activeIds, ancestors: plan.ancestors, phase: 'under' };
          this.drawRoots(oCanvas, options.roots, viewRect);
          oCanvas.restore();
          overSlot.surface.flush();
          overImage = overSlot.surface.makeImageSnapshot();
        }
      } finally {
        this.dragPass = null;
        this.activeImageHooks = null;
      }

      drag = {
        underImage,
        overImage,
        activeKey,
        activeSubtree: plan.activeSubtree,
        ancestors: plan.ancestors,
        roots: rootsKey,
        camera: { ...camera },
        dpr: this.dpr,
        imageCacheVersion: imgVer,
        valid: true,
      };
      this.dragCache = drag;
    }

    // 合成当前帧：静态底层 → 活动节点 → 静态顶层（如有）→ Ghost
    const canvas = surface.getCanvas();
    this.drawn = 0;
    canvas.clear(toSkColor(this.ck, options.background));
    canvas.drawImage(drag.underImage, 0, 0, null);
    canvas.save();
    canvas.scale(this.dpr, this.dpr);
    canvas.translate(camera.x, camera.y);
    canvas.scale(camera.zoom, camera.zoom);
    this.activeImageHooks = this.makeScreenImageHooks(scale, viewRect);
    this.dragPass = { mode: 'active', active: activeIds, ancestors: drag.ancestors, phase: 'under' };
    try {
      this.drawRoots(canvas, options.roots, viewRect);
    } finally {
      this.dragPass = null;
      this.activeImageHooks = null;
      canvas.restore();
    }
    if (drag.overImage) canvas.drawImage(drag.overImage, 0, 0, null);
    if (options.ghost) {
      canvas.save();
      canvas.scale(this.dpr, this.dpr);
      canvas.translate(camera.x, camera.y);
      canvas.scale(camera.zoom, camera.zoom);
      this.drawGhost(canvas, options.ghost);
      canvas.restore();
    }
    surface.flush();
    this.stats = { drawn: this.drawn, ms: performance.now() - start, cached: true, dragLayer: true };
    return true;
  }

  /**
   * 校验本次拖动能否安全启用动静分层快照：
   * - 活动节点的祖先不能带隔离层/混合模式/滤镜/蒙版；
   * - 场景里不能有可见的背景模糊（需要读取实时底层像素）；
   * - 所有活动节点在渲染顺序里必须连续，中间不能夹着静态节点（否则 Z 序会被打乱）。
   */
  private planDragLayer(
    roots: readonly NodeId[],
    activeIds: ReadonlySet<NodeId>,
  ): { ancestors: Set<NodeId>; activeSubtree: Set<NodeId>; hasOver: boolean } | null {
    const ancestors = new Set<NodeId>();
    const activeSubtree = new Set<NodeId>();

    // 收集活动节点的所有祖先并校验祖先无隔离/蒙版属性
    for (const id of activeIds) {
      const node = this.store.get(id);
      if (!node || !node.visible) return null;
      let cur = node.parent ? this.store.get(node.parent) : undefined;
      while (cur) {
        if (cur.type !== 'page') {
          if (
            cur.opacity < 1 ||
            cur.blendMode !== 'normal' ||
            activeEffects(cur).length > 0 ||
            (cur.type === 'group' && cur.mask)
          ) {
            return null;
          }
        }
        ancestors.add(cur.id);
        cur = cur.parent ? this.store.get(cur.parent) : undefined;
      }
    }

    const collectSubtree = (id: NodeId): boolean => {
      activeSubtree.add(id);
      const node = this.store.get(id);
      if (!node) return true;
      if (activeEffects(node).some((e) => e.type === 'backgroundBlur' && e.radius > 0)) return false;
      for (const child of this.store.children(id)) {
        if (!collectSubtree(child.id)) return false;
      }
      return true;
    };

    let phase: 'under' | 'active' | 'over' = 'under';
    let foundActive = false;
    let hasOver = false;
    let safe = true;

    const visit = (node: SceneNode): void => {
      if (!safe || !node.visible) return;
      const def = this.registry.get(node.type);
      if (!def) return;
      if (activeEffects(node).some((e) => e.type === 'backgroundBlur' && e.radius > 0)) {
        safe = false;
        return;
      }
      if (activeIds.has(node.id)) {
        if (phase === 'over') {
          safe = false;
          return;
        }
        phase = 'active';
        foundActive = true;
        if (!collectSubtree(node.id)) safe = false;
        return;
      }
      const isAncestor = ancestors.has(node.id);
      const isContainer = def.children === 'draw' || def.children === 'clip';
      if (!isAncestor) {
        if (phase === 'active') {
          phase = 'over';
          hasOver = true;
        } else if (phase === 'over') {
          hasOver = true;
        }
      }
      if (isContainer) {
        for (const child of this.store.children(node.id)) {
          visit(child);
          if (!safe) return;
        }
      }
      // 祖先画框如果有盖在子节点上的描边（strokeOver），这部分属于顶层静态遮挡物
      if (isAncestor && def.strokeOver && hasShapeStyle(node) && node.stroke && node.stroke.width > 0) {
        if (phase === 'active' || phase === 'over') {
          phase = 'over';
          hasOver = true;
        }
      }
    };

    for (const rootId of roots) {
      const root = this.store.get(rootId);
      if (root) visit(root);
      if (!safe) return null;
    }
    return safe && foundActive ? { ancestors, activeSubtree, hasOver } : null;
  }

  /** 把上一帧的离屏 Overscan 快照按新的相机贴上去（见 FrameOptions.quick）。没有能用的画面或平移超出余量时返回 false */
  private drawQuick(canvas: Canvas, camera: Camera, options: FrameOptions): boolean {
    const shot = this.snapshot;
    if (
      !shot ||
      shot.version !== this.store.version ||
      shot.roots !== sceneKey(options, this.images?.overrideVersion ?? 0) ||
      shot.dpr !== this.dpr ||
      shot.imageCacheVersion !== (this.images?.cacheVersion ?? 0)
    ) {
      return false;
    }
    const ratio = camera.zoom / shot.camera.zoom;
    if (ratio > QUICK_MAX_RATIO || ratio < 1 / QUICK_MAX_RATIO) return false;
    // 纯平移时一旦拖拽超出了 Overscan 预留边界，立刻返回 false 刷新快照，保证绝不露白边
    if (
      Math.abs(ratio - 1) < 1e-6 &&
      !snapshotCoversViewport(shot, camera, this.dpr, this.element.width, this.element.height)
    ) {
      return false;
    }
    const { ck } = this;
    canvas.clear(toSkColor(ck, options.background));
    canvas.save();
    canvas.concat(reprojectMatrix(shot.camera, camera, this.dpr, shot.offsetX, shot.offsetY));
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
        // 整张图片：用画填充的同一个函数（调色、滤镜、修补层都一样），只是画的范围换成整张图片
        drawImageFill(
          fill,
          image,
          {
            ck,
            canvas,
            outline: whole,
            paint: this.paint,
            opacity: 1,
            blendMode: ck.BlendMode.SrcOver,
            images: this.images,
            bounds: () => bounds,
          },
          node.id,
        );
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
    this.effectCache.clear();
    if (this.dragCache) this.dragCache.valid = false;
  }

  dispose(): void {
    this.unsubscribeStore();
    this.cache?.picture.delete();
    this.cache = null;
    this.clearSnapshot();
    this.snapshotTarget?.surface.delete();
    this.snapshotTarget = null;
    this.clearDragCache();
    this.dragUnderTarget?.surface.delete();
    this.dragUnderTarget = null;
    this.dragOverTarget?.surface.delete();
    this.dragOverTarget = null;
    this.effectCache.dispose();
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
      if (this.grContext) {
        try {
          // 放宽 Skia GPU 纹理缓存上限，避免多张大图同时出现时超过默认 96MB 导致每帧反复上传纹理
          const mem =
            typeof navigator !== 'undefined' ? (navigator as { deviceMemory?: number }).deviceMemory : undefined;
          const limit = gpuResourceCacheLimit(mem);
          this.grContext.setResourceCacheLimitBytes?.(limit);
          this.configuredGpuCacheLimit = limit;
        } catch {
          // 某些精简环境或测试替身未实现该接口时静默跳过，不影响 WebGL 上下文创建
        }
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

    // 拖动动静分层模式：按 under / active / over 三个通道精准切分渲染树，复用原生的变换与裁剪栈
    const pass = this.dragPass;
    if (pass) {
      if (pass.mode === 'under') {
        if (pass.phase !== 'under') return;
        if (pass.active.has(node.id)) {
          pass.phase = 'active';
          return;
        }
      } else if (pass.mode === 'active') {
        if (pass.active.has(node.id)) {
          this.dragPass = null;
          try {
            this.drawNode(canvas, node, parentWorld, viewport);
          } finally {
            this.dragPass = pass;
          }
          return;
        }
        if (!pass.ancestors.has(node.id)) return;
      } else {
        if (pass.active.has(node.id)) {
          pass.phase = 'active';
          return;
        }
        if (!pass.ancestors.has(node.id)) {
          if (pass.phase === 'under') return;
          pass.phase = 'over';
          this.dragPass = null;
          try {
            this.drawNode(canvas, node, parentWorld, viewport);
          } finally {
            this.dragPass = pass;
          }
          return;
        }
      }
    }

    const def = this.registry.get(node.type);
    if (!def) return;
    const part = this.paintFilter ? this.paintFilter(node) : 'all';
    if (part === 'skip') return;
    const pose = this.poses?.get(node.id);
    if (pose?.hidden) return;
    if (pose?.node) node = pose.node;
    const transform = pose ? pose.transform : node.transform;
    const passSkipsSelf =
      pass !== null && (pass.mode === 'active' || pass.mode === 'over') && pass.ancestors.has(node.id);
    const drawSelf = part === 'all' && !passSkipsSelf;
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
    else drawShape(node, ctx, def.strokeOver ? 'fill' : 'all', world, this.activeImageHooks);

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
    const drawStrokeOver =
      def.strokeOver &&
      !def.draw &&
      part === 'all' &&
      (pass === null ||
        (pass.mode === 'under' && pass.phase === 'under') ||
        (pass.mode === 'over' && pass.ancestors.has(node.id) && pass.phase !== 'under'));
    if (drawStrokeOver) drawShape(node, ctx, 'stroke', world, this.activeImageHooks);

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

/** 用图片填充节点的轮廓，带上无损修补层、调色、锐化、滤镜、曲线、蒙版、模糊和画面内的缩放平移 */
function drawImageFill(
  fill: ImageFill,
  image: Image,
  ctx: DrawContext,
  nodeId?: NodeId,
  hooks: ImageDrawHooks | null = null,
  world: Matrix = IDENTITY,
): void {
  const { ck, canvas, outline, paint } = ctx;
  const bounds = ctx.bounds();
  // 无损修补层（或拖动中的临时修补预览）：叠在原图上面、锐化/滤镜/调色/曲线之前
  const retouchPreview = nodeId ? (ctx.images?.retouchPreview(nodeId) ?? null) : null;
  const retouchId = retouchPreview ? null : activeRetouchId(fill);
  const retouch = retouchPreview ?? (retouchId ? (ctx.images?.get(retouchId) ?? null) : null);
  const { sx, sy, tx, ty } = placeImage(image.width(), image.height(), bounds, fill);
  const m6 = [sx, 0, tx, 0, sy, ty];
  const vignetteBox = [tx, ty, image.width() * sx, image.height() * sy] as const;
  const hasLocal = activeLocalAdjustments(fill).length > 0;
  // 有锐化、滤镜、曲线、HSL、光影、暗角或局部调整时用着色器包一层，调色也在里面做；否则调色走颜色矩阵
  const plan = lookPlan(fill, hasLocal);
  const cube = plan?.lut ? (ctx.images?.lut(plan.lut.assetId) ?? null) : null;
  // 去背景的蒙版：蒙版还没解码好（或者坏了）时先按原图画
  const matteId = activeMatteId(fill);
  const matte = matteId ? (ctx.images?.get(matteId) ?? null) : null;

  // 交互画布下对带重效果的大图走离屏烘焙缓存：把修补层 + SkSL + 3D LUT + 局部调整 + 蒙版合烤成单张纹理，避免每帧重跑多级着色器
  const canBake =
    hooks !== null &&
    !ctx.images?.useOriginals &&
    !retouchPreview &&
    !ctx.images?.hasOverride(fill.assetId) &&
    !(matteId && ctx.images?.hasOverride(matteId)) &&
    !(retouchId && ctx.images?.hasOverride(retouchId));
  const baked = canBake
    ? hooks.bakeEffect(
        {
          image,
          fill,
          sharpenSigma: plan && plan.sharpen > 0 ? plan.radius / Math.max(sx, 1e-6) : 0,
          pixelScale: sx,
          cube,
          matte,
          retouch,
          images: ctx.images,
        },
        bounds,
        world,
      )
    : null;

  let baseShader: Shader;
  let retouched: Shader | null = null;
  let look: Shader | null = null;
  let localImage: Image | null = null;
  let masked: Shader | null = null;
  let colorFilter = null as ReturnType<typeof ck.ColorFilter.MakeMatrix> | null;

  if (baked) {
    baseShader = makeImageShader(ck, baked.image, bounds, fill, !baked.gpuBacked);
    paint.setColor(ck.Color4f(1, 1, 1, ctx.opacity));
    paint.setShader(baseShader);
    paint.setColorFilter(null);
  } else if (hasLocal && ctx.images) {
    // 非缓存路径（如离屏导出/修补预览）同样先扁平化全局层，再逐条离屏叠加局部调整，避免多层 SkSL 嵌套
    const images = ctx.images;
    const iw = image.width();
    const ih = image.height();
    const stageScale = images.useOriginals ? 1 : Math.min(1, 2048 / Math.max(iw, ih));
    const sw = Math.max(1, Math.round(iw * stageScale));
    const sh = Math.max(1, Math.round(ih * stageScale));
    const ssx = sw / iw;
    const ssy = sh / ih;
    const gSurf = ck.MakeSurface(sw, sh);
    if (gSurf) {
      const gBase = image.makeShaderOptions(
        ck.TileMode.Clamp,
        ck.TileMode.Clamp,
        ck.FilterMode.Linear,
        ck.MipmapMode.Linear,
        [ssx, 0, 0, 0, ssy, 0, 0, 0, 1],
      );
      const gRetouch = retouch ? applyRetouch(ck, gBase, retouch, image, [ssx, 0, 0, 0, ssy, 0], false) : null;
      const gContent = gRetouch ?? gBase;
      const needComposed = retouch !== null && plan !== null && plan.sharpen > 0;
      const composed = needComposed ? composeRetouchImage(ck, image, retouch!) : null;
      const gBlurred =
        plan && plan.sharpen > 0
          ? sharpenSource(
              ck,
              composed ?? image,
              [ssx, 0, 0, 0, ssy, 0, 0, 0, 1],
              plan.radius / Math.max(sx, 1e-6),
              'clamp',
            )
          : null;
      const gLook = plan ? makeLookShader(ck, gContent, plan, gBlurred, cube, [0, 0, sw, sh]) : null;
      gBlurred?.delete();
      composed?.delete();
      const gMatrix = gLook ? null : adjustmentMatrix(fill.adjust);
      const gFilter = gMatrix ? ck.ColorFilter.MakeMatrix(gMatrix) : null;
      const gPaint = new ck.Paint();
      gPaint.setShader(gLook ?? gContent);
      gPaint.setColorFilter(gFilter);
      gSurf.getCanvas().clear(ck.TRANSPARENT);
      gSurf.getCanvas().drawRect(ck.LTRBRect(0, 0, sw, sh), gPaint);
      gPaint.delete();
      gFilter?.delete();
      gLook?.delete();
      gRetouch?.delete();
      gBase.delete();
      const globalSnap = gSurf.makeImageSnapshot();
      gSurf.delete();

      const localSnap = composeLocalAdjustments(ck, globalSnap, fill, {
        stagePixelToDoc: sx / Math.max(stageScale, 1e-6),
        getImage: (id) => images.get(id),
        getLut: (id) => images.lut(id),
      });
      if (localSnap) {
        globalSnap.delete();
        localImage = localSnap;
      } else {
        localImage = globalSnap;
      }
      baseShader = makeImageShader(ck, localImage, bounds, fill);
      if (matte) {
        masked = applyMatte(ck, baseShader, matte, image, m6, fill.fit === 'contain');
      }
      paint.setColor(ck.Color4f(1, 1, 1, ctx.opacity));
      paint.setShader(masked ?? baseShader);
      paint.setColorFilter(null);
    } else {
      baseShader = makeImageShader(ck, image, bounds, fill);
      paint.setColor(ck.Color4f(1, 1, 1, ctx.opacity));
      paint.setShader(baseShader);
      paint.setColorFilter(null);
    }
  } else {
    // 着色器决定每个点的颜色，画笔的颜色只贡献不透明度
    baseShader = makeImageShader(ck, image, bounds, fill);
    retouched = retouch ? applyRetouch(ck, baseShader, retouch, image, m6, fill.fit === 'contain') : null;
    const shader = retouched ?? baseShader;
    const needComposed = retouch !== null && plan !== null && plan.sharpen > 0;
    const composed = needComposed ? composeRetouchImage(ck, image, retouch!) : null;
    // 锐化的模糊图：半径是文档单位，换算成图片像素
    let blurred: Shader | null = null;
    if (plan && plan.sharpen > 0) {
      blurred = sharpenSource(
        ck,
        composed ?? image,
        [sx, 0, tx, 0, sy, ty, 0, 0, 1],
        plan.radius / Math.max(sx, 1e-6),
        fill.fit === 'contain' ? 'decal' : 'clamp',
      );
    }
    look = plan ? makeLookShader(ck, shader, plan, blurred, cube, vignetteBox) : null;
    blurred?.delete();
    composed?.delete();
    const afterGlobal = look ?? shader;
    if (matte) {
      masked = applyMatte(ck, afterGlobal, matte, image, m6, fill.fit === 'contain');
    }
    const matrix = look ? null : adjustmentMatrix(fill.adjust);
    colorFilter = matrix ? ck.ColorFilter.MakeMatrix(matrix) : null;
    paint.setColor(ck.Color4f(1, 1, 1, ctx.opacity));
    paint.setShader(masked ?? afterGlobal);
    paint.setColorFilter(colorFilter);
  }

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
  retouched?.delete();
  baseShader.delete();
  localImage?.delete();
  colorFilter?.delete();
}

/**
 * 默认绘制：先填充，再描边。parts 指定只画其中一部分（画框分两次画）。
 * 内侧、外侧的描边：按两倍宽描，再按形状裁剪（内侧留形状里面的一半，外侧留外面的一半）
 */
function drawShape(
  node: SceneNode,
  ctx: DrawContext,
  parts: ShapeParts = 'all',
  world: Matrix = IDENTITY,
  hooks: ImageDrawHooks | null = null,
): void {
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
    const image = hooks
      ? hooks.resolveImage(node.fill, ctx.bounds(), world)
      : (ctx.images?.get(node.fill.assetId) ?? null);
    if (image) {
      drawImageFill(node.fill, image, ctx, node.id, hooks, world);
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
