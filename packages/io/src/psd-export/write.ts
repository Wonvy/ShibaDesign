import type { BlendMode } from '@shiba/core';
import { PSD_SHIBA_RESOURCE_ID, PSD_SHIBA_RESOURCE_NAME, buildPsdShibaResource, bytesDigest } from '../embedded-shiba';
import { PsdBinaryWriter, encodeChannel, encodeMergedChannels } from './binary';
import { PSD_BLEND_KEYS, lsctBlock, luniBlock, lyidBlock } from './blocks';

/**
 * 写完整的 PSD 文件（版本 1，8 位 RGB + Alpha，4 字节对齐与 PackBits RLE 压缩）。
 */

export const MAX_PSD_SIDE = 30_000;

export interface PsdLayerMaskInput {
  top: number;
  left: number;
  bottom: number;
  right: number;
  defaultColor: 0 | 255;
  disabled?: boolean;
  /** 单通道 8 位灰度像素，长度 = (right - left) * (bottom - top) */
  plane: Uint8Array;
}

export interface PsdLayerInput {
  name: string;
  top: number;
  left: number;
  bottom: number;
  right: number;
  /** 交错 RGBA 像素（非预乘），长度 = w * h * 4；组/空图层可省略 */
  rgba?: Uint8Array;
  blendMode: BlendMode | 'pass';
  /** 0..1 */
  opacity: number;
  hidden?: boolean;
  clipping?: boolean;
  /** 1 = 展开组头，2 = 折叠组头，3 = 组底边分隔，0/undefined = 普通图层 */
  section?: 0 | 1 | 2 | 3;
  mask?: PsdLayerMaskInput;
  /** 额外的 8BIM 信息块：[4字符键, 原始字节]（不包含 luni 和 lsct，由写出器自动写） */
  blocks?: readonly [string, Uint8Array][];
}

export interface PsdExportDocument {
  width: number;
  height: number;
  /** 合并的完整画布图像（交错 RGBA，非预乘，长度 = width * height * 4） */
  mergedRgba: Uint8Array;
  /** 图层列表，按从下往上的顺序排列 */
  layers: readonly PsdLayerInput[];
  /** 可选嵌入原始 .shiba 文档字节，写入插件图像资源块 4050 */
  shibaSource?: Uint8Array;
}

export function writePsd(doc: PsdExportDocument): Uint8Array {
  const width = Math.round(doc.width);
  const height = Math.round(doc.height);
  if (!(width >= 1 && width <= MAX_PSD_SIDE && height >= 1 && height <= MAX_PSD_SIDE)) {
    throw new Error(`PSD 尺寸超出范围：${width}x${height}`);
  }
  const pixelCount = width * height;
  if (doc.mergedRgba.length < pixelCount * 4) {
    throw new Error('PSD 合并图像像素长度不足');
  }

  const w = new PsdBinaryWriter();
  // 1. File Header (26 bytes)
  w.ascii('8BPS')
    .u16(1) // version = 1 (PSD)
    .zeros(6)
    .u16(4) // 4 channels: R, G, B, A
    .u32(height)
    .u32(width)
    .u16(8) // 8 bits per channel
    .u16(3); // RGB

  // 2. Color Mode Data
  w.u32(0);

  // 先生成第 4、5 节（图层与蒙版 + 合并合成图），需要嵌入 .shiba 源数据时对它们算指纹，用于判断文件是否被 Photoshop 改过
  const tail = new PsdBinaryWriter();
  writeLayerAndMergedSections(tail, doc, width, height, pixelCount);
  const tailBytes = tail.done();

  // 3. Image Resources: ResolutionInfo (ID 1005, 72 PPI) + 可选的 ShibaDesign 私有源数据（ID 4050）
  w.section(2, () => {
    w.ascii('8BIM').u16(1005).u16(0); // 空 Pascal 字符串补齐到偶数
    w.u32(16);
    w.u32(72 << 16)
      .u16(1)
      .u16(1);
    w.u32(72 << 16)
      .u16(1)
      .u16(1);
    if (doc.shibaSource) {
      const payload = buildPsdShibaResource(doc.shibaSource, bytesDigest(tailBytes));
      w.ascii('8BIM').u16(PSD_SHIBA_RESOURCE_ID);
      // Pascal 字符串（长度 + 内容补齐到偶数）
      w.u8(PSD_SHIBA_RESOURCE_NAME.length).ascii(PSD_SHIBA_RESOURCE_NAME);
      if (((PSD_SHIBA_RESOURCE_NAME.length + 1) & 1) !== 0) w.u8(0);
      w.u32(payload.length).bytes(payload);
      if ((payload.length & 1) !== 0) w.u8(0);
    }
  });

  w.bytes(tailBytes);
  return w.done();
}

