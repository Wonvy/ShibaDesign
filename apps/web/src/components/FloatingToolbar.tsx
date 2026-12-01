import { ImagePlus, Redo2, Undo2 } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditor, useEditorState } from '../editor/context';
import { pickAndPlaceImages } from '../files';
import { toolbarGroups } from '../toolbar';
import { IconButton } from '../ui/controls';
import { formatShortcut } from '../ui/shortcut';
import { ToolGroup } from './ToolGroup';

/**
 * 画布底部居中的悬浮胶囊工具栏：
 * 放绘图工具和撤销/重做，弹出菜单默认向上展开；双击绘图工具仍可锁定连续绘制。
 */
export function FloatingToolbar(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const canUndo = useEditorState((s) => s.canUndo);
  const canRedo = useEditorState((s) => s.canRedo);

  const withShortcut = (label: string, command: string, args?: unknown): string => {
    const key = editor.keymap.keyFor(command, args);
    return key ? `${label} (${formatShortcut(key)})` : label;
  };

  return (
    <div
      className="floating-toolbar"
      role="toolbar"
      aria-label={t('toolbar.label')}
      onPointerDown={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <div className="floating-toolbar-group">
        {toolbarGroups.map((group) => (
          <Fragment key={group.id}>
            <ToolGroup group={group} />
            {/* 放图片紧跟在文本后面（插入内容的几样放在一起），不是放在抓手、缩放这些看图的工具后面 */}
            {group.id === 'text' && (
              <IconButton
                title={withShortcut(t('image.place'), 'image.pick')}
                onClick={() => void pickAndPlaceImages(editor)}
              >
                <ImagePlus size={17} />
              </IconButton>
            )}
          </Fragment>
        ))}
      </div>

      <span className="floating-toolbar-sep" aria-hidden="true" />

      <div className="floating-toolbar-group">
        <IconButton title={t('action.undo')} disabled={!canUndo} onClick={() => editor.commands.run('edit.undo')}>
          <Undo2 size={17} />
        </IconButton>
        <IconButton title={t('action.redo')} disabled={!canRedo} onClick={() => editor.commands.run('edit.redo')}>
          <Redo2 size={17} />
        </IconButton>
      </div>
    </div>
  );
}
