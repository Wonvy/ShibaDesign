import { Trash2 } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  KEYFRAME_EASINGS,
  MAX_KEYFRAMES,
  keyframeAt,
  tidyKeyframes,
  type AnimationKeyframe,
  type KeyframeEasing,
  type SlideAnimation,
} from '@shiba/core';
import { NumberField } from '../ui/controls';

/** 两帧之间至少隔多远（按这条动画的比例） */
const MIN_GAP = 0.01;

/**
 * "关键帧"效果的时间轴（#52）：一条横轴是这条动画的时长，上面的菱形是关键帧。双击轴上加一帧（按两边插值），
 * 拖中间的菱形改时刻（头尾两帧固定在开始、结束），点一个菱形在下面改它的挪动、缩放、旋转、不透明度和缓动
 */
export function KeyframeTimeline(props: {
  animation: SlideAnimation;
  onChange: (keyframes: AnimationKeyframe[]) => void;
}): ReactNode {
  const { animation, onChange } = props;
  const { t } = useTranslation();
  const frames = tidyKeyframes(animation.keyframes);
  const [selected, setSelected] = useState(Math.min(1, frames.length - 1));
  const [dragging, setDraggingState] = useState<{ index: number; at: number } | null>(null);
  // 拖动的状态也放一份在 ref 里：指针事件来得快，下一次渲染之前的事件里读到的还是旧的状态
  const drag = useRef<{ index: number; at: number } | null>(null);
  const setDragging = (value: { index: number; at: number } | null): void => {
    drag.current = value;
    setDraggingState(value);
  };
  const track = useRef<HTMLDivElement>(null);
  const current = Math.min(selected, frames.length - 1);
  const frame = frames[current]!;
  const seconds = (at: number): string => `${Math.round(((at * animation.duration) / 1000) * 100) / 100}s`;

  const positionOf = (clientX: number): number => {
    const box = track.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return 0;
    return Math.min(1, Math.max(0, (clientX - box.left) / box.width));
  };

  /** 拖完：按拖到的位置改这一帧的时刻 */
  const finishDrag = (): void => {
    const moving = drag.current;
    if (!moving) return;
    setDragging(null);
    const at = Math.round(moving.at * 1000) / 1000;
    if (at !== frames[moving.index]!.at) onChange(frames.map((f, j) => (j === moving.index ? { ...f, at } : f)));
  };

  const patch = (change: Partial<AnimationKeyframe>): void => {
    onChange(frames.map((k, i) => (i === current ? { ...k, ...change } : k)));
  };

  const add = (at: number): void => {
    if (frames.length >= MAX_KEYFRAMES) return;
    const rounded = Math.round(at * 1000) / 1000;
    if (frames.some((k) => Math.abs(k.at - rounded) < MIN_GAP)) return;
    const next = tidyKeyframes([...frames, keyframeAt(frames, rounded)]);
    onChange(next);
    setSelected(next.findIndex((k) => k.at === rounded));
  };

  return (
    <div className="keyframes">
      <div
        className="kf-track"
        ref={track}
        title={t('keyframes.trackHint')}
        onDoubleClick={(e) => add(positionOf(e.clientX))}
        // 拖菱形：移动、松开在整条轴上收（菱形很小，指针常常已经不在它上面）
        onPointerMove={(e) => {
          const moving = drag.current;
          if (!moving) return;
          const lo = frames[moving.index - 1]!.at + MIN_GAP;
          const hi = frames[moving.index + 1]!.at - MIN_GAP;
          setDragging({ index: moving.index, at: Math.min(hi, Math.max(lo, positionOf(e.clientX))) });
        }}
        onPointerUp={finishDrag}
        // 指针被别的东西抢走（窗口失焦、松开的事件没送到）时也按拖到的位置定下来
        onLostPointerCapture={finishDrag}
        onPointerCancel={() => setDragging(null)}
      >
        {frames.map((k, i) => {
          const at = dragging?.index === i ? dragging.at : k.at;
          const edge = i === 0 || i === frames.length - 1;
          return (
            <button
              key={i}
              type="button"
              className={`kf-diamond${i === current ? ' is-selected' : ''}`}
              style={{ left: `${at * 100}%` }}
              title={t('keyframes.at', { time: seconds(at) })}
              aria-label={t('keyframes.at', { time: seconds(at) })}
              aria-pressed={i === current}
              onDoubleClick={(e) => e.stopPropagation()}
              onPointerDown={(e) => {
                setSelected(i);
                if (edge) return;
                setDragging({ index: i, at: k.at });
                // 抓住指针：拖出菱形以外也收得到移动；有的环境（模拟的指针）抓不住，不影响在菱形上拖
                try {
                  e.currentTarget.setPointerCapture(e.pointerId);
                } catch {
                  // 抓不住就算了
                }
              }}
            />
          );
        })}
      </div>
      <div className="kf-scale" aria-hidden="true">
        <span>0s</span>
        <span>{seconds(1)}</span>
      </div>
      <div className="prop-row">
        <span className="prop-label">{t('keyframes.time')}</span>
        <div className="prop-controls">
          <span className="field-note">{seconds(frame.at)}</span>
          <button
            type="button"
            className="icon-btn"
            title={t('keyframes.remove')}
            aria-label={t('keyframes.remove')}
            disabled={current === 0 || current === frames.length - 1 || frames.length <= 2}
            onClick={() => {
              onChange(frames.filter((_, i) => i !== current));
              setSelected(Math.max(0, current - 1));
            }}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>
      <div className="prop-row">
        <span className="prop-label">{t('keyframes.move')}</span>
        <div className="prop-controls">
          <NumberField label="X" value={frame.x ?? 0} min={-100000} max={100000} onCommit={(x) => patch({ x })} />
          <NumberField label="Y" value={frame.y ?? 0} min={-100000} max={100000} onCommit={(y) => patch({ y })} />
        </div>
      </div>
      <div className="prop-row">
        <span className="prop-label">{t('keyframes.scale')}</span>
        <div className="prop-controls">
          <NumberField
            label=""
            value={Math.round((frame.scale ?? 1) * 1000) / 10}
            min={1}
            max={100000}
            suffix="%"
            onCommit={(v) => patch({ scale: v / 100 })}
          />
          <NumberField
            label={t('keyframes.rotate')}
            value={frame.rotate ?? 0}
            min={-36000}
            max={36000}
            suffix="°"
            onCommit={(rotate) => patch({ rotate })}
          />
        </div>
      </div>
      <div className="prop-row">
        <span className="prop-label">{t('keyframes.opacity')}</span>
        <div className="prop-controls">
          <NumberField
            label=""
            value={Math.round((frame.opacity ?? 1) * 100)}
            min={0}
            max={100}
            suffix="%"
            onCommit={(v) => patch({ opacity: v / 100 })}
          />
        </div>
      </div>
      <div className="prop-row">
        <span className="prop-label">{t('keyframes.easing')}</span>
        <div className="prop-controls">
          <select
            className="select"
            aria-label={t('keyframes.easing')}
            title={t('keyframes.easingHint')}
            value={frame.easing ?? 'easeInOut'}
            disabled={current === frames.length - 1}
            onChange={(e) => patch({ easing: e.target.value as KeyframeEasing })}
          >
            {KEYFRAME_EASINGS.map((easing) => (
              <option key={easing} value={easing}>
                {t(`keyframes.easings.${easing}`)}
              </option>
            ))}
          </select>
        </div>
      </div>
      <p className="menu-hint">{t('keyframes.hint')}</p>
    </div>
  );
}
