import { DEFAULT_PASTE_STYLE_OPTIONS, PASTE_STYLE_KEYS, type PasteStyleKey } from '@shiba/editor';
import { Download, Trash2, Upload } from 'lucide-react';
import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  PackError,
  exportLocale,
  importLocale,
  listLocales,
  removeCustomLocale,
  setLocale,
  subscribeLocales,
} from '../i18n';
import { useEditor, useEditorState } from '../editor/context';
import { THEMES, setThemePreference, useTheme } from '../theme';
import { toast } from '../ui/toast';
import { openOverlay } from './overlays';

function download(filename: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

/**
 * 设置（文件菜单的"设置…"，⌘,）：主题和界面语言。以前这两样是标题栏右边的两个按钮，平时很少改，却一直占着标题栏的位置。
 * 改了马上生效（主题、语言本来就各自记在浏览器里），没有"取消"；按 Esc、点背景、点"完成"关掉。
 * 语言这里还能导出当前的语言包去翻译、导入翻译好的语言包、移除导入的语言包
 */
export function SettingsDialog(): ReactNode {
  const editor = useEditor();
  const selectionToolbar = useEditorState((s) => s.view.selectionToolbar);
  const pasteStyle = useEditorState((s) => s.view.pasteStyle);
  const togglePasteStyle = (key: PasteStyleKey, checked: boolean): void => {
    editor.setView({ pasteStyle: { ...pasteStyle, [key]: checked } });
  };
  const allPasteChecked = PASTE_STYLE_KEYS.every((k) => pasteStyle[k]);
  const { t, i18n } = useTranslation();
  const { preference } = useTheme();
  const locales = useSyncExternalStore(subscribeLocales, listLocales);
  const fileRef = useRef<HTMLInputElement>(null);
  const current = i18n.language;
  const close = (): void => openOverlay(null);
  const themes = [{ id: 'system', labelKey: 'theme.system' }, ...THEMES];

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      openOverlay(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  const onFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    try {
      const result = await importLocale(await file.text());
      // 导入后界面已经切到新语言，所以这里用 i18n.t 取新语言的提示文字
      toast(
        result.missing > 0
          ? i18n.t('language.importedMissing', { name: result.name, count: result.missing })
          : i18n.t('language.imported', { name: result.name }),
      );
    } catch (error) {
      const reason = error instanceof PackError ? error.reason : 'notJson';
      toast(t('language.invalid', { reason: t(`language.reason.${reason}`) }), 'error');
    }
  };

  return (
    <div
      className="dialog-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        className="dialog settings"
        role="dialog"
        aria-modal="true"
        aria-label={t('settings.title')}
        onKeyDown={(event) => {
          // 对话框里的按键不传给编辑器的快捷键
          event.stopPropagation();
          if (event.key === 'Escape') close();
        }}
      >
        <h2 className="dialog-title">{t('settings.title')}</h2>

        <fieldset className="dialog-field">
          <legend>{t('theme.label')}</legend>
          <div className="segmented settings-theme" role="radiogroup" aria-label={t('theme.label')}>
            {themes.map((theme) => (
              <button
                key={theme.id}
                type="button"
                role="radio"
                aria-checked={preference === theme.id}
                className={preference === theme.id ? 'is-active' : ''}
                onClick={() => setThemePreference(theme.id)}
              >
                {t(theme.labelKey)}
              </button>
            ))}
          </div>
        </fieldset>

        <fieldset className="dialog-field">
          <legend>{t('settings.canvas')}</legend>
          <label className="dialog-option">
            <input
              type="checkbox"
              checked={selectionToolbar}
              onChange={(event) => editor.setView({ selectionToolbar: event.target.checked })}
            />
            <span className="dialog-option-text">
              <span>{t('settings.selectionToolbar')}</span>
              <span className="dialog-hint">{t('settings.selectionToolbarHint')}</span>
            </span>
          </label>
        </fieldset>

        <fieldset className="dialog-field">
          <legend>{t('pasteStyle.title')}</legend>
          <p className="dialog-hint">{t('pasteStyle.hint')}</p>
          <div className="settings-paste-grid">
            {PASTE_STYLE_KEYS.map((key) => (
              <label key={key} className="dialog-option">
                <input
                  type="checkbox"
                  checked={pasteStyle[key]}
                  onChange={(event) => togglePasteStyle(key, event.target.checked)}
                />
                <span>{t(`pasteStyle.${key}`)}</span>
              </label>
            ))}
          </div>
          {!allPasteChecked && (
            <div className="settings-pack">
              <button
                type="button"
                className="text-btn text-btn-small"
                onClick={() => editor.setView({ pasteStyle: { ...DEFAULT_PASTE_STYLE_OPTIONS } })}
              >
                {t('pasteStyle.selectAll')}
              </button>
            </div>
          )}
        </fieldset>

        <fieldset className="dialog-field">
          <legend>{t('language.label')}</legend>
          {locales.map((locale) => (
            <div key={locale.code} className="settings-locale">
              <label className="dialog-option">
                <input
                  type="radio"
                  name="settings-locale"
                  checked={locale.code === current}
                  onChange={() => void setLocale(locale.code)}
                />
                <span className="dialog-option-text settings-locale-name">
                  <span>{locale.name}</span>
                  {locale.custom && <span className="badge">{t('language.custom')}</span>}
                </span>
              </label>
              {locale.custom && (
                <button
                  type="button"
                  className="menu-icon"
                  title={t('language.remove')}
                  aria-label={`${t('language.remove')}: ${locale.name}`}
                  onClick={() => void removeCustomLocale(locale.code)}
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          ))}
          <div className="settings-pack">
            <button
              type="button"
              className="text-btn text-btn-small"
              onClick={() => {
                const file = exportLocale(current);
                download(file.filename, file.content);
              }}
            >
              <Download size={13} />
              {t('language.export')}
            </button>
            <button type="button" className="text-btn text-btn-small" onClick={() => fileRef.current?.click()}>
              <Upload size={13} />
              {t('language.import')}
            </button>
          </div>
          <p className="dialog-hint settings-hint">{t('language.hint')}</p>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(event) => {
              void onFile(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
        </fieldset>

        <div className="dialog-actions">
          <button type="button" className="text-btn is-primary" autoFocus onClick={close}>
            {t('settings.done')}
          </button>
        </div>
      </div>
    </div>
  );
}
