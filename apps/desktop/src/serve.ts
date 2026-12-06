import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { protocol } from 'electron';
import {
  APP_SCHEME,
  CONTENT_SECURITY_POLICY,
  contentType,
  fileTokenOf,
  FILE_ROUTE,
  FONT_ROUTE,
  fontTokenOf,
  LINK_ROUTE,
  linkTokenOf,
  resolveAsset,
  RESPONSE_HEADERS,
} from './assets';
import type { FileTokens } from './file-tokens';
import { isFontFile, isLinkable } from './open-files';

/**
 * app:// 协议：界面的文件从安装包里的 web 文件夹发，系统交给我们打开的文件按令牌发（app://shiba/.file/<令牌>），
 * 链接的图片的原图按链接的令牌发（app://shiba/.link/<令牌>）。
 * 网址怎么对应到文件、带哪些头在 assets.ts（不依赖 Electron，有单测），这里只管接到 Electron 上。
 */

/**
 * 登记协议的权限，要在应用就绪之前调：
 * - 标准、安全：和 https 网站一样对待，OPFS、IndexedDB、Worker、WASM、剪贴板、文件系统访问接口都能用
 * - 流式：响应是边读边发的（模型有几十兆）
 * - 代码缓存：V8 把编译好的主脚本存下来，第二次打开快一些
 */
export function registerAppScheme(dev: boolean): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      // 开发时界面在开发服务器上，读用户的文件是跨源的请求，协议要先许可跨源（corsEnabled）
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        codeCache: true,
        corsEnabled: dev,
      },
    },
  ]);
}

function reply(status: number): Response {
  return new Response(null, { status, headers: RESPONSE_HEADERS });
}

/**
 * 开始按 app:// 发文件，应用就绪以后调。root 是界面文件所在的文件夹，links 是链接的图片的令牌。
 * devOrigin 是开发服务器的来源（不是开发时为 null）：只有读用户文件的响应对它放行，界面的文件开发时不从这里走
 */
export function serveApp(
  root: string,
  tokens: FileTokens,
  links: FileTokens,
  fonts: FileTokens,
  devOrigin: string | null,
): void {
  protocol.handle(APP_SCHEME, async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return reply(405);
    const pathname = new URL(request.url).pathname;
    const wantsLink = pathname.startsWith(LINK_ROUTE);
    const wantsFont = pathname.startsWith(FONT_ROUTE);
    const wantsFile = wantsLink || wantsFont || pathname.startsWith(FILE_ROUTE);
    let file: string | null;
    if (wantsLink) {
      const token = linkTokenOf(request.url);
      const linked = token ? links.pathOf(token) : null;
      // 记着的表里只有图片，再查一遍扩展名
      file = linked && isLinkable(linked) ? linked : null;
    } else if (wantsFont) {
      const token = fontTokenOf(request.url);
      const fontPath = token ? fonts.pathOf(token) : null;
      file = fontPath && isFontFile(fontPath) ? fontPath : null;
    } else if (wantsFile) {
      const token = fileTokenOf(request.url);
      file = token ? tokens.pathOf(token) : null;
    } else {
      file = resolveAsset(root, request.url);
    }
    if (!file) return reply(404);
    try {
      const info = await stat(file);
      if (!info.isFile()) return reply(404);
      const headers: Record<string, string> = {
        ...RESPONSE_HEADERS,
        'Content-Type': wantsFile ? 'application/octet-stream' : contentType(file),
        'Content-Length': String(info.size),
      };
      // 界面的页面带上内容安全策略（见 assets.ts）
      if (!wantsFile && headers['Content-Type']!.startsWith('text/html')) {
        headers['Content-Security-Policy'] = CONTENT_SECURITY_POLICY;
      }
      if (wantsFile) {
        // 用户的文件每次都重新读，不让任何一层缓存住
        headers['Cache-Control'] = 'no-store';
        if (devOrigin) {
          headers['Access-Control-Allow-Origin'] = devOrigin;
          headers['Cross-Origin-Resource-Policy'] = 'cross-origin';
        }
      }
      if (request.method === 'HEAD') return new Response(null, { headers });
      return new Response(Readable.toWeb(createReadStream(file)) as unknown as BodyInit, { headers });
    } catch {
      // 文件不在了、没有权限：都当作找不到
      return reply(404);
    }
  });
}
