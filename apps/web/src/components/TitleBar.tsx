import { Maximize, Minus, Play, Plus, X } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ViewMode } from '@shiba/editor';
import appIconUrl from '../assets/app-icon.png';
import { useEditor, useEditorState } from '../editor/context';
import { MenuBar } from '../menus/MenuBar';
import { useTabs, useTabsSnapshot } from '../tabs/context';
import { IconButton } from '../ui/controls';
import { formatShortcut } from '../ui/shortcut';
import { LanguageMenu } from './LanguageMenu';
import { ThemeMenu } from './ThemeMenu';
import { WindowControls } from './WindowControls';

const VIEW_MODES: ViewMode[] = ['canvas', 'slides'];

/**
 * 窗口最顶上的合并标题标签与视图控制栏（42px 高）：
 * 左侧是品牌、菜单栏与多项目标签条；中间为窗口拖动空白区；
 * 右侧整合画布/幻灯片视图切换、演示、缩放、主题与语言，以及 Windows 窗口控制按钮；
 * macOS 上左边给系统红绿灯让出位置（styles.css 按 html[data-desktop='darwin'] 设 padding-left）。
 */
export function TitleBar(props: { onPlay: () => void }): ReactNode {
  const { t } = useTranslation();
  const editor = useEditor();
  const tabs = useTabs();
  const snapshot = useTabsSnapshot();
  const viewMode = useEditorState((s) => s.viewMode);
  const zoom = useEditorState((s) => s.zoom);
  const dragId = useRef<number | null>(null);
  const [dropId, setDropId] = useState<number | null>(null);

  return (
    <div className="titlebar">
      <div className="brand">
        <img className="brand-mark" src={appIconUrl} alt="" aria-hidden="true" draggable={false} />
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

      <div className="titlebar-controls">
        <div className="segmented segmented-small" role="tablist" aria-label={t('view.label')}>
          {VIEW_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="tab"
              aria-selected={viewMode === mode}
              className={viewMode === mode ? 'is-active' : ''}
              onClick={() => editor.commands.run('view.setMode', mode)}
            >
              {t(`view.${mode}`)}
            </button>
          ))}
        </div>

        <div className="titlebar-group">
          <IconButton title={`${t('present.play')} (${formatShortcut('mod+enter')})`} onClick={props.onPlay}>
            <Play size={15} />
          </IconButton>
        </div>

        <div className="titlebar-group">
          <IconButton title={t('action.zoomOut')} onClick={() => editor.commands.run('view.zoomOut')}>
            <Minus size={15} />
          </IconButton>
          <span className="zoom-value">{Math.round(zoom * 100)}%</span>
          <IconButton title={t('action.zoomIn')} onClick={() => editor.commands.run('view.zoomIn')}>
            <Plus size={15} />
          </IconButton>
          <IconButton title={t('action.zoomToFit')} onClick={() => editor.commands.run('view.zoomToFit')}>
            <Maximize size={15} />
          </IconButton>
        </div>

        <div className="titlebar-group">
          <ThemeMenu />
          <LanguageMenu />
        </div>
      </div>

      <WindowControls />
    </div>
  );
}
