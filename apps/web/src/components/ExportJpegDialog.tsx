import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { DEFAULT_JPEG_QUALITY } from '@shiba/core';
import { useEditor } from '../editor/context';
import { exportImage, imageExportIds } from '../files';
import { displayName } from '../names';
import { Dialog } from '../ui/Dialog';

/** 上次的倍率和质量记在浏览器里，下次打开还是它 */
const STORAGE_KEY = 'shiba.jpegExport';
const SCALES = [1, 2, 3] as const;

interface JpegChoice {
  scale: number;
  /** 1～100 */
  quality: number;
}

function load(): JpegChoice {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<JpegChoice> | null;
    const quality = saved?.quality;
    return {
      scale: SCALES.includes(saved?.scale as 1) ? saved!.scale! : 1,
      quality:
        typeof quality === 'number' && Number.isInteger(quality) && quality >= 1 && quality <= 100
          ? quality
          : DEFAULT_JPEG_QUALITY,
    };
  } catch {
    return { scale: 1, quality: DEFAULT_JPEG_QUALITY };
  }
}

function save(choice: JpegChoice): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(choice));
  } catch {
    // 隐私模式下存不了，下次用默认值
  }
}

/**
 * 导出 JPEG 的选项：倍率和压缩质量。导出什么和导出 PNG 一样：选中了对象就导出它们（几个合成一张），否则导出当前画板，
 * 对话框里写明是哪个
 */
export function ExportJpegDialog(props: { onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { onClose } = props;
  const [choice, setChoice] = useState<JpegChoice>(load);
  const [draft, setDraft] = useState(String(choice.quality));
  const target = useMemo(() => {
    const ids = imageExportIds(editor);
    if (ids.length === 0) return null;
    const first = editor.store.get(ids[0]!);
    if (ids.length > 1) return t('jpegExport.selection', { count: ids.length });
    return first ? displayName(first, t) : null;
  }, [editor, t]);
  const setQuality = (value: number): void => {
    if (!Number.isFinite(value)) return;
    const quality = Math.min(100, Math.max(1, Math.round(value)));
    setChoice((c) => ({ ...c, quality }));
    setDraft(String(quality));
  };

  return (
    <Dialog
      title={t('jpegExport.title')}
      submitLabel={t('jpegExport.export')}
      cancelLabel={t('jpegExport.cancel')}
      onClose={onClose}
      onSubmit={() => {
        if (!target) return;
        save(choice);
        onClose();
        // 保存位置的对话框只能在用户刚点过按钮时弹出，所以直接在这一下里开始导出
        void exportImage(editor, 'jpeg', choice.scale, choice.quality);
      }}
    >
      <p className="dialog-hint dialog-target">
        {target ? t('jpegExport.target', { name: target }) : t('jpegExport.nothing')}
      </p>
      <fieldset className="dialog-field">
        <legend>{t('export.scale')}</legend>
        <div className="segmented segmented-small" role="radiogroup" aria-label={t('export.scale')}>
          {SCALES.map((scale) => (
            <button
              key={scale}
              type="button"
              role="radio"
              aria-checked={choice.scale === scale}
              className={choice.scale === scale ? 'is-active' : ''}
              onClick={() => setChoice((c) => ({ ...c, scale }))}
            >
              {scale}x
            </button>
          ))}
        </div>
      </fieldset>
      <label className="dialog-row">
        <span className="dialog-option-text">
          <span>{t('export.quality')}</span>
          <span className="dialog-hint">{t('jpegExport.qualityHint')}</span>
        </span>
        <span className="dialog-quality">
          <input
            type="range"
            className="slider"
            aria-label={t('export.quality')}
            min={1}
            max={100}
            step={1}
            value={choice.quality}
            onChange={(event) => setQuality(event.target.valueAsNumber)}
          />
          <span className="field dialog-number-small">
            <input
              className="field-input"
              type="number"
              min={1}
              max={100}
              step={1}
              value={draft}
              aria-label={t('export.quality')}
              onChange={(event) => {
                setDraft(event.target.value);
                const value = event.target.valueAsNumber;
                if (Number.isFinite(value) && value >= 1 && value <= 100) {
                  setChoice((c) => ({ ...c, quality: Math.round(value) }));
                }
              }}
              onBlur={() => setDraft(String(choice.quality))}
            />
          </span>
        </span>
      </label>
    </Dialog>
  );
}
