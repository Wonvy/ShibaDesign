import { AlertTriangle } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { fontsInUse, replaceFontFamily, type PageNode } from '@shiba/core';
import { useEditor, useEditorState } from '../editor/context';
import { fontSourcesOf, removeDocumentFamily } from '../font-sources';
import { openOverlay } from '../menus/overlays';
import { FontList, FontSourceFooter, useFontList } from './FontPicker';

/**
 * 文字菜单的"文档里的字体"（打开文件后缺字体的提示里点"查看"也是它）：
 * - 用到的字体：每个字体从哪来（随应用带的、本机的、文档里带的），缺的写明用什么代替显示，可以一键换成别的字体；
 * - 文档里带的字体文件：可以去掉；
 * - 底下是本机字体的状态和"添加字体文件"：加进来的字体和缺的同名时，缺的那些文字自动换回原来的样子。
 */
export function DocumentFontsDialog(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  useFontList(editor);
  // 文档变了（替换了字体、加了字体文件）要重新列
  useEditorState((s) => s.docVersion);
  const sources = fontSourcesOf(editor);
  const [replacing, setReplacing] = useState<{ family: string; anchor: DOMRect } | null>(null);
  const close = (): void => openOverlay(null);
  // 缺的排在前面
  const usages = fontsInUse(editor.store).sort(
    (a, b) => Number(editor.fonts.isMissing(b.family)) - Number(editor.fonts.isMissing(a.family)),
  );
  const embedded = documentFonts(editor.store.root as PageNode);
  const origin = (name: string): string => {
    if (editor.fonts.isMissing(name)) return 'missing';
    const canonical = editor.fonts.canonical(name)!;
    return editor.fonts.familyInfos().find((f) => f.name === canonical)?.origin ?? 'document';
  };

  return (
    <div
      className="dialog-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        className="dialog document-fonts"
        role="dialog"
        aria-modal="true"
        aria-label={t('fonts.documentFonts')}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Escape' && !replacing) close();
        }}
      >
        <h2 className="dialog-title">{t('fonts.documentFonts')}</h2>
        <h3 className="document-fonts-heading">{t('fonts.used')}</h3>
        {usages.length === 0 && <p className="menu-hint">{t('fonts.noneUsed')}</p>}
        <ul className="document-fonts-list">
          {usages.map((usage) => {
            const kind = origin(usage.family);
            const slot = usage.slots.has('latin') ? 'latin' : 'cjk';
            const substitute = kind === 'missing' ? editor.fonts.substituteOf(usage.family, slot) : null;
            const actualFamily = kind !== 'missing' ? (editor.fonts.canonical(usage.family) ?? usage.family) : null;
            return (
              <li key={usage.family} className={`document-font${kind === 'missing' ? ' is-missing' : ''}`}>
                <div className="document-font-text">
                  <span
                    className="document-font-name"
                    style={actualFamily ? { fontFamily: `"${actualFamily.replace(/"/g, '')}", sans-serif` } : undefined}
                  >
                    {kind === 'missing' && <AlertTriangle size={13} className="font-missing-icon" aria-hidden />}
                    {editor.fonts.label(usage.family)}
                  </span>
                  <span className="dialog-hint">
                    {kind === 'missing'
                      ? t('fonts.substitutedBy', { substitute: substitute ?? '' })
                      : t(`fonts.origin.${kind}`)}
                    {/* 按别名认到的（"微软雅黑"认成 Microsoft YaHei）：写明实际用的是哪个 */}
                    {kind !== 'missing' && editor.fonts.canonical(usage.family) !== usage.family
                      ? t('fonts.aliasOf', { name: editor.fonts.canonical(usage.family) })
                      : ''}
                    {' · '}
                    {t('fonts.usage', { count: usage.texts + usage.styles })}
                  </span>
                </div>
                <button
                  type="button"
                  className="text-btn"
                  onClick={(event) =>
                    setReplacing({ family: usage.family, anchor: event.currentTarget.getBoundingClientRect() })
                  }
                >
                  {t('fonts.replace')}
                </button>
              </li>
            );
          })}
        </ul>
        {embedded.length > 0 && (
          <>
            <h3 className="document-fonts-heading">{t('fonts.embedded')}</h3>
            <ul className="document-fonts-list">
              {embedded.map(({ family, faces }) => (
                <li key={family} className="document-font">
                  <div className="document-font-text">
                    <span
                      className="document-font-name"
                      style={{ fontFamily: `"${family.replace(/"/g, '')}", sans-serif` }}
                    >
                      {family}
                    </span>
                    <span className="dialog-hint">{t('fonts.faces', { count: faces })}</span>
                  </div>
                  <button type="button" className="text-btn" onClick={() => removeDocumentFamily(editor, family)}>
                    {t('fonts.remove')}
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
        <FontSourceFooter editor={editor} sources={sources} inDialog />
        <div className="dialog-actions">
          <button type="button" className="text-btn is-primary" onClick={close}>
            {t('fonts.done')}
          </button>
        </div>
        {replacing && (
          <FontList
            anchor={replacing.anchor}
            value={replacing.family}
            onPick={(name) => {
              const from = replacing.family;
              setReplacing(null);
              replaceFontFamily(editor.store, from, name);
              editor.store.sealHistory();
            }}
            onClose={() => setReplacing(null)}
            footer={false}
          />
        )}
      </div>
    </div>
  );
}

/** 文档里带的字体文件，按家族数个数 */
function documentFonts(page: PageNode): { family: string; faces: number }[] {
  const counts = new Map<string, number>();
  for (const font of page.fonts ?? []) counts.set(font.family, (counts.get(font.family) ?? 0) + 1);
  return [...counts].map(([family, faces]) => ({ family, faces }));
}