function writeLayerAndMergedSections(
  w: PsdBinaryWriter,
  doc: PsdExportDocument,
  width: number,
  height: number,
  pixelCount: number,
): void {
  // 4. Layer and Mask Information
  w.section(4, () => {
    if (doc.layers.length > 0) {
      w.section(2, () => {
        // 负的图层数表示合并图像的第 4 通道（Alpha）是真实透明度（Photoshop 规范）
        w.i16(-doc.layers.length);
        const channelBlobs: Uint8Array[] = [];
        for (let layerIndex = 0; layerIndex < doc.layers.length; layerIndex++) {
          const layer = doc.layers[layerIndex]!;
          const top = Math.round(layer.top);
          const left = Math.round(layer.left);
          const bottom = Math.round(layer.bottom);
          const right = Math.round(layer.right);
          const lw = Math.max(0, right - left);
          const lh = Math.max(0, bottom - top);
          const hasPixels = Boolean(layer.rgba && lw > 0 && lh > 0 && layer.rgba.length >= lw * lh * 4);
          const channels: { id: number; data: Uint8Array }[] = [];
          if (hasPixels) {
            const { r, g, b, a } = splitRgba(layer.rgba!, lw * lh);
            channels.push(
              { id: -1, data: encodeChannel(a, lw, lh) },
              { id: 0, data: encodeChannel(r, lw, lh) },
              { id: 1, data: encodeChannel(g, lw, lh) },
              { id: 2, data: encodeChannel(b, lw, lh) },
            );
          } else {
            const empty = new PsdBinaryWriter().u16(0).done();
            for (const id of [-1, 0, 1, 2]) channels.push({ id, data: empty });
          }
          if (layer.mask) {
            const mw = Math.max(0, Math.round(layer.mask.right) - Math.round(layer.mask.left));
            const mh = Math.max(0, Math.round(layer.mask.bottom) - Math.round(layer.mask.top));
            const maskBytes =
              mw > 0 && mh > 0 && layer.mask.plane.length >= mw * mh
                ? encodeChannel(layer.mask.plane, mw, mh)
                : new PsdBinaryWriter().u16(0).done();
            channels.push({ id: -2, data: maskBytes });
          }

          w.i32(hasPixels ? top : 0)
            .i32(hasPixels ? left : 0)
            .i32(hasPixels ? bottom : 0)
            .i32(hasPixels ? right : 0)
            .u16(channels.length);
          for (const ch of channels) {
            w.i16(ch.id).u32(ch.data.length);
            channelBlobs.push(ch.data);
          }

          const blendKey = PSD_BLEND_KEYS[layer.blendMode] ?? 'norm';
          const flags = (layer.hidden ? 2 : 0) | (layer.section === 3 ? 0x18 : 0);
          w.ascii('8BIM')
            .ascii(blendKey)
            .u8(Math.round(Math.max(0, Math.min(1, layer.opacity)) * 255))
            .u8(layer.clipping ? 1 : 0)
            .u8(flags)
            .u8(0);

          w.section(2, () => {
            // Layer Mask Data
            if (layer.mask) {
              const m = layer.mask;
              w.u32(20)
                .i32(Math.round(m.top))
                .i32(Math.round(m.left))
                .i32(Math.round(m.bottom))
                .i32(Math.round(m.right))
                .u8(m.defaultColor)
                .u8(m.disabled ? 2 : 0)
                .u16(0);
            } else {
              w.u32(0);
            }
            // Blending Ranges (40 bytes)
            w.u32(40);
            for (let k = 0; k < 10; k++) w.u16(0x0000).u16(0xffff);
            // Pascal 图层名（ASCII，补齐到 4 字节）
            const asciiName = toAsciiName(layer.name);
            w.u8(asciiName.length).ascii(asciiName);
            const namePad = (4 - ((asciiName.length + 1) % 4)) % 4;
            w.zeros(namePad);

            // luni Unicode 名
            writeBlock(w, 'luni', luniBlock(layer.name));
            // 组头 / 组底边
            if (layer.section === 1 || layer.section === 2 || layer.section === 3) {
              writeBlock(w, 'lsct', lsctBlock(layer.section, layer.section === 3 ? undefined : blendKey));
            }
            // 图层 id（lyid）：Photoshop 用唯一 id 绑定图层与文字/样式资源
            if (!layer.blocks?.some(([key]) => key === 'lyid')) {
              writeBlock(w, 'lyid', lyidBlock(layerIndex + 1));
            }
            // 其他 8BIM 附加信息块
            for (const [key, data] of layer.blocks ?? []) {
              writeBlock(w, key, data);
            }
          });
        }
        for (const blob of channelBlobs) w.bytes(blob);
      });
    } else {
      w.u32(0);
    }
    // Global Layer Mask Info
    w.u32(0);
  });

  // 5. Merged Image Data (R, G, B, A)
  const { r, g, b, a } = splitRgba(doc.mergedRgba, pixelCount);
  w.bytes(encodeMergedChannels([r, g, b, a], width, height));
}

function writeBlock(w: PsdBinaryWriter, key: string, data: Uint8Array): void {
  const paddedLen = (data.length + 3) & ~3;
  w.ascii('8BIM').ascii(key.slice(0, 4).padEnd(4, ' ')).u32(paddedLen).bytes(data);
  w.zeros(paddedLen - data.length);
}

function toAsciiName(name: string): string {
  let out = '';
  for (let i = 0; i < name.length && out.length < 255; i++) {
    const code = name.charCodeAt(i);
    out += code >= 0x20 && code <= 0x7e ? name[i]! : '_';
  }
  return out || 'Layer';
}

function splitRgba(rgba: Uint8Array, pixels: number): { r: Uint8Array; g: Uint8Array; b: Uint8Array; a: Uint8Array } {
  const r = new Uint8Array(pixels);
  const g = new Uint8Array(pixels);
  const b = new Uint8Array(pixels);
  const a = new Uint8Array(pixels);
  for (let i = 0; i < pixels; i++) {
    const o = i * 4;
    r[i] = rgba[o]!;
    g[i] = rgba[o + 1]!;
    b[i] = rgba[o + 2]!;
    a[i] = rgba[o + 3]!;
  }
  return { r, g, b, a };
}
