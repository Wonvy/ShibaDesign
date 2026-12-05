import { describe, expect, it } from 'vitest';
import { DocStore, contentHash, createNode, translation, type ImageLink } from '@shiba/core';
import type { LinkRead } from '../src/links/host';
import { LinkMonitor, checkLinks, type LinkReport } from '../src/links/monitor';

const bytes = (n: number): Uint8Array => new Uint8Array([n, n + 1, n + 2, n + 3]);

/** 一份文档：每个链接放一个用它作填充的矩形 */
function documentWith(links: ImageLink[]): DocStore {
  const store = DocStore.create();
  store.transact('setup', (tx) => {
    links.forEach((link, i) =>
      tx.create(
        createNode('rect', {
          parent: store.root.id,
          index: `a${i}`,
          seq: i + 1,
          transform: translation(0, 0),
          size: [10, 10],
          fill: { type: 'image', assetId: 'asset', fit: 'cover', link },
          stroke: null,
          cornerRadius: 0,
        }),
      ),
    );
  });
  return store;
}

function fakeHost(files: Map<string, LinkRead>): { read(id: string): Promise<LinkRead>; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    async read(id) {
      reads.push(id);
      return files.get(id) ?? { state: 'missing' };
    },
  };
}

describe('链接的原图改过没有', () => {
  it('读原图算指纹：一样是正常，不一样是改过；找不到、要允许照原样报', async () => {
    const same = { id: 'same-1', name: 'a.png', hash: await contentHash(bytes(1)) };
    const changed = { id: 'changed-1', name: 'b.png', hash: await contentHash(bytes(2)) };
    const gone = { id: 'gone-1', name: 'c.png', hash: await contentHash(bytes(3)) };
    const locked = { id: 'locked-1', name: 'd.png', hash: await contentHash(bytes(4)) };
    const store = documentWith([same, changed, gone, locked]);
    const host = fakeHost(
      new Map<string, LinkRead>([
        ['same-1', { state: 'ok', bytes: bytes(1) }],
        ['changed-1', { state: 'ok', bytes: bytes(9) }],
        ['locked-1', { state: 'denied' }],
      ]),
    );
    const result = await checkLinks(store, host);
    expect(Object.fromEntries(result)).toEqual({
      'same-1': 'ok',
      'changed-1': 'modified',
      'gone-1': 'missing',
      'locked-1': 'denied',
    });
    // 只查几个
    expect([...(await checkLinks(store, host, ['same-1'])).keys()]).toEqual(['same-1']);
    // 不能链接的浏览器：都是找不到
    expect([...(await checkLinks(store, null)).values()]).toEqual(['missing', 'missing', 'missing', 'missing']);
  });

  it('两处链接同一个原图、其中一处记着旧的指纹：算改过', async () => {
    const fresh = { id: 'shared-1', name: 'a.png', hash: await contentHash(bytes(1)) };
    const stale = { ...fresh, hash: await contentHash(bytes(0)) };
    const store = documentWith([fresh, stale]);
    const result = await checkLinks(store, fakeHost(new Map([['shared-1', { state: 'ok', bytes: bytes(1) }]])));
    expect(result.get('shared-1')).toBe('modified');
  });

  it('打开文档时查一遍、提示新发现的情况；同样的情况不再提示', async () => {
    const changed = { id: 'changed-1', name: 'b.png', hash: await contentHash(bytes(2)) };
    const store = documentWith([changed]);
    const reports: LinkReport[] = [];
    const host = fakeHost(new Map([['changed-1', { state: 'ok', bytes: bytes(9) }]]));
    const monitor = new LinkMonitor(
      store,
      () => ({ kind: 'desktop', pick: async () => [], requestAccess: async () => {}, read: host.read }),
      (r) => reports.push(r),
    );
    let changes = 0;
    monitor.subscribe(() => changes++);
    await monitor.check(undefined, true);
    expect(monitor.state('changed-1')).toBe('modified');
    expect(reports).toEqual([{ modified: ['changed-1'], missing: [], denied: [] }]);
    expect(changes).toBeGreaterThan(0);
    await monitor.check(undefined, true);
    expect(reports).toHaveLength(1);
    monitor.set('changed-1', 'ok');
    expect(monitor.state('changed-1')).toBe('ok');
  });
});
