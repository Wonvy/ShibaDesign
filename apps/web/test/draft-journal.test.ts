import { describe, expect, it } from 'vitest';
import { AssetStore, DocStore, createNode, rgba, solid, validateDocument, type NodeId } from '@shiba/core';
import { DraftJournal, type DraftFiles } from '../src/storage/draft-journal';

/** 存在内存里的文件，记着每次写了什么 */
class MemoryFiles implements DraftFiles {
  readonly data = new Map<string, string | Uint8Array>();
  readonly writes: { path: string; bytes: number; append: boolean }[] = [];

  async readText(path: string): Promise<string | null> {
    const value = this.data.get(path);
    return value === undefined ? null : typeof value === 'string' ? value : new TextDecoder().decode(value);
  }

  async readBytes(path: string): Promise<Uint8Array | null> {
    const value = this.data.get(path);
    return value === undefined ? null : typeof value === 'string' ? new TextEncoder().encode(value) : value.slice();
  }

  async write(path: string, data: string | Uint8Array, append = false): Promise<void> {
    this.writes.push({ path, bytes: data.length, append });
    const before = append ? ((await this.readText(path)) ?? '') : '';
    this.data.set(path, typeof data === 'string' ? before + data : data.slice());
  }

  async remove(path: string): Promise<void> {
    this.data.delete(path);
  }

  async list(dir: string): Promise<string[]> {
    return [...this.data.keys()].filter((k) => k.startsWith(`${dir}/`)).map((k) => k.slice(dir.length + 1));
  }
}

/** 一张画板上 n 个矩形 */
function document(n: number) {
  const store = DocStore.create();
  const ids: NodeId[] = [];
  store.transact('scene', (tx) => {
    const board = tx.create(
      createNode('artboard', {
        parent: store.root.id,
        index: 'a0',
        seq: 1,
        size: [800, 600],
        fill: solid(rgba(1, 1, 1)),
        deck: null,
      }),
    );
    for (let i = 0; i < n; i++) {
      ids.push(
        tx.create(
          createNode('rect', {
            parent: board.id,
            index: `a${String(i).padStart(4, '0')}`,
            seq: i + 2,
            size: [10, 10],
            cornerRadius: 0,
            fill: solid(rgba(1, 0, 0)),
            stroke: null,
          }),
        ).id,
      );
    }
  });
  return { store, ids };
}

