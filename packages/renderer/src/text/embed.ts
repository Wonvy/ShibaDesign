import { instanceVariableFont, parseSfnt, type SfntFont } from '@shiba/io';
import type { LoadedFace } from './fonts';

/**
 * 导出 PDF、SVG、转轮廓时用的字体文件：可变字体先按排版时设的轴（LoadedFace.variation）实例化成普通字体，
 * 字形和字宽才和画布上一样。只给导出的模块用（它们都是用到时才加载的）
 */
export async function exportFont(face: LoadedFace): Promise<SfntFont> {
  const bytes = new Uint8Array(await face.embeddable());
  return parseSfnt(face.variation ? instanceVariableFont(bytes, face.variation) : bytes);
}
