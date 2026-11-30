import {
  angularStartAngle,
  gradientDegenerate,
  gradientGeometry,
  normalizeStops,
  radialEllipseMatrix,
  slides,
  toCssColor,
  type GradientFill,
} from '@shiba/core';
import { playableSlides, type Editor } from '@shiba/editor';
import { GifWriter, Mp4Writer } from '@shiba/io';
import {
  recordPresentation,
  type FrameCanvas,
  type PlayerSound,
  type PresentationData,
  type RecordOptions,
} from '@shiba/player';
import { compilePresentation } from './compile';
import { VideoUnsupportedError, canEncodeVideo, videoSize, type VideoSettings } from './video-settings';

/**
 * 把演示稿导出成视频（MP4）或动图（GIF）。
 *
 * 画面由播放器逐帧录下来（见 @shiba/player 的 record.ts），所以动画、页面切换和演示时一样；
 * MP4 用浏览器自带的编码器（WebCodecs）编成 H.264，再由 io/video/mp4.ts 装箱；GIF 由 io/video/gif.ts 编码。
 * 有背景音乐、幻灯片的声音时，录完画面以后按每一页出现的时刻把声音混成一条（OfflineAudioContext），编成 AAC
 * （没有 AAC 编码器时用 Opus）放进 MP4。GIF 没有声音。
 * 全在浏览器里完成，不需要服务器。
 * 这个模块（连同编码器）只在第一次导出视频时加载；对话框用到的设置在 video-settings.ts。
 */

export async function renderVideo(
  editor: Editor,
  settings: VideoSettings,
  progress: { onProgress?(fraction: number): void; signal?: AbortSignal } = {},
): Promise<Uint8Array> {
  const visible = playableSlides(editor);
  const first = visible[0];
  if (!first) throw new Error('no slides');
  const { width, height } = videoSize({ width: first.size[0], height: first.size[1] }, settings.format, settings.size);
  const fps = settings.fps;

  // 图层渲染成图片：倍率按画面里幻灯片放大的倍数再留一些余量（缩放动画、平滑切换会把图层放大一点）
  const fit = Math.max(...visible.map((slide) => Math.min(width / slide.size[0], height / slide.size[1])));
  const scale = Math.min(4, Math.max(0.5, fit * 1.25));
  const compiled = await compilePresentation(editor, 'preview', '', { layers: 'png', scale });
  const images = new Map<string, CanvasImageSource>();
  // 临时地址（图层的图片、声音）要用到混完声音为止，最后再收回
  try {
    for (const slide of compiled.data.slides) {
      for (const layer of slide.layers) {
        // 文本动画拆开的各部分也是图片（写成轮廓的 SVG），关键帧改了宽高、圆角、颜色时胶片的每一格也是
        // （编组、画框里单独加了动画的对象，胶片在它那一部分上）
        const parts = layer.parts ?? [];
        for (const item of [
          layer,
          ...parts,
          ...(layer.strip?.cells ?? []),
          ...parts.flatMap((part) => part.strip?.cells ?? []),
        ]) {
          if (!item.src || images.has(item.id)) continue;
          images.set(item.id, await loadImage(item.src));
        }
      }
    }
    return await encodeAll(compiled.data, images, visible, { width, height, fps }, settings, progress);
  } finally {
    compiled.dispose();
  }
}

async function encodeAll(
  data: PresentationData,
  images: Map<string, CanvasImageSource>,
  visible: ReturnType<typeof playableSlides>,
  size: { width: number; height: number; fps: number },
  settings: VideoSettings,
  progress: { onProgress?(fraction: number): void; signal?: AbortSignal },
): Promise<Uint8Array> {
  const { width, height, fps } = size;

  const record: Recording = {
    width,
    height,
    fps,
    dwell: settings.dwell * 1000,
    clickDelay: settings.clickDelay * 1000,
    images,
    background(ctx, index, w, h) {
      const fill = visible[index]?.fill;
      if (fill?.type === 'gradient') paintGradient(ctx, fill, w, h);
    },
    onProgress: (time, total) => progress.onProgress?.(total > 0 ? Math.min(1, time / total) : 0),
    signal: progress.signal,
    readback: settings.format === 'gif',
  };
  try {
    return settings.format === 'gif' ? await encodeGif(data, record) : await encodeMp4(data, record);
  } finally {
    for (const image of images.values()) if (image instanceof ImageBitmap) image.close();
  }
}

