/**
 * 写 PSD 文件用的大端二进制流和 PackBits (RLE) 压缩。
 */

export class PsdBinaryWriter {
  private buf = new Uint8Array(4096);
  private view = new DataView(this.buf.buffer);
  private pos = 0;

  private ensure(extra: number): void {
    const need = this.pos + extra;
    if (need <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < need) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
    this.view = new DataView(this.buf.buffer);
  }

  get length(): number {
    return this.pos;
  }

  u8(v: number): this {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
    return this;
  }

  u16(v: number): this {
    this.ensure(2);
    this.view.setUint16(this.pos, v & 0xffff);
    this.pos += 2;
    return this;
  }

  i16(v: number): this {
    this.ensure(2);
    this.view.setInt16(this.pos, v);
    this.pos += 2;
    return this;
  }

  u32(v: number): this {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0);
    this.pos += 4;
    return this;
  }

  i32(v: number): this {
    this.ensure(4);
    this.view.setInt32(this.pos, v | 0);
    this.pos += 4;
    return this;
  }

  f64(v: number): this {
    this.ensure(8);
    this.view.setFloat64(this.pos, Number.isFinite(v) ? v : 0);
    this.pos += 8;
    return this;
  }

  ascii(s: string): this {
    this.ensure(s.length);
    for (let i = 0; i < s.length; i++) this.buf[this.pos++] = s.charCodeAt(i) & 0xff;
    return this;
  }

  bytes(data: Uint8Array): this {
    this.ensure(data.length);
    this.buf.set(data, this.pos);
    this.pos += data.length;
    return this;
  }

  zeros(count: number): this {
    if (count <= 0) return this;
    this.ensure(count);
    this.buf.fill(0, this.pos, this.pos + count);
    this.pos += count;
    return this;
  }

  padTo(align: number): this {
    const rem = this.pos % align;
    if (rem !== 0) this.zeros(align - rem);
    return this;
  }

  /** 预留 4 字节长度占位，写完回调内容后回填长度 */
  section(align: number, fn: () => void): this {
    const lenAt = this.pos;
    this.u32(0);
    const start = this.pos;
    fn();
    this.padTo(align);
    this.view.setUint32(lenAt, (this.pos - start) >>> 0);
    return this;
  }

  done(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

/** PackBits 压缩一行：3 个及以上相同字节压成重复段，其余照抄 */
export function packBitsRow(row: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  const n = row.length;
  while (i < n) {
    let run = 1;
    while (i + run < n && run < 128 && row[i + run] === row[i]) run++;
    if (run >= 3) {
      out.push((257 - run) & 0xff, row[i]!);
      i += run;
      continue;
    }
    const litStart = i;
    while (i < n && i - litStart < 128) {
      let rep = 1;
      while (i + rep < n && rep < 3 && row[i + rep] === row[i]) rep++;
      if (rep >= 3) break;
      i++;
    }
    const len = i - litStart;
    out.push(len - 1);
    for (let k = litStart; k < i; k++) out.push(row[k]!);
  }
  return Uint8Array.from(out);
}

/** 单通道编码：优先 PackBits，不比原数据小时退回不压缩 */
export function encodeChannel(plane: Uint8Array, width: number, height: number): Uint8Array {
  const rawSize = width * height;
  if (rawSize === 0 || plane.length < rawSize) {
    return new PsdBinaryWriter().u16(0).done();
  }
  const rows: Uint8Array[] = [];
  let packedBodyLen = 0;
  for (let y = 0; y < height; y++) {
    const packed = packBitsRow(plane.subarray(y * width, (y + 1) * width));
    rows.push(packed);
    packedBodyLen += packed.length;
  }
  const w = new PsdBinaryWriter();
  if (height * 2 + packedBodyLen < rawSize) {
    w.u16(1);
    for (const r of rows) w.u16(r.length);
    for (const r of rows) w.bytes(r);
  } else {
    w.u16(0).bytes(plane.subarray(0, rawSize));
  }
  return w.done();
}

/** 合并图像的各通道编码：先所有通道所有行的长度表，再所有压缩行 */
export function encodeMergedChannels(planes: readonly Uint8Array[], width: number, height: number): Uint8Array {
  const rows: Uint8Array[] = [];
  let totalPacked = 0;
  const rawTotal = planes.length * width * height;
  for (const plane of planes) {
    for (let y = 0; y < height; y++) {
      const packed = packBitsRow(plane.subarray(y * width, (y + 1) * width));
      rows.push(packed);
      totalPacked += packed.length;
    }
  }
  const w = new PsdBinaryWriter();
  if (rows.length * 2 + totalPacked < rawTotal) {
    w.u16(1);
    for (const r of rows) w.u16(r.length);
    for (const r of rows) w.bytes(r);
  } else {
    w.u16(0);
    for (const p of planes) w.bytes(p.subarray(0, width * height));
  }
  return w.done();
}
