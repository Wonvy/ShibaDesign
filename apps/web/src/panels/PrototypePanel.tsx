import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_TRANSITION,
  TRANSITION_EFFECTS,
  clickInteraction,
  normalizeLinkUrl,
  slides,
  type Interaction,
  type SlideTransition,
  type TransitionEffect,
} from '@shiba/core';
import { displayName } from '../names';
import { NumberField } from '../ui/controls';
import type { PanelProps } from './registry';

const DIRECTIONS = ['left', 'right', 'top', 'bottom'] as const;

/** 网址输入框：回车、失焦时提交；不能用的网址（javascript: 这类）不收，提示一下 */
function UrlField(props: { value: string; onCommit: (url: string) => void }): ReactNode {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(props.value);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => setDraft(props.value), [props.value]);
  const commit = (): void => {
    if (draft.trim() === props.value) return;
    const url = normalizeLinkUrl(draft);
    setInvalid(url === null && draft.trim() !== '');
    if (url) props.onCommit(url);
  };
  return (
    <>
      <label className="field prototype-field">
        <span className="field-label">{t('prototype.url')}</span>
        <input
          className="field-input"
          type="url"
          inputMode="url"
          spellCheck={false}
          placeholder="https://"
          aria-label={t('prototype.url')}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            setInvalid(false);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') event.currentTarget.blur();
          }}
        />
      </label>
      {invalid && <p className="panel-hint is-error">{t('prototype.badUrl')}</p>}
    </>
  );
}

/**
 * 原型：点这个对象时做什么（跳到某一页、回到上一页），以及过渡效果（默认用目标页自己的切换）。
 * 演示模式和导出的网页里点着玩。几个对象一起选中时显示第一个的，改了统一成这一套
 */
export function PrototypePanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  // 选了"打开链接"、还没填网址的时候（文档里还没有这条交互）
  const [editingUrl, setEditingUrl] = useState(false);
  const first = nodes[0];
  if (!first) return null;
  const interaction = clickInteraction(first);
  const deck = slides(editor.store).filter((s) => !s.deck?.skip);
  const action = interaction?.action;
  const actionValue = !action ? '' : action.type === 'navigate' ? action.target : action.type;

  const write = (next: Interaction | null): void => {
    editor.updateSelection('prototype', (node) =>
      node.type === 'artboard' ? null : { interactions: next ? [next] : undefined },
    );
    editor.store.sealHistory();
  };
  const setAction = (value: string): void => {
    if (!value) return write(null);
    // 选"打开链接"时先放一个空着的输入框，填了网址才写进文档
    if (value === 'url') return setEditingUrl(true);
    setEditingUrl(false);
    const next: Interaction['action'] = value === 'back' ? { type: 'back' } : { type: 'navigate', target: value };
    write({
      trigger: 'click',
      action: next,
      ...(interaction?.transition ? { transition: interaction.transition } : {}),
    });
  };
  const showUrl = editingUrl || action?.type === 'url';
  const setTransition = (patch: Partial<SlideTransition> | null): void => {
    if (!interaction) return;
    const { transition: _old, ...rest } = interaction;
    if (!patch) return write(rest);
    write({ ...rest, transition: { ...(interaction.transition ?? DEFAULT_TRANSITION), ...patch } });
  };
  const transition = interaction?.transition;

  return (
    <div className="prototype-panel">
      <label className="field prototype-field">
        <span className="field-label">{t('prototype.onClick')}</span>
        <select
          className="select"
          value={showUrl ? 'url' : actionValue}
          onChange={(event) => setAction(event.target.value)}
        >
          <option value="">{t('prototype.none')}</option>
          <option value="back">{t('prototype.back')}</option>
          <option value="url">{t('prototype.openUrl')}</option>
          <optgroup label={t('prototype.goTo')}>
            {deck.map((slide, i) => (
              <option key={slide.id} value={slide.id}>
                {i + 1}. {displayName(slide, t)}
              </option>
            ))}
          </optgroup>
        </select>
      </label>
      {showUrl && (
        <UrlField
          value={action?.type === 'url' ? action.url : ''}
          onCommit={(url) => {
            setEditingUrl(false);
            write({ trigger: 'click', action: { type: 'url', url } });
          }}
        />
      )}
      {interaction && action?.type === 'url' && <p className="panel-hint">{t('prototype.urlHint')}</p>}
      {interaction && action?.type !== 'url' && (
        <>
          <label className="field prototype-field">
            <span className="field-label">{t('prototype.transition')}</span>
            <select
              className="select"
              value={transition?.effect ?? ''}
              onChange={(event) => {
                const effect = event.target.value as TransitionEffect | '';
                setTransition(effect ? { effect } : null);
              }}
            >
              <option value="">{t('prototype.targetTransition')}</option>
              {TRANSITION_EFFECTS.map((effect) => (
                <option key={effect} value={effect}>
                  {t(`transition.${effect}`)}
                </option>
              ))}
            </select>
          </label>
          {transition && transition.effect !== 'none' && (
            <div className="field-grid">
              <NumberField
                label={t('prototype.duration')}
                value={transition.duration}
                min={0}
                max={10000}
                suffix="ms"
                onCommit={(v) => setTransition({ duration: v })}
              />
              {transition.effect === 'push' && (
                <label className="field">
                  <span className="field-label">{t('prototype.direction')}</span>
                  <select
                    className="select"
                    value={transition.direction ?? 'left'}
                    onChange={(event) =>
                      setTransition({ direction: event.target.value as SlideTransition['direction'] })
                    }
                  >
                    {DIRECTIONS.map((d) => (
                      <option key={d} value={d}>
                        {t(`direction.${d}`)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          )}
          <p className="panel-hint">{t('prototype.hint')}</p>
        </>
      )}
    </div>
  );
}