/**
 * 图层的图片。PNG 解成 ImageBitmap；SVG（文本动画的部分）createImageBitmap 解不了，用 <img>：
 * 画到画布上时浏览器按画的大小重新栅格化，放大也清楚
 */
async function loadImage(src: string): Promise<CanvasImageSource> {
  if (src.startsWith('data:image/svg+xml')) {
    const image = new Image();
    image.src = src;
    await image.decode();
    return image;
  }
  const blob = await (await fetch(src)).blob();
  return createImageBitmap(blob);
}

// ───────────── MP4 ─────────────

type Recording = Omit<RecordOptions, 'onFrame'>;

async function encodeMp4(data: PresentationData, record: Recording): Promise<Uint8Array> {
  if (!canEncodeVideo()) throw new VideoUnsupportedError('WebCodecs is not available');
  const { width, height, fps } = record;
  const config = await chooseConfig(width, height, fps);
  const writer = new Mp4Writer(width, height);
  const frameDuration = Math.round(1e6 / fps);
  let failure: unknown = null;
  const encoder = new VideoEncoder({
    output(chunk, metadata) {
      const description = metadata?.decoderConfig?.description;
      if (description) writer.setDecoderConfig(toBytes(description));
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      writer.addSample({
        data,
        timestamp: chunk.timestamp,
        duration: chunk.duration ?? frameDuration,
        key: chunk.type === 'key',
      });
    },
    error(error) {
      failure = error;
    },
  });
  /** 每一页出现的时刻（毫秒）、动画开始放声音的时刻，混声音用 */
  const shown: { slide: number; time: number }[] = [];
  const effects: { sound: PlayerSound; time: number }[] = [];
  try {
    encoder.configure(config);
    const recorded = await recordPresentation(data, {
      ...record,
      onSlide: (slide, time) => shown.push({ slide, time }),
      onSound: (sound, time) => effects.push({ sound, time }),
      async onFrame(canvas: FrameCanvas, index: number) {
        if (failure) throw failure;
        const frame = new VideoFrame(canvas, {
          timestamp: Math.round((index * 1e6) / fps),
          duration: frameDuration,
        });
        // 每两秒一个关键帧，拖动进度条时跳得快
        encoder.encode(frame, { keyFrame: index % (fps * 2) === 0 });
        frame.close();
        // 编码器跟不上时等一等，免得排队的帧把内存吃光
        while (encoder.encodeQueueSize > 6) await dequeued(encoder);
      },
    });
    await encoder.flush();
    if (failure) throw failure;
    await addSound(data, shown, effects, recorded.duration, writer, record.signal);
    return writer.finish();
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}

// ───────────── 声音 ─────────────

/** 混音、编码的采样率和声道数 */
const AUDIO_RATE = 48_000;
const AUDIO_CHANNELS = 2;
/** 背景音乐在视频最后这么多秒里淡出 */
const MUSIC_FADE = 1;

/**
 * 把背景音乐（从头放、循环、最后淡出）、每一页的声音（这一页出现时、或者等 delay 放，翻到下一页时停，设了 across 时连着放几页）
 * 和动画带的声音（动画开始时放，翻页时停）混成一条，编码后放进 MP4。剪辑、淡入淡出和播放器里一样。
 * 没有声音、浏览器没有 AudioEncoder 或者两种编码器都不支持时什么都不做（视频照样有，只是没声音）
 */
async function addSound(
  data: PresentationData,
  shown: readonly { slide: number; time: number }[],
  effects: readonly { sound: PlayerSound; time: number }[],
  duration: number,
  writer: Mp4Writer,
  signal?: AbortSignal,
): Promise<void> {
  const hasSound = !!data.soundtrack || effects.length > 0 || shown.some(({ slide }) => data.slides[slide]?.sound);
  if (!hasSound || duration <= 0) return;
  if (typeof AudioEncoder === 'undefined' || typeof OfflineAudioContext === 'undefined') return;
  const choice = await chooseAudioConfig();
  if (!choice) return;
  const mixed = await mixSound(data, shown, effects, duration);
  if (signal?.aborted) throw new DOMException('Recording aborted', 'AbortError');

  let failure: unknown = null;
  let configured = false;
  const encoder = new AudioEncoder({
    output(chunk, metadata) {
      const description = metadata?.decoderConfig?.description;
      if (!configured || description) {
        writer.setAudioConfig({
          codec: choice.codec,
          sampleRate: AUDIO_RATE,
          channels: AUDIO_CHANNELS,
          ...(description ? { description: toBytes(description) } : {}),
        });
        configured = true;
      }
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      writer.addAudioSample({
        data: bytes,
        timestamp: chunk.timestamp,
        duration: chunk.duration ?? Math.round((1024 * 1e6) / AUDIO_RATE),
      });
    },
    error(error) {
      failure = error;
    },
  });
  try {
    encoder.configure(choice.config);
    // 一秒一段交给编码器
    for (let offset = 0; offset < mixed.length; offset += AUDIO_RATE) {
      if (failure) throw failure;
      const frames = Math.min(AUDIO_RATE, mixed.length - offset);
      const planar = new Float32Array(frames * AUDIO_CHANNELS);
      for (let c = 0; c < AUDIO_CHANNELS; c++) {
        planar.set(
          mixed.getChannelData(Math.min(c, mixed.numberOfChannels - 1)).subarray(offset, offset + frames),
          c * frames,
        );
      }
      const audio = new AudioData({
        format: 'f32-planar',
        sampleRate: AUDIO_RATE,
        numberOfFrames: frames,
        numberOfChannels: AUDIO_CHANNELS,
        timestamp: Math.round((offset * 1e6) / AUDIO_RATE),
        data: planar,
      });
      encoder.encode(audio);
      audio.close();
    }
    await encoder.flush();
    if (failure) throw failure;
  } catch (error) {
    // 声音编不出来时不让整个导出失败：视频照样有，只是没有声音
    console.warn('[shiba] 视频的声音编码失败，导出的视频没有声音', error);
    writer.setAudioConfig({ codec: 'aac', sampleRate: AUDIO_RATE, channels: AUDIO_CHANNELS });
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}

/** 先试 AAC（MP4 里最通用），不行再试 Opus */
async function chooseAudioConfig(): Promise<{ codec: 'aac' | 'opus'; config: AudioEncoderConfig } | null> {
  const candidates: { codec: 'aac' | 'opus'; config: AudioEncoderConfig }[] = [
    {
      codec: 'aac',
      config: {
        codec: 'mp4a.40.2',
        sampleRate: AUDIO_RATE,
        numberOfChannels: AUDIO_CHANNELS,
        bitrate: 160_000,
        aac: { format: 'aac' },
      } as AudioEncoderConfig,
    },
    {
      codec: 'opus',
      config: { codec: 'opus', sampleRate: AUDIO_RATE, numberOfChannels: AUDIO_CHANNELS, bitrate: 128_000 },
    },
  ];
  for (const candidate of candidates) {
    try {
      const support = await AudioEncoder.isConfigSupported(candidate.config);
      if (support.supported) return candidate;
    } catch {
      // 不认识的配置当作不支持
    }
  }
  return null;
}

/**
 * 一页的声音放到什么时候停（秒）：往后第一个"不在它连着放的那几页里、或者自己有声音"的页出现时；都没有就放到最后
 */
export function slideSoundStop(
  data: Pick<PresentationData, 'slides'>,
  shown: readonly { slide: number; time: number }[],
  index: number,
  end: number,
): number {
  const { slide } = shown[index]!;
  const across = Math.max(1, data.slides[slide]?.sound?.across ?? 1);
  for (let j = index + 1; j < shown.length; j++) {
    const next = shown[j]!;
    if (data.slides[next.slide]?.sound || next.slide < slide || next.slide >= slide + across) return next.time / 1000;
  }
  return end;
}

/** 按时刻把声音混成一条（时长和视频一样） */
async function mixSound(
  data: PresentationData,
  shown: readonly { slide: number; time: number }[],
  effects: readonly { sound: PlayerSound; time: number }[],
  duration: number,
): Promise<AudioBuffer> {
  const seconds = duration / 1000;
  const context = new OfflineAudioContext(AUDIO_CHANNELS, Math.max(1, Math.ceil(seconds * AUDIO_RATE)), AUDIO_RATE);
  const buffers = new Map<string, Promise<AudioBuffer | null>>();
  const decode = (src: string): Promise<AudioBuffer | null> => {
    let pending = buffers.get(src);
    if (!pending) {
      pending = fetch(src)
        .then((response) => response.arrayBuffer())
        .then((bytes) => context.decodeAudioData(bytes))
        .catch((error: unknown) => {
          console.warn('[shiba] 有一段声音解不开，视频里不放它', error);
          return null;
        });
      buffers.set(src, pending);
    }
    return pending;
  };
  /**
   * 在 at 秒开始放一段声音，最晚 stop 秒停：剪辑的那一段（循环时在这一段里循环），开头淡入、结尾淡出。返回音量的节点
   */
  const play = (buffer: AudioBuffer, sound: PlayerSound, at: number, stop: number, loop: boolean): GainNode | null => {
    const from = Math.min(buffer.duration, (sound.start ?? 0) / 1000);
    const to = Math.min(buffer.duration, sound.end ? sound.end / 1000 : buffer.duration);
    const length = Math.max(0, to - from);
    if (length <= 0 || at >= seconds) return null;
    const until = Math.min(stop, seconds, loop ? Infinity : at + length);
    if (until <= at) return null;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.loop = loop;
    if (loop) {
      source.loopStart = from;
      source.loopEnd = to;
    }
    const gain = context.createGain();
    const volume = sound.volume;
    source.connect(gain).connect(context.destination);
    gain.gain.setValueAtTime(volume, at);
    const fadeIn = (sound.fadeIn ?? 0) / 1000;
    if (fadeIn > 0) {
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(volume, Math.min(until, at + fadeIn));
    }
    const fadeOut = (sound.fadeOut ?? 0) / 1000;
    if (fadeOut > 0 && !loop) {
      const end = at + length;
      gain.gain.setValueAtTime(volume, Math.max(at + fadeIn, end - fadeOut));
      gain.gain.linearRampToValueAtTime(0, end);
    }
    source.start(at, from, loop ? undefined : length);
    if (until < seconds) source.stop(until);
    return gain;
  };
  if (data.soundtrack) {
    const buffer = await decode(data.soundtrack.src);
    const gain = buffer ? play(buffer, data.soundtrack, 0, seconds, true) : null;
    if (gain) {
      // 最后淡出
      const volume = data.soundtrack.volume;
      const fadeStart = Math.max((data.soundtrack.fadeIn ?? 0) / 1000, seconds - MUSIC_FADE);
      gain.gain.setValueAtTime(volume, fadeStart);
      gain.gain.linearRampToValueAtTime(0, seconds);
    }
  }
  for (let i = 0; i < shown.length; i++) {
    const { slide, time } = shown[i]!;
    const sound = data.slides[slide]?.sound;
    if (!sound) continue;
    const buffer = await decode(sound.src);
    if (!buffer) continue;
    // 循环到停的（#206）：在剪辑的那一段里循环，到该停的时候停
    play(buffer, sound, (time + (sound.delay ?? 0)) / 1000, slideSoundStop(data, shown, i, seconds), !!sound.loop);
  }
  for (const { sound, time } of effects) {
    const buffer = await decode(sound.src);
    if (!buffer) continue;
    // 翻到下一页时停；接着放完的（keep，#206）不停
    const next = sound.keep ? undefined : shown.find((entry) => entry.time > time);
    play(buffer, sound, time / 1000, next ? next.time / 1000 : seconds, false);
  }
  return context.startRendering();
}

/**
 * 挑一个浏览器支持的 H.264 配置：从画面大小和帧率需要的最低等级开始，依次试 High、Main、Baseline 三种档次。
 * 码率按画面大小定（1080p30 大约 6 Mbps），幻灯片的画面大部分时间是静止的，实际文件会小得多
 */
async function chooseConfig(width: number, height: number, fps: number): Promise<VideoEncoderConfig> {
  const blocks = Math.ceil(width / 16) * Math.ceil(height / 16);
  // H.264 的等级：编号、每帧最多多少个宏块、每秒最多多少个宏块
  const levels: [number, number, number][] = [
    [0x1f, 3600, 108_000],
    [0x28, 8192, 245_760],
    [0x2a, 8704, 522_240],
    [0x32, 22_080, 589_824],
    [0x33, 36_864, 983_040],
    [0x34, 36_864, 2_073_600],
  ];
  const usable = levels.filter(([, frame, rate]) => blocks <= frame && blocks * fps <= rate).map(([level]) => level);
  const bitrate = Math.round(Math.min(40e6, Math.max(1e6, width * height * fps * 0.1)));
  for (const level of usable) {
    for (const profile of ['6400', '4d00', '42e0']) {
      const config: VideoEncoderConfig = {
        codec: `avc1.${profile}${level.toString(16).padStart(2, '0')}`,
        width,
        height,
        bitrate,
        framerate: fps,
        avc: { format: 'avc' },
        latencyMode: 'quality',
      };
      try {
        const support = await VideoEncoder.isConfigSupported(config);
        if (support.supported) return { ...config, ...support.config, avc: { format: 'avc' } };
      } catch {
        // 有的浏览器对不认识的配置直接抛错，当作不支持
      }
    }
  }
  throw new VideoUnsupportedError(`no H.264 encoder for ${width}x${height}@${fps}`);
}

function dequeued(encoder: VideoEncoder): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      encoder.removeEventListener('dequeue', done);
      resolve();
    };
    // 老一点的浏览器没有 dequeue 事件，靠定时器兜底
    const timer = setTimeout(done, 20);
    encoder.addEventListener('dequeue', done);
  });
}

