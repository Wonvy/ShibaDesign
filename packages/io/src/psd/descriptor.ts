/**
 * PSD 里的两种结构化数据（#198）：
 *
 * 描述符（Photoshop 的 ActionDescriptor）：文字图层（TySh）、图层样式（lfx2）、填充图层（SoCo、GdFl）、形状的描边（vstk）
 * 都用它。二进制、大端：类名（Unicode）、类 id、项数，每项一个键、一个四字符的类型和值（数、单位数、字、枚举、布尔、
 * 子描述符、列表、原始数据……）。读成普通的对象：键 → 值，子描述符带着 _class。
 *
 * EngineData：文字图层的排版数据（字体、字号、颜色、每段字的样式、段落对齐），是一段 PostScript 式的文本：
 * << /键 值 >> 是字典，[ ] 是数组，/名字，数，true / false，( ) 里是字（UTF-16 大端，开头 FE FF，\ 转义）。
 *
 * 都是不可信的输入：越界、层数太深、项数太多时抛错，调用方当成读不了（文字图层退回成图片）
 */

export type DescriptorValue =
  | number
  | string
  | boolean
  | DescriptorObject
  | DescriptorValue[]
  | { unit: string; value: number }
  | { enum: string; type: string }
  | Uint8Array;

export interface DescriptorObject {
  _class: string;
  [key: string]: DescriptorValue;
}

const MAX_DEPTH = 32;
const MAX_ITEMS = 100_000;

export class DescriptorReader {
  private view: DataView;
  private items = 0;
  constructor(
    readonly bytes: Uint8Array,
    public at = 0,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  private need(n: number): void {
    if (n < 0 || this.at + n > this.bytes.length) throw new Error('descriptor: unexpected end');
  }
  u8(): number {
    this.need(1);
    return this.bytes[this.at++]!;
  }
  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.at);
    this.at += 2;
    return v;
  }
  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.at);
    this.at += 4;
    return v;
  }
  i32(): number {
    this.need(4);
    const v = this.view.getInt32(this.at);
    this.at += 4;
    return v;
  }
  f64(): number {
    this.need(8);
    const v = this.view.getFloat64(this.at);
    this.at += 8;
    return v;
  }
  ascii(n: number): string {
    this.need(n);
    const s = String.fromCharCode(...this.bytes.subarray(this.at, this.at + n));
    this.at += n;
    return s;
  }
  take(n: number): Uint8Array {
    this.need(n);
    const out = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
  /** Unicode 字符串：字数（u32），每个字两个字节 */
  unicode(): string {
    const n = this.u32();
    if (n > 1_000_000) throw new Error('descriptor: string too long');
    this.need(n * 2);
    let s = '';
    for (let i = 0; i < n; i++) s += String.fromCharCode(this.u16());
    return s.replace(/\0+$/, '');
  }
  /** 键：长度为 0 时是四个字符，不然是这么长的字 */
  key(): string {
    const n = this.u32();
    if (n > 10_000) throw new Error('descriptor: key too long');
    return this.ascii(n === 0 ? 4 : n);
  }

  descriptor(depth = 0): DescriptorObject {
    if (depth > MAX_DEPTH) throw new Error('descriptor: too deep');
    this.unicode(); // 类名（给人看的）
    const out: DescriptorObject = { _class: this.key() };
    const count = this.u32();
    if (count > MAX_ITEMS) throw new Error('descriptor: too many items');
    for (let i = 0; i < count; i++) {
      const key = this.key();
      out[key] = this.value(this.ascii(4), depth);
    }
    return out;
  }

  private value(type: string, depth: number): DescriptorValue {
    if (++this.items > MAX_ITEMS) throw new Error('descriptor: too many items');
    switch (type) {
      case 'Objc':
      case 'GlbO':
        return this.descriptor(depth + 1);
      case 'VlLs': {
        const n = this.u32();
        if (n > MAX_ITEMS) throw new Error('descriptor: list too long');
        const list: DescriptorValue[] = [];
        for (let i = 0; i < n; i++) list.push(this.value(this.ascii(4), depth + 1));
        return list;
      }
      case 'doub':
        return this.f64();
      case 'UntF':
        return { unit: this.ascii(4), value: this.f64() };
      case 'UnFl': {
        const unit = this.ascii(4);
        const n = this.u32();
        if (n > MAX_ITEMS) throw new Error('descriptor: list too long');
        const list: DescriptorValue[] = [];
        for (let i = 0; i < n; i++) list.push({ unit, value: this.f64() });
        return list;
      }
      case 'TEXT':
        return this.unicode();
      case 'enum':
        return { type: this.key(), enum: this.key() };
      case 'long':
        return this.i32();
      case 'comp': {
        const high = this.i32();
        const low = this.u32();
        return high * 4294967296 + low;
      }
      case 'bool':
        return this.u8() !== 0;
      case 'type':
      case 'GlbC':
        this.unicode();
        return this.key();
      case 'alis':
      case 'tdta':
      case 'Pth ':
        return this.take(this.u32());
      case 'obj ':
        return this.reference();
      default:
        throw new Error(`descriptor: unknown type ${type}`);
    }
  }

  /** 引用（很少见）：读过去，只留类型名 */
  private reference(): DescriptorValue {
    const n = this.u32();
    if (n > MAX_ITEMS) throw new Error('descriptor: reference too long');
    for (let i = 0; i < n; i++) {
      const kind = this.ascii(4);
      switch (kind) {
        case 'prop':
          this.unicode();
          this.key();
          this.key();
          break;
        case 'Clss':
          this.unicode();
          this.key();
          break;
        case 'Enmr':
          this.unicode();
          this.key();
          this.key();
          this.key();
          break;
        case 'rele':
          this.unicode();
          this.key();
          this.u32();
          break;
        case 'Idnt':
        case 'indx':
          this.u32();
          break;
        case 'name':
          this.unicode();
          this.key();
          this.unicode();
          break;
        default:
          throw new Error('descriptor: unknown reference');
      }
    }
    return 'reference';
  }
}

