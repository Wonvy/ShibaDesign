import {
  DEFAULT_JPEG_QUALITY,
  activeEffects,
  cleanAdjustments,
  hasShapeStyle,
  isExtraBlendMode,
  referencedAssetIds,
  transformRect,
  worldTransform,
  type AssetStore,
  type DocStore,
  type ExportSetting,
  type NodeId,
  type Rect,
  type SceneNode,
} from '@shiba/core';
import type { PdfOutputIntent } from '@shiba/renderer/pdf';
import { resolvePdfPageSize, type PdfExportChoice } from './pdf-export';

/**
 * 毫秒级纯元数据导出大小估算（零渲染、零原图解码、零字体解压、零压缩），
 * 用来在打开导出对话框、拖动质量滑块、切换倍率/DPI/预设或编辑右侧导出设置时
 * 瞬时给出参考大小，彻底避免阻塞主线程导致页面卡顿。
 *
 * 需要查看精确字节数时，用户可手动点击“精确计算”触发真实导出测算。
 */

export const MAX_RASTER_EXPORT_SIDE = 8192;

/** 估算所需的几何查询接口（与 GeometryCache 兼容，测试中也可轻量 mock） */
export interface EstimateGeometry {
  localBounds(node: SceneNode): Rect;
  drawnBounds(node: SceneNode): Rect;
}

export interface EstimateEnv {
  store: DocStore;
  assets: AssetStore;
  geometry: EstimateGeometry;
}

/** 质量（1–100）映射到每像素估算字节数；照片纹理细节多，纯矢量画板压缩率更高 */
export function jpegBytesPerPixel(quality: number, photoRatio: number): number {
  const q = Math.min(100, Math.max(1, quality));
  // 按 JPEG 量化曲线做平滑分段插值：q=50 约 0.45，q=75 约 0.78，q=85 约 1.05，q=92 约 1.55，q=100 约 3.1
  const t = q / 100;
  const curve = 0.14 + 0.72 * t * t + 1.85 * Math.pow(t, 6);
  // 纯矢量块状图约 0.12x，满版照片约 0.52x（按每像素字节数换算）
  const contentFactor = 0.12 + 0.4 * Math.min(1, Math.max(0, photoRatio));
  return curve * contentFactor;
}

/** 计算一组节点按指定倍率导出 PNG / JPEG 时的精确像素宽高与近似体积 */
export function quickEstimateImage(
  env: EstimateEnv,
  ids: readonly NodeId[],
  format: 'png' | 'jpeg',
  scale: number,
  quality = DEFAULT_JPEG_QUALITY,
): { width: number; height: number; bytes: number } | { overflow: true } | null {
  const { store, geometry } = env;
  if (ids.length === 0 || !(scale > 0)) return null;

  let bounds: Rect | null = null;
  if (ids.length === 1) {
    const node = store.get(ids[0]!);
    if (!node) return null;
    bounds = node.type === 'artboard' ? geometry.localBounds(node) : geometry.drawnBounds(node);
  } else {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const id of ids) {
      const node = store.get(id);
      if (!node || !node.visible) continue;
      const world = transformRect(worldTransform(store, id), geometry.drawnBounds(node));
      if (!(world.w > 0 && world.h > 0)) continue;
      minX = Math.min(minX, world.x);
      minY = Math.min(minY, world.y);
      maxX = Math.max(maxX, world.x + world.w);
      maxY = Math.max(maxY, world.y + world.h);
    }
    if (Number.isFinite(minX)) bounds = { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
  }

  if (!bounds || !(bounds.w > 0 && bounds.h > 0)) return null;
  if (bounds.w * scale > MAX_RASTER_EXPORT_SIDE || bounds.h * scale > MAX_RASTER_EXPORT_SIDE) {
    return { overflow: true };
  }

  const width = Math.max(1, Math.round(bounds.w * scale));
  const height = Math.max(1, Math.round(bounds.h * scale));
  const totalArea = Math.max(1, bounds.w * bounds.h);

  // 统计目标子树内位图覆盖比例和节点数量（只遍历节点树，不碰像素）
  let imageArea = 0;
  let vectorCount = 0;
  const visit = (node: SceneNode): void => {
    if (!node.visible) return;
    vectorCount++;
    if (hasShapeStyle(node) && node.fill?.type === 'image') {
      const b = geometry.localBounds(node);
      imageArea += Math.max(0, b.w * b.h);
    }
    for (const child of store.children(node.id)) visit(child);
  };
  for (const id of ids) {
    const node = store.get(id);
    if (node) visit(node);
  }

  const photoRatio = Math.min(1, imageArea / totalArea);
  const pixels = width * height;
  let bytes: number;
  if (format === 'jpeg') {
    bytes = 1200 + pixels * jpegBytesPerPixel(quality, photoRatio);
  } else {
    // PNG：纯矢量大面积单色压缩率极高（~0.035 B/px），含照片内容接近 0.9–1.5 B/px
    const bpp = 0.035 + Math.min(0.06, vectorCount * 0.0012) + photoRatio * 1.05;
    bytes = 1024 + pixels * bpp;
  }

  return { width, height, bytes: Math.max(1024, Math.round(bytes)) };
}

