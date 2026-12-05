import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isOpenable } from './open-files';

/**
 * 文件令牌：要打开、保存的文件，网页拿到的不是路径，而是主进程发的一个随机令牌，之后按令牌读、写。
 * 这样网页里的代码（打开的文件按不可信输入处理，万一界面被注入了脚本）碰不到用户没有交给我们的文件：
 * 令牌只有主进程能发，只发给系统要我们打开的路径（双击文件、拖到图标上、命令行）和用户在系统的
 * 打开、存储对话框里选的路径。
 *
 * 令牌要存下来（见 main.ts，存在用户数据目录的 opened-files.json）：网页的"打开最近"里记着令牌，
 * 重启以后还要能按它打开。最多记 limit 个，超出的去掉最久没用的。
 *
 * 这个文件不依赖 Electron，在 Node 里单测。
 */

export interface TokenEntry {
  token: string;
  path: string;
  /** 最后一次用（发令牌、读、写）的时间，毫秒 */
  at: number;
}

export const TOKEN_LIMIT = 64;
/**
 * 链接的图片的令牌最多记这么多个（存在 linked-images.json，和打开的文件分开记）：文档里记着令牌，
 * 去掉了的令牌对应的图片在链接面板里显示"找不到"，要重新链接，所以给得多
 */
export const LINK_TOKEN_LIMIT = 4096;
const TOKEN_PATTERN = /^[\w-]{8,64}$/;

export class FileTokens {
  private entries: TokenEntry[] = [];

  constructor(
    private readonly limit = TOKEN_LIMIT,
    private readonly mint: () => string = randomUUID,
  ) {}

  /** 给一个路径发令牌。同一个路径总是同一个令牌：网页靠它认出"这是同一个文件" */
  issue(file: string, now = Date.now()): string {
    const resolved = path.resolve(file);
    const existing = this.entries.find((entry) => entry.path === resolved);
    if (existing) {
      existing.at = now;
      return existing.token;
    }
    const entry: TokenEntry = { token: this.mint(), path: resolved, at: now };
    this.entries.push(entry);
    if (this.entries.length > this.limit) {
      this.entries.sort((a, b) => b.at - a.at);
      this.entries.length = this.limit;
    }
    return entry.token;
  }

  /** 令牌对应的路径；不认识的令牌是 null。顺便记下这个时候用过它（now 传 null 时不记） */
  pathOf(token: string, now: number | null = Date.now()): string | null {
    const entry = this.entries.find((item) => item.token === token);
    if (!entry) return null;
    if (now !== null) entry.at = now;
    return entry.path;
  }

  toJSON(): TokenEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  /**
   * 从存下来的内容恢复。存的文件也按不可信输入处理：不是数组、缺字段、路径不是绝对路径、
   * 扩展名不对（accepts 说了算，默认是我们能打开的文件）、令牌重复的条目都丢掉，不报错
   */
  static fromJSON(
    data: unknown,
    limit = TOKEN_LIMIT,
    mint: () => string = randomUUID,
    accepts: (file: string) => boolean = isOpenable,
  ): FileTokens {
    const tokens = new FileTokens(limit, mint);
    if (!Array.isArray(data)) return tokens;
    const seenTokens = new Set<string>();
    const seenPaths = new Set<string>();
    for (const item of data as unknown[]) {
      if (!item || typeof item !== 'object') continue;
      const { token, path: file, at } = item as Record<string, unknown>;
      if (typeof token !== 'string' || !TOKEN_PATTERN.test(token) || seenTokens.has(token)) continue;
      if (typeof file !== 'string' || !path.isAbsolute(file) || file.includes('\0') || !accepts(file)) continue;
      if (path.resolve(file) !== file || seenPaths.has(file)) continue;
      seenTokens.add(token);
      seenPaths.add(file);
      tokens.entries.push({ token, path: file, at: typeof at === 'number' && Number.isFinite(at) ? at : 0 });
    }
    tokens.entries.sort((a, b) => b.at - a.at);
    tokens.entries.length = Math.min(tokens.entries.length, limit);
    return tokens;
  }
}