/** 版本号（u32，16）加一个描述符 */
export function readVersionedDescriptor(bytes: Uint8Array, at = 0): DescriptorObject {
  const r = new DescriptorReader(bytes, at);
  if (r.u32() !== 16) throw new Error('descriptor: version');
  return r.descriptor();
}

// ───────────── 取值的小工具 ─────────────

export function num(v: DescriptorValue | undefined, fallback = 0): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  if (v && typeof v === 'object' && 'value' in v && typeof v.value === 'number')
    return Number.isFinite(v.value) ? v.value : fallback;
  return fallback;
}

export function obj(v: DescriptorValue | undefined): DescriptorObject | null {
  return v && typeof v === 'object' && !Array.isArray(v) && '_class' in v ? (v as DescriptorObject) : null;
}

export function enumOf(v: DescriptorValue | undefined): string | null {
  return v && typeof v === 'object' && !Array.isArray(v) && 'enum' in v ? (v.enum as string) : null;
}

/** 颜色描述符（RGBC：Rd、Grn、Bl 是 0–255；Grsc：Gry 是 0–100；CMYC 粗略换）→ 0–1 */
export function colorOf(v: DescriptorValue | undefined): { r: number; g: number; b: number } | null {
  const c = obj(v);
  if (!c) return null;
  if ('Rd  ' in c) return { r: num(c['Rd  ']) / 255, g: num(c['Grn ']) / 255, b: num(c['Bl  ']) / 255 };
  if ('redFloat' in c) return { r: num(c.redFloat), g: num(c.greenFloat), b: num(c.blueFloat) };
  if ('Gry ' in c) {
    const g = 1 - num(c['Gry ']) / 100;
    return { r: g, g, b: g };
  }
  if ('Cyn ' in c) {
    const k = 1 - num(c.Blck) / 100;
    return { r: (1 - num(c['Cyn ']) / 100) * k, g: (1 - num(c.Mgnt) / 100) * k, b: (1 - num(c['Ylw ']) / 100) * k };
  }
  return null;
}

