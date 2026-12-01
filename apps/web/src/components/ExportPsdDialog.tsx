import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditor } from '../editor/context';
import { exportPsd, psdExportTargets, type PsdExportChoice } from '../files';
import { Dialog, DialogOption } from '../ui/Dialog';

const STORAGE_KEY = 'shiba.psdExport';

function loadChoice(): PsdExportChoice {
  const fallback: PsdExportChoice = { scope: 'current', scale: 1 };
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<PsdExportChoice> | null;
    return {
      scope: saved?.scope === 'all' ? 'all' : fallback.scope,
      scale: saved?.scale === 2 ? 2 : fallback.scale,
    };
  } catch {
    return fallback;
  }
}

function saveChoice(choice: PsdExportChoice): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(choice));
  } catch {
    // 隐私模式下存不了，下次用默认值
  }
}

/** 导出 PSD 的选项：当前画板还是全部画板、1 倍还是 2 倍像素 */
export function ExportPsdDialog(props: { onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { onClose } = props;
  const targets = useMemo(() => psdExportTargets(editor), [editor]);
  const [choice, setChoice] = useState<PsdExportChoice>(() => {
    const saved = loadChoice();
    if (!targets.current) return { ...saved, scope: 'all' };
    if (targets.all <= 1) return { ...saved, scope: 'current' };
    return saved;
  });
  const set = (patch: Partial<PsdExportChoice>): void => setChoice((c) => ({ ...c, ...patch }));

  return (
    <Dialog
      title={t('psdExport.title')}
      submitLabel={t('psdExport.export')}
      cancelLabel={t('psdExport.cancel')}
      onClose={onClose}
      onSubmit={() => {
        saveChoice(choice);
        onClose();
        void exportPsd(editor, choice);
      }}
    >
      <fieldset className="dialog-field">
        <legend>{t('psdExport.scope')}</legend>
        <DialogOption
          name="scope"
          checked={choice.scope === 'current'}
          onSelect={() => set({ scope: 'current' })}
          label={targets.current ? t('psdExport.current', { name: targets.current }) : t('psdExport.noCurrent')}
          disabled={!targets.current}
        />
        <DialogOption
          name="scope"
          checked={choice.scope === 'all'}
          onSelect={() => set({ scope: 'all' })}
          label={t('psdExport.all', { count: targets.all })}
          hint={t('psdExport.allHint')}
          disabled={targets.all === 0}
        />
      </fieldset>
      <fieldset className="dialog-field">
        <legend>{t('psdExport.scale')}</legend>
        <DialogOption
          name="scale"
          checked={choice.scale === 1}
          onSelect={() => set({ scale: 1 })}
          label="1x"
          hint={t('psdExport.scale1Hint')}
        />
        <DialogOption
          name="scale"
          checked={choice.scale === 2}
          onSelect={() => set({ scale: 2 })}
          label="2x"
          hint={t('psdExport.scale2Hint')}
        />
      </fieldset>
    </Dialog>
  );
}
