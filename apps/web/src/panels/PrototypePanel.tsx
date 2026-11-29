import { Minus, Plus } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  DEFAULT_TRANSITION,
  FRAME_SCROLLS,
  INTERACTION_TRIGGERS,
  OVERLAY_POSITIONS,
  TRANSITION_EFFECTS,
  actionFitsTrigger,
  normalizeLinkUrl,
  slides,
  withInteraction,
  type FrameScroll,
  type Interaction,
  type InteractionAction,
  type InteractionTrigger,
  type OverlayPosition,
  type SceneNode,
  type SlideTransition,
  type TransitionEffect,
} from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { displayName } from '../names';
import { IconButton, NumberField } from '../ui/controls';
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
 * 下拉框里动作的值：navigate 是目标页的 id，弹窗、换样子带前缀，别的是动作的类型。
 * 打开链接（url）在填网址之前只是界面上的草稿
 */
function actionValue(action: InteractionAction | undefined): string {
  if (!action) return '';
  if (action.type === 'navigate') return action.target;
  if (action.type === 'overlay') return `overlay:${action.target}`;
  if (action.type === 'swap') return `swap:${action.target}`;
  return action.type;
}

/** 换样子能选的对象：直接摆在画布上的（不在画板里）、以及不当幻灯片的画板里的 */
function swapCandidates(editor: Editor): SceneNode[] {
  const { store } = editor;
  const out: SceneNode[] = [];
  for (const node of store.children(store.root.id)) {
    if (node.type !== 'artboard') out.push(node);
    else if (!node.deck) out.push(...store.children(node.id));
  }
  return out;
}

