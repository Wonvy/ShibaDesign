import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DesktopDocumentFontUsage, DesktopExternalFontCode } from '../../web/src/desktop/bridge';

/**
 * 本地字体桥接服务（只监听 127.0.0.1）：让本机的外部字体管理器（如 ShibaFont）可以把点击选中的字体
 * 直接应用到 ShibaDesign 当前选中的文本，也可以读取当前文档使用的字体列表。
 *
 * 每次启动在随机空闲端口上监听，生成随机会话令牌，连同端口号写进用户数据目录的 font-bridge.json；
 * 所有请求必须带 X-Shiba-Token，浏览器里的普通网页拿不到这个令牌，无法跨站调用。
 * 这个文件不依赖 Electron，在 Node 里单测。
 */

export const FONT_BRIDGE_FILE = 'font-bridge.json';
const MAX_BODY_BYTES = 16 * 1024;
const MAX_STRING_LEN = 512;

export interface ExternalFontApplyPayload {
  familyEn: string;
  familyZh?: string;
  postscriptName?: string;
  displayName?: string;
  subfamily?: string;
  weight?: number;
  italic?: boolean;
  filePath?: string;
}

export interface ExternalFontApplyReply {
  ok: boolean;
  code: DesktopExternalFontCode | 'no_window' | 'timeout';
  appliedFamily?: string;
}

export interface ExternalDocumentFontsReply {
  ok: boolean;
  documentName: string;
  fonts: DesktopDocumentFontUsage[];
}

export interface FontBridgeHandlers {
  applyFont(payload: ExternalFontApplyPayload): Promise<ExternalFontApplyReply>;
  getDocumentFonts(): Promise<ExternalDocumentFontsReply>;
}

export interface FontBridgeOptions extends FontBridgeHandlers {
  /** 写入端口和令牌的文件路径（通常在 userData/font-bridge.json）；省略时不写文件 */
  infoFile?: string;
}

export interface FontBridgeServer {
  readonly port: number;
  readonly token: string;
  close(): Promise<void>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

function tokenMatches(actual: string | string[] | undefined, expected: string): boolean {
  if (typeof actual !== 'string') return false;
  const a = Buffer.from(actual, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('body_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function optString(value: unknown, maxLen = MAX_STRING_LEN): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : undefined;
}

export function parseApplyPayload(raw: unknown): ExternalFontApplyPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const familyEn = optString(obj.familyEn) ?? '';
  const familyZh = optString(obj.familyZh);
  const displayName = optString(obj.displayName);
  if (!familyEn && !familyZh && !displayName) return null;

  const postscriptName = optString(obj.postscriptName);
  const subfamily = optString(obj.subfamily);
  const filePath = optString(obj.filePath, 2048);
  const weight =
    typeof obj.weight === 'number' && Number.isFinite(obj.weight) && obj.weight >= 1 && obj.weight <= 1000
      ? Math.round(obj.weight)
      : undefined;
  const italic = typeof obj.italic === 'boolean' ? obj.italic : undefined;

  return {
    familyEn: familyEn || familyZh || displayName || '',
    ...(familyZh ? { familyZh } : {}),
    ...(postscriptName ? { postscriptName } : {}),
    ...(displayName ? { displayName } : {}),
    ...(subfamily ? { subfamily } : {}),
    ...(weight !== undefined ? { weight } : {}),
    ...(italic !== undefined ? { italic } : {}),
    ...(filePath ? { filePath } : {}),
  };
}

function writeInfoFile(infoFile: string, port: number, token: string): void {
  try {
    writeFileSync(infoFile, JSON.stringify({ port, token, pid: process.pid, version: 1 }), 'utf8');
  } catch (error) {
    console.warn('[shiba] font-bridge.json 没写上', error);
  }
}

function removeInfoFileIfOwned(infoFile: string, token: string): void {
  try {
    const parsed = JSON.parse(readFileSync(infoFile, 'utf8')) as { token?: unknown };
    if (parsed.token === token) unlinkSync(infoFile);
  } catch {
    // 已经被删掉或者被新实例覆盖了：不管
  }
}

export function startFontBridge(options: FontBridgeOptions): Promise<FontBridgeServer> {
  const token = randomBytes(24).toString('hex');
  const server: Server = createServer((req, res) => {
    if (!tokenMatches(req.headers['x-shiba-token'], token)) {
      sendJson(res, 401, { ok: false, code: 'unauthorized' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, { ok: true, app: 'ShibaDesign', version: 1 });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/document-fonts') {
      void options
        .getDocumentFonts()
        .then((reply) => sendJson(res, 200, reply))
        .catch(() => sendJson(res, 500, { ok: false, documentName: '', fonts: [] }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/apply-font') {
      void readBody(req)
        .then(async (raw) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            sendJson(res, 400, { ok: false, code: 'bad_json' });
            return;
          }
          const payload = parseApplyPayload(parsed);
          if (!payload) {
            sendJson(res, 400, { ok: false, code: 'invalid_payload' });
            return;
          }
          const reply = await options.applyFont(payload);
          sendJson(res, 200, reply);
        })
        .catch((error: unknown) => {
          const tooLarge = error instanceof Error && error.message === 'body_too_large';
          sendJson(res, tooLarge ? 413 : 500, { ok: false, code: tooLarge ? 'body_too_large' : 'error' });
        });
      return;
    }
    sendJson(res, 404, { ok: false, code: 'not_found' });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const { port } = server.address() as AddressInfo;
      if (options.infoFile) writeInfoFile(options.infoFile, port, token);
      resolve({
        port,
        token,
        close: () =>
          new Promise<void>((done) => {
            if (options.infoFile) removeInfoFileIfOwned(options.infoFile, token);
            server.close(() => done());
          }),
      });
    });
  });
}
