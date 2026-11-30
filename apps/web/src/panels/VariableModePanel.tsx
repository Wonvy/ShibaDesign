import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { activeModeOf, nodeMode, variableModes } from '@shiba/core';
import type { PanelProps } from './registry';

/** 文档有变量模式、选中的全是画板或画框时才有这块 */
export function showVariableModePanel({ editor, nodes }: PanelProps): boolean {
  const root = editor.store.root;
  return (
    root.type === 'page' &&
    variableModes(root).length > 0 &&
    nodes.length > 0 &&
    nodes.every((n) => n.type === 'artboard' || n.type === 'frame')
  );
}

/**
 * 画板、画框用哪个变量模式：跟着外面（画板跟着文档，就是工具栏、变量面板切的那个；画框跟着所在的画板、画框），
 * 或者固定用某一个——比如亮色、暗色两版并排放着看，或者一张卡片单独用暗色。几个设的不一样时显示空着
 */
export function VariableModePanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const root = editor.store.root;
  if (root.type !== 'page') return null;
  const modes = variableModes(root);
  const nameOf = (id: string | null): string => modes.find((m) => m.id === id)?.name ?? '';
  const values = new Set(nodes.map((n) => (n.type === 'artboard' || n.type === 'frame' ? (n.variableMode ?? '') : '')));
  const value = values.size === 1 ? [...values][0]! : '*';
  const frames = nodes.every((n) => n.type === 'frame');
  // 不单独设时用的模式：画板是文档的当前模式，画框是外面那一层算出来的（几个不一样时不写名字）
  const inherited = new Set(
    nodes.map((n) => {
      const parent = n.type === 'frame' && n.parent ? editor.store.get(n.parent) : undefined;
      return parent ? nodeMode(editor.store, parent, root) : activeModeOf(root);
    }),
  );
  const follow = nodes.every((n) => n.type === 'artboard')
    ? t('variables.followDocument', { name: nameOf(activeModeOf(root)) })
    : inherited.size === 1
      ? t('variables.followOuter', { name: nameOf([...inherited][0]!) })
      : t('variables.followOuterMixed');
  const label = frames ? t('variables.frameMode') : t('variables.boardMode');
  return (
    <div className="prop-row">
      <span className="prop-label">{label}</span>
      <div className="prop-controls">
        <select
          className="select"
          aria-label={label}
          title={frames ? t('variables.frameModeHint') : t('variables.boardModeHint')}
          value={value}
          onChange={(e) => editor.commands.run('variables.setBoardMode', { modeId: e.target.value || null })}
        >
          {value === '*' && (
            <option value="*" disabled>
              {t('text.mixed')}
            </option>
          )}
          <option value="">{follow}</option>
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
