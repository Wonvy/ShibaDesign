import type { DesktopClipboardImage } from '../../web/src/desktop/bridge';

/**
 * 桌面端原生剪贴板图片读取逻辑（不依赖 Electron，可在 Node 里直接单测）。
 *
 * Windows 上从微信/QQ/浏览器/WPS/截图工具复制图片后，第一次按 Ctrl+V 时常遇到：
 * 1. 源程序使用延迟渲染（Delayed Rendering），第一次请求时位图还没生成完；
 * 2. Windows 剪贴板全局锁（OpenClipboard）短暂被源程序或剪贴板历史管理器占用；
 * 3. 从资源管理器复制图片文件时，剪贴板里放的是 FileNameW / CF_HDROP，而不是位图。
 *
 * 这里按短退避（0ms → 50ms → 100ms → 180ms）重试读取原生剪贴板图片，并兜底读取剪贴板里的本地图片文件路径。
 */

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
};

export const MAX_CLIPBOARD_IMAGE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_RETRY_DELAYS = [0, 50, 100, 180] as const;

/** 跨平台取路径最后一段文件名（同时识别 / 和 \，避免在 Linux 上解析 Windows 路径时拿到整串路径） */
export function fileBaseName(filePath: string): string {
  const parts = filePath.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

export function imageMimeForPath(filePath: string): string | null {
  const base = fileBaseName(filePath);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return null;
  const ext = base.slice(dot).toLowerCase();
  return IMAGE_MIME_BY_EXT[ext] ?? null;
}

/** 解析 Windows 剪贴板 FileNameW（UTF-16LE，以 \0 结尾）中的本地文件路径 */
export function parseWindowsFileNameW(buffer: Uint8Array): string | null {
  if (buffer.byteLength < 2) return null;
  const decoded = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength).toString('ucs2');
  const first = decoded.split('\0')[0]?.trim();
  return first ? first : null;
}

/** 解析 macOS/Linux 剪贴板中的 file:// URL（public.file-url / text/uri-list） */
export function parseFileUrlPath(buffer: Uint8Array): string | null {
  if (buffer.byteLength === 0) return null;
  const raw = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength).toString('utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.replace(/\0/g, '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    try {
      const url = new URL(trimmed);
      if (url.protocol !== 'file:') continue;
      const p = decodeURIComponent(url.pathname);
      // Windows 上 file:///C:/foo pathname 开头多一个 /
      return /^\/[A-Za-z]:\//.test(p) ? p.slice(1) : p;
    } catch {
      continue;
    }
  }
  return null;
}

export interface ClipboardReaderDeps {
  availableFormats(): string[];
  readNativePng(): Uint8Array | null;
  readClipboardFilePath(): string | null;
  readFileBytes(filePath: string): Promise<Uint8Array | null>;
  sleep?: (ms: number) => Promise<void>;
  delays?: readonly number[];
  log?: (level: 'info' | 'warn', message: string, detail?: unknown) => void;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function readClipboardImageWithRetry(deps: ClipboardReaderDeps): Promise<DesktopClipboardImage | null> {
  const sleep = deps.sleep ?? defaultSleep;
  const delays = deps.delays ?? DEFAULT_RETRY_DELAYS;

  for (let i = 0; i < delays.length; i++) {
    const wait = delays[i]!;
    if (wait > 0) await sleep(wait);
    const attempt = i + 1;
    const formats = deps.availableFormats();

    // 1. 优先读原生位图（转 PNG）
    const png = deps.readNativePng();
    if (png && png.byteLength > 0 && png.byteLength <= MAX_CLIPBOARD_IMAGE_BYTES) {
      deps.log?.('info', 'native clipboard image read', { attempt, bytes: png.byteLength, formats });
      return { bytes: png, mime: 'image/png', name: 'image.png', source: 'nativeImage', attempts: attempt };
    }

    // 2. 兜底读剪贴板里指向的本地图片文件（资源管理器复制图片 / 微信复制图片文件等）
    const filePath = deps.readClipboardFilePath();
    if (filePath) {
      const mime = imageMimeForPath(filePath);
      if (mime) {
        const bytes = await deps.readFileBytes(filePath);
        if (bytes && bytes.byteLength > 0 && bytes.byteLength <= MAX_CLIPBOARD_IMAGE_BYTES) {
          const name = fileBaseName(filePath) || 'image.png';
          deps.log?.('info', 'clipboard image file read', { attempt, bytes: bytes.byteLength, mime, name, formats });
          return { bytes, mime, name, source: 'filePath', attempts: attempt };
        }
      }
    }

    deps.log?.('warn', 'clipboard image empty on attempt', { attempt, formats, hasFilePath: Boolean(filePath) });
  }

  return null;
}
