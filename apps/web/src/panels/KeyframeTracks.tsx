import { Trash2 } from 'lucide-react';
import { Fragment, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  KEYFRAME_EASINGS,
  TRACK_PROPERTIES,
  TRACK_REST,
  easingBezier,
  isBezierEasing,
  removeTrackKey,
  setTrackKey,
  tidyTrack,
  trackValueAt,
  updateTrackKey,
  type ExpressionContext,
  type KeyEasing,
  type KeyframeExpressions,
  type KeyframeTracks,
  type TrackProperty,
} from '@shiba/core';
import { NumberField } from '../ui/controls';
import { BACK_EASING, EasingCurve } from './EasingCurve';
import { ExpressionField, ExpressionSparkline, expressionSamples } from './ExpressionField';

/**
 * 关键帧轨道的界面零件（#199）：一个属性一行（左边名字、右边一条轨道，菱形是关键帧），选中一个菱形以后在 KeyEditor 里
 * 改它的值、缓动和曲线。属性栏的动画列表里（一条动画占满宽度）和时间轴面板里（摆在这条动画在整页时间轴上的位置）都用它，
 * 两边只是"轨道上的位置 ↔ 关键帧在动画里的位置"换算不一样（TrackMap）
 */

/** 选中的关键帧：哪条轨道、整理后的第几个 */
export interface KeySelection {
  property: TrackProperty;
  index: number;
}

/** 轨道上的位置换算：left 给关键帧的位置（0–1）返回它在轨道上的百分比，at 反过来（轨道上的比例 → 关键帧位置，夹到 0–1） */
export interface TrackMap {
  left: (at: number) => number;
  at: (fraction: number) => number;
}

export const FULL_TRACK: TrackMap = {
  left: (at) => at * 100,
  at: (fraction) => Math.min(1, Math.max(0, fraction)),
};

/** 属性值在界面上怎么显示：缩放、不透明度按百分比，旋转是度 */
export function displayValue(property: TrackProperty, value: number): number {
  const shown = property === 'scaleX' || property === 'scaleY' || property === 'opacity' ? value * 100 : value;
  return Math.round(shown * 100) / 100;
}

function storedValue(property: TrackProperty, shown: number): number {
  return property === 'scaleX' || property === 'scaleY' || property === 'opacity' ? shown / 100 : shown;
}

const SUFFIX: Record<TrackProperty, string> = { x: '', y: '', scaleX: '%', scaleY: '%', rotate: '°', opacity: '%' };

