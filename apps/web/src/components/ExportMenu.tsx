import { Share } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { formatShortcut } from '../ui/shortcut';
import { openFileDialog } from './FileMenu';

/**
 * 标题栏右侧唯一的导出按钮：点击直接打开选项卡式的统一导出界面（⌘⇧E / Ctrl+Shift+E）。
 */
export function ExportMenu(): ReactNode {
  const { t } = useTranslation();
  const label = `${t('export.menu')} (${formatShortcut('mod+shift+e')})`;

  return (
    <div className="export-menu">
      <button
        type="button"
        className="icon-btn"
        title={label}
        aria-label={t('export.menu')}
        onClick={() => openFileDialog('export')}
      >
        <Share size={15} />
      </button>
    </div>
  );
}
