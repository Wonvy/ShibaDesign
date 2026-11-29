import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Dialog } from '../ui/Dialog';

/**
 * 打开有密码保护的 PDF 时问密码。files.ts 里调 askPdfPassword 等用户输入（取消时是 null），
 * 对话框由 App 里的 PasswordDialogHost 画。密码只交给解析库解密，不保存、不记进"打开最近"
 */

interface Request {
  name: string;
  /** 上一次输的不对 */
  wrong: boolean;
  resolve: (password: string | null) => void;
}

let pending: Request | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

export function askPdfPassword(name: string, wrong: boolean): Promise<string | null> {
  pending?.resolve(null);
  return new Promise((resolve) => {
    pending = { name, wrong, resolve };
    emit();
  });
}

function finish(password: string | null): void {
  const request = pending;
  pending = null;
  emit();
  request?.resolve(password);
}

function PasswordDialog(props: { request: Request }): ReactNode {
  const { t } = useTranslation();
  const [password, setPassword] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  return (
    <Dialog
      title={t('pdf.password.title')}
      submitLabel={t('pdf.password.open')}
      cancelLabel={t('pdf.password.cancel')}
      onSubmit={() => finish(password)}
      onClose={() => finish(null)}
    >
      <p className="dialog-hint">{t('pdf.password.hint', { name: props.request.name })}</p>
      <label className="field">
        <input
          ref={input}
          className="field-input"
          type="password"
          autoComplete="off"
          aria-label={t('pdf.password.label')}
          value={password}
          onChange={(event) => setPassword(event.target.value)}
        />
      </label>
      {props.request.wrong && <p className="dialog-error">{t('pdf.password.wrong')}</p>}
    </Dialog>
  );
}

export function PasswordDialogHost(): ReactNode {
  const request = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => pending,
  );
  // 换了一次请求（输错重来）时重新挂载，输入框清空
  return request ? <PasswordDialog key={`${request.name}:${String(request.wrong)}`} request={request} /> : null;
}
