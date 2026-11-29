/**
 * 3D 查找表（LUT）：调色软件导出的 .cube 文件，把每种颜色映射成另一种颜色，当作图片的滤镜用。
 *
 * .cube 是一个文本文件：可选的 TITLE、DOMAIN_MIN / DOMAIN_MAX（输入颜色的范围，省略是 0 到 1），
 * LUT_3D_SIZE N，然后是 N³ 行"红 绿 蓝"三个数，红变得最快、蓝变得最慢（Adobe 的规范）。# 开头的是注释。
 * 文件来自用户，按不可信输入处理：大小、格子数、每个数都检查，不对时抛 LutError，不会读出半截的表。
 * 只认 3D 的表；1D 的（LUT_1D_SIZE）报不支持。
 */

/** 格子数的上限：常见的是 17、33、65，再大的文件也没有意义而且很占地方 */
export const MAX_LUT_SIZE = 65;
/** 文件最大多少字节（65³ 行，每行大约 30 个字节） */
export const MAX_LUT_BYTES = 16 * 1024 * 1024;

export interface CubeLut {
  title?: string;
  /** 每个方向几个格子 */
  size: number;
  /** size³ × 3 个数，0 到 1（读出来超出范围的夹到 0 到 1），红变得最快 */
  data: Float32Array;
  /** 输入颜色的范围，省略是 [0, 0, 0] 到 [1, 1, 1] */
  domainMin: [number, number, number];
  domainMax: [number, number, number];
}

export class LutError extends Error {
  constructor(readonly reason: 'tooLarge' | 'noSize' | 'badSize' | 'oneDimensional' | 'badNumber' | 'count') {
    super(`bad LUT: ${reason}`);
  }
}

/** 读一个 .cube 文件 */
export function parseCubeLut(text: string): CubeLut {
  if (text.length > MAX_LUT_BYTES) throw new LutError('tooLarge');
  let size = 0;
  let title: string | undefined;
  const domainMin: [number, number, number] = [0, 0, 0];
  const domainMax: [number, number, number] = [1, 1, 1];
  let data: Float32Array | null = null;
  let count = 0;
  const triple = (parts: string[]): [number, number, number] => {
    const values = parts.slice(0, 3).map(Number);
    if (values.length !== 3 || !values.every(Number.isFinite)) throw new LutError('badNumber');
    return values as [number, number, number];
  };
  for (const raw of text.split(/\r\n|\r|\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    const keyword = parts[0]!.toUpperCase();
    if (/^[A-Z_]/.test(keyword)) {
      if (keyword === 'TITLE') title = line.slice(5).trim().replace(/^"|"$/g, '').slice(0, 200);
      else if (keyword === 'LUT_3D_SIZE') {
        size = Number(parts[1]);
        if (!Number.isInteger(size) || size < 2 || size > MAX_LUT_SIZE) throw new LutError('badSize');
        data = new Float32Array(size * size * size * 3);
      } else if (keyword === 'LUT_1D_SIZE') throw new LutError('oneDimensional');
      else if (keyword === 'DOMAIN_MIN') domainMin.splice(0, 3, ...triple(parts.slice(1)));
      else if (keyword === 'DOMAIN_MAX') domainMax.splice(0, 3, ...triple(parts.slice(1)));
      // 别的关键字（LUT_3D_INPUT_RANGE 之类）不认，跳过
      continue;
    }
    if (!data) throw new LutError('noSize');
    if (count >= size * size * size) throw new LutError('count');
    const [r, g, b] = triple(parts);
    data.set([clamp01(r), clamp01(g), clamp01(b)], count * 3);
    count++;
  }
  if (!data) throw new LutError('noSize');
  if (count !== size * size * size) throw new LutError('count');
  for (let i = 0; i < 3; i++) if (!(domainMax[i]! > domainMin[i]!)) throw new LutError('badNumber');
  return { ...(title ? { title } : {}), size, data, domainMin, domainMax };
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * 按表查一种颜色（三线性插值），0 到 1。着色器里做的是同样的事，这里给测试和直方图这类在 CPU 上算的地方用
 */
export function applyCubeLut(lut: CubeLut, r: number, g: number, b: number): [number, number, number] {
  const n = lut.size;
  const scaled = [r, g, b].map((v, i) => {
    const t = (v - lut.domainMin[i]!) / (lut.domainMax[i]! - lut.domainMin[i]!);
    return clamp01(t) * (n - 1);
  });
  const lo = scaled.map((v) => Math.floor(v));
  const hi = lo.map((v) => Math.min(v + 1, n - 1));
  const f = scaled.map((v, i) => v - lo[i]!);
  const at = (x: number, y: number, z: number, c: number) => lut.data[((z * n + y) * n + x) * 3 + c]!;
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    let value = 0;
    for (let dz = 0; dz < 2; dz++)
      for (let dy = 0; dy < 2; dy++)
        for (let dx = 0; dx < 2; dx++) {
          const w = (dx ? f[0]! : 1 - f[0]!) * (dy ? f[1]! : 1 - f[1]!) * (dz ? f[2]! : 1 - f[2]!);
          value += w * at(dx ? hi[0]! : lo[0]!, dy ? hi[1]! : lo[1]!, dz ? hi[2]! : lo[2]!, c);
        }
    out[c] = value;
  }
  return out;
}
