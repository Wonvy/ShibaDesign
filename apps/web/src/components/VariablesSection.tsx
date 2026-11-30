import { Plus, Trash2, X } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  activeModeOf,
  aliasKey,
  styleColorIn,
  toHex,
  variableModes,
  type ColorStyleDef,
  type PageNode,
} from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { NumberField } from '../ui/controls';

/**
 * 资源面板的"变量"一节（#167，数据见 core 的 variables.ts）：模式（亮色、暗色……）一排，点一个就切换整份设计；
 * 数字变量一行一个，改值改的是当前模式的，后面的下拉框可以引用别的数字变量（当前模式下）。
 * 颜色变量就是颜色样式，它们每个模式的颜色在颜色样式那一行后面（ModeSwatches）
 */
export function VariablesSection({ editor }: { editor: Editor }): ReactNode {
  const { t } = useTranslation();
  const root = editor.store.root;
  if (root.type !== 'page') return null;
  const modes = variableModes(root);
  const active = activeModeOf(root);
  const numbers = root.numberVariables ?? [];
  const key = aliasKey(root, active);

  const addNumber = (): void => {
    const taken = new Set(numbers.map((v) => v.name));
    let n = 1;
    while (taken.has(t('variables.numberName', { n }))) n++;
    editor.commands.run('variables.addNumber', { name: t('variables.numberName', { n }), value: 8 });
  };

  return (
    <section className="asset-section">
      <h3 className="asset-heading">
        {t('variables.title')}
        <button
          type="button"
          className="icon-btn"
          title={t('variables.addNumber')}
          aria-label={t('variables.addNumber')}
          onClick={addNumber}
        >
          <Plus size={14} />
        </button>
      </h3>
      <div className="mode-bar" role="group" aria-label={t('variables.modes')}>
        {modes.length === 0 ? (
          <button
            type="button"
            className="text-btn action-btn"
            title={t('variables.addDarkHint')}
            onClick={() =>
              editor.commands.run('variables.addMode', {
                name: t('variables.darkName'),
                baseName: t('variables.lightName'),
              })
            }
          >
            {t('variables.addDark')}
          </button>
        ) : (
          <>
            {modes.map((mode) => (
              <ModeChip
                key={mode.id}
                editor={editor}
                id={mode.id}
                name={mode.name}
                active={mode.id === active}
                removable={modes.length > 1}
              />
            ))}
            <button
              type="button"
              className="icon-btn"
              title={t('variables.addMode')}
              aria-label={t('variables.addMode')}
              onClick={() => {
                const taken = new Set(modes.map((m) => m.name));
                let n = modes.length + 1;
                while (taken.has(t('variables.modeName', { n }))) n++;
                editor.commands.run('variables.addMode', { name: t('variables.modeName', { n }) });
              }}
            >
              <Plus size={13} />
            </button>
          </>
        )}
      </div>
      {numbers.length === 0 && <p className="empty-note">{t('variables.noNumbers')}</p>}
      {numbers.map((variable) => (
        <div key={variable.id} className="layer-row asset-row number-var">
          <input
            className="field-input"
            aria-label={t('variables.numberNameLabel')}
            defaultValue={variable.name}
            key={variable.name}
            onBlur={(e) => {
              const name = e.target.value.trim();
              if (name && name !== variable.name)
                editor.commands.run('variables.updateNumber', { id: variable.id, name });
              else e.target.value = variable.name;
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur();
              e.stopPropagation();
            }}
          />
          <NumberField
            label=""
            value={variable.value}
            min={-1e6}
            max={1e6}
            onCommit={(value) => editor.commands.run('variables.updateNumber', { id: variable.id, value })}
          />
          <button
            type="button"
            className="layer-eye"
            title={t('variables.removeNumber', { name: variable.name })}
            aria-label={t('variables.removeNumber', { name: variable.name })}
            onClick={() => editor.commands.run('variables.removeNumber', variable.id)}
          >
            <Trash2 size={13} />
          </button>
          {/* 引用、别的模式的值放在第二行：面板窄，和名字放一行时名字会被挤没 */}
          {(numbers.length > 1 || modes.length > 1) && (
            <div className="number-var-extra">
              {numbers.length > 1 && (
                <select
                  className={`select var-select${variable.aliases?.[key] ? ' is-bound' : ''}`}
                  aria-label={t('variables.alias', { name: variable.name })}
                  title={t('variables.aliasHint')}
                  value={variable.aliases?.[key] ?? ''}
                  onChange={(e) =>
                    editor.commands.run('variables.number.alias', { id: variable.id, targetId: e.target.value || null })
                  }
                >
                  <option value="">{t('variables.aliasNone')}</option>
                  {numbers
                    .filter((v) => v.id !== variable.id)
                    .map((v) => (
                      <option key={v.id} value={v.id}>
                        {t('variables.aliasTo', { name: v.name })}
                      </option>
                    ))}
                </select>
              )}
              {modes.length > 1 && (
                <span className="asset-meta" title={t('variables.otherModes')}>
                  {modes
                    .filter((m) => m.id !== active)
                    .map((m) => `${m.name} ${variable.values?.[m.id] ?? variable.value}`)
                    .join(' · ')}
                </span>
              )}
            </div>
          )}
        </div>
      ))}
    </section>
  );
}