function toBytes(source: AllowSharedBufferSource): Uint8Array {
  if (source instanceof ArrayBuffer || source instanceof SharedArrayBuffer) return new Uint8Array(source).slice();
  return new Uint8Array(source.buffer, source.byteOffset, source.byteLength).slice();
}

// ───────────── GIF ─────────────

async function encodeGif(data: PresentationData, record: Recording): Promise<Uint8Array> {
  const { width, height, fps } = record;
  const writer = new GifWriter(width, height);
  await recordPresentation(data, {
    ...record,
    onFrame(canvas: FrameCanvas) {
      const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
      writer.addFrame(ctx.getImageData(0, 0, width, height).data, 1000 / fps);
    },
  });
  return writer.finish();
}

// ───────────── 渐变背景 ─────────────

/** 用画布的渐变画幻灯片的渐变背景（播放器里是 CSS 渐变，画不到画布上）。几何和画布上的渲染一致 */
function paintGradient(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  fill: GradientFill,
  width: number,
  height: number,
): void {
  const bounds = { x: 0, y: 0, w: width, h: height };
  const stops = normalizeStops(fill.stops);
  const last = stops[stops.length - 1]?.color;
  const g = gradientGeometry(fill, bounds);
  const degenerate = stops.length < 2 || gradientDegenerate(fill, bounds);
  ctx.save();
  if (degenerate) {
    if (last) {
      ctx.fillStyle = toCssColor(last);
      ctx.fillRect(0, 0, width, height);
    }
    ctx.restore();
    return;
  }
  let gradient: CanvasGradient;
  let area = { x: 0, y: 0, w: width, h: height };
  if (fill.kind === 'radial') {
    const m = radialEllipseMatrix(fill, bounds);
    if (m) {
      ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
      // 压扁之后要填的范围：页面四个角换算回压扁前的坐标
      const inverse = new DOMMatrix(m).inverse();
      const corners = [
        [0, 0],
        [width, 0],
        [0, height],
        [width, height],
      ].map(([x, y]) => inverse.transformPoint({ x, y }));
      const xs = corners.map((p) => p.x);
      const ys = corners.map((p) => p.y);
      area = {
        x: Math.min(...xs),
        y: Math.min(...ys),
        w: Math.max(...xs) - Math.min(...xs),
        h: Math.max(...ys) - Math.min(...ys),
      };
    }
    gradient = ctx.createRadialGradient(g.x0, g.y0, 0, g.x0, g.y0, g.radius);
  } else if (fill.kind === 'angular') {
    // 画布的锥形渐变和 Skia 一样从水平向右开始顺时针转
    gradient = ctx.createConicGradient(angularStartAngle(fill, bounds), g.x0, g.y0);
  } else {
    gradient = ctx.createLinearGradient(g.x0, g.y0, g.x1, g.y1);
  }
  for (const stop of stops) gradient.addColorStop(Math.min(1, Math.max(0, stop.offset)), toCssColor(stop.color));
  ctx.fillStyle = gradient;
  ctx.fillRect(area.x, area.y, area.w, area.h);
  ctx.restore();
}