/** 计算 SVG 导出的毫秒级近似体积 */
export function quickEstimateSvg(env: EstimateEnv, ids: readonly NodeId[], outline = false): number | null {
  const { store, assets } = env;
  if (ids.length === 0) return null;
  let bytes = 800;
  const seenAssets = new Set<string>();
  const fontKeys = new Set<string>();
  const cjkChars = new Set<string>();

  const visit = (node: SceneNode): void => {
    if (!node.visible) return;
    if (node.type === 'text') {
      if (outline) {
        bytes += countTextOutlineBytes(node.text);
      } else {
        bytes += 320 + node.text.length * 4;
        fontKeys.add(`${node.style.fontFamily.latin}|${node.style.fontWeight}|${node.style.italic ? 1 : 0}`);
        collectCjk(node.text, cjkChars);
      }
    } else if (hasShapeStyle(node)) {
      bytes += node.fill?.type === 'gradient' ? 680 : 240;
      if (node.fill?.type === 'image') {
        const id = node.fill.assetId;
        if (!seenAssets.has(id)) {
          seenAssets.add(id);
          const meta = assets.meta(id);
          // SVG 里图片按 base64 内嵌，体积约原图 1.34 倍
          if (meta) bytes += Math.round(meta.size * 1.34);
        }
      }
    } else {
      bytes += 120;
    }
    for (const child of store.children(node.id)) visit(child);
  };
  for (const id of ids) {
    const node = store.get(id);
    if (node) visit(node);
  }
  if (!outline && fontKeys.size > 0) {
    bytes += fontKeys.size * 7000 + cjkChars.size * 340;
  }
  return Math.max(512, Math.round(bytes));
}

