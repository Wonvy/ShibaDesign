import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  ARTBOARD_ARRANGE_ALIGNS,
  ARTBOARD_ARRANGE_LAYOUTS,
  ARTBOARD_ARRANGE_ORDERS,
  type ArtboardArrangeAlign,
  type ArtboardArrangeLayout,
  type ArtboardArrangeOrder,
} from '@shiba/core';
import { useEditor } from '../editor/context';
import { Dialog } from '../ui/Dialog';

interface ArrangeArtboardsSettings {
  layout: ArtboardArrangeLayout;
  perLine: number;
  spacingX: number;
  spacingY: number;
  order: ArtboardArrangeOrder;
  align: ArtboardArrangeAlign;
}

/** 记住上次使用的画板排列参数，下次打开对话框延续同一套习惯 */
const STORAGE_KEY = 'shiba.arrangeArtboards';
const DEFAULTS: ArrangeArtboardsSettings = {
  layout: 'gridRow',
  perLine: 3,
  spacingX: 80,
  spacingY: 80,
  order: 'default',
  align: 'start',
};

const LAYOUT_LABELS: Record<ArtboardArrangeLayout, string> = {
  gridRow: 'arrangeArtboards.layoutGridRow',
  gridCol: 'arrangeArtboards.layoutGridCol',
  row: 'arrangeArtboards.layoutRow',
  column: 'arrangeArtboards.layoutColumn',
};

const ORDER_LABELS: Record<ArtboardArrangeOrder, string> = {
  default: 'arrangeArtboards.orderDefault',
  position: 'arrangeArtboards.orderPosition',
  name: 'arrangeArtboards.orderName',
};

const ALIGN_LABELS: Record<ArtboardArrangeAlign, string> = {
  start: 'arrangeArtboards.alignStart',
  center: 'arrangeArtboards.alignCenter',
  end: 'arrangeArtboards.alignEnd',
};

function load(): ArrangeArtboardsSettings {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<ArrangeArtboardsSettings> | null;
    const perLine = saved?.perLine;
    const spacingX = saved?.spacingX;
    const spacingY = saved?.spacingY;
    return {
      layout: ARTBOARD_ARRANGE_LAYOUTS.includes(saved?.layout as ArtboardArrangeLayout)
        ? (saved!.layout as ArtboardArrangeLayout)
        : DEFAULTS.layout,
      perLine: typeof perLine === 'number' && Number.isInteger(perLine) && perLine >= 1 ? perLine : DEFAULTS.perLine,
      spacingX:
        typeof spacingX === 'number' && Number.isFinite(spacingX) && spacingX >= 0 ? spacingX : DEFAULTS.spacingX,
      spacingY:
        typeof spacingY === 'number' && Number.isFinite(spacingY) && spacingY >= 0 ? spacingY : DEFAULTS.spacingY,
      order: ARTBOARD_ARRANGE_ORDERS.includes(saved?.order as ArtboardArrangeOrder)
        ? (saved!.order as ArtboardArrangeOrder)
        : DEFAULTS.order,
      align: ARTBOARD_ARRANGE_ALIGNS.includes(saved?.align as ArtboardArrangeAlign)
        ? (saved!.align as ArtboardArrangeAlign)
        : DEFAULTS.align,
    };
  } catch {
    return DEFAULTS;
  }
}

function save(settings: ArrangeArtboardsSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // 隐私模式下存不了，下次用默认值
  }
}

/**
 * 画布模式下重新排列画板的选项窗：支持实时预览。
 * 每次改参数先把上一次预览的事务撤回再重算（走同一个合并键，不留撤销记录）；
 * 点取消恢复原位，点排列后收进单步撤销历史并自动缩放全览。
 */
