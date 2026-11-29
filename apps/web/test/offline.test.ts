import { describe, expect, it } from 'vitest';
import { isOutdated } from '../src/offline';

describe('有新版本的提示', () => {
  it('正在跑的脚本不在最新的构建清单里，就是有新版本', () => {
    const manifest = { files: ['assets/index-new.js', 'index.html', 'sw.js'] };
    expect(isOutdated(manifest, 'assets/index-new.js')).toBe(false);
    expect(isOutdated(manifest, 'assets/index-old.js')).toBe(true);
  });

  it('清单读不懂、是空的时候不提示', () => {
    expect(isOutdated(null, 'assets/index-old.js')).toBe(false);
    expect(isOutdated('nope', 'assets/index-old.js')).toBe(false);
    expect(isOutdated({ files: 'x' }, 'assets/index-old.js')).toBe(false);
    expect(isOutdated({ files: [] }, 'assets/index-old.js')).toBe(false);
  });
});
