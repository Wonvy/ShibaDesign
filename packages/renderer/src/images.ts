import type { CanvasKit, Image, Shader } from 'canvaskit-wasm';
import { parseCubeLut, type AssetStore, type ImageFill, type Rect } from '@shiba/core';

/**
 * 解码好的 3D 查找表：拼成一张 (N × N) × N 的图，第 k 块 N × N 是蓝色等于第 k 格的那一层，
 * 块里横着是红、竖着是绿；着色器在两层里各取一次（层内由取样插值），再按蓝色插值。见 image-look.ts
 */
export interface LutTexture {
  image: Image;
  size: number;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
}

/** 长边超过这么多像素的图片编辑时用缩小的代理图，导出时才用原图 */
export const PROXY_SIDE = 4096;

/**
 * 画布显示用的多级分辨率金字塔（LOD，长边像素上限）。
 * 四档平滑过渡（512 / 1280 / 2560 / 4096）：缩小时只上传 512 档（约 1MB 含 Mipmap），
 * 常见 100%~150% 编辑走 1280 或 2560 档（比直接上 4096 省 60% 以上内存与显存），
 * 仅在深度放大看细节时才升到 4096 档；后台升档期间用低档图顶着不闪灰块。
 */
export const LOD_TIERS = [512, 1280, 2560, PROXY_SIDE] as const;

/** 画布显示时，长边超过这么多像素的图片统一走异步 Worker 解码（不再在主线程同步解码 2K～4K 图） */
export const ASYNC_DECODE_SIDE = 1024;

/** 图片解码缓存的默认内存/显存估算上限（160 MB，含 Mipmap），避免 32 位 WASM 堆与显存峰值溢出 */
export const DEFAULT_IMAGE_CACHE_BYTES = 160 * 1024 * 1024;

/**
 * 按图片原始长边和当前在屏幕上的物理像素尺寸，选出刚好够清晰的一档 LOD 长边上限。
 * 乘 1.05 留出抗浮点误差余量；返回不超过原图尺寸和 PROXY_SIDE 的值。
 */
export function pickLodTier(naturalMaxSide: number, desiredSide: number): number {
  const cap = Math.min(Math.max(1, naturalMaxSide), PROXY_SIDE);
  if (cap <= LOD_TIERS[0]) return cap;
  const needed = Math.max(1, desiredSide) * 1.05;
  for (const tier of LOD_TIERS) {
    if (tier >= needed) return Math.min(tier, cap);
  }
  return cap;
}

/** 估算一张带 Mipmap 的 RGBA SkImage 占用的字节数（宽 × 高 × 4 × 4/3） */
function estimateImageBytes(image: Image): number {
  return Math.ceil((image.width() * image.height() * 4 * 4) / 3);
}

interface CachedImage {
  image: Image;
  bytes: number;
  lastUsed: number;
}

/**
 * 把图片字节解码并缩小到长边不超过 maxSide（不需要缩小时原样大小），返回不预乘的 RGBA 像素。
 * 网页里由 Worker 做（apps/web 的 image-decoder），不卡界面；解不出来时返回 null
 */
export type ProxyDecoder = (
  bytes: Uint8Array,
  maxSide: number,
) => Promise<{ width: number; height: number; pixels: Uint8Array | Uint8ClampedArray } | null>;

/**
 * 图片缓存：把资源库里的图片字节解码成 Skia 图片，用到时才解码，之后一直复用。
 *
 * - 标准路径 `get(assetId)`：大图（长边超过 PROXY_SIDE）编辑时用缩小的代理图（有 decoder 时在 Worker 异步解），
 *   导出时（useOriginals 打开）返回原图，原图用完调用 releaseOriginals 放掉。修图工具、导出、直方图都走这里。
 * - 画布显示路径 `getForDisplay(assetId, desiredSide)`：按图片在屏幕上实际占用的物理像素选 LOD 档位（512 / 1536 / 4096），
 *   高档位在后台解码期间自动拿已有的低档图兜底，并按 LRU 预算自动淘汰屏幕外久未用的高档图以稳住显存占用。
 */
