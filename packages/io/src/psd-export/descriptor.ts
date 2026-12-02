import { PsdBinaryWriter } from './binary';

/**
 * 写 PSD 的 ActionDescriptor（二进制大端）和 EngineData（PostScript 式文本）。
 */

export type DescVal =
  | ['doub', number]
  | ['UntF', string, number]
  | ['TEXT', string]
  | ['enum', string, string]
  | ['long', number]
  | ['bool', boolean]
  | ['Objc', string, Record<string, DescVal>, string?]
  | ['VlLs', DescVal[]]
  | ['tdta', Uint8Array];

function writeKey(w: PsdBinaryWriter, key: string): void {
  if (key.length === 4) {
    w.u32(0).ascii(key);
  } else {
    w.u32(key.length).ascii(key);
  }
}

function writeUnicode(w: PsdBinaryWriter, text: string): void {
  // Photoshop ActionDescriptor 的 TEXT 与类名长度包含末尾的 UTF-16 NUL 终止符
  w.u32(text.length + 1);
  for (let i = 0; i < text.length; i++) w.u16(text.charCodeAt(i));
  w.u16(0);
}

function writeValue(w: PsdBinaryWriter, val: DescVal): void {
  w.ascii(val[0]);
  switch (val[0]) {
    case 'doub':
      w.f64(val[1]);
      break;
    case 'UntF':
      w.ascii(val[1]).f64(val[2]);
      break;
    case 'TEXT':
      writeUnicode(w, val[1]);
      break;
    case 'enum':
      writeKey(w, val[1]);
      writeKey(w, val[2]);
      break;
    case 'long':
      w.i32(val[1]);
      break;
    case 'bool':
      w.u8(val[1] ? 1 : 0);
      break;
    case 'Objc':
      writeDescriptor(w, val[1], val[2], val[3] ?? '');
      break;
    case 'VlLs':
      w.u32(val[1].length);
      for (const item of val[1]) writeValue(w, item);
      break;
    case 'tdta':
      w.u32(val[1].length).bytes(val[1]);
      break;
  }
}

export function writeDescriptor(w: PsdBinaryWriter, cls: string, items: Record<string, DescVal>, className = ''): void {
  writeUnicode(w, className);
  writeKey(w, cls);
  const entries = Object.entries(items);
  w.u32(entries.length);
  for (const [key, val] of entries) {
    writeKey(w, key);
    writeValue(w, val);
  }
}

export function versionedDescriptor(cls: string, items: Record<string, DescVal>, prefixU32?: number): Uint8Array {
  const w = new PsdBinaryWriter();
  if (prefixU32 !== undefined) w.u32(prefixU32);
  w.u32(16);
  writeDescriptor(w, cls, items);
  return w.done();
}

export function rgbDesc(r: number, g: number, b: number): DescVal {
  return [
    'Objc',
    'RGBC',
    {
      'Rd  ': ['doub', Math.max(0, Math.min(255, r * 255))],
      'Grn ': ['doub', Math.max(0, Math.min(255, g * 255))],
      'Bl  ': ['doub', Math.max(0, Math.min(255, b * 255))],
    },
  ];
}

// ───────────── EngineData 序列化 ─────────────

export class EngineSymbol {
  constructor(readonly name: string) {}
}

/** 显式标明是 EngineData 浮点数，序列化时必定带上小数点（如 1.0），避免被 CoolType 当成整数拒收 */
export class EngineFloat {
  constructor(readonly value: number) {}
}

export function engineFloat(value: number): EngineFloat {
  return new EngineFloat(value);
}

export type EngineOut =
  number | boolean | string | EngineFloat | EngineSymbol | EngineOut[] | { [key: string]: EngineOut };

/** 把 EngineData 结构写成带 UTF-16BE 字符串的 PostScript 式字节流 */
export function writeEngineData(root: EngineOut): Uint8Array {
  const out: number[] = [];
  const pushAscii = (s: string): void => {
    for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i) & 0xff);
  };
  const pushString = (s: string): void => {
    out.push(0x28); // (
    const raw: number[] = [0xfe, 0xff];
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      raw.push(code >> 8, code & 0xff);
    }
    for (const b of raw) {
      if (b === 0x28 || b === 0x29 || b === 0x5c) out.push(0x5c);
      out.push(b);
    }
    out.push(0x29); // )
  };
  const write = (v: EngineOut, indent: string): void => {
    if (v instanceof EngineFloat) {
      if (!Number.isFinite(v.value)) {
        pushAscii('0.0');
      } else {
        const rounded = Math.round(v.value * 100000) / 100000;
        const normalized = Object.is(rounded, -0) ? 0 : rounded;
        const text = String(normalized);
        pushAscii(text.includes('.') ? text : `${text}.0`);
      }
      return;
    }
    if (typeof v === 'number') {
      pushAscii(Number.isFinite(v) ? String(Math.round(v)) : '0');
      return;
    }
    if (typeof v === 'boolean') {
      pushAscii(v ? 'true' : 'false');
      return;
    }
    if (typeof v === 'string') {
      pushString(v);
      return;
    }
    if (v instanceof EngineSymbol) {
      pushAscii(`/${v.name}`);
      return;
    }
    if (Array.isArray(v)) {
      if (v.length === 0) {
        pushAscii('[ ]');
        return;
      }
      pushAscii('[ ');
      for (let i = 0; i < v.length; i++) {
        if (i > 0) pushAscii(' ');
        write(v[i]!, indent);
      }
      pushAscii(' ]');
      return;
    }
    const entries = Object.entries(v);
    if (entries.length === 0) {
      pushAscii('<< >>');
      return;
    }
    const next = `${indent}\t`;
    pushAscii(`\n${indent}<<\n`);
    for (const [k, item] of entries) {
      pushAscii(`${next}/${k} `);
      write(item, next);
      pushAscii('\n');
    }
    pushAscii(`${indent}>>`);
  };
  write(root, '');
  pushAscii('\n');
  return Uint8Array.from(out);
}
