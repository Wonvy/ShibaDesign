import { ChevronDown, ChevronRight, Pause, Play, SkipBack, X } from 'lucide-react';
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  KEYFRAMES_EFFECT,
  effectEasing,
  getEffect,
  tracksOf,
  type AnimationSpan,
  type KeyframeTracks,
} from '@shiba/core';
import {
  expressionContextOf,
  keyframeTarget,
  patchAnimation,
  slideAnimationTimeline,
  writeTracks,
} from '@shiba/editor';
import { useEditor, useEditorState } from '../editor/context';
import { displayName } from '../names';
import { SpeedCurveField } from '../panels/EasingCurve';
import { KeyEditor, TrackRows, type KeySelection, type TrackMap } from '../panels/KeyframeTracks';

/** 左边名字那一列的宽度 */
const LABEL = 168;
/** 时间线右边留的空（和样式里 .tl-lane 的 margin-right 一样） */
const GUTTER = 8;
/** 选时刻时离关键帧、动画头尾多近（像素）就吸过去 */
const SNAP_PX = 5;

/** 刻度间隔：整页的时长分成不超过八格 */
function tickStep(total: number): number {
  for (const step of [100, 200, 250, 500, 1000, 2000, 5000, 10000, 30000, 60000]) if (total / step <= 8) return step;
  return 120000;
}

const secondsText = (ms: number): string => `${(Math.round(ms / 10) / 100).toFixed(2)}s`;

/**
 * 时间轴面板（#199）：当前这一页所有的动画排在一条时间线上（一步接一步，单击才开始的一步紧接着上一步，刻度上标着第几次单击），
 * 每条动画一根条。"关键帧"动画展开是每个属性一条轨道，菱形可以拖、双击加，选中的在右边改值、缓动和曲线。
 * 在刻度上（或者空白的地方）点、拖选一个时刻，画布上这一页按那时的样子画；这时在画布上拖关键帧动画的对象记成关键帧。
 * 关掉面板、换一页就不再看那个时刻
 */
