import { instanceVariableFont, isWoff2, parseSfnt, woff2ToSfnt, type SfntFont } from '@shiba/io';
import type { LoadedFace } from './fonts';

/** 解开过的 WOFF2（按加载的字节缓存，同一个字体文件导出几次只解一次） */
const decoded = new WeakMap<ArrayBuffer, Uint8Array>();

/**
 * 导出 PDF、SVG、转轮廓时用的字体文件：随应用带的字体是 WOFF2，先解开（解码器只在导出时加载）；
 * 可变字体再按排版时设的轴（LoadedFace.variation）实例化成普通字体，字形和字宽才和画布上一样。
 * 只给导出的模块用（它们都是用到时才加载的）
 */
export async function exportFont(face: LoadedFace): Promise<SfntFont> {
  const raw = await face.embeddable();
  let bytes: Uint8Array = new Uint8Array(raw);
  if (isWoff2(bytes)) {
    let sfnt = decoded.get(raw);
    if (!sfnt) decoded.set(raw, (sfnt = woff2ToSfnt(bytes)));
    bytes = sfnt;
  }
  return parseSfnt(face.variation ? instanceVariableFont(bytes, face.variation) : bytes);
}