describe('OPFS 里的草稿：底稿加改动日志', () => {
  it('第一次存整份；之后只追加变了的节点；读回来和现在的一样', async () => {
    const files = new MemoryFiles();
    const journal = new DraftJournal(files);
    const { store, ids } = document(200);
    expect(await journal.save(store)).toBe('compact');
    const baseSize = (await files.readText('document.json'))!.length;
    expect(await journal.save(store)).toBe('none');

    store.transact('move', (tx) => tx.update(ids[3]!, { size: [50, 50] }));
    expect(await journal.save(store)).toBe('append');
    store.transact('delete', (tx) => tx.remove(ids[7]!));
    expect(await journal.save(store)).toBe('append');
    const log = (await files.readText('log.jsonl'))!;
    // 一行只写了改了的那一个节点和删掉的 id，比整份小得多
    expect(log.length).toBeLessThan(baseSize / 20);

    const reopened = new DraftJournal(files);
    const loaded = validateDocument(await reopened.load());
    expect(loaded).toEqual(JSON.parse(JSON.stringify(store.toJSON())));
    expect(Object.keys(loaded.nodes)).toHaveLength(200 + 1);
    expect(loaded.nodes[ids[3]!]).toMatchObject({ size: [50, 50] });
    expect(loaded.nodes[ids[7]!]).toBeUndefined();
  });

  it('告诉它哪些节点可能变了时只看这些；说了但没真变的不写', async () => {
    const files = new MemoryFiles();
    const journal = new DraftJournal(files);
    const { store, ids } = document(50);
    await journal.save(store);
    store.transact('move', (tx) => tx.update(ids[2]!, { size: [20, 20] }));
    store.transact('delete', (tx) => tx.remove(ids[9]!));
    expect(await journal.save(store, [ids[2]!, ids[9]!, ids[4]!])).toBe('append');
    const line = JSON.parse((await files.readText('log.jsonl'))!.trim());
    expect(Object.keys(line.s)).toEqual([ids[2]]);
    expect(line.d).toEqual([ids[9]]);
    expect(await journal.save(store, [ids[4]!])).toBe('none');
  });

  it('读回来、装进编辑器以后接着存：没改就不写，改了只追加', async () => {
    const files = new MemoryFiles();
    const { store } = document(20);
    await new DraftJournal(files).save(store);
    const journal = new DraftJournal(files);
    const loaded = validateDocument(await journal.load());
    journal.adopt(loaded);
    const reopened = DocStore.fromJSON(loaded);
    expect(await journal.save(reopened)).toBe('none');
    const first = Object.values(loaded.nodes).find((n) => n.type === 'rect')!;
    reopened.transact('rename', (tx) => tx.update(first.id, { name: '红块' }));
    expect(await journal.save(reopened)).toBe('append');
    expect(validateDocument(await new DraftJournal(files).load()).nodes[first.id]?.name).toBe('红块');
  });

  it('大半节点都变了（打开了另一个文件）、日志太长时重写底稿；上一代的日志不会再套上去', async () => {
    const files = new MemoryFiles();
    const journal = new DraftJournal(files);
    const a = document(10);
    await journal.save(a.store);
    a.store.transact('move', (tx) => tx.update(a.ids[0]!, { size: [99, 99] }));
    expect(await journal.save(a.store)).toBe('append');
    const staleLog = (await files.readText('log.jsonl'))!;
    const b = document(10);
    expect(await journal.save(b.store)).toBe('compact');
    expect(await files.readText('log.jsonl')).toBe('');
    // 重写底稿以后、清空日志之前断了电：日志里还是上一代的改动，读的时候跳过
    files.data.set('log.jsonl', staleLog);
    const loaded = validateDocument(await new DraftJournal(files).load());
    expect(loaded).toEqual(JSON.parse(JSON.stringify(b.store.toJSON())));

    // 一直小改：日志超过上限的行数后重写一次底稿
    const c = document(3);
    const small = new DraftJournal(new MemoryFiles());
    await small.save(c.store);
    let compacted = 0;
    for (let i = 0; i < 2100; i++) {
      c.store.transact('move', (tx) => tx.update(c.ids[0]!, { size: [i + 1, 1] }));
      if ((await small.save(c.store)) === 'compact') compacted++;
    }
    expect(compacted).toBeGreaterThan(0);
  });

  it('日志最后一行坏了：前面的照用；底稿读不懂时报错，交给调用方换别的办法', async () => {
    const files = new MemoryFiles();
    const journal = new DraftJournal(files);
    const { store, ids } = document(10);
    await journal.save(store);
    store.transact('move', (tx) => tx.update(ids[1]!, { size: [5, 5] }));
    await journal.save(store);
    files.data.set('log.jsonl', (await files.readText('log.jsonl'))! + '{"g":1,"s":{"x');
    expect(validateDocument(await new DraftJournal(files).load()).nodes[ids[1]!]).toMatchObject({ size: [5, 5] });
    expect(await new DraftJournal(new MemoryFiles()).load()).toBeNull();
    files.data.set('document.json', '{"nope":1}');
    await expect(new DraftJournal(files).load()).rejects.toThrow();
  });

  it('资源：先写内容再写信息，有信息文件才算存好；id 不像哈希的不认', async () => {
    const files = new MemoryFiles();
    const journal = new DraftJournal(files);
    const assets = new AssetStore();
    const meta = await assets.add(new Uint8Array([1, 2, 3, 4]), { mime: 'image/png', width: 2, height: 1 });
    await journal.writeAsset(assets.all().find((a) => a.meta.id === meta.id)!);
    expect(files.writes.map((w) => w.path)).toEqual([`assets/${meta.id}.bin`, `assets/${meta.id}.json`]);
    expect(await journal.assetIds()).toEqual([meta.id]);
    expect(await journal.readAsset(meta.id)).toEqual({ meta, bytes: new Uint8Array([1, 2, 3, 4]) });
    // 只有内容、没有信息文件（写到一半）：不算
    files.data.delete(`assets/${meta.id}.json`);
    expect(await journal.assetIds()).toEqual([]);
    expect(await journal.readAsset('../document')).toBeNull();
    await journal.removeAsset(meta.id);
    expect(await files.list('assets')).toEqual([]);
  });
});

