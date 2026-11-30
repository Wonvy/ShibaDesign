import { useSyncExternalStore, type ReactNode } from 'react';

interface Toast {
  id: number;
  message: string;
  /** warning：不是出错，但内容值得多看一会儿 */
  kind: 'info' | 'error' | 'warning';
  /** 提示后面的按钮（比如"取消"） */
  action?: { label: string; run(): void };
  /** 有的话提示最后多一个关掉的"×"，这是它给读屏软件念的名字 */
  closeLabel?: string;
  /** 第二个按钮（比如"跳过这个版本"），点了以后提示关掉 */
  secondary?: { label: string; run(): void };
  /** 消息下面小一号的几行（比如发布说明），按纯文字显示、保留换行 */
  detail?: string;
}

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

/**
 * 在屏幕底部显示一条几秒后自动消失的提示
 * @param action 提示后面的按钮（比如"查看"），点了以后提示关掉
 */
export function toast(message: string, kind: Toast['kind'] = 'info', action?: { label: string; run(): void }): void {
  const id = nextId++;
  const close = (): void => {
    toasts = toasts.filter((t) => t.id !== id);
    emit();
  };
  toasts = [
    ...toasts,
    {
      id,
      message,
      kind,
      ...(action
        ? {
            action: {
              label: action.label,
              run: () => {
                close();
                action.run();
              },
            },
          }
        : {}),
    },
  ];
  emit();
  setTimeout(
    () => {
      toasts = toasts.filter((t) => t.id !== id);
      emit();
    },
    kind === 'warning' ? 10000 : kind === 'error' ? 6000 : 4000,
  );
}

/**
 * 显示一条不会自动消失的提示，用于要等一会儿的操作。
 * 返回的对象可以更新文字；操作结束后必须调用 close。
 * @param action 提示后面的按钮，比如可以中途取消的操作给一个"取消"
 * @param closeLabel 给了的话最后多一个"×"，用户可以自己关掉（比如"有新版本"这种不急的提示）
 */
export function busyToast(
  message: string,
  action?: { label: string; run(): void },
  closeLabel?: string,
  extra: { secondary?: { label: string; run(): void }; detail?: string } = {},
): { update(message: string): void; close(): void } {
  const id = nextId++;
  const secondary = extra.secondary
    ? {
        label: extra.secondary.label,
        run: () => {
          toasts = toasts.filter((t) => t.id !== id);
          emit();
          extra.secondary!.run();
        },
      }
    : undefined;
  toasts = [
    ...toasts,
    {
      id,
      message,
      kind: 'info',
      action,
      closeLabel,
      ...(secondary ? { secondary } : {}),
      ...(extra.detail ? { detail: extra.detail } : {}),
    },
  ];
  emit();
  return {
    update(next) {
      toasts = toasts.map((t) => (t.id === id ? { ...t, message: next } : t));
      emit();
    },
    close() {
      toasts = toasts.filter((t) => t.id !== id);
      emit();
    },
  };
}

export function Toasts(): ReactNode {
  const items = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => toasts,
  );
  return (
    <div className="toasts" role="status" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`}>
          {t.detail ? (
            <span className="toast-text">
              {t.message}
              <span className="toast-detail">{t.detail}</span>
            </span>
          ) : (
            t.message
          )}
          {t.action && (
            <button type="button" className="toast-action" onClick={t.action.run}>
              {t.action.label}
            </button>
          )}
          {t.secondary && (
            <button type="button" className="toast-action" onClick={t.secondary.run}>
              {t.secondary.label}
            </button>
          )}
          {t.closeLabel && (
            <button
              type="button"
              className="toast-close"
              aria-label={t.closeLabel}
              title={t.closeLabel}
              onClick={() => {
                toasts = toasts.filter((item) => item.id !== t.id);
                emit();
              }}
            >
              ×
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