/** 轨道的几行。drag 时菱形先跟着鼠标走，松开才改（一步撤销） */
export function TrackRows(props: {
  tracks: KeyframeTracks;
  map: TrackMap;
  selected: KeySelection | null;
  onSelect: (selection: KeySelection | null) => void;
  onChange: (tracks: KeyframeTracks) => void;
  /** 时间轴上看着的时刻落在这条动画里时的位置（0–1），画一条竖线 */
  playhead?: number | null;
  /** 每行左边名字那一格的宽度 */
  labelWidth?: number;
  duration: number;
  /** 属性的表达式；给了 onExpressions 时每行左边有"="，可以加、改表达式 */
  expressions?: KeyframeExpressions;
  onExpressions?: (expressions: KeyframeExpressions) => void;
  /** 算表达式时这条动画的情况（层序、大小） */
  context?: ExpressionContext;
}): ReactNode {
  const { tracks, map, selected, onSelect, onChange, playhead, duration, onExpressions } = props;
  const expressions = props.expressions ?? {};
  const context = props.context ?? {
    seed: '',
    index: 1,
    layer: { width: 0, height: 0 },
    comp: { width: 0, height: 0, numLayers: 1 },
  };
  const { t } = useTranslation();
  /** 表达式输入框打开着的属性 */
  const [editing, setEditing] = useState<ReadonlySet<TrackProperty>>(new Set());
  const toggleEditing = (property: TrackProperty, open: boolean): void => {
    const next = new Set(editing);
    if (open) next.add(property);
    else next.delete(property);
    setEditing(next);
  };
  const setExpression = (property: TrackProperty, source: string | undefined): void => {
    if (!onExpressions) return;
    const { [property]: _old, ...rest } = expressions;
    onExpressions(source === undefined ? rest : { ...rest, [property]: source });
    if (source === undefined) toggleEditing(property, false);
  };
  const [dragging, setDraggingState] = useState<{ property: TrackProperty; index: number; at: number } | null>(null);
  const drag = useRef<{ property: TrackProperty; index: number; at: number } | null>(null);
  const setDragging = (value: typeof drag.current): void => {
    drag.current = value;
    setDraggingState(value);
  };
  const seconds = (at: number): string => `${Math.round(((at * duration) / 1000) * 100) / 100}s`;

  const fractionOf = (lane: HTMLElement, clientX: number): number => {
    const box = lane.getBoundingClientRect();
    return box.width > 0 ? (clientX - box.left) / box.width : 0;
  };

  const finish = (): void => {
    const moving = drag.current;
    if (!moving) return;
    setDragging(null);
    const keys = tidyTrack(tracks[moving.property]);
    if (keys[moving.index] && Math.abs(keys[moving.index]!.at - moving.at) > 1e-6) {
      onChange(updateTrackKey(tracks, moving.property, moving.index, { at: moving.at }));
    }
  };

  return (
    <div className="kf-rows">
      {TRACK_PROPERTIES.map((property) => {
        const keys = tidyTrack(tracks[property]);
        const source = expressions[property];
        const scripted = typeof source === 'string' && source.trim() !== '';
        const open = editing.has(property);
        return (
          <Fragment key={property}>
            <div className="kf-row">
              <span
                className="kf-label"
                style={props.labelWidth ? { width: props.labelWidth } : undefined}
                title={t(`keyframes.props.${property}`)}
              >
                {onExpressions && (
                  <button
                    type="button"
                    className={`kf-expr-toggle${scripted ? ' is-on' : ''}`}
                    aria-pressed={open}
                    title={scripted ? t('expression.edit') : t('expression.add')}
                    aria-label={scripted ? t('expression.edit') : t('expression.add')}
                    onClick={() => {
                      if (!scripted) {
                        setExpression(property, 'value');
                        toggleEditing(property, true);
                      } else toggleEditing(property, !open);
                    }}
                  >
                    =
                  </button>
                )}
                {/* 属性栏里窄，用短名字；时间轴面板里地方够，用全名 */}
                <span className="kf-label-text">
                  {props.labelWidth ? t(`keyframes.props.${property}`) : t(`keyframes.short.${property}`)}
                </span>
              </span>
              <div
                className={`kf-lane${keys.length > 0 ? ' has-keys' : ''}${scripted ? ' has-expression' : ''}`}
                title={t('keyframes.trackHint')}
                onDoubleClick={(e) => {
                  const at = Math.round(map.at(fractionOf(e.currentTarget, e.clientX)) * 1000) / 1000;
                  const value = trackValueAt(keys, at, TRACK_REST[property]);
                  const next = setTrackKey(tracks, property, at, value);
                  onChange(next);
                  const index = tidyTrack(next[property]).findIndex((k) => Math.abs(k.at - at) < 0.001);
                  if (index >= 0) onSelect({ property, index });
                }}
                onPointerMove={(e) => {
                  const moving = drag.current;
                  if (!moving || moving.property !== property) return;
                  const lo = moving.index > 0 ? keys[moving.index - 1]!.at + 0.001 : 0;
                  const hi = moving.index < keys.length - 1 ? keys[moving.index + 1]!.at - 0.001 : 1;
                  const at = Math.min(hi, Math.max(lo, map.at(fractionOf(e.currentTarget, e.clientX))));
                  setDragging({ ...moving, at: Math.round(at * 1000) / 1000 });
                }}
                onPointerUp={finish}
                onLostPointerCapture={finish}
                onPointerCancel={() => setDragging(null)}
              >
                {scripted && (
                  <ExpressionSparkline
                    values={expressionSamples(tracks, expressions, property, duration, context)}
                    left={map.left}
                  />
                )}
                {playhead !== null && playhead !== undefined && (
                  <span className="kf-playhead" style={{ left: `${map.left(playhead)}%` }} aria-hidden="true" />
                )}
                {keys.map((key, index) => {
                  const at = dragging?.property === property && dragging.index === index ? dragging.at : key.at;
                  const isSelected = selected?.property === property && selected.index === index;
                  const label = t('keyframes.at', { time: seconds(at) });
                  return (
                    <button
                      key={index}
                      type="button"
                      className={`kf-diamond${isSelected ? ' is-selected' : ''}${key.easing === 'hold' ? ' is-hold' : ''}`}
                      style={{ left: `${map.left(at)}%` }}
                      title={`${label} · ${displayValue(property, key.value)}${SUFFIX[property]}`}
                      aria-label={label}
                      aria-pressed={isSelected}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        onSelect({ property, index });
                        setDragging({ property, index, at: key.at });
                        try {
                          // 抓住指针：拖出菱形也收得到移动（移动、松开在整条轨道上收）
                          (e.currentTarget.parentElement ?? e.currentTarget).setPointerCapture(e.pointerId);
                        } catch {
                          // 抓不住就算了
                        }
                      }}
                    />
                  );
                })}
              </div>
            </div>
            {open && scripted && (
              <div className="kf-expr-row" style={props.labelWidth ? { paddingLeft: props.labelWidth } : undefined}>
                <ExpressionField
                  property={property}
                  source={source}
                  tracks={tracks}
                  duration={duration}
                  context={context}
                  onChange={(next) => setExpression(property, next)}
                />
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

/** 选中的关键帧：值、缓动（预设或者自己调的曲线）、删掉 */
export function KeyEditor(props: {
  tracks: KeyframeTracks;
  selected: KeySelection | null;
  duration: number;
  onSelect: (selection: KeySelection | null) => void;
  onChange: (tracks: KeyframeTracks) => void;
}): ReactNode {
  const { tracks, selected, duration, onSelect, onChange } = props;
  const { t } = useTranslation();
  const keys = selected ? tidyTrack(tracks[selected.property]) : [];
  const key = selected ? keys[selected.index] : undefined;
  if (!selected || !key) return <p className="menu-hint kf-empty">{t('keyframes.noKey')}</p>;
  const { property, index } = selected;
  const last = index === keys.length - 1;
  const easing = key.easing ?? 'easeInOut';
  const custom = isBezierEasing(easing);
  const patch = (change: { value?: number; easing?: KeyEasing }): void =>
    onChange(updateTrackKey(tracks, property, index, change));
  const seconds = Math.round(((key.at * duration) / 1000) * 100) / 100;
  return (
    <div className="kf-key">
      <div className="prop-row">
        <span className="prop-label">{t(`keyframes.props.${property}`)}</span>
        <div className="prop-controls">
          <NumberField
            label=""
            value={displayValue(property, key.value)}
            min={property === 'opacity' || property === 'scaleX' || property === 'scaleY' ? 0 : -100000}
            max={property === 'opacity' ? 100 : 100000}
            suffix={SUFFIX[property]}
            onCommit={(v) => patch({ value: storedValue(property, v) })}
          />
          <span className="field-note">{t('keyframes.atTime', { time: `${seconds}s` })}</span>
          <button
            type="button"
            className="icon-btn"
            title={t('keyframes.remove')}
            aria-label={t('keyframes.remove')}
            onClick={() => {
              onChange(removeTrackKey(tracks, property, index));
              onSelect(keys.length > 1 ? { property, index: Math.max(0, index - 1) } : null);
            }}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>
      {!last && (
        <>
          <div className="prop-row">
            <span className="prop-label">{t('keyframes.easing')}</span>
            <div className="prop-controls">
              <select
                className="select"
                aria-label={t('keyframes.easing')}
                title={t('keyframes.easingHint')}
                value={custom ? 'custom' : easing}
                onChange={(e) => {
                  const value = e.target.value;
                  if (value === 'back') patch({ easing: BACK_EASING });
                  else if (value === 'custom') patch({ easing: easingBezier(easing) ?? [0.42, 0, 0.58, 1] });
                  else patch({ easing: value as KeyEasing });
                }}
              >
                {KEYFRAME_EASINGS.map((name) => (
                  <option key={name} value={name}>
                    {t(`keyframes.easings.${name}`)}
                  </option>
                ))}
                <option value="back">{t('keyframes.easings.back')}</option>
                <option value="custom">{t('keyframes.easings.custom')}</option>
              </select>
            </div>
          </div>
          {easing !== 'hold' && (
            <EasingCurve
              value={easingBezier(easing) ?? [0, 0, 1, 1]}
              onChange={(bezier) => patch({ easing: bezier })}
            />
          )}
        </>
      )}
    </div>
  );
}
