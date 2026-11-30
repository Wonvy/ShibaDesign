import { describe, expect, it, vi } from 'vitest';
import { AssetStore, DocStore, createNode, rgba, solid } from '@shiba/core';
import { DraftJournal, type DraftFiles } from '../src/storage/draft-journal';

/** 存在内存里的文件；资源文件删不掉（像上一个页面还拿着它），有一个资源读不出来 */
class StuckFiles implements DraftFiles {
  readonly data = new Map<string, string | Uint8Array>();
  unreadable = '';

  async readText(path: string): Promise<string | null> {
    const value = this.data.get(path);
    return value === undefined ? null : typeof value === 'string' ? value : new TextDecoder().decode(value);
  }

  async readBytes(path: string): Promise<Uint8Array | null> {
    if (this.unreadable && path.includes(this.unreadable)) throw new Error('NotReadableError');
    const value = this.data.get(path);
    return value === undefined ? null : typeof value === 'string' ? new TextEncoder().encode(value) : value.slice();
  }

  async write(path: string, data: string | Uint8Array, append = false): Promise<void> {
    const before = append ? ((await this.readText(path)) ?? '') : '';
    this.data.set(path, typeof data === 'string' ? before + data : data.slice());
  }

  async remove(path: string): Promise<void> {
    if (path.startsWith('assets/')) throw new Error('NoModificationAllowedError');
    this.data.delete(path);
  }

  async list(dir: string): Promise<string[]> {
    return [...this.data.keys()].filter((k) => k.startsWith(`${dir}/`)).map((k) => k.slice(dir.length + 1));
  }
}

const files = new StuckFiles();
vi.mock('../src/storage/opfs', () => ({ opfsDraftFiles: async () => files }));

describe('读草稿（#197 测真文件时发现）', () => {
  it('清不掉不用的资源、有一个资源读不出来时，草稿照样读出来（以前整份当成坏的，换成新文档）', async () => {
    const store = DocStore.create();
    const assets = new AssetStore();
    const used = await assets.add(new Uint8Array([1, 2, 3]), { mime: 'image/png', width: 1, height: 1 });
    const broken = await assets.add(new Uint8Array([4, 5, 6]), { mime: 'image/png', width: 1, height: 1 });
    const unused = await assets.add(new Uint8Array([7, 8, 9]), { mime: 'image/png', width: 1, height: 1 });
    store.transact('scene', (tx) => {
      const board = tx.create(
        createNode('artboard', {
          parent: store.root.id,
          index: 'a0',
          seq: 1,
          size: [100, 100],
          fill: solid(rgba(1, 1, 1)),
          deck: null,
        }),
      );
      for (const [i, meta] of [used, broken].entries()) {
        tx.create(
          createNode('rect', {
            parent: board.id,
            index: `a${i}`,
            seq: i + 1,
            size: [10, 10],
            cornerRadius: 0,
            fill: { type: 'image', assetId: meta.id, fit: 'cover' },
            stroke: null,
          }),
        );
      }
    });
    const journal = new DraftJournal(files);
    await journal.save(store);
    for (const asset of assets.all()) await journal.writeAsset(asset);
    files.unreadable = broken.id;

    const { loadDraft, takeBrokenDraft } = await import('../src/storage/draft');
    const draft = await loadDraft();
    expect(draft).not.toBeNull();
    expect(Object.keys(draft!.document.nodes)).toHaveLength(Object.keys(store.toJSON().nodes).length);
    // 用到的、读得出来的资源在；读不出来的跳过；不用的清不掉就留着
    expect(draft!.assets.map((a) => a.meta.id)).toEqual([used.id]);
    expect(files.data.has(`assets/${unused.id}.json`)).toBe(true);
    expect(takeBrokenDraft()).toBeNull();
  });
});
