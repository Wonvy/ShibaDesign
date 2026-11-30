import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_SOUND_ACROSS, type SlideSound, type SoundRef } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { soundWave, type SoundWave } from '../sound';
import { NumberField } from '../ui/controls';

/**
 * 声音的剪辑、淡入淡出（#196）：上面是波形，剪掉的头尾是灰的，两根竖线拖着改起点、终点（拖动是一步撤销）；
 * 下面几个数（秒）：起点、终点、淡入、淡出。一页的声音另外有"晚几秒放""连着放几页"
 */
export function SoundTrim(props: {
  editor: Editor;
  sound: SoundRef | SlideSound;
  /** 一页的声音：多出延迟、跨几页 */
  slide?: boolean;
  onChange: (sound: SoundRef | SlideSound, mergeKey?: string) => void;
}): ReactNode {
  const { editor, sound, slide, onChange } = props;
  const { t } = useTranslation();
  const [wave, setWave] = useState<SoundWave | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ edge: 'start' | 'end'; key: string } | null>(null);
  useEffect(() => {
    let alive = true;
    void soundWave(editor, sound.assetId).then((result) => {
      if (alive) setWave(result);
    });
    return () => {
      alive = false;
    };
  }, [editor, sound.assetId]);

  const duration = wave?.duration ?? null;
  const start = sound.start ?? 0;
  const end = sound.end ?? duration ?? 0;
  const seconds = (ms: number): number => Math.round(ms / 10) / 100;
  const millis = (s: number): number => Math.round(s * 1000);
  const slideSound = sound as SlideSound;

  /** 拖竖线：按波形的宽换算成毫秒，起点不越过终点（至少隔 0.1 秒） */
  const move = (clientX: number): void => {
    const held = drag.current;
    const box = svg.current?.getBoundingClientRect();
    if (!held || !box || !duration || box.width <= 0) return;
    const at = Math.min(duration, Math.max(0, ((clientX - box.left) / box.width) * duration));
    const rounded = Math.round(at / 10) * 10;
    if (held.edge === 'start') onChange({ ...sound, start: Math.min(rounded, end - 100) }, held.key);
    else onChange({ ...sound, end: Math.max(rounded, start + 100) }, held.key);
  };
  const finish = (): void => {
    if (!drag.current) return;
    drag.current = null;
    editor.store.sealHistory();
  };

  const x = (ms: number): number => (duration ? (ms / duration) * 100 : 0);
  return (
    <div className="sound-trim">
      {wave && duration ? (
        <svg
          ref={svg}
          className="sound-wave"
          viewBox="0 0 100 32"
          preserveAspectRatio="none"
          role="img"
          aria-label={t('sound.trimWave')}
          // 在波形上哪里按下都行：抓离得近的那根竖线，挪到按下的地方（细线不好点中）
          onPointerDown={(e) => {
            const box = svg.current?.getBoundingClientRect();
            if (!box || box.width <= 0) return;
            const at = ((e.clientX - box.left) / box.width) * duration;
            const edge = Math.abs(at - start) <= Math.abs(at - end) ? 'start' : 'end';
            drag.current = { edge, key: editor.newMergeKey('sound-trim') };
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // 抓不住就只在波形上收
            }
            move(e.clientX);
          }}
          onPointerMove={(e) => move(e.clientX)}
          onPointerUp={finish}
          onLostPointerCapture={finish}
        >
          {wave.peaks.map((peak, i) => {
            const bx = (i / wave.peaks.length) * 100;
            const ms = (i / wave.peaks.length) * duration;
            const h = Math.max(0.6, peak * 30);
            return (
              <rect
                key={i}
                className={ms < start || ms > end ? 'is-cut' : undefined}
                x={bx}
                y={16 - h / 2}
                width={100 / wave.peaks.length}
                height={h}
              />
            );
          })}
          {(['start', 'end'] as const).map((edge) => (
            <line
              key={edge}
              className="sound-wave-edge"
              x1={x(edge === 'start' ? start : end)}
              x2={x(edge === 'start' ? start : end)}
              y1={0}
              y2={32}
              vectorEffect="non-scaling-stroke"
            />
          ))}
        </svg>
      ) : (
        <p className="menu-hint">{wave === null && duration === null ? t('sound.trimLoading') : ''}</p>
      )}
      <div className="sound-trim-fields">
        <NumberField
          label={t('sound.start')}
          value={seconds(start)}
          min={0}
          max={duration ? seconds(duration) : 3600}
          suffix="s"
          onCommit={(v) => onChange({ ...sound, start: millis(v) })}
        />
        <NumberField
          label={t('sound.end')}
          value={seconds(end)}
          min={0}
          max={duration ? seconds(duration) : 3600}
          suffix="s"
          onCommit={(v) => onChange({ ...sound, end: duration && millis(v) >= duration ? undefined : millis(v) })}
        />
        <NumberField
          label={t('sound.fadeIn')}
          value={seconds(sound.fadeIn ?? 0)}
          min={0}
          max={600}
          suffix="s"
          onCommit={(v) => onChange({ ...sound, fadeIn: millis(v) })}
        />
        <NumberField
          label={t('sound.fadeOut')}
          value={seconds(sound.fadeOut ?? 0)}
          min={0}
          max={600}
          suffix="s"
          onCommit={(v) => onChange({ ...sound, fadeOut: millis(v) })}
        />
        {slide && (
          <>
            <NumberField
              label={t('sound.delay')}
              value={seconds(slideSound.delay ?? 0)}
              min={0}
              max={3600}
              suffix="s"
              onCommit={(v) => onChange({ ...slideSound, delay: millis(v) })}
            />
            <NumberField
              label={t('sound.across')}
              value={slideSound.across ?? 1}
              min={1}
              max={MAX_SOUND_ACROSS}
              suffix={t('sound.slidesUnit')}
              onCommit={(v) => onChange({ ...slideSound, across: Math.round(v) })}
            />
          </>
        )}
      </div>
      {duration !== null && (
        <p className="menu-hint">
          {t('sound.trimSummary', {
            length: seconds(Math.max(0, Math.min(end, duration) - start)),
            total: seconds(duration),
          })}
        </p>
      )}
    </div>
  );
}
