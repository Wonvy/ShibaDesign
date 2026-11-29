import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { readNumberTarget, type NumberTarget, type SceneNode } from '@shiba/core';
import type { Editor } from '@shiba/editor';

/**
 * 数值框旁边的小下拉框：把这一项绑到一个数字变量上（见 core 的 variables.ts）。文档里没有数字变量时不显示。
 * 几个对象绑的不一样时显示空着
 */
export function NumberVarPicker(props: {
  editor: Editor;
  nodes: readonly SceneNode[];
  target: NumberTarget;
}): ReactNode {
  const { editor, nodes, target } = props;
  const { t } = useTranslation();
  const root = editor.store.root;
  const variables = root.type === 'page' ? (root.numberVariables ?? []) : [];
  const usable = nodes.filter((n) => readNumberTarget(n, target) !== null);
  if (variables.length === 0 || usable.length === 0) return null;
  const ids = new Set(usable.map((n) => n.numberVars?.[target] ?? ''));
  const bound = ids.size === 1 ? [...ids][0]! : '';
  const name = variables.find((v) => v.id === bound)?.name;
  return (
    <select
      className={`select var-select${bound ? ' is-bound' : ''}`}
      aria-label={t('variables.bind')}
      title={name ? t('variables.boundTo', { name }) : t('variables.bindHint')}
      value={bound}
      onChange={(e) => editor.commands.run('variables.bind', { target, variableId: e.target.value || null })}
    >
      <option value="">{t('variables.unbound')}</option>
      {variables.map((v) => (
        <option key={v.id} value={v.id}>
          {v.name} · {Math.round(v.value * 100) / 100}
        </option>
      ))}
    </select>
  );
}