/** 一条交互：触发方式、动作，以及动作的设置（网址、弹窗的位置、过渡效果） */
function InteractionRow(props: {
  editor: Editor;
  trigger: InteractionTrigger;
  interaction: Interaction | null;
  /** 还能换成的触发方式（自己的加上没被别的交互占用的） */
  triggers: readonly InteractionTrigger[];
  onChange: (next: Interaction | null) => void;
  onTrigger: (trigger: InteractionTrigger) => void;
}): ReactNode {
  const { t } = useTranslation();
  const { editor, trigger, interaction } = props;
  // 选了"打开链接"、还没填网址的时候
  const [editingUrl, setEditingUrl] = useState(false);
  const action = interaction?.action;
  const store = editor.store;
  const deck = slides(store).filter((s) => !s.deck?.skip);
  const artboards = store.children(store.root.id).filter((n) => n.type === 'artboard');
  const canSwap = actionFitsTrigger('swap', trigger);
  const candidates = canSwap ? swapCandidates(editor) : [];
  // 现在换成的对象不在候选里（比如在某一页幻灯片里）时也列出来
  const swapTarget = action?.type === 'swap' ? store.get(action.target) : undefined;
  if (swapTarget && !candidates.includes(swapTarget)) candidates.unshift(swapTarget);
  // 打开网址要用户的操作才能开新窗口：悬停、拖动开不了
  const canUrl = trigger === 'click' || trigger === 'press';

  const write = (next: InteractionAction): void => {
    const keep = interaction?.transition && next.type !== 'url' && next.type !== 'swap' && next.type !== 'close';
    props.onChange({ trigger, action: next, ...(keep ? { transition: interaction.transition } : {}) });
  };
  const setAction = (value: string): void => {
    setEditingUrl(false);
    if (!value) return props.onChange(null);
    if (value === 'url') return setEditingUrl(true);
    if (value === 'back' || value === 'close') return write({ type: value });
    if (value.startsWith('overlay:')) return write({ type: 'overlay', target: value.slice(8) });
    if (value.startsWith('swap:')) return write({ type: 'swap', target: value.slice(5) });
    write({ type: 'navigate', target: value });
  };
  const setOverlay = (patch: Partial<Extract<InteractionAction, { type: 'overlay' }>>): void => {
    if (action?.type !== 'overlay') return;
    props.onChange({ ...interaction!, action: { ...action, ...patch } });
  };
  const setTransition = (patch: Partial<SlideTransition> | null): void => {
    if (!interaction) return;
    const { transition: _old, ...rest } = interaction;
    if (!patch) return props.onChange(rest);
    props.onChange({ ...rest, transition: { ...(interaction.transition ?? DEFAULT_TRANSITION), ...patch } });
  };
  const showUrl = editingUrl || action?.type === 'url';
  const transition = interaction?.transition;
  const moves = action?.type === 'navigate' || action?.type === 'back' || action?.type === 'overlay';

  return (
    <div className="prototype-row">
      <div className="prototype-row-head">
        <select
          className="select prototype-trigger"
          aria-label={t('prototype.triggerLabel')}
          value={trigger}
          onChange={(event) => props.onTrigger(event.target.value as InteractionTrigger)}
        >
          {props.triggers.map((option) => (
            <option key={option} value={option} disabled={!!action && !actionFitsTrigger(action.type, option)}>
              {t(`prototype.trigger.${option}`)}
            </option>
          ))}
        </select>
        {interaction && (
          <IconButton title={t('prototype.remove')} onClick={() => props.onChange(null)}>
            <Minus size={14} />
          </IconButton>
        )}
      </div>
      <label className="field prototype-field">
        <span className="field-label">{t('prototype.action')}</span>
        <select
          className="select"
          value={showUrl ? 'url' : actionValue(action)}
          onChange={(event) => setAction(event.target.value)}
        >
          <option value="">{t('prototype.none')}</option>
          <option value="back">{t('prototype.back')}</option>
          {canUrl && <option value="url">{t('prototype.openUrl')}</option>}
          <option value="close">{t('prototype.close')}</option>
          <optgroup label={t('prototype.goTo')}>
            {deck.map((slide, i) => (
              <option key={slide.id} value={slide.id}>
                {i + 1}. {displayName(slide, t)}
              </option>
            ))}
          </optgroup>
          <optgroup label={t('prototype.openOverlay')}>
            {artboards.map((board) => (
              <option key={board.id} value={`overlay:${board.id}`}>
                {displayName(board, t)}
              </option>
            ))}
          </optgroup>
          {canSwap && (
            <optgroup label={t('prototype.swap')}>
              {candidates.map((node) => (
                <option key={node.id} value={`swap:${node.id}`}>
                  {displayName(node, t)}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      </label>
      {showUrl && (
        <UrlField
          value={action?.type === 'url' ? action.url : ''}
          onCommit={(url) => {
            setEditingUrl(false);
            write({ type: 'url', url });
          }}
        />
      )}
      {action?.type === 'overlay' && (
        <>
          <label className="field prototype-field">
            <span className="field-label">{t('prototype.position')}</span>
            <select
              className="select"
              value={action.position ?? 'center'}
              onChange={(event) => setOverlay({ position: event.target.value as OverlayPosition })}
            >
              {OVERLAY_POSITIONS.map((position) => (
                <option key={position} value={position}>
                  {t(`prototype.pos.${position}`)}
                </option>
              ))}
            </select>
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={action.closeOutside !== false}
              onChange={(event) => setOverlay({ closeOutside: event.target.checked ? undefined : false })}
            />
            {t('prototype.closeOutside')}
          </label>
          <label className="check-row">
            <input
              type="checkbox"
              checked={action.dim !== false}
              onChange={(event) => setOverlay({ dim: event.target.checked ? undefined : false })}
            />
            {t('prototype.dim')}
          </label>
        </>
      )}
      {interaction && moves && (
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
              <option value="">
                {action?.type === 'overlay' ? t('prototype.overlayTransition') : t('prototype.targetTransition')}
              </option>
              {TRANSITION_EFFECTS.filter((effect) => action?.type !== 'overlay' || effect !== 'smooth').map(
                (effect) => (
                  <option key={effect} value={effect}>
                    {t(`transition.${effect}`)}
                  </option>
                ),
              )}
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
        </>
      )}
      {action?.type === 'url' && <p className="panel-hint">{t('prototype.urlHint')}</p>}
      {action?.type === 'overlay' && <p className="panel-hint">{t('prototype.overlayHint')}</p>}
      {action?.type === 'swap' && <p className="panel-hint">{t('prototype.swapHint')}</p>}
      {canSwap && !action && <p className="panel-hint">{t('prototype.swapHint')}</p>}
    </div>
  );
}

/**
 * 原型：这个对象被点击、鼠标移上去、按下、拖动时做什么（每种一条），以及画框的滚动、滚动时固定的子对象。
 * 演示模式和导出的网页里起作用。几个对象一起选中时显示第一个的，改了统一成这一套
 */
export function PrototypePanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  // 新加、还没选动作的那一条（只在界面上）
  const [draft, setDraft] = useState<InteractionTrigger | null>(null);
  const first = nodes[0];
  if (!first) return null;
  const list = first.interactions ?? [];
  const used = new Set(list.map((i) => i.trigger));
  // 没有交互时直接给一条"点击时"的空行
  const pending = draft && !used.has(draft) ? draft : list.length === 0 ? 'click' : null;
  const free = INTERACTION_TRIGGERS.filter((trigger) => !used.has(trigger) && trigger !== pending);

  const setOne = (trigger: InteractionTrigger, next: Interaction | null): void => {
    editor.updateSelection('prototype', (node) =>
      node.type === 'artboard' ? null : { interactions: withInteraction(node, trigger, next) },
    );
    editor.store.sealHistory();
    if (trigger === draft) setDraft(null);
  };
  const changeTrigger = (from: InteractionTrigger, to: InteractionTrigger, interaction: Interaction | null): void => {
    if (from === to) return;
    if (!interaction) return setDraft(to);
    editor.updateSelection('prototype', (node) =>
      node.type === 'artboard'
        ? null
        : { interactions: withInteraction({ interactions: withInteraction(node, from, null) }, to, interaction) },
    );
    editor.store.sealHistory();
  };
  const rowTriggers = (own: InteractionTrigger): InteractionTrigger[] =>
    INTERACTION_TRIGGERS.filter((trigger) => trigger === own || (!used.has(trigger) && trigger !== pending));

  const frames = nodes.every((node) => node.type === 'frame') ? nodes : [];
  const scroll = frames[0]?.type === 'frame' ? frames[0].scroll : undefined;
  const needsClip = frames.some((node) => node.type === 'frame' && node.scroll && !node.clip);
  // 选中的都在会滚动的画框里（直接子对象）
  const inScroll = nodes.every((node) => {
    const parent = node.parent ? editor.store.get(node.parent) : undefined;
    return parent?.type === 'frame' && !!parent.scroll;
  });

  return (
    <div className="prototype-panel">
      {list.map((interaction) => (
        <InteractionRow
          key={interaction.trigger}
          editor={editor}
          trigger={interaction.trigger}
          interaction={interaction}
          triggers={rowTriggers(interaction.trigger)}
          onChange={(next) => setOne(interaction.trigger, next)}
          onTrigger={(to) => changeTrigger(interaction.trigger, to, interaction)}
        />
      ))}
      {pending && (
        <InteractionRow
          key={`draft-${pending}`}
          editor={editor}
          trigger={pending}
          interaction={null}
          triggers={rowTriggers(pending)}
          onChange={(next) => setOne(pending, next)}
          onTrigger={(to) => changeTrigger(pending, to, null)}
        />
      )}
      {free.length > 0 && !pending && (
        <button type="button" className="text-btn action-btn prototype-add" onClick={() => setDraft(free[0]!)}>
          <Plus size={14} />
          {t('prototype.add')}
        </button>
      )}
      {list.length > 0 && <p className="panel-hint">{t('prototype.hint')}</p>}
      {frames.length > 0 && (
        <>
          <label className="field prototype-field">
            <span className="field-label">{t('prototype.scroll')}</span>
            <select
              className="select"
              value={scroll ?? ''}
              onChange={(event) => {
                const value = event.target.value as FrameScroll | '';
                editor.updateSelection('prototype_scroll', (node) =>
                  node.type === 'frame' ? { scroll: value || undefined } : null,
                );
                editor.store.sealHistory();
              }}
            >
              <option value="">{t('prototype.scrollNone')}</option>
              {FRAME_SCROLLS.map((option) => (
                <option key={option} value={option}>
                  {t(`prototype.scroll_${option}`)}
                </option>
              ))}
            </select>
          </label>
          {scroll && <p className="panel-hint">{t('prototype.scrollHint')}</p>}
          {needsClip && <p className="panel-hint is-error">{t('prototype.scrollNeedsClip')}</p>}
        </>
      )}
      {inScroll && (
        <label className="check-row">
          <input
            type="checkbox"
            checked={nodes.every((node) => node.scrollFixed === true)}
            onChange={(event) => {
              const fixed = event.target.checked;
              editor.updateSelection('prototype_fixed', () => ({ scrollFixed: fixed || undefined }));
              editor.store.sealHistory();
            }}
          />
          {t('prototype.scrollFixed')}
        </label>
      )}
    </div>
  );
}
