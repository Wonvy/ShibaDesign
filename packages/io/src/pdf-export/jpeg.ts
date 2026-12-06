/**
 * 纯 TypeScript 的标准 Baseline JPEG（ISO/IEC 10918-1）编码器（无第三方依赖）。
 * 浏览器里导出 PDF 优先走 Canvas 原生编码，Node 测试或无 DOM 环境由它兜底，保证全环境都能输出合规的 DCTDecode JPEG 流。
 */

/** 8×8 块的 Zig-Zag 扫描顺序（从 Zig-Zag 下标映射到行主序下标） */
const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47,
  55, 62, 63,
];

/** Annex K Table K.1：标准亮度量化表（行主序） */
const STD_Y_QUANT = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51,
  87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
];

/** Annex K Table K.2：标准色度量化表（行主序） */
const STD_C_QUANT = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99,
];

// Annex K Table K.3–K.6：标准亮度与色度 DC / AC Huffman 表
const DC_LUM_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
const DC_LUM_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const DC_CHR_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
const DC_CHR_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];

const AC_LUM_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125];
const AC_LUM_VALS = [
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07, 0x22, 0x71, 0x14,
  0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0, 0x24, 0x33, 0x62, 0x72, 0x82, 0x09,
  0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a,
  0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65,
  0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88,
  0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7, 0xa8, 0xa9,
  0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca,
  0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
  0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
];

const AC_CHR_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119];
const AC_CHR_VALS = [
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71, 0x13, 0x22, 0x32,
  0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0, 0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16,
  0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26, 0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39,
  0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64,
  0x65, 0x66, 0x67, 0x68, 0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86,
  0x87, 0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7, 0xc8,
  0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
  0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9, 0xfa,
];

interface HuffCode {
  code: Uint16Array;
  size: Uint8Array;
}

function buildHuffman(bits: readonly number[], vals: readonly number[]): HuffCode {
  const code = new Uint16Array(256);
  const size = new Uint8Array(256);
  let c = 0;
  let pos = 0;
  for (let len = 1; len <= 16; len++) {
    const count = bits[len - 1]!;
    for (let i = 0; i < count; i++) {
      const sym = vals[pos++]!;
      code[sym] = c++;
      size[sym] = len;
    }
    c <<= 1;
  }
  return { code, size };
}

const HUFF_DC_Y = buildHuffman(DC_LUM_BITS, DC_LUM_VALS);
const HUFF_DC_C = buildHuffman(DC_CHR_BITS, DC_CHR_VALS);
const HUFF_AC_Y = buildHuffman(AC_LUM_BITS, AC_LUM_VALS);
const HUFF_AC_C = buildHuffman(AC_CHR_BITS, AC_CHR_VALS);

/** 预计算的 8×8 一维正交 DCT 矩阵 C[u * 8 + x] */
const DCT_COS = new Float64Array(64);
for (let u = 0; u < 8; u++) {
  const alpha = u === 0 ? 1 / Math.sqrt(8) : 0.5;
  for (let x = 0; x < 8; x++) {
    DCT_COS[u * 8 + x] = alpha * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  }
}

function scaleQuantTable(base: readonly number[], quality: number): Uint8Array {
  const q = Math.min(100, Math.max(1, Math.round(quality)));
  const factor = q < 50 ? 5000 / q : 200 - q * 2;
  const out = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    const v = Math.floor((base[i]! * factor + 50) / 100);
    out[i] = Math.min(255, Math.max(1, v));
  }
  return out;
}

class BitWriter {
  private buf: number[] = [];
  private acc = 0;
  private bits = 0;

  writeByte(b: number): void {
    this.buf.push(b & 0xff);
  }

  writeBytes(bytes: readonly number[] | Uint8Array): void {
    for (let i = 0; i < bytes.length; i++) this.buf.push(bytes[i]! & 0xff);
  }

  writeU16(v: number): void {
    this.buf.push((v >>> 8) & 0xff, v & 0xff);
  }

  putBits(code: number, len: number): void {
    this.acc = (this.acc << len) | (code & ((1 << len) - 1));
    this.bits += len;
    while (this.bits >= 8) {
      this.bits -= 8;
      const b = (this.acc >>> this.bits) & 0xff;
      this.buf.push(b);
      if (b === 0xff) this.buf.push(0x00);
    }
  }

  flushBits(): void {
    if (this.bits > 0) {
      const pad = 8 - this.bits;
      this.putBits((1 << pad) - 1, pad);
    }
  }

  toBytes(): Uint8Array {
    return Uint8Array.from(this.buf);
  }
}

function bitCategory(v: number): { cat: number; bits: number } {
  if (v === 0) return { cat: 0, bits: 0 };
  const abs = v < 0 ? -v : v;
  let cat = 0;
  for (let n = abs; n > 0; n >>>= 1) cat++;
  const bits = v > 0 ? v : (1 << cat) - 1 + v;
  return { cat, bits };
}

function writeDqt(w: BitWriter, id: number, quant: Uint8Array): void {
  w.writeU16(0xffdb);
  w.writeU16(67);
  w.writeByte(id);
  for (let i = 0; i < 64; i++) w.writeByte(quant[ZIGZAG[i]!]!);
}

function writeDht(w: BitWriter, info: number, bits: readonly number[], vals: readonly number[]): void {
  w.writeU16(0xffc4);
  w.writeU16(2 + 1 + 16 + vals.length);
  w.writeByte(info);
  w.writeBytes(bits);
  w.writeBytes(vals);
}

