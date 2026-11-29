import type { NodeId } from '@shiba/core';

/**
 * "重命名"的请求：命令和菜单发出，图层面板收到后让那一行进入改名状态（左栏在资源页时先切到图层页）
 */
type Listener = (id: NodeId) => void;
const listeners = new Set<Listener>();

export function requestRename(id: NodeId): void {
  for (const listener of [...listeners]) listener(id);
}

export function onRenameRequest(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 资源面板里一项（组件、颜色样式、文字样式）的改名请求：右键菜单发出，那一项的名字进入改名状态 */
const assetListeners = new Set<(id: string) => void>();
/** 还没有人接的请求：资源页刚切过去、那一项还没画出来时，它画出来以后自己接 */
let pendingAsset: { id: string; at: number } | null = null;

export function requestAssetRename(id: string): void {
  pendingAsset = { id, at: performance.now() };
  for (const listener of [...assetListeners]) listener(id);
}

/** 接改名请求；id 是这一项自己的，刚发过还没人接的请求是它的时候马上接 */
export function onAssetRenameRequest(id: string, listener: () => void): () => void {
  const own = (target: string): void => {
    if (target !== id) return;
    pendingAsset = null;
    listener();
  };
  assetListeners.add(own);
  if (pendingAsset?.id === id && performance.now() - pendingAsset.at < 1500) own(id);
  return () => assetListeners.delete(own);
}