export class ImageCache {
  private images = new Map<string, CachedImage>();
  /** 多级缩小图缓存：assetId → (档位长边 → CachedImage) */
  private lods = new Map<string, Map<number, CachedImage>>();
  /** 大图的原图（导出时才解码），releaseOriginals 时放掉 */
  private originals = new Map<string, Image>();
  /** 正在 Worker 里解码的主档图 */
  private pending = new Set<string>();
  /** 正在 Worker 里解码的 LOD 档位（`${assetId}:${tier}`） */
  private pendingLods = new Set<string>();
  private listeners = new Set<(firstReady: boolean) => void>();
  /** 大图的代理图交给谁解码；不设时同步解码 */
  decoder: ProxyDecoder | null = null;
  /** 导出时打开：get / getForDisplay 对大图返回原图 */
  useOriginals = false;
  /** 解码像素缓存预算（字节，含 Mipmap 估算）；超出时按 LRU 淘汰最久未用的高档图 */
  maxCacheBytes = DEFAULT_IMAGE_CACHE_BYTES;
  /** 当前缓存估算总字节数（主档 + 各级 LOD） */
  private totalBytes = 0;
  /** 访问序号：每帧 beginFrame() 递增，用来做 LRU 并保护本帧正在使用的图不被淘汰 */
  private accessTick = 1;
  /** 解码好的查找表；解不出来的记成 null，不每一帧重试 */
  private luts = new Map<string, LutTexture | null>();
  /** 字节在手但解不出来的资源，记下来避免每一帧都重试 */
  private broken = new Set<string>();
  /** 临时顶替某个资源的图片（蒙版画笔边画边看），归设置它的人管 */
  private overrides = new Map<string, Image>();
  /** 节点级的临时修补层预览（仿制图章、修补工具拖动时实时预览，哪怕节点还没创建 retouch 资源），归设置它的人管 */
  private retouchPreviews = new Map<string, Image>();
  /** 临时预览变化计数：渲染器用它让场景 Picture 缓存自动失效，不触发界面缩略图重画 */
  overrideVersion = 0;
  /** 缓存内容变化计数（异步图到位、淘汰、释放时递增），渲染器据此释放持有旧纹理的 SkPicture */
  cacheVersion = 0;
  /** 资源库里是否存在大于最低 LOD 档的图片（O(1) 供渲染器判断是否需要视口录制和大图优化） */
  private largeAssetsPresent = false;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly ck: CanvasKit,
    private readonly assets: AssetStore,
  ) {
    this.refreshLargeFlag();
    // 资源库整体替换（打开了另一个文件）后，旧的解码结果可能已经对不上了
    this.unsubscribe = assets.subscribe(() => {
      let dropped = false;
      for (const [id, entry] of this.images) {
        if (assets.has(id)) continue;
        this.totalBytes -= entry.bytes;
        entry.image.delete();
        this.images.delete(id);
        dropped = true;
      }
      for (const [id, tiers] of this.lods) {
        if (assets.has(id)) continue;
        for (const entry of tiers.values()) {
          this.totalBytes -= entry.bytes;
          entry.image.delete();
        }
        this.lods.delete(id);
        dropped = true;
      }
      for (const [id, image] of this.originals) {
        if (assets.has(id)) continue;
        image.delete();
        this.originals.delete(id);
      }
      for (const [id, lut] of this.luts) {
        if (assets.has(id)) continue;
        lut?.image.delete();
        this.luts.delete(id);
      }
      if (this.totalBytes < 0) this.totalBytes = 0;
      if (dropped) this.cacheVersion++;
      this.broken.clear();
      this.refreshLargeFlag();
    });
  }

  /** 每帧渲染开始前调用：递增访问序号，保证本帧用到的图片不会被同帧内的 LRU 淘汰 */
  beginFrame(): void {
    this.accessTick++;
  }

  /** 当前解码缓存估算占用的总字节数（用于监控与测试） */
  get cachedBytes(): number {
    return this.totalBytes;
  }

  /** 资源库里是否存在大尺寸图片（长边大于最低 LOD 档） */
  hasLargeAssets(): boolean {
    return this.largeAssetsPresent;
  }

  /** 这张资源在编辑画布上能拿到的最高清晰度长边像素 */
  maxDisplaySide(assetId: string): number {
    const meta = this.assets.meta(assetId);
    if (!meta) return 0;
    return Math.min(Math.max(meta.width, meta.height), PROXY_SIDE);
  }

  /** 资源库里记录的图片原始尺寸（用于按屏幕显示尺寸计算 LOD 档位）；没有记录时返回 null */
  dimensions(assetId: string): { width: number; height: number } | null {
    const meta = this.assets.meta(assetId);
    return meta && meta.width > 0 && meta.height > 0 ? { width: meta.width, height: meta.height } : null;
  }

  /** 这个资源是否正在被临时覆盖（蒙版画笔边画边看等） */
  hasOverride(assetId: string): boolean {
    return this.overrides.has(assetId);
  }

  /** 解码后的图片（大图是代理图，导出时是原图）；资源还没到、还在解码或者解不出来时返回 null */
  get(assetId: string): Image | null {
    const override = this.overrides.get(assetId);
    if (override) return override;
    if (this.useOriginals && this.isLarge(assetId)) {
      const original = this.original(assetId);
      if (original) return original;
    }
    const cached = this.images.get(assetId);
    if (cached) {
      cached.lastUsed = this.accessTick;
      return cached.image;
    }
    if (this.broken.has(assetId) || this.pending.has(assetId)) return null;
    const bytes = this.assets.get(assetId);
    if (!bytes) return null;
    if (this.isLarge(assetId) && this.decoder) {
      this.decodeProxy(assetId, bytes, PROXY_SIDE, this.decoder);
      return null;
    }
    const image = this.isLarge(assetId) ? this.decodeScaled(bytes, PROXY_SIDE) : this.decode(bytes);
    if (!image) {
      this.broken.add(assetId);
      return null;
    }
    this.storeMain(assetId, image);
    return image;
  }

  /**
   * 画布显示专用取图：根据图片当前在屏幕上占用的物理像素 `desiredSide` 选择合适的 LOD 档位。
   * - 导出模式（useOriginals）、小图（<= 512px）或临时覆盖直接走常规 `get()`；
   * - 目标档位尚在 Worker 异步解码时，优先返回同一资源已缓存的其他档位兜底，避免放大/缩小时闪灰块；
   * - 首次遇到大于最低档的大图且没有任何兜底时，同步顺手排队最低档（512px）快速出图。
   */
  getForDisplay(assetId: string, desiredSide: number): Image | null {
    const override = this.overrides.get(assetId);
    if (override) return override;
    if (this.useOriginals) return this.get(assetId);
    if (this.broken.has(assetId)) return null;
    const meta = this.assets.meta(assetId);
    if (!meta) return this.get(assetId);
    const naturalMax = Math.max(meta.width, meta.height);
    if (naturalMax <= LOD_TIERS[0]) return this.get(assetId);

    const cap = Math.min(naturalMax, PROXY_SIDE);
    const tier = pickLodTier(naturalMax, desiredSide);

    // 需要最高编辑档位（主档）
    if (tier >= cap) {
      const cached = this.images.get(assetId);
      if (cached) {
        cached.lastUsed = this.accessTick;
        return cached.image;
      }
      const fallback = this.bestCachedFallback(assetId, tier);
      if (this.decoder && naturalMax > ASYNC_DECODE_SIDE) {
        const bytes = this.assets.get(assetId);
        if (bytes) {
          // 首次见到这张大图且没有任何低档兜底时，顺手排一个 512 预览档先秒出画面
          if (!fallback && cap > LOD_TIERS[0]) this.decodeLodAsync(assetId, bytes, LOD_TIERS[0], this.decoder);
          if (!this.pending.has(assetId)) this.decodeProxy(assetId, bytes, cap, this.decoder);
        }
        return fallback;
      }
      return this.get(assetId) ?? fallback;
    }

    // 需要低/中档 LOD（如 512 或 1536）
    const tiers = this.lods.get(assetId);
    const hit = tiers?.get(tier);
    if (hit) {
      hit.lastUsed = this.accessTick;
      return hit.image;
    }
    const bytes = this.assets.get(assetId);
    if (!bytes) return null;
    if (this.decoder) {
      const fallback = this.bestCachedFallback(assetId, tier);
      if (!fallback && tier > LOD_TIERS[0]) this.decodeLodAsync(assetId, bytes, LOD_TIERS[0], this.decoder);
      this.decodeLodAsync(assetId, bytes, tier, this.decoder);
      return fallback;
    }
    // 无 Worker（Node 测试环境）：同步缩小并缓存该档位
    const image = this.decodeScaled(bytes, tier);
    if (!image) {
      this.broken.add(assetId);
      return null;
    }
    this.storeLod(assetId, tier, image);
    return image;
  }

  /** 大图的原图（导出用），解出来以后缓存到 releaseOriginals；解不出来时返回 null */
  original(assetId: string): Image | null {
    const cached = this.originals.get(assetId);
    if (cached) return cached;
    const bytes = this.assets.get(assetId);
    if (!bytes) return null;
    const image = this.decode(bytes);
    if (image) this.originals.set(assetId, image);
    return image;
  }

  /**
   * 临时用一张图片顶替某个资源：蒙版画笔拖动时画布上显示正在画的蒙版，松手、存成新资源以后再去掉。
   * 图片归调用方管，去掉（或换成别的）之前不能 delete；传 null 去掉。不通知重画，调用方自己请求
   */
  setOverride(assetId: string, image: Image | null): void {
    const prev = this.overrides.get(assetId) ?? null;
    if (prev === image) return;
    if (image) this.overrides.set(assetId, image);
    else this.overrides.delete(assetId);
    this.overrideVersion++;
  }

  /**
   * 临时设置某个节点的修补层预览图（仿制图章涂抹、修补工具拖动预览时用）。
   * 图片归调用方管，去掉或替换之前不能 delete；传 null 清除。不通知重画，调用方自己请求。
   */
  setRetouchPreview(nodeId: string, image: Image | null): void {
    const prev = this.retouchPreviews.get(nodeId) ?? null;
    if (prev === image) return;
    if (image) this.retouchPreviews.set(nodeId, image);
    else this.retouchPreviews.delete(nodeId);
    this.overrideVersion++;
  }

  retouchPreview(nodeId: string): Image | null {
    return this.retouchPreviews.get(nodeId) ?? null;
  }

  /**
   * 放掉一张解码好的图（资源还在，下次用到时再解码）。修蒙版的画笔每一笔换一张新的蒙版，换下来的那张不再显示，
   * 2048 见方的蒙版解码后 16 MB，一直留着的话画几十笔就是几百兆
   */
  release(assetId: string): void {
    let dropped = false;
    const main = this.images.get(assetId);
    if (main) {
      this.totalBytes -= main.bytes;
      main.image.delete();
      this.images.delete(assetId);
      dropped = true;
    }
    const tiers = this.lods.get(assetId);
    if (tiers) {
      for (const entry of tiers.values()) {
        this.totalBytes -= entry.bytes;
        entry.image.delete();
      }
      this.lods.delete(assetId);
      dropped = true;
    }
    if (this.totalBytes < 0) this.totalBytes = 0;
    if (dropped) this.cacheVersion++;
    this.originals.get(assetId)?.delete();
    this.originals.delete(assetId);
  }

  /** 放掉导出时解出来的原图 */
  releaseOriginals(): void {
    for (const image of this.originals.values()) image.delete();
    this.originals.clear();
  }

  /** 有代理图或 LOD 档位解好了（画面该重画）；firstReady 为 true 表示该资源首次有可显示图像（缩略图也需跟着重画） */
  onChange(listener: (firstReady: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 这张资源是否已有任意一档已解码图片在缓存中 */
  private hasAnyCached(assetId: string): boolean {
    if (this.images.has(assetId)) return true;
    const tiers = this.lods.get(assetId);
    return tiers !== undefined && tiers.size > 0;
  }

  /** 资源库里记的尺寸超过代理图的上限 */
  private isLarge(assetId: string): boolean {
    const meta = this.assets.meta(assetId);
    return meta !== undefined && Math.max(meta.width, meta.height) > PROXY_SIDE;
  }

  private refreshLargeFlag(): void {
    this.largeAssetsPresent = this.assets
      .all()
      .some((a) => a.meta.mime.startsWith('image/') && Math.max(a.meta.width, a.meta.height) > LOD_TIERS[0]);
  }

  /** 从已缓存的所有档位中选一个最接近目标档位的图做过渡兜底（优先选更清晰的最小档，避免发糊和闪灰） */
  private bestCachedFallback(assetId: string, desiredTier: number): Image | null {
    let above: { side: number; entry: CachedImage } | null = null;
    let below: { side: number; entry: CachedImage } | null = null;
    const consider = (side: number, entry: CachedImage): void => {
      if (side >= desiredTier) {
        if (!above || side < above.side) above = { side, entry };
      } else if (!below || side > below.side) {
        below = { side, entry };
      }
    };
    const tiers = this.lods.get(assetId);
    if (tiers) {
      for (const [side, entry] of tiers) consider(side, entry);
    }
    const main = this.images.get(assetId);
    if (main) consider(Math.max(main.image.width(), main.image.height()), main);
    const chosen = (above ?? below) as { side: number; entry: CachedImage } | null;
    if (!chosen) return null;
    chosen.entry.lastUsed = this.accessTick;
    return chosen.entry.image;
  }

  private storeMain(assetId: string, image: Image): void {
    const prev = this.images.get(assetId);
    if (prev) {
      this.totalBytes -= prev.bytes;
      prev.image.delete();
    }
    const bytes = estimateImageBytes(image);
    this.images.set(assetId, { image, bytes, lastUsed: this.accessTick });
    this.totalBytes += bytes;
    this.cacheVersion++;
    this.evictIfNeeded(assetId);
  }

  private storeLod(assetId: string, tier: number, image: Image): void {
    let tiers = this.lods.get(assetId);
    if (!tiers) {
      tiers = new Map();
      this.lods.set(assetId, tiers);
    }
    const prev = tiers.get(tier);
    if (prev) {
      this.totalBytes -= prev.bytes;
      prev.image.delete();
    }
    const bytes = estimateImageBytes(image);
    tiers.set(tier, { image, bytes, lastUsed: this.accessTick });
    this.totalBytes += bytes;
    this.cacheVersion++;
    this.evictIfNeeded(assetId);
  }

  /**
   * 缓存超过预算时按 LRU 淘汰最久未用的图：
   * - 绝不淘汰本帧正在画的图（lastUsed === accessTick）、刚解码完的保护资源和临时覆盖图；
   * - 优先淘汰高分辨率档位，尽量留着 512px 预览档（每张不到 1MB），拖回来瞬间有画面不闪灰。
   */
  private evictIfNeeded(protectedAssetId?: string): void {
    if (this.totalBytes <= this.maxCacheBytes) return;
    interface Victim {
      assetId: string;
      tier: number | 'main';
      entry: CachedImage;
      isPreview: boolean;
    }
    const victims: Victim[] = [];
    for (const [assetId, entry] of this.images) {
      if (assetId === protectedAssetId || entry.lastUsed === this.accessTick || this.overrides.has(assetId)) continue;
      victims.push({ assetId, tier: 'main', entry, isPreview: false });
    }
    for (const [assetId, tiers] of this.lods) {
      if (assetId === protectedAssetId || this.overrides.has(assetId)) continue;
      for (const [tier, entry] of tiers) {
        if (entry.lastUsed === this.accessTick) continue;
        victims.push({ assetId, tier, entry, isPreview: tier <= LOD_TIERS[0] });
      }
    }
    victims.sort((a, b) => {
      if (a.isPreview !== b.isPreview) return a.isPreview ? 1 : -1;
      if (a.entry.lastUsed !== b.entry.lastUsed) return a.entry.lastUsed - b.entry.lastUsed;
      return b.entry.bytes - a.entry.bytes;
    });
    let evicted = false;
    for (const victim of victims) {
      if (this.totalBytes <= this.maxCacheBytes) break;
      if (victim.tier === 'main') {
        this.images.delete(victim.assetId);
      } else {
        const tiers = this.lods.get(victim.assetId);
        tiers?.delete(victim.tier);
        if (tiers && tiers.size === 0) this.lods.delete(victim.assetId);
      }
      this.totalBytes -= victim.entry.bytes;
      victim.entry.image.delete();
      evicted = true;
    }
    if (this.totalBytes < 0) this.totalBytes = 0;
    if (evicted) this.cacheVersion++;
  }

  private decodeProxy(assetId: string, bytes: Uint8Array, maxSide: number, decoder: ProxyDecoder): void {
    this.pending.add(assetId);
    decoder(bytes, maxSide)
      .then((decoded) => {
        this.pending.delete(assetId);
        // 解码期间资源被换掉了（打开了另一个文件）：不要了
        if (!this.assets.has(assetId)) return;
        const image = decoded ? this.fromPixels(decoded.width, decoded.height, decoded.pixels) : null;
        if (!image) {
          this.broken.add(assetId);
          return;
        }
        const firstReady = !this.hasAnyCached(assetId);
        this.storeMain(assetId, image);
        for (const listener of [...this.listeners]) listener(firstReady);
      })
      .catch(() => {
        this.pending.delete(assetId);
        this.broken.add(assetId);
      });
  }

  private decodeLodAsync(assetId: string, bytes: Uint8Array, tier: number, decoder: ProxyDecoder): void {
    const key = `${assetId}:${tier}`;
    if (this.pendingLods.has(key)) return;
    this.pendingLods.add(key);
    decoder(bytes, tier)
      .then((decoded) => {
        this.pendingLods.delete(key);
        if (!this.assets.has(assetId)) return;
        const image = decoded ? this.fromPixels(decoded.width, decoded.height, decoded.pixels) : null;
        if (!image) {
          this.broken.add(assetId);
          return;
        }
        const firstReady = !this.hasAnyCached(assetId);
        this.storeLod(assetId, tier, image);
        for (const listener of [...this.listeners]) listener(firstReady);
      })
      .catch(() => {
        this.pendingLods.delete(key);
        this.broken.add(assetId);
      });
  }

  /** 不预乘的 RGBA 像素 → 带多级缩小图的 Skia 图片 */
  private fromPixels(width: number, height: number, pixels: Uint8Array | Uint8ClampedArray): Image | null {
    const { ck } = this;
    const raw = ck.MakeImage(
      {
        width,
        height,
        alphaType: ck.AlphaType.Unpremul,
        colorType: ck.ColorType.RGBA_8888,
        colorSpace: ck.ColorSpace.SRGB,
      },
      pixels,
      width * 4,
    );
    if (!raw) return null;
    const withMipmaps = raw.makeCopyWithDefaultMipmaps();
    raw.delete();
    return withMipmaps;
  }

  /** 同步解码再缩小到长边不超过 maxSide（没有 Worker 时的代理图） */
  private decodeScaled(bytes: Uint8Array, maxSide: number): Image | null {
    const { ck } = this;
    const decoded = ck.MakeImageFromEncoded(bytes);
    if (!decoded) return null;
    const scale = Math.min(1, maxSide / Math.max(decoded.width(), decoded.height()));
    if (scale >= 1) {
      const withMipmaps = decoded.makeCopyWithDefaultMipmaps();
      decoded.delete();
      return withMipmaps;
    }
    const width = Math.max(1, Math.round(decoded.width() * scale));
    const height = Math.max(1, Math.round(decoded.height() * scale));
    const surface = ck.MakeSurface(width, height);
    if (!surface) {
      decoded.delete();
      return null;
    }
    const canvas = surface.getCanvas();
    canvas.clear(ck.TRANSPARENT);
    const paint = new ck.Paint();
    paint.setShader(
      decoded.makeShaderOptions(ck.TileMode.Clamp, ck.TileMode.Clamp, ck.FilterMode.Linear, ck.MipmapMode.Linear, [
        width / decoded.width(),
        0,
        0,
        0,
        height / decoded.height(),
        0,
        0,
        0,
        1,
      ]),
    );
    canvas.drawRect(ck.LTRBRect(0, 0, width, height), paint);
    paint.delete();
    decoded.delete();
    const snapshot = surface.makeImageSnapshot();
    surface.delete();
    const withMipmaps = snapshot.makeCopyWithDefaultMipmaps();
    snapshot.delete();
    return withMipmaps;
  }

  /** 资源库里的 .cube 文件解码成的查找表；资源还没到时是 null，读不出来时也是 null（当作没有查找表） */
  lut(assetId: string): LutTexture | null {
    if (this.luts.has(assetId)) return this.luts.get(assetId)!;
    const bytes = this.assets.get(assetId);
    if (!bytes) return null;
    let texture: LutTexture | null = null;
    try {
      const lut = parseCubeLut(new TextDecoder().decode(bytes));
      const n = lut.size;
      const pixels = new Uint8Array(n * n * n * 4);
      for (let z = 0; z < n; z++) {
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            const from = ((z * n + y) * n + x) * 3;
            const to = (y * n * n + z * n + x) * 4;
            pixels[to] = Math.round(lut.data[from]! * 255);
            pixels[to + 1] = Math.round(lut.data[from + 1]! * 255);
            pixels[to + 2] = Math.round(lut.data[from + 2]! * 255);
            pixels[to + 3] = 255;
          }
        }
      }
      const image = this.ck.MakeImage(
        {
          width: n * n,
          height: n,
          alphaType: this.ck.AlphaType.Unpremul,
          colorType: this.ck.ColorType.RGBA_8888,
          colorSpace: this.ck.ColorSpace.SRGB,
        },
        pixels,
        n * n * 4,
      );
      if (image) texture = { image, size: n, domainMin: lut.domainMin, domainMax: lut.domainMax };
    } catch (error) {
      console.warn('[shiba] 查找表读不出来', error);
    }
    this.luts.set(assetId, texture);
    return texture;
  }

  /** 试着解码一段字节，只为了知道它是不是能用的图片以及尺寸 */
  probe(bytes: Uint8Array): { width: number; height: number } | null {
    const image = this.ck.MakeImageFromEncoded(bytes);
    if (!image) return null;
    const size = { width: image.width(), height: image.height() };
    image.delete();
    return size.width > 0 && size.height > 0 ? size : null;
  }

  dispose(): void {
    this.unsubscribe();
    this.overrides.clear();
    this.retouchPreviews.clear();
    for (const entry of this.images.values()) entry.image.delete();
    this.images.clear();
    for (const tiers of this.lods.values()) {
      for (const entry of tiers.values()) entry.image.delete();
    }
    this.lods.clear();
    this.totalBytes = 0;
    this.releaseOriginals();
    this.listeners.clear();
    for (const lut of this.luts.values()) lut?.image.delete();
    this.luts.clear();
  }

  private decode(bytes: Uint8Array): Image | null {
    const decoded = this.ck.MakeImageFromEncoded(bytes);
    if (!decoded) return null;
    // 生成多级缩小图：画布缩得很小时图片不会出现锯齿和闪烁
    const withMipmaps = decoded.makeCopyWithDefaultMipmaps();
    decoded.delete();
    return withMipmaps;
  }
}