// ───────────── EngineData ─────────────

export type EngineValue = number | boolean | string | EngineValue[] | { [key: string]: EngineValue };

/** 读 EngineData。字是 UTF-16 大端（开头 FE FF）时按它解，不然按单字节 */
export function parseEngineData(bytes: Uint8Array): EngineValue {
  let at = 0;
  let depth = 0;
  let count = 0;
  const isSpace = (c: number) => c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x00;
  const isDelim = (c: number) =>
    isSpace(c) || c === 0x2f || c === 0x5b || c === 0x5d || c === 0x3c || c === 0x3e || c === 0x28;
  const skipSpace = () => {
    while (at < bytes.length && isSpace(bytes[at]!)) at++;
  };
  const word = (): string => {
    const start = at;
    while (at < bytes.length && !isDelim(bytes[at]!)) at++;
    return String.fromCharCode(...bytes.subarray(start, at));
  };
  const string = (): string => {
    // 已经在 "(" 后面：读到没转义的 ")"，反斜杠转义下一个字节
    const raw: number[] = [];
    while (at < bytes.length) {
      const c = bytes[at++]!;
      if (c === 0x5c && at < bytes.length) {
        raw.push(bytes[at++]!);
        continue;
      }
      if (c === 0x29) break;
      raw.push(c);
      if (raw.length > 10_000_000) throw new Error('engine data: string too long');
    }
    if (raw[0] === 0xfe && raw[1] === 0xff) {
      let s = '';
      for (let i = 2; i + 1 < raw.length; i += 2) s += String.fromCharCode((raw[i]! << 8) | raw[i + 1]!);
      return s;
    }
    return String.fromCharCode(...raw);
  };
  const value = (): EngineValue => {
    if (++count > 2_000_000) throw new Error('engine data: too many values');
    skipSpace();
    const c = bytes[at];
    if (c === undefined) throw new Error('engine data: unexpected end');
    if (c === 0x3c && bytes[at + 1] === 0x3c) {
      at += 2;
      if (++depth > 64) throw new Error('engine data: too deep');
      const dict: { [key: string]: EngineValue } = {};
      for (;;) {
        skipSpace();
        if (at >= bytes.length) throw new Error('engine data: unexpected end');
        if (bytes[at] === 0x3e && bytes[at + 1] === 0x3e) {
          at += 2;
          break;
        }
        if (bytes[at] !== 0x2f) throw new Error('engine data: expected key');
        at++;
        const key = word();
        dict[key] = value();
      }
      depth--;
      return dict;
    }
    if (c === 0x5b) {
      at++;
      if (++depth > 64) throw new Error('engine data: too deep');
      const list: EngineValue[] = [];
      for (;;) {
        skipSpace();
        if (at >= bytes.length) throw new Error('engine data: unexpected end');
        if (bytes[at] === 0x5d) {
          at++;
          break;
        }
        list.push(value());
      }
      depth--;
      return list;
    }
    if (c === 0x28) {
      at++;
      return string();
    }
    if (c === 0x2f) {
      at++;
      return word();
    }
    const w = word();
    if (w === 'true') return true;
    if (w === 'false') return false;
    const n = Number(w);
    if (w === '' || !Number.isFinite(n)) throw new Error(`engine data: bad token ${w.slice(0, 20)}`);
    return n;
  };
  skipSpace();
  return value();
}

/** 按路径取 EngineData 里的值 */
export function engine(v: EngineValue | undefined, ...keys: (string | number)[]): EngineValue | undefined {
  let at: EngineValue | undefined = v;
  for (const key of keys) {
    if (at === undefined || typeof at !== 'object') return undefined;
    at = Array.isArray(at)
      ? typeof key === 'number'
        ? at[key]
        : undefined
      : (at as Record<string, EngineValue>)[String(key)];
  }
  return at;
}
