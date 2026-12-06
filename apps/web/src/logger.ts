import { desktopBridge, type DesktopLogLevel } from './desktop/bridge';

/**
 * 界面侧运行日志（默认开启）：
 * - 每一条都会写入内存环形缓冲（最近 500 条）并输出到浏览器控制台；
 * - 在桌面版还会通过 IPC 同步落盘到 `<userData>/logs/app.log`，方便排查剪贴板粘贴、文件读写、渲染异常等问题。
 */

export interface LogRecord {
  time: string;
  level: DesktopLogLevel;
  scope: string;
  message: string;
  detail?: string;
}

const MAX_RECORDS = 500;
const MAX_DETAIL_LEN = 3000;
const records: LogRecord[] = [];
let globalInstalled = false;

function formatDetail(detail: unknown): string | undefined {
  if (detail === undefined) return undefined;
  if (detail instanceof Error) {
    return formatDetail({ name: detail.name, message: detail.message, stack: detail.stack });
  }
  try {
    const raw = typeof detail === 'string' ? detail : JSON.stringify(detail);
    if (!raw) return undefined;
    return raw.length > MAX_DETAIL_LEN ? `${raw.slice(0, MAX_DETAIL_LEN)}…` : raw;
  } catch {
    return '[unserializable]';
  }
}

export function writeAppLog(level: DesktopLogLevel, scope: string, message: string, detail?: unknown): void {
  const time = new Date().toISOString();
  const detailText = formatDetail(detail);
  records.push({ time, level, scope, message, ...(detailText ? { detail: detailText } : {}) });
  if (records.length > MAX_RECORDS) records.shift();

  const tag = `[shiba][${scope}] ${message}`;
  if (level === 'error') console.error(tag, ...(detail !== undefined ? [detail] : []));
  else if (level === 'warn') console.warn(tag, ...(detail !== undefined ? [detail] : []));
  else console.info(tag, ...(detail !== undefined ? [detail] : []));

  try {
    desktopBridge()?.writeLog({ level, scope, message, ...(detailText ? { detail: detailText } : {}) });
  } catch {
    // 桌面桥不可用时照常保留内存与控制台日志
  }
}

export const logInfo = (scope: string, message: string, detail?: unknown): void =>
  writeAppLog('info', scope, message, detail);
export const logWarn = (scope: string, message: string, detail?: unknown): void =>
  writeAppLog('warn', scope, message, detail);
export const logError = (scope: string, message: string, detail?: unknown): void =>
  writeAppLog('error', scope, message, detail);

export function getRecentLogs(): readonly LogRecord[] {
  return records;
}

export function exportLogsText(): string {
  return records
    .map(
      (r) =>
        `${r.time} [${r.level.toUpperCase().padEnd(5, ' ')}] [${r.scope}] ${r.message}${r.detail ? ` ${r.detail}` : ''}`,
    )
    .join('\n');
}

/** 浏览器版把内存里的运行日志导出为 .log 文件下载 */
export function downloadLogs(): void {
  const text = exportLogsText() || `${new Date().toISOString()} [INFO ] [app] (empty log)\n`;
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `shibadesign-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.log`;
  link.click();
  URL.revokeObjectURL(url);
}

/** 注册全局未捕获异常与未处理 Promise 拒绝日志 */
export function installGlobalErrorLogging(): void {
  if (globalInstalled || typeof window === 'undefined') return;
  globalInstalled = true;
  logInfo('app', 'renderer initialized', {
    desktop: desktopBridge()?.platform ?? null,
    ua: typeof navigator !== 'undefined' ? navigator.userAgent : '',
  });
  window.addEventListener('error', (event) => {
    logError('global', event.message || 'uncaught error', {
      filename: event.filename,
      lineno: event.lineno,
      colno: event.colno,
      error:
        event.error instanceof Error
          ? { name: event.error.name, message: event.error.message, stack: event.error.stack }
          : undefined,
    });
  });
  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    logError(
      'global',
      'unhandledrejection',
      reason instanceof Error ? { name: reason.name, message: reason.message, stack: reason.stack } : String(reason),
    );
  });
}
