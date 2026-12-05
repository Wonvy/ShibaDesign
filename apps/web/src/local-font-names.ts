import { chineseFamilyName, readFontDetails } from '@shiba/io';
import type { LocalFace, LocalFamily } from './local-fonts';

/**
 * 本机字体的中文名。系统只给英文家族名（"FZShuTi"），中文界面要显示"方正舒体"得读字体文件自己的名字表。
 *
 * 读一个文件要把整个字体读进来（系统的中文字体一个几十兆），所以：读到本机字体列表以后，在浏览器空闲时一个一个读，
 * 每个家族只读一个字体；读到的记在浏览器里（家族名 + PostScript 名 → 中文名，没有中文名的记空字符串），
 * 以后打开直接用，只读新装的字体。读到了中文名就通知（攒一会儿再通知，别每读一个就让字体菜单重列一次），
 * 字体来源把它当别名交给 FontManager：中文界面的字体列表显示中文名，按中文名、拼音搜得到，
 * 别的文件里写"方正舒体"也认得出。
 */

const KEY = 'shiba.localFontNames.v1';
/** 读到中文名以后最多攒这么久再通知 */
const NOTIFY_MS = 800;

/** 存的是"家族名 + PostScript 名"：同一个家族换了文件（升级了字体）PostScript 名一般不变，家族名变了重新读 */
function keyOf(family: LocalFamily, face: LocalFace): string {
  return `${family.name}\n${face.postscriptName}`;
}

/** 每个家族读哪个字体：最接近常规（400、正体）的那个 */
export function representativeFace(family: LocalFamily): LocalFace | null {
  let best: LocalFace | null = null;
  for (const face of family.faces) {
    const score = Math.abs(face.weight - 400) + (face.italic ? 1000 : 0);
    const bestScore = best ? Math.abs(best.weight - 400) + (best.italic ? 1000 : 0) : Infinity;
    if (score < bestScore) best = face;
  }
  return best;
}

export class LocalFontNames {
  /** 键见 keyOf → 中文名，没有中文名是空字符串 */
  private names: Map<string, string>;
  private listeners = new Set<() => void>();
  private running = false;
  private queued: { families: readonly LocalFamily[]; read: (postscriptName: string) => Promise<Uint8Array> } | null =
    null;
  private stopped = false;

  constructor(private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null = safeStorage()) {
    this.names = load(storage);
  }

  /** 这个家族的中文名；还没读到、没有中文名时 null */
  get(family: LocalFamily): string | null {
    const face = representativeFace(family);
    return (face && this.names.get(keyOf(family, face))) || null;
  }

  /** 读到中文名时通知 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * 把还没读过的家族都读一遍（后台，一个一个，空闲时读）。read 给出字体文件（可能是整个字体集合）。
   * 已经在读时，读完这一轮再按最新的列表读一轮
   */
  async scan(families: readonly LocalFamily[], read: (postscriptName: string) => Promise<Uint8Array>): Promise<void> {
    if (this.running) {
      this.queued = { families, read };
      return;
    }
    this.running = true;
    let found = false;
    let notifiedAt = Date.now();
    try {
      this.prune(families);
      for (const family of families) {
        if (this.stopped) break;
        const face = representativeFace(family);
        if (!face || this.names.has(keyOf(family, face))) continue;
        await idle();
        let bytes: Uint8Array;
        try {
          bytes = await read(face.postscriptName);
        } catch {
          // 读不出文件（权限收回了、字体被删了）：这次跳过，下次再试
          continue;
        }
        let chinese = '';
        try {
          chinese = chineseFamilyName(readFontDetails(bytes, face.postscriptName), family.name) ?? '';
        } catch {
          // 名字表读不了：当没有中文名，不再读
        }
        this.names.set(keyOf(family, face), chinese);
        if (chinese) found = true;
        if (found && Date.now() - notifiedAt > NOTIFY_MS) {
          this.save();
          this.notify();
          found = false;
          notifiedAt = Date.now();
        }
      }
    } finally {
      this.save();
      if (found) this.notify();
      this.running = false;
    }
    const next = this.queued;
    this.queued = null;
    if (next && !this.stopped) await this.scan(next.families, next.read);
  }

  /** 不再读（关掉编辑器时） */
  stop(): void {
    this.stopped = true;
  }

  /** 列表里已经没有的字体（卸载了）不再记着 */
  private prune(families: readonly LocalFamily[]): void {
    if (families.length === 0) return;
    const keep = new Set<string>();
    for (const family of families) {
      const face = representativeFace(family);
      if (face) keep.add(keyOf(family, face));
    }
    for (const key of [...this.names.keys()]) if (!keep.has(key)) this.names.delete(key);
  }

  private save(): void {
    try {
      this.storage?.setItem(KEY, JSON.stringify(Object.fromEntries(this.names)));
    } catch {
      // 存不了（隐私模式、满了）：下次打开再读一遍
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

function load(storage: Pick<Storage, 'getItem'> | null): Map<string, string> {
  try {
    const raw: unknown = JSON.parse(storage?.getItem(KEY) ?? 'null');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return new Map();
    const out = new Map<string, string>();
    for (const [key, value] of Object.entries(raw)) {
      // 存在浏览器里的也可能被改坏：只要字符串，名字不长
      if (typeof value === 'string' && value.length <= 128 && key.length <= 512) out.set(key, value);
    }
    return out;
  } catch {
    return new Map();
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** 等浏览器空闲（最多等两秒）；没有 requestIdleCallback 的浏览器（Safari）等一小会儿 */
function idle(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve(), { timeout: 2000 });
    else setTimeout(resolve, 30);
  });
}
