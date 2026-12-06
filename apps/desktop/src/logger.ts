import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';

/**
 * 桌面版落盘日志器（不依赖 Electron，可在 Node 里直接单测）。
 *
 * 默认开启，把主进程和渲染进程上报的关键事件、告警、错误按行追加写入 `<userData>/logs/app.log`。
 * 超过 MAX_LOG_BYTES 自动轮转（app.log → app.1.log → app.2.log），不会无限占满磁盘；
 * 任何磁盘写错误都静默吞掉，绝不因为记日志影响主流程。
 */

export type LogLevel = 'info' | 'warn' | 'error';

export interface LogEntryInput {
  level: LogLevel;
  scope: string;
  message: string;
  detail?: unknown;
  source?: 'main' | 'renderer';
}

export const LOG_FILE_NAME = 'app.log';
export const MAX_LOG_BYTES = 2 * 1024 * 1024;
export const MAX_LOG_BACKUPS = 2;
const MAX_SCOPE_LEN = 48;
const MAX_MESSAGE_LEN = 500;
const MAX_DETAIL_LEN = 4000;
const MAX_RECENT = 300;

export function isLogLevel(value: unknown): value is LogLevel {
  return value === 'info' || value === 'warn' || value === 'error';
}

function cleanText(text: string, limit: number): string {
  return text.replace(/[\r\n]+/g, ' ').slice(0, limit);
}

export function serializeDetail(detail: unknown): string {
  if (detail === undefined) return '';
  if (detail instanceof Error) {
    return serializeDetail({ name: detail.name, message: detail.message, stack: detail.stack });
  }
  try {
    const raw = typeof detail === 'string' ? detail : JSON.stringify(detail);
    if (!raw) return '';
    return raw.length > MAX_DETAIL_LEN ? `${raw.slice(0, MAX_DETAIL_LEN)}…` : raw;
  } catch {
    return '[unserializable]';
  }
}

export function formatLogLine(entry: LogEntryInput, now = new Date()): string {
  const ts = now.toISOString();
  const lvl = entry.level.toUpperCase().padEnd(5, ' ');
  const src = entry.source ?? 'main';
  const scope = cleanText(entry.scope || 'app', MAX_SCOPE_LEN);
  const message = cleanText(entry.message || '', MAX_MESSAGE_LEN);
  const detail = serializeDetail(entry.detail);
  return detail
    ? `${ts} [${lvl}] [${src}:${scope}] ${message} ${detail}`
    : `${ts} [${lvl}] [${src}:${scope}] ${message}`;
}

export class AppLogger {
  readonly filePath: string;
  private recent: string[] = [];

  constructor(
    readonly dir: string,
    private readonly maxBytes = MAX_LOG_BYTES,
    private readonly maxBackups = MAX_LOG_BACKUPS,
  ) {
    this.filePath = path.join(dir, LOG_FILE_NAME);
  }

  write(entry: LogEntryInput): string {
    const line = formatLogLine(entry);
    this.recent.push(line);
    if (this.recent.length > MAX_RECENT) this.recent.shift();
    try {
      mkdirSync(this.dir, { recursive: true });
      this.rotateIfNeeded();
      appendFileSync(this.filePath, `${line}\n`, 'utf8');
    } catch {
      // 日志写盘失败不能影响应用正常运行
    }
    return line;
  }

  info(scope: string, message: string, detail?: unknown): void {
    this.write({ level: 'info', scope, message, detail, source: 'main' });
  }

  warn(scope: string, message: string, detail?: unknown): void {
    this.write({ level: 'warn', scope, message, detail, source: 'main' });
  }

  error(scope: string, message: string, detail?: unknown): void {
    this.write({ level: 'error', scope, message, detail, source: 'main' });
  }

  getRecent(): readonly string[] {
    return this.recent;
  }

  private rotateIfNeeded(): void {
    if (!existsSync(this.filePath)) return;
    let size = 0;
    try {
      size = statSync(this.filePath).size;
    } catch {
      return;
    }
    if (size < this.maxBytes) return;
    for (let i = this.maxBackups; i >= 1; i--) {
      const from = i === 1 ? this.filePath : path.join(this.dir, `app.${i - 1}.log`);
      const to = path.join(this.dir, `app.${i}.log`);
      if (!existsSync(from)) continue;
      try {
        if (existsSync(to)) unlinkSync(to);
        renameSync(from, to);
      } catch {
        // 轮转失败时继续往现有文件追加
      }
    }
  }
}
