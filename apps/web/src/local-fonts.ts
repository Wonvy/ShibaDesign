import { extractFace, findFaceIndex, outlineFormat, parseFontStyle } from '@shiba/io';

/**
 * 本机字体：用户电脑上装的字体（系统自带的苹方、微软雅黑，用户自己装的字体）。
 *
 * 浏览器里靠 Local Font Access（`window.queryLocalFonts`，只有 Chrome、Edge 这类 Chromium 内核的浏览器有）：
 * 第一次要用户点一下、在浏览器的弹框里允许；允许过以后每次打开直接读。桌面版的主进程直接给了这个权限，打开就能用。
 * Safari、Firefox 没有这个接口，只能用随应用带的字体和加进文档的字体文件。
 *
 * 系统只给每个字体的家族名、样式名和 PostScript 名，字体文件要用到时才读（blob()）。按家族分好组，
 * 由 font-sources.ts 登记进 FontManager。
 */

/**
 * 本机字体的轮廓排版引擎画不了（macOS 26 的苹方用的是苹果自己的 hvgl 格式，只有位图的表情字体也是）：
 * 读字体文件时发现了就抛它，字体来源记下这个家族用不了，当缺字体处理
 */
export class UnsupportedFontError extends Error {}

/** 系统给的一个本机字体（Local Font Access 的 FontData） */
export interface LocalFontData {
  family: string;
  fullName: string;
  postscriptName: string;
  style: string;
  blob(): Promise<Blob>;
}

declare global {
  interface Window {
    queryLocalFonts?: (options?: { postscriptNames?: string[] }) => Promise<LocalFontData[]>;
  }
}

/** 一个家族里的一个字体 */
export interface LocalFace {
  postscriptName: string;
  style: string;
  weight: number;
  italic: boolean;
}

export interface LocalFamily {
  name: string;
  faces: LocalFace[];
}

/**
 * 系统给的字体列表 → 家族。样式名里字重、斜体以外的词（"Condensed"）并进家族名（见 io 的 parseFontStyle），
 * 同一个家族里同样字重和正斜体的有好几个时（"Regular" 和 "Book"）留样式名短的那个。
 * 名字以点开头的是系统界面专用的隐藏字体，LastResort 是画缺字方框的，都不要
 */
export function groupLocalFonts(list: readonly Pick<LocalFontData, 'family' | 'style' | 'postscriptName'>[]) {
  const families = new Map<string, Map<string, LocalFace>>();
  for (const font of list) {
    const family = font.family.trim();
    if (!family || family.startsWith('.') || /^lastresort$/i.test(family) || !font.postscriptName) continue;
    const style = parseFontStyle(font.style || 'Regular');
    const name =
      style.variant && !family.toLowerCase().endsWith(style.variant.toLowerCase())
        ? `${family} ${style.variant}`
        : family;
    let faces = families.get(name);
    if (!faces) families.set(name, (faces = new Map()));
    const key = `${style.weight}${style.italic ? 'i' : ''}`;
    const existing = faces.get(key);
    if (existing && existing.style.length <= font.style.length) continue;
    faces.set(key, {
      postscriptName: font.postscriptName,
      style: font.style,
      weight: style.weight,
      italic: style.italic,
    });
  }
  return [...families]
    .map(([name, faces]): LocalFamily => ({
      name,
      faces: [...faces.values()].sort((a, b) => a.weight - b.weight || Number(a.italic) - Number(b.italic)),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * 能不能用本机字体：
 * - unsupported：浏览器没有这个接口
 * - prompt：要用户点一下按钮、在浏览器的弹框里允许
 * - denied：用户拒绝过（要去浏览器的网站设置里改）
 * - loading：正在读列表
 * - ready：读好了
 * - failed：读的时候出错
 */
export type LocalFontsState = 'unsupported' | 'prompt' | 'denied' | 'loading' | 'ready' | 'failed';

export class LocalFonts {
  private _state: LocalFontsState = 'unsupported';
  private listeners = new Set<() => void>();
  private data = new Map<string, LocalFontData>();
  private _families: LocalFamily[] = [];
  private settle: (() => void) | null = null;
  /** 第一次决定下来（读好了、或者确定读不了）时完成：打开文件后查缺字体要等它 */
  readonly settled: Promise<void>;

  constructor() {
    this.settled = new Promise((resolve) => (this.settle = resolve));
  }

  get state(): LocalFontsState {
    return this._state;
  }

  /** 读到的本机字体，按家族分好组 */
  get families(): readonly LocalFamily[] {
    return this._families;
  }

  /** 状态变了、读到了字体列表时通知 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 启动时调用：问一下权限，允许过就直接读 */
  async init(): Promise<void> {
    if (typeof window === 'undefined' || typeof window.queryLocalFonts !== 'function') {
      this.set('unsupported');
      return;
    }
    let permission: PermissionState = 'prompt';
    try {
      permission = (await navigator.permissions.query({ name: 'local-fonts' as PermissionName })).state;
    } catch {
      // 不认这个权限名的浏览器：当作要问
    }
    if (permission === 'granted') await this.load();
    else this.set(permission === 'denied' ? 'denied' : 'prompt');
  }

  /** 用户点了"使用本机字体"：要在点击的处理函数里调用，浏览器才会弹出询问 */
  async request(): Promise<void> {
    if (this._state === 'unsupported' || this._state === 'loading') return;
    await this.load();
  }

  /** 读一个本机字体所在的整个文件（可能是字体集合 .ttc，没拆开）：读名字表用 */
  async readFile(postscriptName: string): Promise<Uint8Array> {
    const data = this.data.get(postscriptName);
    if (!data) throw new Error(`no local font ${postscriptName}`);
    return new Uint8Array(await (await data.blob()).arrayBuffer());
  }

  /** 读一个本机字体的文件。系统给的常常是整个字体集合（.ttc），拆出要的那一个 */
  async loadFace(postscriptName: string): Promise<ArrayBuffer> {
    const bytes = await this.readFile(postscriptName);
    const index = findFaceIndex(bytes, postscriptName);
    const face = extractFace(bytes, Math.max(0, index));
    if (!outlineFormat(face)) throw new UnsupportedFontError(`no supported outlines in ${postscriptName}`);
    return face.byteOffset === 0 && face.byteLength === face.buffer.byteLength
      ? (face.buffer as ArrayBuffer)
      : (face.slice().buffer as ArrayBuffer);
  }

  private async load(): Promise<void> {
    this.set('loading');
    try {
      const list = await window.queryLocalFonts!();
      this.data = new Map(list.map((font) => [font.postscriptName, font]));
      this._families = groupLocalFonts(list);
      this.set('ready');
    } catch (error) {
      // 用户在弹框里拒绝了、或者没有在点击里调用
      const denied =
        error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError');
      if (!denied) console.warn('[shiba] 读本机字体失败', error);
      this.set(denied ? 'denied' : 'failed');
    }
  }

  private set(state: LocalFontsState): void {
    this._state = state;
    // 要用户点按钮的也算决定下来了：不会自己读到
    if (state !== 'loading') this.settle?.();
    for (const listener of [...this.listeners]) listener();
  }
}