export function TimelinePanel(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const version = useEditorState((s) => s.docVersion);
  const activeId = useEditorState((s) => s.activeArtboardId);
  const animationTime = useEditorState((s) => s.animationTime);
  useEditorState((s) => s.selection);
  const slide = editor.activeArtboard;
  const deck = slide?.deck ?? null;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [selectedKey, setSelectedKey] = useState<(KeySelection & { animation: string }) | null>(null);
  /** 点了名字或条的那一条动画：右边改它的速度曲线（没选中关键帧时） */
  const [picked, setPicked] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const frame = useRef(0);
  const lanes = useRef<HTMLDivElement>(null);

  const computed = useMemo(
    () => (slide && deck ? slideAnimationTimeline(editor, slide) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [editor, slide?.id, version],
  );
  const timeline = computed?.timeline ?? null;
  const total = Math.max(1000, timeline?.duration ?? 0);
  const time = animationTime && slide && animationTime.slideId === slide.id ? animationTime.time : null;

  // 关掉面板时停下、不再看某个时刻
  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      editor.setAnimationTime(null);
    },
    [editor],
  );
  // 换了一页：停下
  useEffect(() => {
    cancelAnimationFrame(frame.current);
    setPlaying(false);
    setSelectedKey(null);
    setPicked(null);
  }, [activeId]);

  if (!slide || !deck) return <p className="empty-note dock-empty">{t('timeline.notSlide')}</p>;
  const animations = deck.animations ?? [];
  if (animations.length === 0) return <p className="empty-note dock-empty">{t('timeline.empty')}</p>;

  const setTime = (ms: number): void => editor.setAnimationTime({ slideId: slide.id, time: Math.round(ms) });
  const stop = (): void => {
    cancelAnimationFrame(frame.current);
    setPlaying(false);
  };
  const play = (): void => {
    stop();
    let at = time === null || time >= total ? 0 : time;
    let last = performance.now();
    setPlaying(true);
    setTime(at);
    const tick = (now: number): void => {
      at += now - last;
      last = now;
      if (at >= (timeline?.duration ?? total)) {
        setTime(timeline?.duration ?? total);
        setPlaying(false);
        return;
      }
      setTime(at);
      frame.current = requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  };

  /** 在刻度、空白的地方按下拖动：选时刻 */
  const scrub = (e: React.PointerEvent<HTMLElement>): void => {
    if (e.button !== 0) return;
    const area = lanes.current;
    if (!area) return;
    stop();
    // 靠近关键帧、动画的头尾、每一步的开始时吸过去（几个像素以内），点得准
    const marks: number[] = [];
    for (const s of timeline?.steps ?? []) marks.push(s.start, s.end);
    for (const animation of animations) {
      const span = timeline?.spans.get(animation.id);
      if (!span) continue;
      marks.push(span.start, span.end);
      if (animation.effect !== KEYFRAMES_EFFECT) continue;
      for (const keys of Object.values(tracksOf(animation))) {
        for (const key of keys ?? []) marks.push(span.start + key.at * span.duration);
      }
    }
    const at = (clientX: number): number => {
      const box = area.getBoundingClientRect();
      const width = box.width - LABEL - GUTTER;
      if (width <= 0) return 0;
      const ms = Math.min(1, Math.max(0, (clientX - box.left - LABEL) / width)) * total;
      const reach = (SNAP_PX / width) * total;
      let best: number | null = null;
      for (const mark of marks) {
        if (Math.abs(mark - ms) <= reach && (best === null || Math.abs(mark - ms) < Math.abs(best - ms))) best = mark;
      }
      return best ?? ms;
    };
    setTime(at(e.clientX));
    const target = e.currentTarget;
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      // 抓不住就只在按下的地方定
    }
    const move = (ev: PointerEvent): void => setTime(at(ev.clientX));
    const up = (): void => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('lostpointercapture', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('lostpointercapture', up);
  };

  const step = tickStep(total);
  const ticks: number[] = [];
  for (let at = 0; at <= total + 1e-6; at += step) ticks.push(at);
  const recording = keyframeTarget(editor);
  const percent = (ms: number): number => (ms / total) * 100;
  const spanMap = (span: AnimationSpan): TrackMap => ({
    left: (at) => percent(span.start + at * span.duration),
    at: (fraction) => Math.min(1, Math.max(0, (fraction * total - span.start) / Math.max(1, span.duration))),
  });
  const change = (animationId: string, tracks: KeyframeTracks): void => {
    writeTracks(editor, slide.id, animationId, tracks);
    editor.store.sealHistory();
  };
  const keyAnimation = selectedKey ? animations.find((a) => a.id === selectedKey.animation) : undefined;
  const pickedAnimation = picked ? animations.find((a) => a.id === picked) : undefined;
  const pickedTarget = pickedAnimation ? editor.store.get(pickedAnimation.target) : undefined;

  return (
    <div
      className="timeline"
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          stop();
          editor.setAnimationTime(null);
        }
      }}
    >
      <div className="tl-toolbar">
        <button
          type="button"
          className="icon-btn"
          title={playing ? t('timeline.pause') : t('timeline.play')}
          aria-label={playing ? t('timeline.pause') : t('timeline.play')}
          onClick={() => (playing ? stop() : play())}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
        </button>
        <button
          type="button"
          className="icon-btn"
          title={t('timeline.toStart')}
          aria-label={t('timeline.toStart')}
          onClick={() => {
            stop();
            setTime(0);
          }}
        >
          <SkipBack size={14} />
        </button>
        <span className="tl-time">
          {time === null ? '—' : secondsText(time)} / {secondsText(timeline?.duration ?? 0)}
        </span>
        {time !== null && (
          <button
            type="button"
            className="icon-btn"
            title={t('timeline.exit')}
            aria-label={t('timeline.exit')}
            onClick={() => {
              stop();
              editor.setAnimationTime(null);
            }}
          >
            <X size={14} />
          </button>
        )}
        <span className="tl-hint">
          {recording ? (
            <span className="tl-recording" title={t('timeline.recordingHint')}>
              {t('timeline.recording', { name: displayName(editor.store.get(recording.target)!, t) })}
            </span>
          ) : time === null ? (
            t('timeline.rulerHint')
          ) : (
            t('timeline.viewingHint')
          )}
        </span>
      </div>
      <div className="tl-body">
        <div className="tl-main" ref={lanes}>
          <div className="tl-row tl-ruler-row">
            <span className="tl-label" style={{ width: LABEL }} />
            <div className="tl-ruler" title={t('timeline.rulerHint')} onPointerDown={scrub}>
              {ticks.map((at) => (
                <span key={at} className="tl-tick" style={{ left: `${percent(at)}%` }}>
                  {secondsText(at)}
                </span>
              ))}
              {(timeline?.steps ?? []).slice(1).map((s, i) => (
                <span
                  key={i}
                  className="tl-click"
                  style={{ left: `${percent(s.start)}%` }}
                  title={t('timeline.click', { n: i + 1 })}
                >
                  {i + 1}
                </span>
              ))}
            </div>
          </div>
          {animations.map((animation) => {
            const def = getEffect(animation.effect);
            const span = timeline?.spans.get(animation.id);
            const target = editor.store.get(animation.target);
            const keyed = animation.effect === KEYFRAMES_EFFECT && span !== undefined;
            const open = keyed && expanded.has(animation.id);
            const selected = editor.selection.includes(animation.target);
            const toggle = (): void => {
              const next = new Set(expanded);
              if (open) next.delete(animation.id);
              else next.add(animation.id);
              setExpanded(next);
            };
            return (
              <Fragment key={animation.id}>
                <div className={`tl-row${selected ? ' is-selected' : ''}${span ? '' : ' is-missing'}`}>
                  <button
                    type="button"
                    className="tl-label"
                    style={{ width: LABEL }}
                    aria-expanded={keyed ? open : undefined}
                    title={keyed ? (open ? t('timeline.collapse') : t('timeline.expand')) : undefined}
                    onClick={() => {
                      if (target) editor.select([target.id]);
                      if (keyed) toggle();
                      setPicked(animation.id);
                      setSelectedKey(null);
                    }}
                  >
                    {keyed ? (
                      open ? (
                        <ChevronDown size={12} />
                      ) : (
                        <ChevronRight size={12} />
                      )
                    ) : (
                      <span className="tl-chevron-space" />
                    )}
                    <span className={`anim-dot kind-${def?.kind ?? 'unknown'}`} aria-hidden="true" />
                    <span className="tl-name">{target ? displayName(target, t) : t('animation.missing')}</span>
                    <span className="tl-effect">{t(`effect.${animation.effect}`)}</span>
                  </button>
                  <div className="tl-lane" onPointerDown={scrub}>
                    {span && (
                      <button
                        type="button"
                        className={`tl-bar kind-${def?.kind ?? 'unknown'}`}
                        style={{
                          left: `${percent(span.start)}%`,
                          width: `max(3px, ${percent(span.end - span.start)}%)`,
                        }}
                        title={`${t(`effect.${animation.effect}`)} · ${secondsText(span.start)}–${secondsText(span.end)}`}
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={() => {
                          if (target) editor.select([target.id]);
                          if (keyed && !open) toggle();
                          setPicked(animation.id);
                          setSelectedKey(null);
                        }}
                      />
                    )}
                  </div>
                </div>
                {open && span && (
                  <div className="tl-tracks">
                    <TrackRows
                      tracks={tracksOf(animation)}
                      map={spanMap(span)}
                      labelWidth={LABEL}
                      selected={selectedKey?.animation === animation.id ? selectedKey : null}
                      onSelect={(sel) => {
                        setSelectedKey(sel ? { ...sel, animation: animation.id } : null);
                        if (target) editor.select([target.id]);
                      }}
                      onChange={(tracks) => change(animation.id, tracks)}
                      duration={animation.duration}
                      expressions={animation.expressions}
                      onExpressions={(expressions) =>
                        patchAnimation(editor, slide.id, animation.id, {
                          expressions: Object.keys(expressions).length > 0 ? expressions : undefined,
                        })
                      }
                      context={expressionContextOf(editor, slide, animation)}
                    />
                  </div>
                )}
              </Fragment>
            );
          })}
          {time !== null && (
            <span
              className="tl-playhead"
              style={{ left: `calc(${LABEL}px + (100% - ${LABEL + GUTTER}px) * ${time / total})` }}
              aria-hidden="true"
            />
          )}
        </div>
        <div className="tl-side">
          {keyAnimation ? (
            <KeyEditor
              tracks={tracksOf(keyAnimation)}
              selected={selectedKey}
              duration={keyAnimation.duration}
              onSelect={(sel) => setSelectedKey(sel ? { ...sel, animation: keyAnimation.id } : null)}
              onChange={(tracks) => change(keyAnimation.id, tracks)}
            />
          ) : pickedAnimation ? (
            <div className="tl-speed">
              <p className="tl-side-title">
                {t('timeline.speedOf', {
                  name: pickedTarget ? displayName(pickedTarget, t) : t('animation.missing'),
                  effect: t(`effect.${pickedAnimation.effect}`),
                })}
              </p>
              {effectEasing(pickedAnimation.effect) === null ? (
                <p className="menu-hint kf-empty">{t('timeline.instant')}</p>
              ) : (
                <SpeedCurveField
                  animation={pickedAnimation}
                  onChange={(easing) => patchAnimation(editor, slide.id, pickedAnimation.id, { easing })}
                />
              )}
            </div>
          ) : (
            <p className="menu-hint kf-empty">{t('timeline.sideHint')}</p>
          )}
        </div>
      </div>
    </div>
  );
}
