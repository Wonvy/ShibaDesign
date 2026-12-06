import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppLogger, formatLogLine, isLogLevel, serializeDetail } from '../src/logger';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'shiba-log-test-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('桌面端落盘日志器', () => {
  it('校验日志级别并把对象与异常格式化为单行文本', () => {
    expect(isLogLevel('info')).toBe(true);
    expect(isLogLevel('warn')).toBe(true);
    expect(isLogLevel('error')).toBe(true);
    expect(isLogLevel('debug')).toBe(false);

    const line = formatLogLine(
      { level: 'warn', scope: 'paste', message: 'first\nline', detail: { bytes: 0 } },
      new Date('2026-12-07T00:00:00.000Z'),
    );
    expect(line).toBe('2026-12-07T00:00:00.000Z [WARN ] [main:paste] first line {"bytes":0}');
    expect(serializeDetail(new Error('boom'))).toContain('boom');
  });

  it('写入 app.log 并在超过大小上限后自动轮转备份', () => {
    const dir = tempDir();
    const logger = new AppLogger(dir, 120, 2);

    logger.info('app', 'started', { version: '0.9.9' });
    logger.warn('paste', 'empty clipboard file', { name: 'image.png', size: 0 });
    logger.error('paste', 'fallback failed', { attempts: 4 });

    expect(existsSync(logger.filePath)).toBe(true);
    const rotated = path.join(dir, 'app.1.log');
    expect(existsSync(rotated)).toBe(true);
    const currentText = readFileSync(logger.filePath, 'utf8');
    const backupText = readFileSync(rotated, 'utf8');
    expect(currentText + backupText).toContain('started');
    expect(currentText + backupText).toContain('fallback failed');
    expect(logger.getRecent()).toHaveLength(3);
  });
});
