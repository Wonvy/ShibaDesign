/**
 * 申请持久存储。草稿（OPFS / IndexedDB）、我的模板、最近文件默认是"尽力而为"的存储：浏览器空间紧张时
 * 可能把整个网站的数据清掉。navigator.storage.persist() 申请下来以后，只有用户自己清除网站数据时才会删。
 *
 * 各家浏览器的做法不一样：Chrome、Edge 不问人，按这个网站用得多不多（装成了应用、加了书签、常来）悄悄决定，
 * 不够格时直接拒绝，以后用得多了再申请可能就同意了；Firefox 会弹一个框问；Safari 按自己的规则决定。所以：
 * - 每次打开以后第一次存草稿成功时自动申请一次（requestPersistAfterDraftSave）——这时确实有东西要保留。
 *   被拒了以后七天之内不再自动申请，免得 Firefox 每次打开都弹框（它记住"不允许"以后也不会再弹）。
 * - "关于"对话框里写着草稿会不会被清掉，可以手动申请：在点按钮的那一下里申请，Firefox 弹框时用户知道是怎么回事。
 *
 * 不支持的浏览器（很旧的）、调用出错时当作没申请到，不影响别的功能。
 */

export type PersistState = 'persisted' | 'transient' | 'unsupported';

/** 被拒以后隔多久再自动申请 */
export const PERSIST_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
const DENIED_KEY = 'shiba.persistDeniedAt';

interface PersistApi {
  persisted?(): Promise<boolean>;
  persist?(): Promise<boolean>;
}

function api(): PersistApi | null {
  try {
    return (globalThis.navigator?.storage as PersistApi | undefined) ?? null;
  } catch {
    return null;
  }
}

/** 现在草稿会不会被浏览器清掉 */
export async function persistState(): Promise<PersistState> {
  const storage = api();
  if (!storage?.persisted || !storage.persist) return 'unsupported';
  try {
    return (await storage.persisted()) ? 'persisted' : 'transient';
  } catch {
    return 'unsupported';
  }
}

/** 申请一次，返回同意了没有。同意了就清掉"被拒过"的记录，拒了记下时间 */
export async function requestPersist(now = Date.now()): Promise<boolean> {
  const storage = api();
  if (!storage?.persist) return false;
  let granted = false;
  try {
    granted = await storage.persist();
  } catch {
    granted = false;
  }
  writeDeniedAt(granted ? null : now);
  return granted;
}

let autoTried = false;

/**
 * 存草稿成功以后调用：这次打开以后还没自动申请过、还没申请到、上次被拒已经过了七天时申请一次。
 * 返回这次申请了没有（测试用）
 */
export async function requestPersistAfterDraftSave(now = Date.now()): Promise<boolean> {
  if (autoTried) return false;
  autoTried = true;
  if ((await persistState()) !== 'transient') return false;
  const denied = readDeniedAt();
  if (denied !== null && now - denied >= 0 && now - denied < PERSIST_RETRY_MS) return false;
  await requestPersist(now);
  return true;
}

/** 测试用：当作重新打开了网页 */
export function resetPersistSession(): void {
  autoTried = false;
}

function readDeniedAt(): number | null {
  try {
    const value = Number(localStorage.getItem(DENIED_KEY));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

function writeDeniedAt(at: number | null): void {
  try {
    if (at === null) localStorage.removeItem(DENIED_KEY);
    else localStorage.setItem(DENIED_KEY, String(at));
  } catch {
    // 存不了（隐私模式）：下次打开时会再申请一次，没有别的影响
  }
}