/** 计算 PDF 导出的毫秒级近似体积（按真实导出策略估算图片降采样、压缩、字体子集、效果栅格化与可选源数据嵌入） */
export function quickEstimatePdf(
  env: EstimateEnv,
  pages: readonly NodeId[],
  choice: PdfExportChoice,
  outputIntent?: PdfOutputIntent,
): { pages: number; bytes: number } | null {
  if (pages.length === 0) return null;
  const { store, assets, geometry } = env;
  const pageSize = resolvePdfPageSize(choice);
  const compression = choice.compression;
  const maxDpi = choice.maxDpi;
  const quality = choice.jpegQuality;
  const rasterScale = choice.rasterScale;

  // PDF 骨架 + 元数据 + 每页目录与流基础开销
  let bytes = 2600 + pages.length * 1200;
  if (choice.standard !== 'standard') {
    bytes += outputIntent ? outputIntent.profile.byteLength + 1800 : 4200;
  }
  if (choice.bookmarks) bytes += pages.length * 160 + 240;
  if (choice.cropMarks) bytes += pages.length * 220;

  /** 同资产 + 同目标分辨率在 PDF 里共享同一个 Image XObject，去重计算 */
  const seenImages = new Set<string>();
  const seenMattes = new Set<string>();
  const fontKeys = new Set<string>();
  const cjkChars = new Set<string>();
  const latinChars = new Set<string>();

  for (const rootId of pages) {
    const root = store.get(rootId);
    if (!root || root.type === 'page') continue;
    const rootBounds = root.type === 'artboard' ? geometry.localBounds(root) : geometry.drawnBounds(root);
    const srcW = Math.max(1, rootBounds.w);
    const srcH = Math.max(1, rootBounds.h);

    // 换算当前页内容到 PDF 页面的缩放因子（用来估算图片的有效 DPI）
    let pageScale = 1;
    if (pageSize && pageSize.width > 0 && pageSize.height > 0) {
      let trimW = pageSize.width;
      let trimH = pageSize.height;
      if (pageSize.autoOrientation && srcW > srcH !== trimW > trimH) {
        [trimW, trimH] = [trimH, trimW];
      }
      const margin = pageSize.margin ?? 0;
      const availW = Math.max(1, trimW - margin * 2);
      const availH = Math.max(1, trimH - margin * 2);
      pageScale =
        pageSize.fit === 'center'
          ? 1
          : pageSize.fit === 'cover'
            ? Math.max(availW / srcW, availH / srcH)
            : Math.min(availW / srcW, availH / srcH);
    }

    const visit = (node: SceneNode): void => {
      if (!node.visible) return;
      if (choice.tagged) bytes += 90;
      if (choice.links && node.interactions?.some((i) => i.trigger === 'click')) bytes += 260;

      // 投影、模糊、Photoshop 独有混合模式在 PDF 里会按 rasterScale 烤成位图
      const effects = activeEffects(node);
      const hasRasterEffect = effects.length > 0 || isExtraBlendMode(node.blendMode);
      if (hasRasterEffect) {
        const b = geometry.drawnBounds(node);
        const w = Math.min(4096, Math.max(1, Math.round(b.w * rasterScale)));
        const h = Math.min(4096, Math.max(1, Math.round(b.h * rasterScale)));
        const bpp = compression === 'jpeg' ? jpegBytesPerPixel(quality, 0.35) : 0.14;
        bytes += Math.round(w * h * bpp);
      }

      if (node.type === 'text') {
        if (choice.outlineText) {
          bytes += countTextOutlineBytes(node.text);
        } else {
          bytes += 220 + node.text.length * 4;
          fontKeys.add(`${node.style.fontFamily.latin}|${node.style.fontWeight}|${node.style.italic ? 1 : 0}`);
          if (node.style.fontFamily.cjk) {
            fontKeys.add(`${node.style.fontFamily.cjk}|${node.style.fontWeight}|${node.style.italic ? 1 : 0}`);
          }
          collectChars(node.text, latinChars, cjkChars);
        }
      } else if (hasShapeStyle(node)) {
        bytes += node.fill?.type === 'gradient' ? 850 : 220;
        if (node.fill?.type === 'image') {
          const fill = node.fill;
          const meta = assets.meta(fill.assetId);
          if (meta) {
            const baseW = Math.max(1, meta.width ?? 1000);
            const baseH = Math.max(1, meta.height ?? 1000);
            const world = worldTransform(store, node.id);
            const nodeScaleX = Math.hypot(world[0], world[1]) * pageScale;
            const nodeScaleY = Math.hypot(world[2], world[3]) * pageScale;
            const local = geometry.localBounds(node);
            const dispW = Math.max(1, local.w * nodeScaleX);
            const dispH = Math.max(1, local.h * nodeScaleY);

            let outW = baseW;
            let outH = baseH;
            if (maxDpi > 0) {
              const limitW = Math.max(1, Math.ceil((dispW / 72) * maxDpi));
              const limitH = Math.max(1, Math.ceil((dispH / 72) * maxDpi));
              const down = Math.min(1, limitW / baseW, limitH / baseH);
              if (down < 0.95) {
                outW = Math.max(1, Math.round(baseW * down));
                outH = Math.max(1, Math.round(baseH * down));
              }
            }
            const downsampled = outW !== baseW || outH !== baseH;
            const imgKey = `${fill.assetId}|${outW}x${outH}|${compression}|${compression === 'jpeg' ? quality : ''}`;
            if (!seenImages.has(imgKey)) {
              seenImages.add(imgKey);
              const isJpeg = meta.mime === 'image/jpeg';
              const untouched =
                !(fill.adjust && cleanAdjustments(fill.adjust)) &&
                !fill.curves &&
                !fill.hsl &&
                !fill.filter &&
                !fill.lut &&
                !fill.retouch &&
                !(fill.localAdjustments && fill.localAdjustments.length > 0);
              const hasMatte = Boolean(fill.matte && !fill.matte.hidden);

              if (untouched && isJpeg && !downsampled && compression === 'auto') {
                // 未改动的 JPEG 原样直出，体积就是原图字节数
                bytes += meta.size;
                if (hasMatte && fill.matte && !seenMattes.has(fill.matte.assetId)) {
                  seenMattes.add(fill.matte.assetId);
                  const maskMeta = assets.meta(fill.matte.assetId);
                  bytes += maskMeta ? Math.round(maskMeta.size * 0.5) : Math.round(baseW * baseH * 0.12);
                }
              } else {
                const preferJpeg = compression === 'jpeg' || (compression === 'auto' && isJpeg && downsampled);
                const outPx = outW * outH;
                if (preferJpeg) {
                  // 若原图本来就是 JPEG 且降采样了，按面积比和质量曲线共同估算
                  const est = outPx * jpegBytesPerPixel(quality, 0.85);
                  bytes += Math.max(1024, Math.round(est));
                  if (hasMatte || meta.mime === 'image/png' || meta.mime === 'image/webp') {
                    bytes += Math.round(outPx * 0.12);
                  }
                } else if (!downsampled && meta.mime === 'image/png') {
                  bytes += Math.round(meta.size * 1.15);
                } else {
                  bytes += Math.max(1024, Math.round(outPx * 1.1));
                }
              }
            }
          }
        }
      } else {
        bytes += 100;
      }

      for (const child of store.children(node.id)) visit(child);
    };

    visit(root);
  }

  // 嵌入的字体子集估算（仅未转轮廓时）
  if (!choice.outlineText && fontKeys.size > 0) {
    bytes += fontKeys.size * 3800 + latinChars.size * 95 + cjkChars.size * 260;
  }

  // 嵌入 ShibaDesign 源文件（仅标准 PDF）
  if (choice.embedSource && choice.standard === 'standard') {
    let nodeCount = 0;
    for (const _ of store.all()) nodeCount++;
    bytes += 2048 + nodeCount * 320;
    for (const assetId of referencedAssetIds(store)) {
      const meta = assets.meta(assetId);
      if (meta) bytes += meta.size;
    }
  }

  return { pages: pages.length, bytes: Math.max(2048, Math.round(bytes)) };
}