export function ArrangeArtboardsDialog(props: { onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const [settings, setSettings] = useState<ArrangeArtboardsSettings>(load);
  const [perLineDraft, setPerLineDraft] = useState(String(settings.perLine));
  const [spacingXDraft, setSpacingXDraft] = useState(String(settings.spacingX));
  const [spacingYDraft, setSpacingYDraft] = useState(String(settings.spacingY));

  const [selectedBoards] = useState(() =>
    editor
      .selectedNodes()
      .filter((n) => n.type === 'artboard' && !n.locked)
      .map((n) => n.id),
  );
  const canScopeSelected = selectedBoards.length >= 2;
  const [scope, setScope] = useState<'all' | 'selected'>(() => (canScopeSelected ? 'selected' : 'all'));
  const ids = canScopeSelected && scope === 'selected' ? selectedBoards : undefined;

  const isGrid = settings.layout === 'gridRow' || settings.layout === 'gridCol';
  const showSpacingX = settings.layout !== 'column';
  const showSpacingY = settings.layout !== 'row';
  const perLineValid = !isGrid || (Number.isInteger(settings.perLine) && settings.perLine >= 1);
  const spacingXValid = !showSpacingX || (Number.isFinite(settings.spacingX) && settings.spacingX >= 0);
  const spacingYValid = !showSpacingY || (Number.isFinite(settings.spacingY) && settings.spacingY >= 0);
  const valid = perLineValid && spacingXValid && spacingYValid;

  const [previewKey] = useState(() => editor.newMergeKey('arrange artboards preview'));

  useEffect(() => {
    editor.store.abandon(previewKey);
    if (valid) {
      editor.commands.run('artboard.arrange', {
        ...settings,
        ...(ids ? { ids } : {}),
        preview: previewKey,
      });
    }
  }, [editor, settings, valid, ids, previewKey]);

  // 组件意外卸载时确保清掉预览历史
  useEffect(() => {
    return () => {
      editor.store.abandon(previewKey);
    };
  }, [editor, previewKey]);

  const onClose = (): void => {
    editor.store.abandon(previewKey);
    props.onClose();
  };

  return (
    <Dialog
      title={t('arrangeArtboards.title')}
      submitLabel={t('arrangeArtboards.apply')}
      cancelLabel={t('arrangeArtboards.cancel')}
      onClose={onClose}
      onSubmit={() => {
        if (!valid) return;
        save(settings);
        onClose();
        editor.commands.run('artboard.arrange', {
          ...settings,
          ...(ids ? { ids } : {}),
        });
      }}
    >
      {canScopeSelected && (
        <fieldset className="dialog-field">
          <legend>{t('arrangeArtboards.scope')}</legend>
          <div className="segmented segmented-small" role="radiogroup" aria-label={t('arrangeArtboards.scope')}>
            <button
              type="button"
              role="radio"
              aria-checked={scope === 'all'}
              className={scope === 'all' ? 'is-active' : ''}
              onClick={() => setScope('all')}
            >
              {t('arrangeArtboards.scopeAll')}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={scope === 'selected'}
              className={scope === 'selected' ? 'is-active' : ''}
              onClick={() => setScope('selected')}
            >
              {t('arrangeArtboards.scopeSelected', { count: selectedBoards.length })}
            </button>
          </div>
        </fieldset>
      )}
      <fieldset className="dialog-field">
        <legend>{t('arrangeArtboards.layout')}</legend>
        <div className="segmented segmented-small" role="radiogroup" aria-label={t('arrangeArtboards.layout')}>
          {ARTBOARD_ARRANGE_LAYOUTS.map((layout) => (
            <button
              key={layout}
              type="button"
              role="radio"
              aria-checked={settings.layout === layout}
              className={settings.layout === layout ? 'is-active' : ''}
              onClick={() => setSettings((s) => ({ ...s, layout }))}
            >
              {t(LAYOUT_LABELS[layout])}
            </button>
          ))}
        </div>
      </fieldset>
      {isGrid && (
        <label className="dialog-row">
          <span>{t(settings.layout === 'gridCol' ? 'arrangeArtboards.rows' : 'arrangeArtboards.columns')}</span>
          <span className="field dialog-number">
            <input
              className="field-input"
              type="number"
              min={1}
              step={1}
              value={perLineDraft}
              aria-invalid={!perLineValid}
              onChange={(event) => {
                setPerLineDraft(event.target.value);
                setSettings((s) => ({ ...s, perLine: event.target.valueAsNumber }));
              }}
            />
          </span>
        </label>
      )}
      {showSpacingX && (
        <label className="dialog-row">
          <span>{t('arrangeArtboards.spacingX')}</span>
          <span className="field dialog-number">
            <input
              className="field-input"
              type="number"
              min={0}
              step={10}
              value={spacingXDraft}
              aria-invalid={!spacingXValid}
              onChange={(event) => {
                setSpacingXDraft(event.target.value);
                setSettings((s) => ({ ...s, spacingX: event.target.valueAsNumber }));
              }}
            />
          </span>
        </label>
      )}
      {showSpacingY && (
        <label className="dialog-row">
          <span>{t('arrangeArtboards.spacingY')}</span>
          <span className="field dialog-number">
            <input
              className="field-input"
              type="number"
              min={0}
              step={10}
              value={spacingYDraft}
              aria-invalid={!spacingYValid}
              onChange={(event) => {
                setSpacingYDraft(event.target.value);
                setSettings((s) => ({ ...s, spacingY: event.target.valueAsNumber }));
              }}
            />
          </span>
        </label>
      )}
      <fieldset className="dialog-field">
        <legend>{t('arrangeArtboards.order')}</legend>
        <div className="segmented segmented-small" role="radiogroup" aria-label={t('arrangeArtboards.order')}>
          {ARTBOARD_ARRANGE_ORDERS.map((order) => (
            <button
              key={order}
              type="button"
              role="radio"
              aria-checked={settings.order === order}
              className={settings.order === order ? 'is-active' : ''}
              onClick={() => setSettings((s) => ({ ...s, order }))}
            >
              {t(ORDER_LABELS[order])}
            </button>
          ))}
        </div>
      </fieldset>
      <fieldset className="dialog-field">
        <legend>{t('arrangeArtboards.align')}</legend>
        <div className="segmented segmented-small" role="radiogroup" aria-label={t('arrangeArtboards.align')}>
          {ARTBOARD_ARRANGE_ALIGNS.map((align) => (
            <button
              key={align}
              type="button"
              role="radio"
              aria-checked={settings.align === align}
              className={settings.align === align ? 'is-active' : ''}
              onClick={() => setSettings((s) => ({ ...s, align }))}
            >
              {t(ALIGN_LABELS[align])}
            </button>
          ))}
        </div>
      </fieldset>
    </Dialog>
  );
}

let open = false;
const listeners = new Set<() => void>();

/** 打开或关闭画板排列对话框（由 App 里的 ArrangeArtboardsDialogHost 挂载渲染） */
export function openArrangeArtboardsDialog(next: boolean): void {
  open = next;
  for (const listener of [...listeners]) listener();
}

export function ArrangeArtboardsDialogHost(): ReactNode {
  const shown = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => open,
  );
  return shown ? <ArrangeArtboardsDialog onClose={() => openArrangeArtboardsDialog(false)} /> : null;
}
