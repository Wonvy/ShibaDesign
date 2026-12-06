import path from 'node:path';
import { DESKTOP_FILE_ROUTE, DESKTOP_FONT_ROUTE, DESKTOP_LINK_ROUTE } from '../../web/src/desktop/bridge';

/**
 * 桌面版里界面的网址：app://shiba/…，对应到安装包里的 web 文件夹（就是 apps/web 构建出来的那一份）。
 * 不用 file://：那样每个文件都是不同的来源，取不了 WASM、开不了 Worker，本地草稿用的 OPFS 和 IndexedDB 也不能用。
 * 自己的协议登记成"标准、安全"的以后，和 https 网站一样对待。
 *
 * 这个文件不依赖 Electron，在 Node 里单测。
 */
export const APP_SCHEME = 'app';
export const APP_HOST = 'shiba';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
export const APP_URL = `${APP_ORIGIN}/`;
/** 系统交给我们打开的文件，网页按令牌从这里读（见 file-tokens.ts）：app://shiba/.file/<令牌> */
export const FILE_ROUTE = DESKTOP_FILE_ROUTE;
/** 链接的图片的原图，按链接的令牌读：app://shiba/.link/<令牌> */
export const LINK_ROUTE = DESKTOP_LINK_ROUTE;
/** 外部字体管理器传入的字体文件，按只读令牌读：app://shiba/.font/<令牌> */
export const FONT_ROUTE = DESKTOP_FONT_ROUTE;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  // WASM 的类型不对的话，浏览器不肯边下边编译（WebAssembly.instantiateStreaming 会报错）
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
};

/** 按扩展名给的内容类型；不认识的（模型、字符映射表、色彩配置）按二进制数据发 */
export function contentType(file: string): string {
  return TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * 每个响应都带的头：
 * - 跨源隔离的两个头（和 apps/web/vite.config.ts 的 ISOLATION_HEADERS 一样）：页面有了 SharedArrayBuffer，去背景才能多线程跑
 * - 只许同源的页面嵌入这些文件，不按内容猜类型
 */
export const RESPONSE_HEADERS: Readonly<Record<string, string>> = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * 界面页面的内容安全策略（#214，只加在 HTML 上；Worker 的脚本、图片这些不带）：
 * - 脚本只能是自己的文件，WebAssembly 可以编译（渲染引擎、去背景的模型），不许 eval、内联脚本、别处的脚本
 * - 样式允许内联（界面里不少地方直接写 style）
 * - 图片、字体、声音视频、fetch 可以是自己的文件、data: 和 blob:（用户的图片、本机字体、录音都是 blob）
 * - Worker 可以是自己的文件和 blob:；不许 iframe、插件、改 <base>、提交表单
 * 弹出的空白窗口（演讲者视图、拖出去的面板）是 about:blank，继承主窗口的策略
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  // 右栏的"图片"和"图标"选项卡要连的几个网站：免费商用图片的几个源（apps/web/src/photos/providers.ts 的
  // photoHosts()）和在线开源图标库（api.iconify.design）。只放开这些，别的一概连不出去；
  // 那边加了新的源，这里也要加
  `connect-src 'self' data: blob: https://api.openverse.org https://pixabay.com https://cdn.pixabay.com https://api.pexels.com https://*.pexels.com https://api.unsplash.com https://*.unsplash.com https://api.flickr.com https://*.staticflickr.com https://commons.wikimedia.org https://upload.wikimedia.org https://thumb.wikimedia.org https://api.si.edu https://ids.si.edu https://api.iconify.design`,
  "worker-src 'self' blob:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

/** 是不是我们自己的界面的网址（app://shiba/…，或者开发时的开发服务器） */
export function isAppUrl(url: string, devOrigin: string | null = null): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === `${APP_SCHEME}:` && parsed.host === APP_HOST) return true;
    return devOrigin !== null && parsed.origin === devOrigin;
  } catch {
    return false;
  }
}

/** 网址里要读的是哪个令牌的文件；不是读文件的网址时是 null */
export function fileTokenOf(url: string): string | null {
  return routeTokenOf(url, FILE_ROUTE);
}

/** 网址里要读的是哪个链接的原图；不是读原图的网址时是 null */
export function linkTokenOf(url: string): string | null {
  return routeTokenOf(url, LINK_ROUTE);
}

/** 网址里要读的是哪个外部字体文件；不是读字体的网址时是 null */
export function fontTokenOf(url: string): string | null {
  return routeTokenOf(url, FONT_ROUTE);
}

function routeTokenOf(url: string, route: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== `${APP_SCHEME}:` || parsed.host !== APP_HOST) return null;
    if (!parsed.pathname.startsWith(route)) return null;
    const token = decodeURIComponent(parsed.pathname.slice(route.length));
    return /^[\w-]{8,64}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

/**
 * 网址对应到界面文件夹（root）里的哪个文件。目录的网址给 index.html。
 * 不是我们的网址、写得不对、想借 .. 跳到文件夹外面的，一律是 null（当作找不到）
 */
export function resolveAsset(root: string, url: string, sep: typeof path = path): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${APP_SCHEME}:` || parsed.host !== APP_HOST) return null;
  let relative: string;
  try {
    relative = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (relative.includes('\0')) return null;
  if (relative.endsWith('/')) relative += 'index.html';
  const base = sep.resolve(root);
  const file = sep.resolve(base, `.${sep.sep}${relative}`);
  // 解析完再比：百分号编码的 ..、Windows 上的反斜杠都在这里拦住
  if (!file.startsWith(base + sep.sep)) return null;
  return file;
}
