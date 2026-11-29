import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PERSIST_RETRY_MS,
  persistState,
  requestPersist,
  requestPersistAfterDraftSave,
  resetPersistSession,
} from '../src/storage/persist';
import {
  forgetRecentFile,
  recentFiles,
  recentThumbnailUrl,
  rememberRecentFile,
  setRecentThumbnail,
  type RecentHandle,
} from '../src/storage/recent';
import { formatWhen } from '../src/ui/when';

// Node 里没有 IndexedDB：最近文件只记在内存里（和隐私模式一样），正好测列表本身的规则

function handle(name: string): RecentHandle {
  const self: RecentHandle = {
    name,
    getFile: () => Promise.resolve(new File([], name)),
    isSameEntry: (other) => Promise.resolve(other === self),
  };
  return self;
}

const png = (tag: string): Blob => new Blob([tag], { type: 'image/png' });

describe('最近文件的缩略图', () => {
  beforeEach(() => forgetRecentFile());

  it('打开、保存时记下缩略图；不给时沿用这个文件原来的，给 null 时去掉', async () => {
    const a = handle('a.shiba');
    const b = handle('b.pdf');
    const first = png('a1');
    await rememberRecentFile(a, first);
    await rememberRecentFile(b);
    expect(recentFiles().map((f) => f.name)).toEqual(['b.pdf', 'a.shiba']);
    expect(recentFiles()[0]!.thumbnail).toBeUndefined();
    // PDF 打开后画好封面再补上：只换缩略图，不动顺序
    await rememberRecentFile(a);
    expect(recentFiles()[0]!.thumbnail).toBe(first);
    const cover = png('b');
    await setRecentThumbnail(b, cover);
    expect(recentFiles().map((f) => f.name)).toEqual(['a.shiba', 'b.pdf']);
    expect(recentFiles()[1]!.thumbnail).toBe(cover);
    // 存的时候没有画板：缩略图去掉
    await rememberRecentFile(a, null);
    expect(recentFiles()[0]!.thumbnail).toBeUndefined();
    // 不在列表里的文件不补
    await setRecentThumbnail(handle('c.shiba'), png('c'));
    expect(recentFiles()).toHaveLength(2);
  });

  it('同一张图只建一个地址，列表里不再有它时释放', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const a = handle('a.shiba');
    const image = png('a');
    await rememberRecentFile(a, image);
    const url = recentThumbnailUrl(recentFiles()[0]!);
    expect(url).toMatch(/^blob:/);
    expect(recentThumbnailUrl(recentFiles()[0]!)).toBe(url);
    // 换了一张新的：旧的地址释放
    await rememberRecentFile(a, png('a2'));
    expect(revoke).toHaveBeenCalledWith(url);
    expect(recentThumbnailUrl(recentFiles()[0]!)).not.toBe(url);
    revoke.mockRestore();
  });

  it('没有缩略图时地址是 null', async () => {
    await rememberRecentFile(handle('old.shiba'));
    expect(recentThumbnailUrl(recentFiles()[0]!)).toBeNull();
  });
});

describe('什么时候打开的', () => {
  const now = Date.UTC(2026, 10, 29, 12);
  it('近的写"几分钟前""昨天"，一周以前写日期', () => {
    expect(formatWhen(now - 10_000, now, 'zh-CN')).toBe('现在');
    expect(formatWhen(now - 5 * 60_000, now, 'zh-CN')).toBe('5分钟前');
    expect(formatWhen(now - 26 * 3600_000, now, 'zh-CN')).toBe('昨天');
    expect(formatWhen(now - 3 * 3600_000, now, 'en')).toBe('3 hours ago');
    expect(formatWhen(now - 3 * 86400_000, now, 'en')).toBe('3 days ago');
    expect(formatWhen(now - 30 * 86400_000, now, 'en')).toContain('2026');
    // 电脑的时钟往回拨了：当作现在
    expect(formatWhen(now + 60_000, now, 'en')).toBe('now');
  });
});

describe('申请持久存储', () => {
  let persisted = false;
  let answer = false;
  let asked = 0;
  let saved: Record<string, string> = {};

  beforeEach(() => {
    persisted = false;
    answer = false;
    asked = 0;
    saved = {};
    resetPersistSession();
    vi.stubGlobal('navigator', {
      storage: {
        persisted: () => Promise.resolve(persisted),
        persist: () => {
          asked += 1;
          persisted = answer;
          return Promise.resolve(answer);
        },
      },
    });
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => saved[key] ?? null,
      setItem: (key: string, value: string) => (saved[key] = value),
      removeItem: (key: string) => delete saved[key],
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('每次打开以后第一次存草稿时申请一次', async () => {
    answer = true;
    expect(await requestPersistAfterDraftSave(1000)).toBe(true);
    expect(await requestPersistAfterDraftSave(2000)).toBe(false);
    expect(asked).toBe(1);
    expect(await persistState()).toBe('persisted');
    // 已经申请到了：下次打开不再申请
    resetPersistSession();
    expect(await requestPersistAfterDraftSave(3000)).toBe(false);
    expect(asked).toBe(1);
  });

  it('被拒了七天之内不再自动申请，手动申请不受限制', async () => {
    const t0 = 1_000_000;
    expect(await requestPersistAfterDraftSave(t0)).toBe(true);
    expect(asked).toBe(1);
    resetPersistSession();
    expect(await requestPersistAfterDraftSave(t0 + PERSIST_RETRY_MS - 1)).toBe(false);
    expect(asked).toBe(1);
    // "关于"里点了申请：照样问，同意了以后清掉被拒的记录
    answer = true;
    expect(await requestPersist(t0 + 10)).toBe(true);
    expect(saved).toEqual({});
    persisted = false;
    answer = false;
    resetPersistSession();
    expect(await requestPersistAfterDraftSave(t0 + 20)).toBe(true);
    // 又被拒了，过了七天再申请
    resetPersistSession();
    expect(await requestPersistAfterDraftSave(t0 + 20 + PERSIST_RETRY_MS)).toBe(true);
    expect(asked).toBe(4);
  });

  it('浏览器不支持、调用出错时当作没申请到', async () => {
    vi.stubGlobal('navigator', {});
    expect(await persistState()).toBe('unsupported');
    expect(await requestPersist()).toBe(false);
    expect(await requestPersistAfterDraftSave()).toBe(false);
    vi.stubGlobal('navigator', {
      storage: { persisted: () => Promise.reject(new Error('x')), persist: () => Promise.reject(new Error('x')) },
    });
    expect(await persistState()).toBe('unsupported');
    expect(await requestPersist()).toBe(false);
  });
});