/** 图片在形状里的摆放：图片像素坐标 → 节点本地坐标的缩放和平移 */
export interface ImagePlacement {
  sx: number;
  sy: number;
  tx: number;
  ty: number;
}

/**
 * 算出图片铺进一个矩形区域时的摆放。
 * 铺放方式决定基础的缩放；在此之上还可以再放大（zoom）并移动图片在框里的位置（panX / panY）。
 * @param box 要铺的区域，节点本地坐标
 */
export function placeImage(width: number, height: number, box: Rect, fill: ImageFill): ImagePlacement {
  let sx = box.w / width;
  let sy = box.h / height;
  if (fill.fit !== 'stretch') {
    const uniform = fill.fit === 'cover' ? Math.max(sx, sy) : Math.min(sx, sy);
    sx = uniform;
    sy = uniform;
  }
  const zoom = Math.max(1, fill.zoom ?? 1);
  sx *= zoom;
  sy *= zoom;
  // 图片比框大（或小）出来的那部分就是可以移动的余量：pan 为 ±1 时正好移到头
  const slackX = box.w - width * sx;
  const slackY = box.h - height * sy;
  return {
    sx,
    sy,
    tx: box.x + slackX / 2 + (clampUnit(fill.panX) * Math.abs(slackX)) / 2,
    ty: box.y + slackY / 2 + (clampUnit(fill.panY) * Math.abs(slackY)) / 2,
  };
}

/**
 * 把图片铺进一个矩形区域的着色器，摆放见 placeImage。调用方用完要 delete。
 * @param box 要铺的区域，节点本地坐标
 * @param mipmap 是否启用多级缩小图采样（GPU 离屏烘焙纹理本身已贴近屏幕尺寸，不带 Mipmap 时传 false）
 */
export function makeImageShader(ck: CanvasKit, image: Image, box: Rect, fill: ImageFill, mipmap = true): Shader {
  const { sx, sy, tx, ty } = placeImage(image.width(), image.height(), box, fill);
  // contain 模式下图片四周可能留空，留空处应该透明；其余模式用边缘延伸，避免边界出现半透明的缝
  const tile = fill.fit === 'contain' ? ck.TileMode.Decal : ck.TileMode.Clamp;
  const matrix = [sx, 0, tx, 0, sy, ty, 0, 0, 1];
  return image.makeShaderOptions(
    tile,
    tile,
    ck.FilterMode.Linear,
    mipmap ? ck.MipmapMode.Linear : ck.MipmapMode.None,
    matrix,
  );
}

function clampUnit(value: number | undefined): number {
  return Math.max(-1, Math.min(1, value ?? 0));
}