/** 把 RGBA 像素（不透明，忽略 alpha）编成标准 Baseline YCbCr 4:4:4 JPEG */
export function encodeJpeg(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
  quality = 85,
): Uint8Array {
  const yQuant = scaleQuantTable(STD_Y_QUANT, quality);
  const cQuant = scaleQuantTable(STD_C_QUANT, quality);
  const w = new BitWriter();

  // SOI + APP0 (JFIF 1.01)
  w.writeU16(0xffd8);
  w.writeU16(0xffe0);
  w.writeU16(16);
  w.writeBytes([0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);

  // 量化表
  writeDqt(w, 0, yQuant);
  writeDqt(w, 1, cQuant);

  // SOF0：8 位 Baseline DCT，3 通道 YCbCr 4:4:4
  w.writeU16(0xffc0);
  w.writeU16(17);
  w.writeByte(8);
  w.writeU16(height);
  w.writeU16(width);
  w.writeByte(3);
  w.writeBytes([1, 0x11, 0, 2, 0x11, 1, 3, 0x11, 1]);

  // Huffman 表
  writeDht(w, 0x00, DC_LUM_BITS, DC_LUM_VALS);
  writeDht(w, 0x10, AC_LUM_BITS, AC_LUM_VALS);
  writeDht(w, 0x01, DC_CHR_BITS, DC_CHR_VALS);
  writeDht(w, 0x11, AC_CHR_BITS, AC_CHR_VALS);

  // SOS
  w.writeU16(0xffda);
  w.writeU16(12);
  w.writeByte(3);
  w.writeBytes([1, 0x00, 2, 0x11, 3, 0x11]);
  w.writeBytes([0, 63, 0]);

  const yBlock = new Float64Array(64);
  const cbBlock = new Float64Array(64);
  const crBlock = new Float64Array(64);
  const tmp = new Float64Array(64);
  const coef = new Int32Array(64);
  let prevY = 0;
  let prevCb = 0;
  let prevCr = 0;

  const encodeBlock = (
    block: Float64Array,
    quant: Uint8Array,
    prevDc: number,
    dcHuff: HuffCode,
    acHuff: HuffCode,
  ): number => {
    // 2D 分离式 FDCT：先按行再按列
    for (let r = 0; r < 8; r++) {
      const rowOff = r * 8;
      for (let u = 0; u < 8; u++) {
        let sum = 0;
        const cOff = u * 8;
        for (let x = 0; x < 8; x++) sum += block[rowOff + x]! * DCT_COS[cOff + x]!;
        tmp[rowOff + u] = sum;
      }
    }
    for (let u = 0; u < 8; u++) {
      for (let v = 0; v < 8; v++) {
        let sum = 0;
        const cOff = v * 8;
        for (let y = 0; y < 8; y++) sum += tmp[y * 8 + u]! * DCT_COS[cOff + y]!;
        const idx = v * 8 + u;
        coef[idx] = Math.round(sum / quant[idx]!);
      }
    }

    // DC 差分编码
    const dc = coef[0]!;
    const diff = dc - prevDc;
    const dcCat = bitCategory(diff);
    w.putBits(dcHuff.code[dcCat.cat]!, dcHuff.size[dcCat.cat]!);
    if (dcCat.cat > 0) w.putBits(dcCat.bits, dcCat.cat);

    // AC 游程编码（Zig-Zag 顺序）
    let lastNonZero = 63;
    while (lastNonZero > 0 && coef[ZIGZAG[lastNonZero]!] === 0) lastNonZero--;
    if (lastNonZero === 0) {
      w.putBits(acHuff.code[0x00]!, acHuff.size[0x00]!);
      return dc;
    }
    let zeros = 0;
    for (let i = 1; i <= lastNonZero; i++) {
      const v = coef[ZIGZAG[i]!]!;
      if (v === 0) {
        zeros++;
        continue;
      }
      while (zeros >= 16) {
        w.putBits(acHuff.code[0xf0]!, acHuff.size[0xf0]!);
        zeros -= 16;
      }
      const acCat = bitCategory(v);
      const sym = (zeros << 4) | acCat.cat;
      w.putBits(acHuff.code[sym]!, acHuff.size[sym]!);
      w.putBits(acCat.bits, acCat.cat);
      zeros = 0;
    }
    if (lastNonZero < 63) w.putBits(acHuff.code[0x00]!, acHuff.size[0x00]!);
    return dc;
  };

  for (let by = 0; by < height; by += 8) {
    for (let bx = 0; bx < width; bx += 8) {
      for (let y = 0; y < 8; y++) {
        const sy = Math.min(by + y, height - 1);
        for (let x = 0; x < 8; x++) {
          const sx = Math.min(bx + x, width - 1);
          const p = (sy * width + sx) * 4;
          const r = rgba[p]!;
          const g = rgba[p + 1]!;
          const b = rgba[p + 2]!;
          const i = y * 8 + x;
          yBlock[i] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
          cbBlock[i] = -0.168736 * r - 0.331264 * g + 0.5 * b;
          crBlock[i] = 0.5 * r - 0.418688 * g - 0.081312 * b;
        }
      }
      prevY = encodeBlock(yBlock, yQuant, prevY, HUFF_DC_Y, HUFF_AC_Y);
      prevCb = encodeBlock(cbBlock, cQuant, prevCb, HUFF_DC_C, HUFF_AC_C);
      prevCr = encodeBlock(crBlock, cQuant, prevCr, HUFF_DC_C, HUFF_AC_C);
    }
  }

  w.flushBits();
  // EOI
  w.writeU16(0xffd9);
  return w.toBytes();
}
