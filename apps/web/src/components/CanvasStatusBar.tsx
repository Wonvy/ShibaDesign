import { Maximize, Minus, Plus } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditor, useEditorState } from '../editor/context';
import { formatShortcut } from '../ui/shortcut';

/**
 * 中间一栏（画布）最下面的状态栏，26 像素高，和右栏底下的状态栏在同一行。
 * 右边是看图的工具：缩小、缩放比例（点一下回到 100%）、放大、适应窗口。以前它们在标题栏的右上角
 */
export function CanvasStatusBar(): ReactNode {
  const { t } = useTranslation();
  const editor = useEditor();
  const zoom = useEditorState((s) => s.zoom);

  const label = (key: string, command: string): string => {
    const shortcut = editor.keymap.keyFor(command);
    return shortcut ? `${t(key)} (${formatShortcut(shortcut)})` : t(key);
  };
  const button = (key: string, command: string, icon: ReactNode): ReactNode => (
    <button
      type="button"
      className="canvas-status-btn"
      title={label(key, command)}
      aria-label={t(key)}
      onClick={() => editor.commands.run(command)}
    >
      {icon}
    </button>
  );

  return (
    <div className="canvas-status-bar">
      <div className="canvas-status-left" />
      <div className="canvas-status-right" role="group" aria-label={t('menu.zoom')}>
        {button('action.zoomOut', 'view.zoomOut', <Minus size={13} />)}
        <button
          type="button"
          className="canvas-status-btn canvas-status-zoom"
          title={label('menu.zoom100', 'view.zoom100')}
          onClick={() => editor.commands.run('view.zoom100')}
        >
          {Math.round(zoom * 100)}%
        </button>
        {button('action.zoomIn', 'view.zoomIn', <Plus size={13} />)}
        {button('action.zoomToFit', 'view.zoomToFit', <Maximize size={12} />)}
      </div>
    </div>
  );
}
