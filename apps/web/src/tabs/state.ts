/**
 * 多标签页的纯状态逻辑，不依赖 DOM 和 React，可在 Node 里直接单测。
 *
 * 每个标签有一个正整数编号（1, 2, 3…）：
 * - 1 号标签延用原来的草稿位置（draft / draft-<window>），升级上来的用户草稿和既有冒烟测试都不受影响
 * - 2 号及以后的标签按 draft-t<id> / draft-<window>-t<id> 存放
 */

export const MAX_TABS = 20;

export interface PersistedTabMeta {
  id: number;
  name: string | null;
}

export interface PersistedTabs {
  tabs: PersistedTabMeta[];
  activeId: number;
}

/** 分配新标签页编号：未使用的最小正整数 */
export function nextTabId(existing: Iterable<number>): number {
  const used = new Set(existing);
  let id = 1;
  while (used.has(id)) id++;
  return id;
}

/** 该标签在 OPFS 里的草稿文件夹名 */
export function tabDraftFolder(windowSlot: string, tabId: number): string {
  const base = windowSlot ? `draft-${windowSlot}` : 'draft';
  return tabId === 1 ? base : `${base}-t${tabId}`;
}

/** 该标签在 IndexedDB 里的文档键名 */
export function tabDocumentKey(windowSlot: string, tabId: number): string {
  const base = windowSlot ? `document-${windowSlot}` : 'document';
  return tabId === 1 ? base : `${base}-t${tabId}`;
}

/** 解析持久化的标签页清单（按不可信输入校验，格式不对返回 null） */
export function parsePersistedTabs(raw: unknown): PersistedTabs | null {
  if (!raw || typeof raw !== 'object') return null;
  const { tabs, activeId } = raw as Record<string, unknown>;
  if (!Array.isArray(tabs)) return null;
  const out: PersistedTabMeta[] = [];
  const seen = new Set<number>();
  for (const item of tabs) {
    if (!item || typeof item !== 'object') continue;
    const { id, name } = item as Record<string, unknown>;
    if (!Number.isInteger(id) || (id as number) < 1 || (id as number) > 999) continue;
    if (seen.has(id as number)) continue;
    if (name !== null && (typeof name !== 'string' || name.length === 0 || name.length > 400)) continue;
    seen.add(id as number);
    out.push({ id: id as number, name });
    if (out.length >= MAX_TABS) break;
  }
  if (out.length === 0) return null;
  const resolvedActive =
    typeof activeId === 'number' && Number.isInteger(activeId) && seen.has(activeId) ? activeId : out[0]!.id;
  return { tabs: out, activeId: resolvedActive };
}

/** 拖拽重排标签：把 fromId 移动到 toId 的位置 */
export function reorderTabs<T extends { id: number }>(tabs: readonly T[], fromId: number, toId: number): T[] {
  if (fromId === toId) return [...tabs];
  const fromIndex = tabs.findIndex((t) => t.id === fromId);
  const toIndex = tabs.findIndex((t) => t.id === toId);
  if (fromIndex < 0 || toIndex < 0) return [...tabs];
  const next = [...tabs];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved!);
  return next;
}

/** 关闭 closingId 后下一个应该激活的标签编号；只剩最后一个时返回 null */
export function nextActiveAfterClose(
  tabs: readonly { id: number }[],
  activeId: number,
  closingId: number,
): number | null {
  const index = tabs.findIndex((t) => t.id === closingId);
  if (index < 0) return activeId;
  if (tabs.length <= 1) return null;
  if (activeId !== closingId) return activeId;
  return tabs[index + 1]?.id ?? tabs[index - 1]?.id ?? null;
}

/** 打开文件或新建模板时是否直接复用当前空白标签（没命名、没修改、也没动过） */
export function shouldReuseTab(tab: { name: string | null; dirty: boolean; untouched: boolean }): boolean {
  return tab.name === null && !tab.dirty && tab.untouched;
}
