import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditor } from '../editor/context';
import { Dialog } from '../ui/Dialog';

/** 上次用的半径记在浏览器里，下次打开还是它 */
const STORAGE_KEY = 'shiba.anchorRadius';
const DEFAULT_RADIUS = 10;

function load(): number {
  try {
    const saved = Number(localStorage.getItem(STORAGE_KEY));
    return Number.isFinite(saved) && saved > 0 ? saved : DEFAULT_RADIUS;
  } catch {
    return DEFAULT_RADIUS;
  }
}

function save(radius: number): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(radius));
  } catch {
    // 隐私模式下存不了，下次用默认值
  }
}

/** 直接选择工具里选中的锚点设圆角半径（锚点右键菜单的"圆角…"）。0 去掉圆角；一步撤销 */
function AnchorRadiusDialog(props: { onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const [draft, setDraft] = useState(() => String(load()));
  const radius = Number(draft);
  const valid = draft.trim() !== '' && Number.isFinite(radius) && radius >= 0;
  return (
    <Dialog
      title={t('anchor.radiusTitle')}
      submitLabel={t('path.apply')}
      cancelLabel={t('path.cancel')}
      onClose={props.onClose}
      onSubmit={() => {
        if (!valid) return;
        save(radius);
        props.onClose();
        editor.commands.run('anchor.radius', radius);
      }}
    >
      <label className="dialog-row">
        <span className="dialog-option-text">
          <span>{t('anchor.radius')}</span>
          <span className="dialog-hint">{t('anchor.radiusHint')}</span>
        </span>
        <span className="field dialog-number">
          <input
            className="field-input"
            type="number"
            min={0}
            step={1}
            value={draft}
            aria-invalid={!valid}
            autoFocus
            onFocus={(event) => event.target.select()}
            onChange={(event) => setDraft(event.target.value)}
          />
        </span>
      </label>
    </Dialog>
  );
}

let open = false;
const listeners = new Set<() => void>();

/** 打开或关掉锚点圆角的对话框；由 App 里的 AnchorRadiusDialogHost 画 */
export function openAnchorRadiusDialog(next: boolean): void {
  open = next;
  for (const listener of [...listeners]) listener();
}

export function AnchorRadiusDialogHost(): ReactNode {
  const shown = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => open,
  );
  return shown ? <AnchorRadiusDialog onClose={() => openAnchorRadiusDialog(false)} /> : null;
}
