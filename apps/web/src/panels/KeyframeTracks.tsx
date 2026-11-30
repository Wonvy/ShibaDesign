import { Trash2 } from 'lucide-react';
import { Fragment, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  COLOR_PROPERTIES,
  KEYFRAME_EASINGS,
  TRACK_REST,
  TRANSFORM_PROPERTIES,
  activeExpressions,
  colorValueAt,
  compoundOf,
  easingBezier,
  isBezierEasing,
  paintSupport,
  removeColorKey,
  restColorOf,
  removeTrackKey,
  setColorKey,
  setTrackKey,
  tidyColorTrack,
  tidyTrack,
  toCssColor,
  toHex,
  trackValueAt,
  updateColorKey,
  updateTrackKey,
  type Color,
  type ColorProperty,
  type ColorTracks,
  type ExpressionContext,
  type ExpressionProperty,
  type KeyEasing,
  type KeyframeExpressions,
  type KeyframeTracks,
  type SceneNode,
  type TrackProperty,
} from '@shiba/core';
import { ColorSwatch, NumberField } from '../ui/controls';
import { BACK_EASING, EasingCurve } from './EasingCurve';
import {
  ExpressionField,
  ExpressionSparkline,
  expressionOwner,
  expressionSamples,
  linkExpression,
  unlinkExpression,
} from './ExpressionField';

/**
 * 关键帧轨道的界面零件（#199）：一个属性一行（左边名字、右边一条轨道，菱形是关键帧），选中一个菱形以后在 KeyEditor 里
 * 改它的值、缓动和曲线。属性栏的动画列表里（一条动画占满宽度）和时间轴面板里（摆在这条动画在整页时间轴上的位置）都用它，
 * 两边只是"轨道上的位置 ↔ 关键帧在动画里的位置"换算不一样（TrackMap）
 */

/** 选中的关键帧：哪条轨道（数的或者颜色的）、整理后的第几个 */
export interface KeySelection {
  property: TrackProperty | ColorProperty;
  index: number;
}

/** 轨道上的位置换算：left 给关键帧的位置（0–1）返回它在轨道上的百分比，at 反过来（轨道上的比例 → 关键帧位置，夹到 0–1） */
export interface TrackMap {
  left: (at: number) => number;
  at: (fraction: number) => number;
}

/** 一个对象显示哪几条数的轨道：变换的六个，加上它能动的宽高、圆角、描边粗细 */
export function trackPropertiesFor(node: SceneNode | undefined): TrackProperty[] {
  const support = paintSupport(node);
  return [
    ...TRANSFORM_PROPERTIES,
    ...(support.size ? (['width', 'height'] as const) : []),
    ...(support.cornerRadius ? (['cornerRadius'] as const) : []),
    ...(support.stroke ? (['strokeWidth'] as const) : []),
  ];
}

/** 一个对象有哪几行颜色、各自原来的颜色：纯色填充的有"颜色"，纯色描边的有"描边颜色" */
export function restColorsFor(node: SceneNode | undefined): Partial<Record<ColorProperty, Color>> {
  const out: Partial<Record<ColorProperty, Color>> = {};
  for (const property of COLOR_PROPERTIES) {
    const color = restColorOf(node, property);
    if (color) out[property] = color;
  }
  return out;
}

