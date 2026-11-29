import { useEffect, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_PENCIL_TOLERANCE, MIN_PENCIL_TOLERANCE, type Editor } from '@shiba/editor';
import { useEditorState } from '../editor/context';
import { NumberField, Section } from '../ui/controls';

/** 铅笔的平滑程度记在浏览器里，下次打开还是它 */
const STORAGE_KEY = 'shiba.pencilTolerance';

/** 打开时恢复上次的平滑程度，之后改了都存下来 */
export function usePencilTolerancePersistence(editor: Editor): void {
  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(STORAGE_KEY));
      if (saved > 0) editor.setPencilTolerance(saved);
    } catch {
      // 读不了就用默认的
    }
    let last = editor.pencilTolerance;
    return editor.subscribe(() => {
      if (editor.pencilTolerance === last) return;
      last = editor.pencilTolerance;
      try {
        localStorage.setItem(STORAGE_KEY, String(last));
      } catch {
        // 存不了就只在这次打开里有效
      }
    });
  }, [editor]);
}

/**
 * 选中铅笔时属性栏顶上的一节：平滑程度（拟合允许偏离多远，屏幕像素），以及按住 Alt、Shift 的用法提示
 */
export function PencilOptions({ editor }: { editor: Editor }): ReactNode {
  const { t } = useTranslation();
  const tolerance = useEditorState((s) => s.pencilTolerance);
  return (
    <Section title={t('pencil.title')}>
      <div className="prop-row">
        <span className="prop-label">{t('pencil.smoothing')}</span>
        <div className="prop-controls">
          <input
            type="range"
            className="slider"
            aria-label={t('pencil.smoothing')}
            min={MIN_PENCIL_TOLERANCE}
            max={MAX_PENCIL_TOLERANCE}
            step={0.5}
            value={tolerance}
            onChange={(e) => editor.setPencilTolerance(Number(e.target.value))}
          />
          <NumberField
            label=""
            value={tolerance}
            min={MIN_PENCIL_TOLERANCE}
            max={MAX_PENCIL_TOLERANCE}
            onCommit={(v) => editor.setPencilTolerance(v)}
          />
        </div>
      </div>
      <p className="panel-hint">{t('pencil.hint')}</p>
    </Section>
  );
}