/** 一个模式：点了切换，双击改名，旁边的叉删掉 */
function ModeChip(props: { editor: Editor; id: string; name: string; active: boolean; removable: boolean }): ReactNode {
  const { editor, id, name, active, removable } = props;
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <input
        className="field-input mode-rename"
        aria-label={t('variables.renameMode')}
        defaultValue={name}
        autoFocus
        onFocus={(e) => e.target.select()}
        onBlur={(e) => {
          setEditing(false);
          const next = e.target.value.trim();
          if (next && next !== name) editor.commands.run('variables.renameMode', { id, name: next });
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') e.currentTarget.blur();
          if (e.key === 'Escape') setEditing(false);
          e.stopPropagation();
        }}
      />
    );
  }
  return (
    <span className={`mode-chip${active ? ' is-active' : ''}`}>
      <button
        type="button"
        className="mode-chip-name"
        aria-pressed={active}
        title={t('variables.switchHint')}
        onClick={() => editor.commands.run('variables.setMode', id)}
        onDoubleClick={() => setEditing(true)}
      >
        {name}
      </button>
      {removable && (
        <button
          type="button"
          className="mode-chip-remove"
          title={t('variables.removeMode', { name })}
          aria-label={t('variables.removeMode', { name })}
          onClick={() => editor.commands.run('variables.removeMode', id)}
        >
          <X size={11} />
        </button>
      )}
    </span>
  );
}

/** 颜色样式那一行后面：别的模式下的颜色（小色块，点了切到那个模式）。没有模式时什么都不画 */
export function ModeSwatches({ editor, style }: { editor: Editor; style: ColorStyleDef }): ReactNode {
  const { t } = useTranslation();
  const root = editor.store.root;
  const page: PageNode | undefined = root.type === 'page' ? root : undefined;
  const modes = variableModes(page);
  const active = activeModeOf(page);
  if (modes.length < 2) return null;
  return (
    <span className="mode-swatches">
      {modes
        .filter((m) => m.id !== active)
        .map((m) => {
          const color = styleColorIn(style, m.id);
          const label = t('variables.modeColor', { mode: m.name, color: toHex(color).toUpperCase() });
          return (
            <button
              key={m.id}
              type="button"
              className="mode-swatch"
              title={label}
              aria-label={label}
              style={{ background: `rgba(${color.r * 255}, ${color.g * 255}, ${color.b * 255}, ${color.a})` }}
              onClick={() => editor.commands.run('variables.setMode', m.id)}
            />
          );
        })}
    </span>
  );
}