describe('草稿的补充', () => {
  /** 固定种子的伪随机数，每次跑的一样 */
  function random(seed: number): () => number {
    let s = seed;
    return () => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s / 0x7fffffff;
    };
  }

  it('随机地加、删、改、撤销、重做，按修改通知存：每次读回来都能通过校验，节点和现在的一样', async () => {
    for (let seed = 1; seed <= 10; seed++) {
      const rand = random(seed);
      const store = DocStore.create();
      const files = new MemoryFiles();
      const journal = new DraftJournal(files);
      const dirty = new Set<NodeId>();
      store.subscribe((event) => event.patches.forEach((p) => dirty.add(p.id)));
      await journal.save(store);
      for (let step = 0; step < 120; step++) {
        const r = rand();
        const all = [...store.all()].filter((n) => n.id !== store.root.id);
        if (r < 0.3 || all.length === 0) {
          // 加一个画板（或者往已有的画板、编组里加一个编组），里面三个矩形
          const host = all.find((n) => (n.type === 'artboard' || n.type === 'group') && rand() < 0.3) ?? store.root;
          store.transact('add', (tx) => {
            const container = tx.create(
              host.type === 'page'
                ? createNode('artboard', {
                    parent: host.id,
                    index: store.indexOnTop(host.id),
                    seq: 1,
                    size: [100, 100],
                    fill: solid(rgba(1, 1, 1)),
                    deck: null,
                  })
                : createNode('group', { parent: host.id, index: store.indexOnTop(host.id), seq: 1 }),
            );
            for (let i = 0; i < 3; i++) {
              tx.create(
                createNode('rect', {
                  parent: container.id,
                  index: `a${i}`,
                  seq: i,
                  size: [10, 10],
                  cornerRadius: 0,
                  fill: solid(rgba(1, 0, 0)),
                  stroke: null,
                }),
              );
            }
          });
        } else if (r < 0.45) {
          // 删掉一个对象连同里面的
          const victim = all[Math.floor(rand() * all.length)]!;
          store.transact('delete', (tx) => {
            const remove = (id: NodeId): void => {
              store.children(id).forEach((c) => remove(c.id));
              tx.remove(id);
            };
            remove(victim.id);
          });
        } else if (r < 0.65) {
          const node = all[Math.floor(rand() * all.length)]!;
          store.transact(
            'opacity',
            (tx) => tx.update(node.id, { opacity: rand() }),
            rand() < 0.5 ? { mergeKey: 'm' } : {},
          );
        } else if (r < 0.85) store.undo();
        else store.redo();
        if (rand() < 0.4) {
          store.sealHistory();
          const ids = [...dirty];
          dirty.clear();
          await journal.save(store, ids);
          const loaded = await new DraftJournal(files).load();
          expect(() => validateDocument(loaded)).not.toThrow();
          expect(Object.keys((loaded as { nodes: object }).nodes).sort()).toEqual(
            Object.keys(store.toJSON().nodes).sort(),
          );
        }
      }
    }
  });

  it('读不出来的草稿另存一份（底稿和日志原样），最多留三份', async () => {
    const files = new MemoryFiles();
    const journal = new DraftJournal(files);
    expect(await journal.backup('2026-11-29T10:00:00.000Z')).toBeNull();
    files.data.set('document.json', '{"generation":1,"document":{坏了');
    files.data.set('log.jsonl', '{"g":1}\n');
    await expect(new DraftJournal(files).load()).rejects.toThrow();
    const path = await journal.backup('2026-11-29T10:00:00.000Z');
    expect(path).toBe('broken/2026-11-29T10-00-00-000Z-document.json');
    expect(await files.readText(path!)).toBe('{"generation":1,"document":{坏了');
    expect(await files.readText('broken/2026-11-29T10-00-00-000Z-log.jsonl')).toBe('{"g":1}\n');
    for (const minute of ['01', '02', '03']) await journal.backup(`2026-11-29T10:${minute}:00.000Z`);
    const kept = (await files.list('broken')).filter((name) => name.endsWith('-document.json')).sort();
    expect(kept).toEqual([
      '2026-11-29T10-01-00-000Z-document.json',
      '2026-11-29T10-02-00-000Z-document.json',
      '2026-11-29T10-03-00-000Z-document.json',
    ]);
    expect(await files.readText('broken/2026-11-29T10-00-00-000Z-log.jsonl')).toBeNull();
  });
});