/** 颜色关键帧改了以后存回去：没有关键帧了就去掉这个字段 */
export function tidyColorTracks(next: ColorTracks): ColorTracks | undefined {
  return Object.keys(next).length > 0 ? next : undefined;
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

const SUFFIX: Record<TrackProperty, string> = {
  x: '',
  y: '',
  scaleX: '%',
  scaleY: '%',
  rotate: '°',
  opacity: '%',
  width: '',
  height: '',
  cornerRadius: '',
  strokeWidth: '',
};

/** 轨道上一行的关键帧（数的轨道、颜色的轨道都按这个样子画） */
interface RowKey {
  at: number;
  easing?: KeyEasing;
}

export type KeyProperty = TrackProperty | ColorProperty;

const isColorProperty = (property: KeyProperty): property is ColorProperty =>
  (COLOR_PROPERTIES as readonly string[]).includes(property);

/**
 * 轨道的几行：变换的几个属性一定有，宽高、圆角看对象能不能动（properties），颜色要给 onColorTracks 和原来的颜色。
 * 拖菱形时先跟着鼠标走，松开才改（一步撤销）
 */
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
  /** 显示哪几条数的轨道，省略是变换的六个（宽高、圆角只有对象能动时才给） */
  properties?: readonly TrackProperty[];
  /** 属性的表达式；给了 onExpressions 时每行左边有"="，可以加、改表达式 */
  expressions?: KeyframeExpressions;
  onExpressions?: (expressions: KeyframeExpressions) => void;
  /** 算表达式时这条动画的情况（层序、大小） */
  context?: ExpressionContext;
  /** 这一页上的对象名字（表达式里 thisComp.layer("…") 的提示） */
  layerNames?: readonly string[];
  /** 颜色的关键帧；给了 onColorTracks 和 restColors（对象原来的颜色，见 restColorsFor）时每种颜色多一行 */
  colorTracks?: ColorTracks;
  onColorTracks?: (colorTracks: ColorTracks) => void;
  restColors?: Partial<Record<ColorProperty, Color>>;
}): ReactNode {
  const { tracks, map, selected, onSelect, onChange, playhead, duration, onExpressions, onColorTracks } = props;
  const expressions = props.expressions ?? {};
  const colorTracks = props.colorTracks ?? {};
  const restColors = props.restColors ?? {};
  const context = props.context ?? {
    seed: '',
    index: 1,
    layer: { width: 0, height: 0 },
    comp: { width: 0, height: 0, numLayers: 1 },
  };
  const { t } = useTranslation();
  /** 表达式输入框打开着的属性（两个值一起写的是那个两个值的属性） */
  const [editing, setEditing] = useState<ReadonlySet<ExpressionProperty>>(new Set());
  const toggleEditing = (property: ExpressionProperty, open: boolean, also?: ExpressionProperty): void => {
    const next = new Set(editing);
    if (open) next.add(property);
    else next.delete(property);
    if (also) next.delete(also);
    setEditing(next);
  };
  const setExpression = (property: ExpressionProperty, source: string | undefined): void => {
    if (!onExpressions) return;
    const { [property]: _old, ...rest } = expressions;
    onExpressions(source === undefined ? rest : { ...rest, [property]: source });
    if (source === undefined) toggleEditing(property, false);
  };
  const active = activeExpressions(expressions);
  const [dragging, setDraggingState] = useState<{ property: KeyProperty; index: number; at: number } | null>(null);
  const drag = useRef<{ property: KeyProperty; index: number; at: number } | null>(null);
  const setDragging = (value: typeof drag.current): void => {
    drag.current = value;
    setDraggingState(value);
  };
  const seconds = (at: number): string => `${Math.round(((at * duration) / 1000) * 100) / 100}s`;

  const fractionOf = (lane: HTMLElement, clientX: number): number => {
    const box = lane.getBoundingClientRect();
    return box.width > 0 ? (clientX - box.left) / box.width : 0;
  };

  const keysOf = (property: KeyProperty): RowKey[] =>
    isColorProperty(property) ? tidyColorTrack(colorTracks[property]) : tidyTrack(tracks[property]);

  const finish = (): void => {
    const moving = drag.current;
    if (!moving) return;
    setDragging(null);
    const keys = keysOf(moving.property);
    if (!keys[moving.index] || Math.abs(keys[moving.index]!.at - moving.at) <= 1e-6) return;
    if (isColorProperty(moving.property)) {
      onColorTracks?.(updateColorKey(colorTracks, moving.property, moving.index, { at: moving.at }));
    } else onChange(updateTrackKey(tracks, moving.property, moving.index, { at: moving.at }));
  };

  /** 双击轨道加一帧：值按那里现在的样子 */
  const add = (property: KeyProperty, at: number): void => {
    let index = -1;
    if (isColorProperty(property)) {
      const restColor = restColors[property];
      if (!onColorTracks || !restColor) return;
      const next = setColorKey(
        colorTracks,
        property,
        at,
        colorValueAt(tidyColorTrack(colorTracks[property]), at, restColor),
      );
      onColorTracks(next);
      index = tidyColorTrack(next[property]).findIndex((k) => Math.abs(k.at - at) < 0.001);
    } else {
      const keys = tidyTrack(tracks[property]);
      const next = setTrackKey(tracks, property, at, trackValueAt(keys, at, TRACK_REST[property]));
      onChange(next);
      index = tidyTrack(next[property]).findIndex((k) => Math.abs(k.at - at) < 0.001);
    }
    if (index >= 0) onSelect({ property, index });
  };

  const valueText = (property: KeyProperty, index: number): string => {
    if (isColorProperty(property)) {
      const key = tidyColorTrack(colorTracks[property])[index];
      return key ? toHex(key.value) : '';
    }
    const key = tidyTrack(tracks[property])[index];
    return key ? `${displayValue(property, key.value)}${SUFFIX[property]}` : '';
  };

  const rows: KeyProperty[] = [
    ...(props.properties ?? TRANSFORM_PROPERTIES),
    ...(onColorTracks ? COLOR_PROPERTIES.filter((property) => restColors[property]) : []),
  ];

  return (
    <div className="kf-rows">
      {rows.map((property) => {
        const keys = keysOf(property);
        const numeric = !isColorProperty(property);
        // 管这个属性的表达式：它自己的，或者两个值一起写的（输入框开在两个里的第一行下面）
        const owner = numeric ? expressionOwner(expressions, property) : null;
        const source = owner ? active[owner] : undefined;
        const scripted = owner !== null;
        const compound = numeric ? compoundOf(property) : null;
        const linked = owner !== null && owner !== property;
        const open = owner !== null && editing.has(owner) && (!linked || compound?.index === 0);
        return (
          <Fragment key={property}>
            <div className="kf-row">
              <span
                className="kf-label"
                style={props.labelWidth ? { width: props.labelWidth } : undefined}
                title={t(`keyframes.props.${property}`)}
              >
                {onExpressions && numeric && (
                  <button
                    type="button"
                    className={`kf-expr-toggle${scripted ? ' is-on' : ''}`}
                    aria-pressed={open}
                    title={scripted ? t('expression.edit') : t('expression.add')}
                    aria-label={scripted ? t('expression.edit') : t('expression.add')}
                    onClick={() => {
                      if (!numeric) return;
                      if (!owner) {
                        setExpression(property, 'value');
                        toggleEditing(property, true);
                      } else toggleEditing(owner, !editing.has(owner));
                    }}
                  >
                    =
                  </button>
                )}
                {onExpressions && !numeric && <span className="kf-expr-space" />}
                {/* 属性栏里窄，用短名字；时间轴面板里地方够，用全名 */}
                <span className="kf-label-text">
                  {props.labelWidth ? t(`keyframes.props.${property}`) : t(`keyframes.short.${property}`)}
                </span>
              </span>
              <div
                className={`kf-lane${keys.length > 0 ? ' has-keys' : ''}${scripted ? ' has-expression' : ''}`}
                title={t('keyframes.trackHint')}
                onDoubleClick={(e) =>
                  add(property, Math.round(map.at(fractionOf(e.currentTarget, e.clientX)) * 1000) / 1000)
                }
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
                {scripted && numeric && (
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
                  const color = isColorProperty(property)
                    ? tidyColorTrack(colorTracks[property])[index]?.value
                    : undefined;
                  return (
                    <button
                      key={index}
                      type="button"
                      className={`kf-diamond${isSelected ? ' is-selected' : ''}${key.easing === 'hold' ? ' is-hold' : ''}${color ? ' is-color' : ''}`}
                      style={{ left: `${map.left(at)}%`, ...(color ? { background: toCssColor(color) } : {}) }}
                      title={`${label} · ${valueText(property, index)}`}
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
            {open && owner && source !== undefined && numeric && (
              <div className="kf-expr-row" style={props.labelWidth ? { paddingLeft: props.labelWidth } : undefined}>
                <ExpressionField
                  property={owner}
                  source={source}
                  tracks={tracks}
                  duration={duration}
                  context={context}
                  expressions={expressions}
                  layerNames={props.layerNames}
                  onChange={(next) => setExpression(owner, next)}
                  {...(compound && onExpressions
                    ? {
                        link: {
                          linked,
                          onToggle: () => {
                            if (linked) {
                              onExpressions(unlinkExpression(expressions, compound.compound, property));
                              toggleEditing(property, true, compound.compound);
                            } else {
                              const next = linkExpression(expressions, property);
                              if (!next) return;
                              onExpressions(next.expressions);
                              toggleEditing(next.open, true, property);
                            }
                          },
                        },
                      }
                    : {})}
                />
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

/** 选中的关键帧：值（数或者颜色）、缓动（预设或者自己调的曲线）、删掉 */
export function KeyEditor(props: {
  tracks: KeyframeTracks;
  selected: KeySelection | null;
  duration: number;
  onSelect: (selection: KeySelection | null) => void;
  onChange: (tracks: KeyframeTracks) => void;
  colorTracks?: ColorTracks;
  onColorTracks?: (colorTracks: ColorTracks) => void;
}): ReactNode {
  const { tracks, selected, duration, onSelect, onChange, onColorTracks } = props;
  const colorTracks = props.colorTracks ?? {};
  const { t } = useTranslation();
  const property = selected?.property;
  const color = property !== undefined && isColorProperty(property);
  const keys: RowKey[] =
    property === undefined
      ? []
      : isColorProperty(property)
        ? tidyColorTrack(colorTracks[property])
        : tidyTrack(tracks[property]);
  const key = selected ? keys[selected.index] : undefined;
  if (!selected || !key || property === undefined) return <p className="menu-hint kf-empty">{t('keyframes.noKey')}</p>;
  const { index } = selected;
  const last = index === keys.length - 1;
  const easing = key.easing ?? 'easeInOut';
  const custom = isBezierEasing(easing);
  const setEasing = (next: KeyEasing): void => {
    if (isColorProperty(property)) onColorTracks?.(updateColorKey(colorTracks, property, index, { easing: next }));
    else onChange(updateTrackKey(tracks, property, index, { easing: next }));
  };
  const remove = (): void => {
    if (isColorProperty(property)) onColorTracks?.(removeColorKey(colorTracks, property, index));
    else onChange(removeTrackKey(tracks, property, index));
    onSelect(keys.length > 1 ? { property, index: Math.max(0, index - 1) } : null);
  };
  const seconds = Math.round(((key.at * duration) / 1000) * 100) / 100;
  return (
    <div className="kf-key">
      <div className="prop-row">
        <span className="prop-label">{t(`keyframes.props.${property}`)}</span>
        <div className="prop-controls">
          {isColorProperty(property) ? (
            <ColorKeyField
              value={tidyColorTrack(colorTracks[property])[index]!.value}
              label={t(`keyframes.props.${property}`)}
              onCommit={(value) => onColorTracks?.(updateColorKey(colorTracks, property, index, { value }))}
            />
          ) : (
            <NumberField
              label=""
              value={displayValue(property, tidyTrack(tracks[property])[index]!.value)}
              min={property === 'opacity' || property === 'scaleX' || property === 'scaleY' ? 0 : -100000}
              max={property === 'opacity' ? 100 : 100000}
              suffix={SUFFIX[property]}
              onCommit={(v) => onChange(updateTrackKey(tracks, property, index, { value: storedValue(property, v) }))}
            />
          )}
          <span className="field-note">{t('keyframes.atTime', { time: `${seconds}s` })}</span>
          <button
            type="button"
            className="icon-btn"
            title={t('keyframes.remove')}
            aria-label={t('keyframes.remove')}
            onClick={remove}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>
      {color && <p className="menu-hint kf-key-note">{t('keyframes.colorHint')}</p>}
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
                  if (value === 'back') setEasing(BACK_EASING);
                  else if (value === 'custom') setEasing(easingBezier(easing) ?? [0.42, 0, 0.58, 1]);
                  else setEasing(value as KeyEasing);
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
            <EasingCurve value={easingBezier(easing) ?? [0, 0, 1, 1]} onChange={(bezier) => setEasing(bezier)} />
          )}
        </>
      )}
    </div>
  );
}

/** 颜色关键帧的颜色：取色时只改自己显示的，松开（取完）才改文档（一步撤销） */
function ColorKeyField(props: { value: Color; label: string; onCommit: (value: Color) => void }): ReactNode {
  const [draft, setDraft] = useState<Color | null>(null);
  return (
    <ColorSwatch
      value={draft ?? props.value}
      label={props.label}
      alpha
      onChange={setDraft}
      onCommit={() => {
        if (draft) props.onCommit(draft);
        setDraft(null);
      }}
    />
  );
}