/** 右侧属性面板单条 ExportSetting 的毫秒级近似估算（支持 png / jpeg / svg / pdf） */
export function quickEstimateExportSetting(
  env: EstimateEnv,
  node: SceneNode,
  setting: ExportSetting,
  defaultPdfChoice: PdfExportChoice,
): { bytes: number; width?: number; height?: number } | null {
  switch (setting.format) {
    case 'png':
    case 'jpeg': {
      const res = quickEstimateImage(
        env,
        [node.id],
        setting.format,
        setting.scale,
        setting.quality ?? DEFAULT_JPEG_QUALITY,
      );
      if (!res || 'overflow' in res) return null;
      return res;
    }
    case 'svg': {
      const bytes = quickEstimateSvg(env, [node.id], false);
      return bytes === null ? null : { bytes };
    }
    case 'pdf': {
      const res = quickEstimatePdf(env, [node.id], { ...defaultPdfChoice, bookmarks: false, tagged: false });
      return res ? { bytes: res.bytes } : null;
    }
  }
}

const CJK_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;

function collectCjk(text: string, out: Set<string>): void {
  for (const ch of text) if (CJK_RE.test(ch)) out.add(ch);
}

function collectChars(text: string, latin: Set<string>, cjk: Set<string>): void {
  for (const ch of text) {
    if (ch <= ' ') continue;
    if (CJK_RE.test(ch)) cjk.add(ch);
    else latin.add(ch);
  }
}

function countTextOutlineBytes(text: string): number {
  let bytes = 180;
  for (const ch of text) {
    if (ch <= ' ') continue;
    bytes += CJK_RE.test(ch) ? 220 : 70;
  }
  return bytes;
}
