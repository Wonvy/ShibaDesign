import { createContext, useContext, useSyncExternalStore } from 'react';
import type { TabsManager, TabsSnapshot } from './manager';

const TabsContext = createContext<TabsManager | null>(null);

export const TabsProvider = TabsContext.Provider;

export function useTabs(): TabsManager {
  const tabs = useContext(TabsContext);
  if (!tabs) throw new Error('useTabs 必须在 TabsProvider 内使用');
  return tabs;
}

export function useTabsSnapshot(): TabsSnapshot {
  const tabs = useTabs();
  return useSyncExternalStore(tabs.subscribe, tabs.getSnapshot);
}
