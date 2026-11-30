import { AUDIO_ASSET_TYPES, MAX_AUDIO_BYTES, type SoundRef } from '@shiba/core';
import type { Editor } from '@shiba/editor';

/**
 * 声音（背景音乐、幻灯片的旁白）：选音频文件、用麦克风录音，存进资源库。播放、导出见 present/ 下面
 */

export type SoundError = 'tooLarge' | 'unsupported' | 'micDenied' | 'micUnavailable';

export class SoundImportError extends Error {
  constructor(readonly reason: SoundError) {
    super(reason);
  }
}

/** 扩展名 → 资源库里的类型（文件自己说的类型不在名单里时按扩展名认） */
const BY_EXTENSION: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  webm: 'audio/webm',
  weba: 'audio/webm',
};

/** 浏览器报的类型的别名 */
const ALIASES: Record<string, string> = {
  'audio/mp3': 'audio/mpeg',
  'audio/x-m4a': 'audio/mp4',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav',
  'video/webm': 'audio/webm',
  'video/mp4': 'audio/mp4',
};

/** 文件的类型：认得的音频类型之一；认不出时返回 null */
export function audioMime(type: string, name = ''): string | null {
  const plain = type.split(';')[0]!.trim().toLowerCase();
  const mime = ALIASES[plain] ?? plain;
  if (mime in AUDIO_ASSET_TYPES) return mime;
  const extension = name.split('.').pop()?.toLowerCase() ?? '';
  return BY_EXTENSION[extension] ?? null;
}

/** 浏览器能不能解这段音频（解一遍，顺便量出时长，秒） */
async function decodable(bytes: Uint8Array): Promise<number | null> {
  const Context =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Context) return 0;
  const context = new Context();
  try {
    const buffer = await context.decodeAudioData(bytes.slice().buffer);
    return buffer.duration;
  } catch {
    return null;
  } finally {
    void context.close();
  }
}

/** 把一段音频存进资源库，返回引用它的声音。太大、解不开时抛 SoundImportError */
export async function addSound(editor: Editor, bytes: Uint8Array, mime: string, name: string): Promise<SoundRef> {
  if (bytes.byteLength > MAX_AUDIO_BYTES) throw new SoundImportError('tooLarge');
  if ((await decodable(bytes)) === null) throw new SoundImportError('unsupported');
  const meta = await editor.assets.add(bytes, { mime, width: 0, height: 0, name });
  return { assetId: meta.id };
}

/** 选一个音频文件；用户取消时返回 null */
export function pickSoundFile(): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = ['audio/*', ...Object.keys(BY_EXTENSION).map((e) => `.${e}`)].join(',');
    input.addEventListener('change', () => resolve(input.files?.[0] ?? null));
    input.addEventListener('cancel', () => resolve(null));
    input.click();
  });
}

/** 选好的文件存进资源库 */
export async function importSoundFile(editor: Editor, file: File): Promise<SoundRef> {
  const mime = audioMime(file.type, file.name);
  if (!mime) throw new SoundImportError('unsupported');
  if (file.size > MAX_AUDIO_BYTES) throw new SoundImportError('tooLarge');
  return addSound(editor, new Uint8Array(await file.arrayBuffer()), mime, file.name);
}

/** 正在进行的录音：stop 结束并返回录到的声音（存进了资源库），cancel 放弃 */
export interface Recording {
  stop(name: string): Promise<SoundRef>;
  cancel(): void;
}

/**
 * 用麦克风录音（MediaRecorder：Chrome、Firefox 是 webm 里的 Opus，Safari 是 mp4 里的 AAC）。
 * 浏览器不支持、用户不让用麦克风时抛 SoundImportError
 */
export async function startRecording(editor: Editor): Promise<Recording> {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
    throw new SoundImportError('micUnavailable');
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    throw new SoundImportError('micDenied');
  }
  const preferred = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find((type) =>
    MediaRecorder.isTypeSupported(type),
  );
  const recorder = new MediaRecorder(stream, preferred ? { mimeType: preferred } : undefined);
  const chunks: Blob[] = [];
  recorder.addEventListener('dataavailable', (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  });
  const stopped = new Promise<void>((resolve) => recorder.addEventListener('stop', () => resolve()));
  const release = (): void => stream.getTracks().forEach((track) => track.stop());
  recorder.start();
  return {
    async stop(name) {
      if (recorder.state !== 'inactive') recorder.stop();
      await stopped;
      release();
      const blob = new Blob(chunks, { type: recorder.mimeType || preferred || 'audio/webm' });
      const mime = audioMime(blob.type) ?? 'audio/webm';
      return addSound(editor, new Uint8Array(await blob.arrayBuffer()), mime, name);
    },
    cancel() {
      if (recorder.state !== 'inactive') recorder.stop();
      release();
    },
  };
}

/**
 * 音频的波形：时长（毫秒）和均匀分成几段、每段最响的地方（0–1）。剪辑时画给人看；默认分得很细（WAVE_BUCKETS），
 * 放大看细节时界面按看着的那一段挑出来再合并（waveBars）
 */
export interface SoundWave {
  duration: number;
  peaks: number[];
}

const waves = new Map<string, Promise<SoundWave | null>>();

/** 解出一段声音的波形（同一个资源只解一次）；解不开时 null */
/** 波形默认分多少段（放大 16 倍时还有 128 段可看） */
export const WAVE_BUCKETS = 2048;

/** 波形里 [from, to)（毫秒）这一段合并成 count 根柱子（每根取最响的） */
export function waveBars(wave: SoundWave, from: number, to: number, count: number): number[] {
  const n = wave.peaks.length;
  if (n === 0 || wave.duration <= 0 || to <= from) return [];
  const out = new Array<number>(count).fill(0);
  for (let i = 0; i < count; i++) {
    const a = Math.floor(((from + ((to - from) * i) / count) / wave.duration) * n);
    const b = Math.max(a + 1, Math.ceil(((from + ((to - from) * (i + 1)) / count) / wave.duration) * n));
    let peak = 0;
    for (let j = Math.max(0, a); j < Math.min(n, b); j++) peak = Math.max(peak, wave.peaks[j]!);
    out[i] = peak;
  }
  return out;
}

export function soundWave(editor: Editor, assetId: string, buckets = WAVE_BUCKETS): Promise<SoundWave | null> {
  const key = `${assetId}:${buckets}`;
  let pending = waves.get(key);
  if (!pending) {
    const bytes = editor.assets.get(assetId);
    pending = (async (): Promise<SoundWave | null> => {
      if (!bytes) return null;
      const Context =
        window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Context) return null;
      const context = new Context();
      try {
        const buffer = await context.decodeAudioData(bytes.slice().buffer);
        const peaks = new Array<number>(buckets).fill(0);
        const per = Math.max(1, Math.floor(buffer.length / buckets));
        for (let c = 0; c < buffer.numberOfChannels; c++) {
          const samples = buffer.getChannelData(c);
          for (let b = 0; b < buckets; b++) {
            let peak = peaks[b]!;
            const end = Math.min(samples.length, (b + 1) * per);
            // 每段隔几个采样看一次就够了，长音乐也快
            for (let i = b * per; i < end; i += 16) peak = Math.max(peak, Math.abs(samples[i]!));
            peaks[b] = Math.min(1, peak);
          }
        }
        return { duration: buffer.duration * 1000, peaks };
      } catch {
        return null;
      } finally {
        void context.close();
      }
    })();
    waves.set(key, pending);
  }
  return pending;
}
