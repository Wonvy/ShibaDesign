import type { SlideSound, SoundRef } from './model';

/**
 * 声音的剪辑、淡入淡出、延迟和跨页（#196）。声音的数据在 model.ts（SoundRef、SlideSound）和动画（SlideAnimation.sound）上，
 * 这里整理它们：夹到合理的范围，和默认一样的字段去掉（文档里不留多余的字段）
 */

/** 一段声音最多跨几页连着放 */
export const MAX_SOUND_ACROSS = 999;
/** 剪辑、淡入淡出、延迟最多多少毫秒（一小时） */
export const MAX_SOUND_TIME = 3600_000;

const clampTime = (v: number | undefined): number | undefined =>
  v === undefined || !Number.isFinite(v) ? undefined : Math.round(Math.min(MAX_SOUND_TIME, Math.max(0, v)));

/** 整理一段声音：音量夹到 0–1，剪辑的终点要在起点后面（不然去掉），0 和默认值去掉 */
export function tidySoundRef(sound: SoundRef): SoundRef {
  const out: { -readonly [K in keyof SoundRef]: SoundRef[K] } = { assetId: sound.assetId };
  const volume = Math.min(1, Math.max(0, Number.isFinite(sound.volume) ? sound.volume! : 1));
  if (volume !== 1) out.volume = volume;
  const start = clampTime(sound.start);
  const end = clampTime(sound.end);
  if (start) out.start = start;
  if (end !== undefined && end > (start ?? 0)) out.end = end;
  const fadeIn = clampTime(sound.fadeIn);
  const fadeOut = clampTime(sound.fadeOut);
  if (fadeIn) out.fadeIn = fadeIn;
  if (fadeOut) out.fadeOut = fadeOut;
  return out;
}

/** 整理一页的声音：另外夹延迟，跨几页是 1 到 MAX_SOUND_ACROSS 的整数（1 去掉），循环只留 true */
export function tidySlideSound(sound: SlideSound): SlideSound {
  const out: SlideSound = { ...tidySoundRef(sound) };
  const delay = clampTime(sound.delay);
  if (delay) out.delay = delay;
  const across = Number.isFinite(sound.across) ? Math.round(Math.min(MAX_SOUND_ACROSS, Math.max(1, sound.across!))) : 1;
  if (across > 1) out.across = across;
  if (sound.loop === true) out.loop = true;
  return out;
}

/** 剪辑后实际放多久（毫秒）：duration 是音频文件本身的时长，不知道时返回 null */
export function soundLength(sound: SoundRef, duration: number | null): number | null {
  if (duration === null || !Number.isFinite(duration)) return null;
  const start = Math.min(duration, sound.start ?? 0);
  const end = Math.min(duration, sound.end ?? duration);
  return Math.max(0, end - start);
}
