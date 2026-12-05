import { contentHash, linkedImages, type DocStore } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { linkHost, type LinkHost } from './host';

/**
 * 链接的原图现在怎么样：
 * - checking：正在读
 * - ok：原图在，和文档里存的是同一张
 * - modified：原图在别处改过了（内容的指纹对不上），可以更新过来
 * - missing：原图找不到（换了电脑、文件删了或挪走了、这个浏览器不能链接）
 * - denied：浏览器重启以后要用户点一下允许才能读
 */
export type LinkState = 'checking' | 'ok' | 'modified' | 'missing' | 'denied';

/** 一次检查里新发现的情况（打开文档、切回窗口时检查的，提示一句） */
export interface LinkReport {
  modified: string[];
  missing: string[];
  denied: string[];
}

/**
 * 查一遍链接的原图：每个原图读一次，算指纹和文档里记着的比。ids 给了时只查这几个。
 * 几处链接到同一个原图时有一处记着的指纹对不上就算改过（更新时一起换）
 */
export async function checkLinks(
  store: DocStore,
  host: Pick<LinkHost, 'read'> | null,
  ids?: readonly string[],
): Promise<Map<string, LinkState>> {
  const out = new Map<string, LinkState>();
  for (const [id, entry] of linkedImages(store)) {
    if (ids && !ids.includes(id)) continue;
    if (!host) {
      out.set(id, 'missing');
      continue;
    }
    const read = await host.read(id);
    if (read.state !== 'ok') {
      out.set(id, read.state);
      continue;
    }
    const hash = await contentHash(read.bytes);
    const stale = entry.nodes.some((nodeId) => {
      const node = store.get(nodeId);
      const link = node && 'fill' in node && node.fill?.type === 'image' ? node.fill.link : undefined;
      return link !== undefined && link.hash !== hash;
    });
    out.set(id, stale ? 'modified' : 'ok');
  }
  return out;
}

/** 切回窗口时最多隔这么久查一次 */
const FOCUS_INTERVAL = 3000;
/** 文档里出现了没查过的链接（粘贴、撤销）时等一会儿再查，攒一起 */
const NEW_LINK_DELAY = 400;

/**
 * 一个编辑器的链接的原图的状态：打开文档时、切回窗口时（多半是去别的软件里改了图）查一遍，
 * 新发现改过的、找不到的、要允许的交给 report 提示一句（同一个情况只提示一次）；
 * 文档里出现了没查过的链接时悄悄查一下。链接面板、属性栏里的图片一节显示这里的状态
 */
export class LinkMonitor {
  private states = new Map<string, LinkState>();
  private listeners = new Set<() => void>();
  private offs: (() => void)[] = [];
  private busy = false;
  /** 查的时候又要查：查完再来一遍（full：是不是要查全部、要不要提示） */
  private pending: { ids: Set<string> | null; report: boolean } | null = null;
  private lastFocusCheck = 0;
  private newLinkTimer: ReturnType<typeof setTimeout> | null = null;
  /** 提示过的情况：编号 + 状态 + 文档里记着的指纹 */
  private reported = new Set<string>();

  /** host 是取读原图的方式的函数（linkHost）：浏览器里能不能链接用到时再看 */
  constructor(
    private readonly store: DocStore,
    private readonly host: () => LinkHost | null,
    private readonly report: (report: LinkReport) => void,
  ) {}

  start(): void {
    this.offs.push(
      this.store.subscribe((change) => {
        if (change.source === 'load') {
          this.states.clear();
          this.reported.clear();
          this.emit();
          void this.check(undefined, true);
          return;
        }
        const unknown = [...linkedImages(this.store).keys()].filter((id) => !this.states.has(id));
        if (unknown.length === 0) return;
        if (this.newLinkTimer !== null) clearTimeout(this.newLinkTimer);
        this.newLinkTimer = setTimeout(() => {
          this.newLinkTimer = null;
          void this.check(unknown, false);
        }, NEW_LINK_DELAY);
      }),
    );
    if (typeof window !== 'undefined') {
      const onFocus = (): void => {
        if (Date.now() - this.lastFocusCheck < FOCUS_INTERVAL) return;
        void this.check(undefined, true);
      };
      const onVisible = (): void => {
        if (document.visibilityState === 'visible') onFocus();
      };
      window.addEventListener('focus', onFocus);
      document.addEventListener('visibilitychange', onVisible);
      this.offs.push(() => {
        window.removeEventListener('focus', onFocus);
        document.removeEventListener('visibilitychange', onVisible);
      });
    }
    // 启动时恢复的草稿也有链接
    if (linkedImages(this.store).size > 0) void this.check(undefined, true);
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    if (this.newLinkTimer !== null) clearTimeout(this.newLinkTimer);
  }

  /** 某个原图的状态；还没查过时 undefined */
  state(id: string): LinkState | undefined {
    return this.states.get(id);
  }

  /** 刚放上去、刚更新过的：知道是好的，不用再读 */
  set(id: string, state: LinkState): void {
    this.states.set(id, state);
    this.emit();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** 查一遍（ids 省略是全部）；report 为真时把新发现的情况交给 report 提示 */
  async check(ids?: readonly string[], report = false): Promise<void> {
    if (this.busy) {
      const merged =
        this.pending?.ids === null || ids === undefined ? null : new Set([...(this.pending?.ids ?? []), ...ids]);
      this.pending = { ids: merged, report: report || (this.pending?.report ?? false) };
      return;
    }
    this.busy = true;
    if (report) this.lastFocusCheck = Date.now();
    try {
      const targets = ids ?? [...linkedImages(this.store).keys()];
      for (const id of targets) if (!this.states.has(id)) this.states.set(id, 'checking');
      this.emit();
      const result = await checkLinks(this.store, this.host(), ids);
      for (const [id, state] of result) this.states.set(id, state);
      this.emit();
      if (report) this.reportNew(result);
    } finally {
      this.busy = false;
    }
    const next = this.pending;
    this.pending = null;
    if (next) await this.check(next.ids ? [...next.ids] : undefined, next.report);
  }

  private reportNew(result: Map<string, LinkState>): void {
    const links = linkedImages(this.store);
    const found: LinkReport = { modified: [], missing: [], denied: [] };
    for (const [id, state] of result) {
      if (state !== 'modified' && state !== 'missing' && state !== 'denied') continue;
      // 不能链接的浏览器里打开了带链接的文档：不提示（面板里写着原因）
      if (!this.host()) continue;
      const key = `${id}:${state}:${links.get(id)?.link.hash ?? ''}`;
      if (this.reported.has(key)) continue;
      this.reported.add(key);
      found[state].push(id);
    }
    if (found.modified.length + found.missing.length + found.denied.length > 0) this.report(found);
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

const monitors = new WeakMap<Editor, LinkMonitor>();

/** 编辑器的链接监视（启动时建好）；模板预览这类没有的返回 null */
export function linkMonitorOf(editor: Editor): LinkMonitor | null {
  return monitors.get(editor) ?? null;
}

export function attachLinkMonitor(editor: Editor, report: (report: LinkReport) => void): LinkMonitor {
  const monitor = new LinkMonitor(editor.store, linkHost, report);
  monitors.set(editor, monitor);
  monitor.start();
  return monitor;
}
