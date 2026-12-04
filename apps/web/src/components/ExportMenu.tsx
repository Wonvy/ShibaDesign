import { Share } from 'lucide-react';
import { useMemo, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditor } from '../editor/context';
import { selectionContext } from '../menus/context';
import { MenuList } from '../menus/MenuList';
import { buildMenu } from '../menus/model';
import { useHoverPopup } from '../ui/hover-popup';

/**
 * 标题栏最右边的导出按钮：鼠标停上去就弹出导出菜单（和文件菜单里导出的那些一样，菜单 bar.export），
 * 离开一会儿收回去；点一下也能开（触屏、键盘），点外面、按 Esc 关掉（ui/hover-popup.ts）
 */
export function ExportMenu(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const popup = useHoverPopup(rootRef);
  // 菜单按打开那一刻的选区算（导出选中的对象还是整份文档）
  const ctx = useMemo(() => (popup.open ? selectionContext(editor) : null), [popup.open, editor]);

  return (
    <div className="export-menu" ref={rootRef} {...popup.hoverProps}>
      <button
        type="button"
        className={`icon-btn${popup.open ? ' is-active' : ''}`}
        title={t('export.menu')}
        aria-label={t('export.menu')}
        aria-haspopup="menu"
        aria-expanded={popup.open}
        onClick={popup.onTriggerClick}
      >
        <Share size={15} />
      </button>
      {ctx && (
        <MenuList
          entries={buildMenu('bar.export', ctx)}
          ctx={ctx}
          onDone={popup.close}
          autoFocus={popup.viaKeyboard}
          className="menubar-popover export-menu-popover"
        />
      )}
    </div>
  );
}
