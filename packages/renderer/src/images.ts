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
 * 大图（长边超过 PROXY_SIDE）编辑时用缩小的代理图：有 decoder 时交给它在 Worker 里解码、缩小，
 * 解好之前 get 返回 null（画成占位的灰色），解好以后通知 onChange 重画；没有 decoder（测试、Node）时在这里同步解码再缩小。
 * 导出时（useOriginals 打开）返回原图，原图用完调用 releaseOriginals 放掉，不常驻内存。
 * 别的图片在主线程同步解码。
 */
export class ImageCache {
  private images = new Map<string, Image>();
  /** 大图的原图（导出时才解码），releaseOriginals 时放掉 */
  private originals = new Map<string, Image>();
  /** 正在 Worker 里解码的代理图 */
  private pending = new Set<string>();
  private listeners = new Set<() => void>();
  /** 大图的代理图交给谁解码；不设时同步解码 */
  decoder: ProxyDecoder | null = null;
  /** 导出时打开：get 对大图返回原图 */
  useOriginals = false;
  /** 解码好的查找表；解不出来的记成 null，不每一帧重试 */
  private luts = new Map<string, LutTexture | null>();
  /** 字节在手但解不出来的资源，记下来避免每一帧都重试 */
  private broken = new Set<string>();
  /** 临时顶替某个资源的图片（蒙版画笔边画边看），归设置它的人管 */
  private overrides = new Map<string, Image>();
  private readonly unsubscribe: () => void;

  constructor(
    private readonly ck: CanvasKit,
    private readonly assets: AssetStore,
  ) {
    // 资源库整体替换（打开了另一个文件）后，旧的解码结果可能已经对不上了
    this.unsubscribe = assets.subscribe(() => {
      for (const [id, image] of this.images) {
        if (assets.has(id)) continue;
        image.delete();
        this.images.delete(id);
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
      this.broken.clear();
    });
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
    if (cached) return cached;
    if (this.broken.has(assetId) || this.pending.has(assetId)) return null;
    const bytes = this.assets.get(assetId);
    if (!bytes) return null;
    if (this.isLarge(assetId) && this.decoder) {
      this.decodeProxy(assetId, bytes, this.decoder);
      return null;
    }
    const image = this.isLarge(assetId) ? this.decodeScaled(bytes, PROXY_SIDE) : this.decode(bytes);
    if (!image) {
      this.broken.add(assetId);
      return null;
    }
    this.images.set(assetId, image);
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
    if (image) this.overrides.set(assetId, image);
    else this.overrides.delete(assetId);
  }

  /**
   * 放掉一张解码好的图（资源还在，下次用到时再解码）。修蒙版的画笔每一笔换一张新的蒙版，换下来的那张不再显示，
   * 2048 见方的蒙版解码后 16 MB，一直留着的话画几十笔就是几百兆
   */
  release(assetId: string): void {
    this.images.get(assetId)?.delete();
    this.images.delete(assetId);
    this.originals.get(assetId)?.delete();
    this.originals.delete(assetId);
  }

  /** 放掉导出时解出来的原图 */
  releaseOriginals(): void {
    for (const image of this.originals.values()) image.delete();
    this.originals.clear();
  }

  /** 有代理图解好了（画面该重画） */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 资源库里记的尺寸超过代理图的上限 */
  private isLarge(assetId: string): boolean {
    const meta = this.assets.meta(assetId);
    return meta !== undefined && Math.max(meta.width, meta.height) > PROXY_SIDE;
  }

  private decodeProxy(assetId: string, bytes: Uint8Array, decoder: ProxyDecoder): void {
    this.pending.add(assetId);
    decoder(bytes, PROXY_SIDE)
      .then((decoded) => {
        this.pending.delete(assetId);
        // 解码期间资源被换掉了（打开了另一个文件）：不要了
        if (!this.assets.has(assetId)) return;
        const image = decoded ? this.fromPixels(decoded.width, decoded.height, decoded.pixels) : null;
        if (!image) {
          this.broken.add(assetId);
          return;
        }
        this.images.get(assetId)?.delete();
        this.images.set(assetId, image);
        for (const listener of [...this.listeners]) listener();
      })
      .catch(() => {
        this.pending.delete(assetId);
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
    for (const image of this.images.values()) image.delete();
    this.images.clear();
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
 */
export function makeImageShader(ck: CanvasKit, image: Image, box: Rect, fill: ImageFill): Shader {
  const { sx, sy, tx, ty } = placeImage(image.width(), image.height(), box, fill);
  // contain 模式下图片四周可能留空，留空处应该透明；其余模式用边缘延伸，避免边界出现半透明的缝
  const tile = fill.fit === 'contain' ? ck.TileMode.Decal : ck.TileMode.Clamp;
  const matrix = [sx, 0, tx, 0, sy, ty, 0, 0, 1];
  return image.makeShaderOptions(tile, tile, ck.FilterMode.Linear, ck.MipmapMode.Linear, matrix);
}

function clampUnit(value: number | undefined): number {
  return Math.max(-1, Math.min(1, value ?? 0));
}
