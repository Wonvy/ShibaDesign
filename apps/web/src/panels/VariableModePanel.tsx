import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { activeModeOf, variableModes } from '@shiba/core';
import type { PanelProps } from './registry';

/** 文档有变量模式、选中的全是画板时才有这块 */
export function showVariableModePanel({ editor, nodes }: PanelProps): boolean {
  const root = editor.store.root;
  return root.type === 'page' && variableModes(root).length > 0 && nodes.every((n) => n.type === 'artboard');
}

/**
 * 画板用哪个变量模式：跟着文档（工具栏、变量面板切的那个），或者固定用某一个——比如亮色、暗色两版并排放着看。
 * 几个画板设的不一样时显示空着
 */
export function VariableModePanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const root = editor.store.root;
  if (root.type !== 'page') return null;
  const modes = variableModes(root);
  const current = modes.find((m) => m.id === activeModeOf(root));
  const values = new Set(nodes.map((n) => (n.type === 'artboard' ? (n.variableMode ?? '') : '')));
  const value = values.size === 1 ? [...values][0]! : '*';
  return (
    <div className="prop-row">
      <span className="prop-label">{t('variables.boardMode')}</span>
      <div className="prop-controls">
        <select
          className="select"
          aria-label={t('variables.boardMode')}
          title={t('variables.boardModeHint')}
          value={value}
          onChange={(e) => editor.commands.run('variables.setBoardMode', { modeId: e.target.value || null })}
        >
          {value === '*' && (
            <option value="*" disabled>
              {t('text.mixed')}
            </option>
          )}
          <option value="">{t('variables.followDocument', { name: current?.name ?? '' })}</option>
          {modes.map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
