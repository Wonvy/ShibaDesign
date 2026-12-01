import { Plus, X } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MenuBar } from '../menus/MenuBar';
import { useTabs, useTabsSnapshot } from '../tabs/context';
import { formatShortcut } from '../ui/shortcut';
import { WindowControls } from './WindowControls';

/**
 * 窗口最顶上的标题与项目标签栏（36px 高）：
 * 左侧是品牌与菜单栏，中间是多项目标签条和新建按钮，右侧留出拖动空白区和 Windows 窗口控制按钮；
 * macOS 上左边给系统红绿灯让出位置（styles.css 按 html[data-desktop='darwin'] 设 padding-left）。
 */
export function TitleBar(): ReactNode {
  const { t } = useTranslation();
  const tabs = useTabs();
  const snapshot = useTabsSnapshot();
  const dragId = useRef<number | null>(null);
  const [dropId, setDropId] = useState<number | null>(null);

  return (
    <div className="titlebar">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true" />
        <span className="brand-name">ShibaDesign</span>
      </div>

      <MenuBar />

      <div className="tabbar" role="tablist" aria-label={t('tab.listLabel')}>
        {snapshot.tabs.map((tab) => {
          const active = tab.id === snapshot.activeId;
          const label = tab.name ?? t('file.untitled');
          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              className={`doc-tab${active ? ' is-active' : ''}${dropId === tab.id ? ' is-drop-target' : ''}`}
              title={tab.dirty ? `${label} — ${t('file.unsaved')}` : label}
              draggable
              onClick={() => tabs.activate(tab.id)}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  void tabs.closeTab(tab.id);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  tabs.activate(tab.id);
                }
              }}
              onDragStart={(event) => {
                dragId.current = tab.id;
                event.dataTransfer.effectAllowed = 'move';
                event.dataTransfer.setData('text/plain', String(tab.id));
              }}
              onDragOver={(event) => {
                if (dragId.current === null || dragId.current === tab.id) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
                if (dropId !== tab.id) setDropId(tab.id);
              }}
              onDragLeave={() => {
                if (dropId === tab.id) setDropId(null);
              }}
              onDrop={(event) => {
                event.preventDefault();
                const from = dragId.current;
                dragId.current = null;
                setDropId(null);
                if (from !== null && from !== tab.id) tabs.moveTab(from, tab.id);
              }}
              onDragEnd={() => {
                dragId.current = null;
                setDropId(null);
              }}
            >
              <span className="doc-tab-title">{label}</span>
              {tab.dirty && <span className="dirty-dot" role="img" aria-label={t('file.unsaved')} />}
              <button
                type="button"
                className="doc-tab-close"
                title={t('tab.closeTab')}
                aria-label={t('tab.closeTab')}
                onClick={(event) => {
                  event.stopPropagation();
                  void tabs.closeTab(tab.id);
                }}
              >
                <X size={12} />
              </button>
            </div>
          );
        })}
        <button
          type="button"
          className="tab-add"
          title={`${t('tab.newTab')} (${formatShortcut('mod+t')})`}
          aria-label={t('tab.newTab')}
          onClick={() => void tabs.newBlankTab()}
        >
          <Plus size={14} />
        </button>
      </div>

      <div className="titlebar-drag" />

      <WindowControls />
    </div>
  );
}
