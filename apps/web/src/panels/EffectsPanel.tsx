import { ChevronDown, ChevronRight, Eye, EyeOff, GripVertical, Minus, Plus } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  EFFECT_TYPES,
  defaultEffect,
  effectStyles,
  isShadow,
  type Effect,
  type EffectType,
  type SceneNode,
} from '@shiba/core';
import { IconButton, NumberField } from '../ui/controls';
import { Select } from '../ui/Select';
import { ColorStyleField, nextStyleName } from './StylePickers';
import type { PanelProps } from './registry';

/** 画板不画效果 */
function targetsOf(nodes: readonly SceneNode[]): SceneNode[] {
  // 画板也能加效果（画布上画，做样机时常用）；页面不行
  return nodes.filter((n) => n.type !== 'page');
}

/** 几个对象的效果是不是一样（只比较内容） */
function sameEffects(a: readonly Effect[] | undefined, b: readonly Effect[] | undefined): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

/** 拖动中的那一项（同一时刻只会拖一个） */
let dragging: number | null = null;

/**
 * 效果列表的一项，可以拖动排序（按住左边的握把拖，也可以拖整块）：拖到一项上面时按鼠标在上半还是下半画出插入线。
 * 顺序有意义：后面的投影盖在前面的投影上面
 */
function EffectRow(props: {
  index: number;
  count: number;
  onMove: (from: number, to: number) => void;
  children: ReactNode;
}): ReactNode {
  const [drop, setDrop] = useState<'before' | 'after' | null>(null);
  const { index } = props;
  return (
    <div
      className={`effect${drop ? ` drop-${drop}` : ''}`}
      draggable={props.count > 1}
      onDragStart={(event) => {
        // 在输入框、下拉框里按下时是选文字、选项，不是拖动
        const target = event.target as HTMLElement;
        if (target.closest('input, select, button') && !target.closest('.effect-grip')) {
          event.preventDefault();
          return;
        }
        dragging = index;
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', String(index));
      }}
      onDragOver={(event) => {
        if (dragging === null) return;
        event.preventDefault();
        const box = event.currentTarget.getBoundingClientRect();
        setDrop(event.clientY > box.top + box.height / 2 ? 'after' : 'before');
      }}
      onDragLeave={() => setDrop(null)}
      onDrop={(event) => {
        event.preventDefault();
        if (dragging !== null && drop) props.onMove(dragging, index + (drop === 'after' ? 1 : 0));
        dragging = null;
        setDrop(null);
      }}
      onDragEnd={() => {
        dragging = null;
        setDrop(null);
      }}
    >
      {props.children}
    </div>
  );
}

/**
 * 效果：投影、内阴影、图层模糊、背景模糊，可以叠好几个。每一项可以换类型、暂时关掉、删掉；
 * 阴影有颜色（含透明度）、X、Y、模糊、扩展，模糊有半径。选中的几个对象效果不一样时显示第一个的，改了就统一成这一套
 */
