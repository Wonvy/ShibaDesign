import { ChevronLeft, ChevronRight, Grid2x2, Grid3x3, LayoutGrid } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { PANEL_SIZES, type PanelSize } from './panel-view';

/** 三档显示大小各用哪个图标：格子越少表示每格越大 */
const SIZE_ICONS: Record<PanelSize, typeof Grid3x3> = {
  small: Grid3x3,
  medium: Grid2x2,
  large: LayoutGrid,
};

/**
 * 浏览类面板（图标、图片）底下的状态栏：左边是说明（找到多少、正在搜……），
 * 右边是显示大小（三档）和翻页。面板本身滚动时它不动，一直在底下。
 */
export function BrowseBar(props: {
  /** 左边的说明 */
  info: ReactNode;
  size: PanelSize;
  onSize: (size: PanelSize) => void;
  /** 第几页（从 1 开始）和一共几页；只有一页时不画翻页 */
  page: number;
  pages: number;
  onPage: (page: number) => void;
}): ReactNode {
  const { t } = useTranslation();
  const { page, pages } = props;
  return (
    <div className="browse-bar">
      <span className="browse-info" title={typeof props.info === 'string' ? props.info : undefined}>
        {props.info}
      </span>
      <span className="browse-sizes" role="group" aria-label={t('panel.viewSize')}>
        {PANEL_SIZES.map((size) => {
          const Icon = SIZE_ICONS[size];
          return (
            <button
              key={size}
              type="button"
              className={`browse-size${props.size === size ? ' is-active' : ''}`}
              title={t(`panel.size.${size}`)}
              aria-label={t(`panel.size.${size}`)}
              aria-pressed={props.size === size}
              onClick={() => props.onSize(size)}
            >
              <Icon size={13} />
            </button>
          );
        })}
      </span>
      {pages > 1 && (
        <span className="browse-pager">
          <button
            type="button"
            className="browse-page-btn"
            title={t('panel.prevPage')}
            aria-label={t('panel.prevPage')}
            disabled={page <= 1}
            onClick={() => props.onPage(page - 1)}
          >
            <ChevronLeft size={14} />
          </button>
          <span className="browse-page-no" title={t('panel.pageOf', { page, pages })}>
            {page} / {pages}
          </span>
          <button
            type="button"
            className="browse-page-btn"
            title={t('panel.nextPage')}
            aria-label={t('panel.nextPage')}
            disabled={page >= pages}
            onClick={() => props.onPage(page + 1)}
          >
            <ChevronRight size={14} />
          </button>
        </span>
      )}
    </div>
  );
}
