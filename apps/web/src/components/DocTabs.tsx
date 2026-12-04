import { Plus, X } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useTabs, useTabsSnapshot } from '../tabs/context';
import { formatShortcut } from '../ui/shortcut';

/**
 * 打开的几个项目的标签条，在中间一栏（画布）的最上面，一行 28 像素高。
 * 以前放在窗口最上面的标题栏里，和菜单、视图切换、缩放挤在一起；挪到画布上面以后标题栏宽松了，
 * 标签跟着它管的画布走。单击切换，中键或 × 关掉，拖动调整顺序，最后的 + 新建一个空白标签（⌘T）。
 * 关闭按钮只在当前标签和鼠标移上去的标签上显示，没保存的标签名字后面一个小圆点
 */
export function DocTabs(): ReactNode {
  const { t } = useTranslation();
  const tabs = useTabs();
  const snapshot = useTabsSnapshot();
  const dragId = useRef<number | null>(null);
  const [dropId, setDropId] = useState<number | null>(null);

  return (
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
              <X size={11} />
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
        <Plus size={13} />
      </button>
    </div>
  );
}
