import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../ui/Dialog';
import { saveWorkspace, savedWorkspaces } from './store';

/** 把现在的面板布局存成一个工作区：输入名字，同名的覆盖（提示一下） */
function SaveWorkspaceDialog(props: { onClose: () => void }): ReactNode {
  const { t } = useTranslation();
  const [name, setName] = useState(() => t('dock.workspaceName', { n: savedWorkspaces().length + 1 }));
  const clean = name.trim();
  const exists = savedWorkspaces().some((w) => w.name === clean);
  return (
    <Dialog
      title={t('dock.saveWorkspaceTitle')}
      submitLabel={t('dock.saveWorkspaceOk')}
      cancelLabel={t('path.cancel')}
      onClose={props.onClose}
      onSubmit={() => {
        if (!clean) return;
        saveWorkspace(clean);
        props.onClose();
      }}
    >
      <label className="dialog-row">
        <span className="dialog-option-text">
          <span>{t('dock.workspaceNameLabel')}</span>
          <span className="dialog-hint">{exists ? t('dock.workspaceReplace') : t('dock.workspaceHint')}</span>
        </span>
        <span className="field">
          <input
            className="field-input"
            value={name}
            maxLength={40}
            autoFocus
            onFocus={(event) => event.target.select()}
            onChange={(event) => setName(event.target.value)}
          />
        </span>
      </label>
    </Dialog>
  );
}

let open = false;
const listeners = new Set<() => void>();

/** 打开或关掉"存为工作区"的对话框；由 DockHost 里的 SaveWorkspaceHost 画 */
export function openSaveWorkspace(next: boolean): void {
  open = next;
  for (const listener of [...listeners]) listener();
}

export function SaveWorkspaceHost(): ReactNode {
  const shown = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => open,
  );
  return shown ? <SaveWorkspaceDialog onClose={() => openSaveWorkspace(false)} /> : null;
}
