import { ChevronDown, ChevronRight, Mic, Music, Play, Square, X } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ArtboardNode, SlideSound, SoundRef } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { SoundImportError, importSoundFile, pickSoundFile, startRecording, type Recording } from '../sound';
import { toast } from '../ui/toast';
import { SoundTrim } from './SoundTrim';

/**
 * 幻灯片设置里的"声音"一节：这一页的声音（选文件或者录一段旁白）和整个演示稿的背景音乐（#51）。
 * 每一段可以试听、调音量、去掉
 */
export function SoundFields({ editor, slide }: { editor: Editor; slide: ArtboardNode }): ReactNode {
  const { t } = useTranslation();
  const root = editor.store.root;
  const soundtrack = root.type === 'page' ? root.soundtrack : undefined;
  return (
    <div className="sound-fields">
      <SoundRow
        editor={editor}
        label={t('sound.slideSound')}
        hint={t('sound.slideSoundHint')}
        sound={slide.deck?.sound}
        recordable
        slide
        onChange={(sound, mergeKey) => editor.commands.run('slide.setSound', { slideId: slide.id, sound, mergeKey })}
      />
      <SoundRow
        editor={editor}
        label={t('sound.soundtrack')}
        hint={t('sound.soundtrackHint')}
        sound={soundtrack}
        loop
        onChange={(sound, mergeKey) => editor.commands.run('present.setSoundtrack', { sound, mergeKey })}
      />
    </div>
  );
}

/**
 * 一段声音的一行：选文件（或者录音）、试听（按剪辑的那一段，连同淡入淡出、循环）、去掉、音量，展开是剪辑和淡入淡出
 * （一页的声音还有延迟、跨几页、循环到停）。幻灯片的声音、背景音乐、动画带的声音都用它；动画的声音另外有"翻页时接着放完"
 */