export function EffectsPanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<Record<number, boolean>>({ 0: true });
  const targets = targetsOf(nodes);
  const first = targets[0];
  if (!first) return null;
  const effects = first.effects ?? [];
  const mixed = targets.some((n) => !sameEffects(n.effects, first.effects));
  const isOpen = (index: number): boolean => expanded[index] ?? effects.length === 1;
  const toggleOpen = (index: number): void =>
    setExpanded((prev) => ({ ...prev, [index]: !(prev[index] ?? effects.length === 1) }));

  const write = (next: readonly Effect[], mergeKey?: string): void =>
    editor.updateSelection(
      'effects',
      (node) => (node.type === 'page' ? null : { effects: next.length > 0 ? next : undefined }),
      mergeKey,
    );
  const seal = (): void => editor.store.sealHistory();
  const replace = (index: number, effect: Effect, mergeKey?: string): void =>
    write(
      effects.map((e, i) => (i === index ? effect : e)),
      mergeKey,
    );
  const commit = (index: number, effect: Effect): void => {
    replace(index, effect);
    seal();
  };

  const changeType = (index: number, type: EffectType): void => {
    const current = effects[index]!;
    // 投影和内阴影之间换，参数留着；换成另一种模糊也留着半径；阴影和模糊之间换用默认值
    let next: Effect;
    if (isShadow(current) && (type === 'dropShadow' || type === 'innerShadow')) next = { ...current, type };
    else if (!isShadow(current) && (type === 'layerBlur' || type === 'backgroundBlur')) next = { ...current, type };
    else next = { ...defaultEffect(type), ...(current.hidden ? { hidden: true } : {}) };
    commit(index, next);
  };

  /** 拖到第几个前面（拖动排序）；拖完把那一项挪过去，一步撤销 */
  const moveTo = (from: number, to: number): void => {
    if (to === from || to === from + 1) return;
    const list = [...effects];
    const [moved] = list.splice(from, 1);
    list.splice(to > from ? to - 1 : to, 0, moved!);
    write(list);
    seal();
  };

  return (
    <div className="effects">
      <EffectStyleRow editor={editor} linked={first.effectStyle} hasEffects={effects.length > 0} />
      {mixed && <p className="panel-hint">{t('effects.mixed')}</p>}
      {effects.map((effect, index) => {
        const open = isOpen(index);
        return (
          <EffectRow key={index} index={index} count={effects.length} onMove={moveTo}>
            <div className="effect-head">
              <span className="effect-grip" title={t('effects.drag')} aria-hidden="true">
                <GripVertical size={14} />
              </span>
              <IconButton title={t('effects.toggleParams')} onClick={() => toggleOpen(index)}>
                {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
              </IconButton>
              <Select
                ariaLabel={t('effects.type')}
                value={effect.type}
                options={EFFECT_TYPES.map((type) => ({ value: type, label: t(`effects.${type}`) }))}
                onChange={(v) => changeType(index, v as EffectType)}
              />
              <IconButton
                title={t(effect.hidden ? 'effects.show' : 'effects.hide')}
                onClick={() => commit(index, { ...effect, hidden: effect.hidden ? undefined : true })}
              >
                {effect.hidden ? <EyeOff size={14} /> : <Eye size={14} />}
              </IconButton>
              <IconButton
                title={t('prop.remove')}
                onClick={() => {
                  write(effects.filter((_, i) => i !== index));
                  seal();
                }}
              >
                <Minus size={14} />
              </IconButton>
            </div>
            {open &&
              (isShadow(effect) ? (
                <>
                  {/* 阴影颜色也能链接颜色样式（几个对象效果不一样时改的是第一个的，统一以后再链接） */}
                  <div className="prop-controls effect-color-row">
                    <ColorStyleField
                      editor={editor}
                      target={{ effect: index }}
                      label={t('effects.color')}
                      value={effect.color}
                      linked={mixed ? undefined : effect.colorStyle}
                      alpha
                      onChange={(color) => replace(index, { ...effect, color }, `effect-color-${index}`)}
                      onCommit={seal}
                    />
                  </div>
                  <div className="field-grid">
                    <NumberField label="X" value={effect.x} onCommit={(v) => commit(index, { ...effect, x: v })} />
                    <NumberField label="Y" value={effect.y} onCommit={(v) => commit(index, { ...effect, y: v })} />
                    <NumberField
                      label={t('effects.blur')}
                      value={effect.blur}
                      min={0}
                      onCommit={(v) => commit(index, { ...effect, blur: v })}
                    />
                    <NumberField
                      label={t('effects.spread')}
                      value={effect.spread}
                      onCommit={(v) => commit(index, { ...effect, spread: v })}
                    />
                  </div>
                  {effect.type === 'dropShadow' && (
                    <label className="check-row" title={t('effects.knockoutHint')}>
                      <input
                        type="checkbox"
                        checked={effect.knockout === true}
                        onChange={(event) =>
                          commit(index, { ...effect, knockout: event.target.checked ? true : undefined })
                        }
                      />
                      {t('effects.knockout')}
                    </label>
                  )}
                </>
              ) : (
                <div className="field-grid">
                  <NumberField
                    label={t('effects.radius')}
                    value={effect.radius}
                    min={0}
                    onCommit={(v) => commit(index, { ...effect, radius: v })}
                  />
                </div>
              ))}
          </EffectRow>
        );
      })}
      <button
        type="button"
        className="effect-add"
        onClick={() => {
          setExpanded((prev) => ({ ...prev, [effects.length]: true }));
          write([...effects, defaultEffect('dropShadow')]);
          seal();
        }}
      >
        <Plus size={14} />
        {t('effects.add')}
      </button>
    </div>
  );
}

/** 效果样式：选一个套用（选"无"断开），或者用现在的效果新建一个并链接上 */
function EffectStyleRow(props: { editor: PanelProps['editor']; linked?: string; hasEffects: boolean }): ReactNode {
  const { t } = useTranslation();
  const { editor } = props;
  const styles = effectStyles(editor.store);
  if (styles.length === 0 && !props.hasEffects) return null;
  const linked = styles.some((s) => s.id === props.linked) ? props.linked! : '';
  return (
    <div className="prop-row">
      <span className="prop-label">{t('style.effectStyle')}</span>
      <div className="prop-controls">
        <select
          className="select"
          aria-label={t('style.effectStyle')}
          value={linked}
          onChange={(e) => {
            if (e.target.value) editor.commands.run('style.effect.apply', { id: e.target.value });
            else editor.commands.run('style.effect.detach');
          }}
        >
          <option value="">{t('style.none')}</option>
          {styles.map((style) => (
            <option key={style.id} value={style.id}>
              {style.name}
            </option>
          ))}
        </select>
        <IconButton
          title={t('style.newFromEffects')}
          disabled={!props.hasEffects}
          onClick={() =>
            editor.commands.run('style.effect.add', {
              name: nextStyleName(styles, (n) => t('style.effectName', { n })),
            })
          }
        >
          <Plus size={14} />
        </IconButton>
      </div>
    </div>
  );
}
