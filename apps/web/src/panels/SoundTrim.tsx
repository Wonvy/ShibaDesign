import { Minus, Plus } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MAX_SOUND_ACROSS, type SlideSound, type SoundRef } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { soundWave, waveBars, type SoundWave } from '../sound';
import { NumberField } from '../ui/controls';

/** 波形上画多少根柱子 */
const BARS = 160;
/** 最多放大几倍 */
const MAX_ZOOM = 32;

/**
 * 声音的剪辑、淡入淡出（#196）：上面是波形，剪掉的头尾是灰的，两根竖线拖着改起点、终点（拖动是一步撤销）；
 * 下面几个数（秒）：起点、终点、淡入、淡出。一页的声音另外有"晚几秒放""连着放几页""循环播放，直到停止"。
 * 波形能放大看细节（#206）：右上角的 − / +（每次两倍，最多 32 倍），放大时在波形上滚轮左右挪、下面的滑块挪
 */
export function SoundTrim(props: {
  editor: Editor;
  sound: SoundRef | SlideSound;
  /** 一页的声音：多出延迟、跨几页、循环到停 */
  slide?: boolean;
  onChange: (sound: SoundRef | SlideSound, mergeKey?: string) => void;
}): ReactNode {
  const { editor, sound, slide, onChange } = props;
  const { t } = useTranslation();
  const [wave, setWave] = useState<SoundWave | null>(null);
  /** 放大几倍、看着的那一段从第几毫秒开始 */
  const [zoom, setZoom] = useState(1);
  const [viewStart, setViewStart] = useState(0);
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ edge: 'start' | 'end'; key: string } | null>(null);
  /** 放大时按住 Alt（或者鼠标中键）拖着挪：按下的位置、那时看着的那一段从哪开始 */
  const pan = useRef<{ x: number; view: number } | null>(null);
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

  // 看着的那一段：长度是总长 ÷ 放大倍数，开头夹在 [0, 总长 − 长度]
  const span = duration ? duration / zoom : 0;
  const clampView = (at: number): number => (duration ? Math.min(duration - span, Math.max(0, at)) : 0);
  const view = clampView(viewStart);
  /** 放大、缩小：看着的那一段的中间不动 */
  const zoomTo = (next: number): void => {
    if (!duration) return;
    const z = Math.min(MAX_ZOOM, Math.max(1, next));
    const center = view + span / 2;
    const nextSpan = duration / z;
    setZoom(z);
    setViewStart(Math.min(duration - nextSpan, Math.max(0, center - nextSpan / 2)));
  };

  /** 波形上的横坐标（屏幕像素）→ 毫秒（按看着的那一段算） */
  const timeAt = (clientX: number): number | null => {
    const box = svg.current?.getBoundingClientRect();
    if (!box || !duration || box.width <= 0) return null;
    return Math.min(duration, Math.max(0, view + ((clientX - box.left) / box.width) * span));
  };

  /** 拖竖线：起点不越过终点（至少隔 0.1 秒）；挪着看的时候换成挪看着的那一段（往右拖看前面的） */
  const move = (clientX: number): void => {
    const panning = pan.current;
    if (panning) {
      const box = svg.current?.getBoundingClientRect();
      if (box && box.width > 0) setViewStart(clampView(panning.view - ((clientX - panning.x) / box.width) * span));
      return;
    }
    const held = drag.current;
    const at = timeAt(clientX);
    if (!held || at === null) return;
    const rounded = Math.round(at / 10) * 10;
    if (held.edge === 'start') onChange({ ...sound, start: Math.min(rounded, end - 100) }, held.key);
    else onChange({ ...sound, end: Math.max(rounded, start + 100) }, held.key);
  };
  const finish = (): void => {
    pan.current = null;
    if (!drag.current) return;
    drag.current = null;
    editor.store.sealHistory();
  };

  const x = (ms: number): number => (span ? ((ms - view) / span) * 100 : 0);
  const bars = wave && duration ? waveBars(wave, view, view + span, BARS) : [];
  return (
    <div className="sound-trim">
      {wave && duration ? (
        <>
          <div className="sound-zoom">
            <span className="field-note">
              {zoom > 1
                ? t('sound.zoomRange', { from: seconds(view), to: seconds(view + span), zoom })
                : t('sound.zoomHint')}
            </span>
            <button
              type="button"
              className="icon-btn"
              title={t('sound.zoomOut')}
              aria-label={t('sound.zoomOut')}
              disabled={zoom <= 1}
              onClick={() => zoomTo(zoom / 2)}
            >
              <Minus size={12} />
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t('sound.zoomIn')}
              aria-label={t('sound.zoomIn')}
              disabled={zoom >= MAX_ZOOM}
              onClick={() => zoomTo(zoom * 2)}
            >
              <Plus size={12} />
            </button>
          </div>
          <svg
            ref={svg}
            className="sound-wave"
            viewBox="0 0 100 32"
            preserveAspectRatio="none"
            role="img"
            aria-label={t('sound.trimWave')}
            // 在波形上哪里按下都行：抓离得近的那根竖线，挪到按下的地方（细线不好点中）
            // 放大以后按住 Alt、或者用鼠标中键按下：拖着挪看着的那一段，不动竖线
            onPointerDown={(e) => {
              const at = timeAt(e.clientX);
              if (at === null) return;
              try {
                e.currentTarget.setPointerCapture(e.pointerId);
              } catch {
                // 抓不住就只在波形上收
              }
              if (zoom > 1 && (e.altKey || e.button === 1)) {
                e.preventDefault();
                pan.current = { x: e.clientX, view };
                return;
              }
              const edge = Math.abs(at - start) <= Math.abs(at - end) ? 'start' : 'end';
              drag.current = { edge, key: editor.newMergeKey('sound-trim') };
              move(e.clientX);
            }}
            onPointerMove={(e) => move(e.clientX)}
            onPointerUp={finish}
            onLostPointerCapture={finish}
            // 放大时滚轮左右挪（竖着滚也算）
            onWheel={(e) => {
              if (zoom <= 1) return;
              const box = svg.current?.getBoundingClientRect();
              const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
              if (!box || box.width <= 0 || delta === 0) return;
              setViewStart(clampView(view + (delta / box.width) * span));
            }}
          >
            {bars.map((peak, i) => {
              const ms = view + ((i + 0.5) / bars.length) * span;
              const h = Math.max(0.6, peak * 30);
              return (
                <rect
                  key={i}
                  className={ms < start || ms > end ? 'is-cut' : undefined}
                  x={(i / bars.length) * 100}
                  y={16 - h / 2}
                  width={100 / bars.length}
                  height={h}
                />
              );
            })}
            {(['start', 'end'] as const).map((edge) => {
              const at = edge === 'start' ? start : end;
              if (at < view || at > view + span) return null;
              return (
                <line
                  key={edge}
                  className="sound-wave-edge"
                  x1={x(at)}
                  x2={x(at)}
                  y1={0}
                  y2={32}
                  vectorEffect="non-scaling-stroke"
                />
              );
            })}
          </svg>
          {zoom > 1 && (
            <input
              type="range"
              className="sound-pan"
              aria-label={t('sound.pan')}
              min={0}
              max={Math.max(0, Math.round(duration - span))}
              step={10}
              value={Math.round(view)}
              onChange={(e) => setViewStart(clampView(Number(e.target.value)))}
            />
          )}
        </>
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
      {slide && (
        <label className="check-row" title={t('sound.loopHint')}>
          <input
            type="checkbox"
            checked={slideSound.loop === true}
            onChange={(e) => {
              const { loop: _old, ...rest } = slideSound;
              onChange(e.target.checked ? { ...rest, loop: true } : rest);
            }}
          />
          {t('sound.loop')}
        </label>
      )}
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