export function SoundRow(props: {
  editor: Editor;
  label: string;
  hint: string;
  sound: SoundRef | SlideSound | undefined;
  recordable?: boolean;
  /** 一页的声音：剪辑里多出延迟、跨几页、循环到停 */
  slide?: boolean;
  /** 试听时循环（背景音乐） */
  loop?: boolean;
  /** 动画的声音：翻页时接着放完（#206） */
  keep?: { value: boolean; onChange: (keep: boolean) => void };
  onChange: (sound: SoundRef | SlideSound | null, mergeKey?: string) => void;
}): ReactNode {
  const { editor, label, hint, sound, recordable, slide, keep, onChange } = props;
  const slideSound = sound as SlideSound | undefined;
  const trimmed =
    !!sound &&
    !!(
      sound.start ||
      sound.end ||
      sound.fadeIn ||
      sound.fadeOut ||
      slideSound?.delay ||
      (slideSound?.across ?? 1) > 1 ||
      slideSound?.loop
    );
  const [trimOpen, setTrimOpen] = useState(trimmed);
  const { t } = useTranslation();
  const [recording, setRecording] = useState<{ handle: Recording; started: number } | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [playing, setPlaying] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);
  /** 试听时管淡入淡出、循环、到终点停的计时器 */
  const ticker = useRef(0);
  /** 试听时先等"晚几秒放"的计时器 */
  const waiting = useRef(0);
  const [mergeKey] = useState(() => editor.newMergeKey('sound-volume'));
  const meta = sound ? editor.assets.meta(sound.assetId) : undefined;

  // 录音时每秒更新一下已经录了多久；离开这个面板时放弃录音、停掉试听
  useEffect(() => {
    if (!recording) return;
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - recording.started) / 1000)), 250);
    return () => window.clearInterval(timer);
  }, [recording]);
  useEffect(
    () => () => {
      audio.current?.pause();
      window.clearInterval(ticker.current);
      window.clearTimeout(waiting.current);
      recording?.handle.cancel();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const fail = (error: unknown): void => {
    const reason = error instanceof SoundImportError ? error.reason : 'unsupported';
    toast(t(`sound.${reason}`), 'error');
  };

  const choose = async (): Promise<void> => {
    const file = await pickSoundFile();
    if (!file) return;
    try {
      onChange(await importSoundFile(editor, file));
    } catch (error) {
      fail(error);
    }
  };

  const toggleRecording = async (): Promise<void> => {
    if (recording) {
      setRecording(null);
      try {
        const time = new Date().toLocaleTimeString();
        onChange(await recording.handle.stop(t('sound.recordedName', { time })));
      } catch (error) {
        fail(error);
      }
      return;
    }
    try {
      setElapsed(0);
      setRecording({ handle: await startRecording(editor), started: Date.now() });
    } catch (error) {
      fail(error);
    }
  };

  const stopPreview = (): void => {
    window.clearInterval(ticker.current);
    window.clearTimeout(waiting.current);
    ticker.current = 0;
    waiting.current = 0;
    audio.current?.pause();
    setPlaying(false);
  };

  /**
   * 试听：按剪辑的那一段放，淡入淡出、循环和演示时一样（#206 以前试听不淡）。一个每 40 毫秒走一次的计时器管音量、
   * 到终点时停或者回到起点（循环的只在第一遍淡入、不淡出，同播放器）。一页的声音写了"晚几秒放"的，先等这么久再放
   * （等的时候按钮已经是停止，点了就不放了）
   */
  const togglePlay = (): void => {
    if (playing) {
      stopPreview();
      return;
    }
    const bytes = sound ? editor.assets.get(sound.assetId) : undefined;
    if (!sound || !bytes) return;
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: meta?.mime ?? 'audio/mpeg' }));
    const player = new Audio(url);
    const volume = sound.volume ?? 1;
    const from = (sound.start ?? 0) / 1000;
    const looping = !!props.loop || !!slideSound?.loop;
    const fadeIn = (sound.fadeIn ?? 0) / 1000;
    const fadeOut = (sound.fadeOut ?? 0) / 1000;
    let looped = false;
    player.volume = fadeIn > 0 ? 0 : volume;
    const done = (): void => {
      window.clearInterval(ticker.current);
      ticker.current = 0;
      setPlaying(false);
      URL.revokeObjectURL(url);
    };
    player.addEventListener('ended', () => {
      if (!looping) return done();
      player.currentTime = from;
      looped = true;
      void player.play();
    });
    if (from > 0) player.addEventListener('loadedmetadata', () => (player.currentTime = from), { once: true });
    const tick = (): void => {
      const t = player.currentTime;
      const to = sound.end ? sound.end / 1000 : Number.isFinite(player.duration) ? player.duration : Infinity;
      if (t >= to - 0.02) {
        if (looping) {
          player.currentTime = from;
          looped = true;
        } else {
          player.pause();
          done();
          return;
        }
      }
      let k = 1;
      if (fadeIn > 0 && !looped) k = Math.min(k, (t - from) / fadeIn);
      if (fadeOut > 0 && !looping && to !== Infinity) k = Math.min(k, (to - t) / fadeOut);
      player.volume = volume * Math.min(1, Math.max(0, k));
    };
    audio.current?.pause();
    window.clearInterval(ticker.current);
    window.clearTimeout(waiting.current);
    audio.current = player;
    const begin = (): void => {
      waiting.current = 0;
      void player.play().then(
        () => {
          setPlaying(true);
          ticker.current = window.setInterval(tick, 40);
        },
        () => {
          setPlaying(false);
          URL.revokeObjectURL(url);
        },
      );
    };
    const delay = Math.max(0, slideSound?.delay ?? 0);
    if (delay > 0) {
      setPlaying(true);
      waiting.current = window.setTimeout(begin, delay);
    } else begin();
  };

  return (
    <div className="sound-row">
      <div className="prop-row">
        <span className="prop-label" title={hint}>
          {label}
        </span>
        <div className="prop-controls">
          {recording ? (
            <span className="sound-name is-recording">{t('sound.recording', { seconds: elapsed })}</span>
          ) : (
            <span className="sound-name" title={meta?.name}>
              {sound ? (meta?.name ?? t('sound.unnamed')) : t('sound.none')}
            </span>
          )}
        </div>
      </div>
      <div className="action-row sound-actions">
        {!recording && (
          <button type="button" className="text-btn action-btn" onClick={() => void choose()}>
            <Music size={13} />
            {t('sound.choose')}
          </button>
        )}
        {recordable && (
          <button
            type="button"
            className={`text-btn action-btn${recording ? ' is-recording' : ''}`}
            onClick={() => void toggleRecording()}
          >
            {recording ? <Square size={13} /> : <Mic size={13} />}
            {recording ? t('sound.stopRecording') : t('sound.record')}
          </button>
        )}
        {sound && !recording && (
          <>
            <button
              type="button"
              className="icon-btn"
              title={playing ? t('sound.stop') : t('sound.play')}
              aria-label={playing ? t('sound.stop') : t('sound.play')}
              onClick={togglePlay}
            >
              {playing ? <Square size={13} /> : <Play size={13} />}
            </button>
            <button
              type="button"
              className="icon-btn"
              title={t('sound.remove')}
              aria-label={t('sound.remove')}
              onClick={() => {
                stopPreview();
                onChange(null);
              }}
            >
              <X size={13} />
            </button>
          </>
        )}
      </div>
      {sound && !recording && (
        <div className="prop-row">
          <span className="prop-label">{t('sound.volume')}</span>
          <div className="prop-controls">
            <input
              type="range"
              className="sound-volume"
              aria-label={t('sound.volume')}
              min={0}
              max={100}
              value={Math.round((sound.volume ?? 1) * 100)}
              onChange={(e) => {
                const volume = Number(e.target.value) / 100;
                onChange({ ...sound, volume }, mergeKey);
              }}
              onPointerUp={() => editor.store.sealHistory()}
              onKeyUp={() => editor.store.sealHistory()}
            />
            <span className="field-note">{Math.round((sound.volume ?? 1) * 100)}%</span>
          </div>
        </div>
      )}
      {sound && !recording && keep && (
        <label className="check-row">
          <input type="checkbox" checked={keep.value} onChange={(e) => keep.onChange(e.target.checked)} />
          {t('sound.keep')}
        </label>
      )}
      {sound && !recording && (
        <>
          <button
            type="button"
            className="text-btn sound-trim-toggle"
            aria-expanded={trimOpen}
            onClick={() => setTrimOpen(!trimOpen)}
          >
            {trimOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            {slide ? t('sound.trimSlide') : t('sound.trim')}
          </button>
          {trimOpen && <SoundTrim editor={editor} sound={sound} slide={slide} onChange={onChange} />}
        </>
      )}
      <p className="menu-hint smooth-hint">{hint}</p>
    </div>
  );
}
