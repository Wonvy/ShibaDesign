import type { Keyframe, SlideSchedule } from './animation';
import { paintOfFrame, type LayerPaint } from './keyframe-paint';
import { bezierEase, type BezierEasing } from './keyframe-tracks';
import type { NodeId } from './model';

/**
 * 一页动画的时间轴（#199）：把排好的步骤（scheduleAnimations）一步接一步排在一条时间线上（单击才开始的那一步
 * 紧接着上一步播完开始，像一下一下及时点过去），算出每条动画什么时候开始、结束，以及任意时刻每个对象是什么样子。
 * 编辑器在画布上拖时间、显示某个时刻的样子时用它；纯函数，不碰 DOM。
 *
 * 某个时刻的样子按 Web Animations 的规则算：每条动画开始以后（fill: forwards）一直起作用，同一个属性上
 * 后开始的盖过先开始的；关键帧之间按每一帧的缓动过渡，整条动画再套一层自己的缓动。只算平移、旋转、缩放、不透明度
 * 和显示隐藏，擦除的裁剪不算（画布上直接显示整个对象）。文字拆开播的动画按整个对象算：用第一部分的关键帧，
 * 从第一部分开始到最后一部分播完
 */

/** 一条动画在时间轴上的位置，毫秒 */
export interface AnimationSpan {
  start: number;
  /** 全部播完（算上重复和文字各部分的错开） */
  end: number;
  /** 播一遍的时长 */
  duration: number;
  iterations: number;
  /** 属于第几步（第 0 步是进入这一页时自动播的） */
  step: number;
}

export interface SlideTimeline {
  /** 每一步在时间轴上的起止 */
  steps: { start: number; end: number }[];
  /** 整页播完要多久 */
  duration: number;
  /** 每条动画（SlideAnimation.id）的位置 */
  spans: Map<string, AnimationSpan>;
}

/** 把排好的步骤一步接一步排开 */
export function slideTimeline(schedule: SlideSchedule): SlideTimeline {
  const steps: { start: number; end: number }[] = [];
  const spans = new Map<string, AnimationSpan>();
  let at = 0;
  schedule.steps.forEach((step, index) => {
    let end = at;
    for (const item of step) {
      const iterations = item.iterations ?? 1;
      const start = at + item.start;
      const finish = start + item.duration * iterations;
      end = Math.max(end, finish);
      const span = spans.get(item.source);
      if (span) {
        span.start = Math.min(span.start, start);
        span.end = Math.max(span.end, finish);
      } else spans.set(item.source, { start, end: finish, duration: item.duration, iterations, step: index });
    }
    steps.push({ start: at, end });
    at = end;
  });
  return { steps, duration: at, spans };
}

/** 一个对象在某个时刻相对原来的样子 */
export interface LayerPose {
  /** 整体平移，幻灯片坐标 */
  x: number;
  y: number;
  /** 以中心为原点的旋转（度）和缩放 */
  rotate: number;
  scaleX: number;
  scaleY: number;
  /** 乘在对象自己的不透明度上 */
  opacity: number;
  visible: boolean;
  /** 宽高、圆角加多少、换什么颜色（关键帧动画有这些轨道时）。省略表示不变 */
  paint?: LayerPaint;
}

export const REST_POSE: Readonly<LayerPose> = {
  x: 0,
  y: 0,
  rotate: 0,
  scaleX: 1,
  scaleY: 1,
  opacity: 1,
  visible: true,
};

const NAMED_EASING: Record<string, readonly [number, number, number, number]> = {
  ease: [0.25, 0.1, 0.25, 1],
  'ease-in': [0.42, 0, 1, 1],
  'ease-out': [0, 0, 0.58, 1],
  'ease-in-out': [0.42, 0, 0.58, 1],
};

/** CSS 的 easing 写法 → 缓动函数。认 linear、ease 那几个、cubic-bezier()、steps(n, end|start)；不认识的当匀速 */
export function cssEasingFunction(css: string | undefined): (t: number) => number {
  const value = (css ?? 'linear').trim();
  const named = NAMED_EASING[value];
  if (named) return bezierEase(named);
  const bezier = /^cubic-bezier\(([^)]*)\)$/.exec(value);
  if (bezier) {
    const p = bezier[1]!.split(',').map(Number);
    if (p.length === 4 && p.every(Number.isFinite)) return bezierEase(p as [number, number, number, number]);
  }
  const steps = /^steps\(\s*(\d+)\s*(?:,\s*(start|end|jump-start|jump-end))?\s*\)$/.exec(value);
  if (steps) {
    const n = Math.max(1, Number(steps[1]));
    const start = steps[2] === 'start' || steps[2] === 'jump-start';
    return (t) => (t >= 1 ? 1 : Math.min(1, Math.floor(t * n + (start ? 1 : 0)) / n));
  }
  return (t) => t;
}

/** CSS 的 easing 写法换成贝塞尔控制点（界面上画效果自带的速度曲线用）；steps 这类不是曲线的返回 null */
export function cssEasingBezier(css: string | null | undefined): BezierEasing | null {
  const value = (css ?? '').trim();
  if (value === 'linear') return [0, 0, 1, 1];
  const named = NAMED_EASING[value];
  if (named) return named;
  const bezier = /^cubic-bezier\(([^)]*)\)$/.exec(value);
  if (!bezier) return null;
  const p = bezier[1]!.split(',').map(Number);
  return p.length === 4 && p.every(Number.isFinite) ? (p as unknown as BezierEasing) : null;
}

/** 平移、旋转缩放、不透明度三样分别看是哪条动画说了算 */
export type Channel = 'translate' | 'transform' | 'opacity';
const CHANNELS: readonly Channel[] = ['translate', 'transform', 'opacity'];

/** 一帧里这个属性的值换成几个数：平移 [x, y]，旋转缩放 [角度, 宽, 高]，不透明度 [值] */
function channelValue(channel: Channel, raw: string | number | undefined): number[] | null {
  if (raw === undefined) return null;
  if (channel === 'opacity') return [Number(raw)];
  const text = String(raw);
  if (channel === 'translate') {
    const parts = text
      .trim()
      .split(/\s+/)
      .map((part) => parseFloat(part));
    return [parts[0] ?? 0, parts[1] ?? 0].map((v) => (Number.isFinite(v) ? v : 0));
  }
  let rotate = 0;
  let sx = 1;
  let sy = 1;
  for (const match of text.matchAll(/(rotate|scale|scaleX|scaleY)\(([^)]*)\)/g)) {
    const args = match[2]!.split(',').map((arg) => parseFloat(arg));
    if (match[1] === 'rotate') rotate += args[0] ?? 0;
    else if (match[1] === 'scale') {
      sx *= args[0] ?? 1;
      sy *= args[1] ?? args[0] ?? 1;
    } else if (match[1] === 'scaleX') sx *= args[0] ?? 1;
    else sy *= args[0] ?? 1;
  }
  return [rotate, sx, sy];
}

const REST_CHANNEL: Record<Channel, number[]> = { translate: [0, 0], transform: [0, 1, 1], opacity: [1] };

/**
 * 一组关键帧里某个属性在进度 p（0–1，已经套过整条动画的缓动）的值：read 把一帧里的这个属性读成几个数（没有时 null），
 * 帧和帧之间按前一帧的缓动过渡，开头结尾没写这个属性时按 rest 补上。这组关键帧都没有这个属性时返回 null
 */
export function framesSample(
  frames: readonly Keyframe[],
  read: (frame: Keyframe) => number[] | null,
  p: number,
  rest: readonly number[],
): number[] | null {
  // 没写 offset 的帧在前后写了的之间均匀排开（Web Animations 的规则）
  const offsets: (number | null)[] = frames.map((f) => (typeof f.offset === 'number' ? f.offset : null));
  if (offsets.length > 0) {
    offsets[0] ??= offsets.length === 1 ? 1 : 0;
    offsets[offsets.length - 1] ??= 1;
  }
  for (let i = 0; i < offsets.length; i++) {
    if (offsets[i] !== null) continue;
    let j = i;
    while (offsets[j] === null) j++;
    const a = offsets[i - 1]!;
    const b = offsets[j]!;
    for (let k = i; k < j; k++) offsets[k] = a + ((b - a) * (k - i + 1)) / (j - i + 1);
  }
  const keys: { at: number; value: readonly number[]; easing: string | undefined }[] = [];
  frames.forEach((frame, i) => {
    const value = read(frame);
    if (value) keys.push({ at: offsets[i]!, value, easing: frame.easing as string | undefined });
  });
  if (keys.length === 0) return null;
  if (keys[0]!.at > 0) keys.unshift({ at: 0, value: rest, easing: undefined });
  if (keys[keys.length - 1]!.at < 1) keys.push({ at: 1, value: rest, easing: undefined });
  const t = Math.min(1, Math.max(0, p));
  let i = 0;
  while (i + 2 < keys.length && keys[i + 1]!.at <= t) i++;
  const a = keys[i]!;
  const b = keys[i + 1] ?? a;
  const local = b.at > a.at ? (t - a.at) / (b.at - a.at) : 1;
  const eased = cssEasingFunction(a.easing)(local);
  return a.value.map((v, k) => v + ((b.value[k] ?? v) - v) * eased);
}

/** 一组关键帧里平移、旋转缩放、不透明度在进度 p 的值；这组关键帧没有这个属性时返回 null */
export function framesChannel(frames: readonly Keyframe[], channel: Channel, p: number): number[] | null {
  return framesSample(frames, (frame) => channelValue(channel, frame[channel]), p, REST_CHANNEL[channel]);
}

/** 排在时间轴上的一条动画（文字拆开播的几部分合成一条） */
interface TimedItem {
  target: NodeId;
  start: number;
  end: number;
  duration: number;
  iterations: number;
  cycles: number;
  easing: string;
  fx?: Keyframe[];
  move?: Keyframe[];
  paint?: Keyframe[];
  show: boolean;
  hide: boolean;
  order: number;
}

/** 排好的步骤 → 时间轴上的每条动画（按开始的先后，同时开始的按列表顺序），和一开始藏着的对象 */
function timedItems(
  schedule: SlideSchedule,
  timeline: SlideTimeline,
  only?: NodeId,
): { launched: TimedItem[]; hidden: Set<NodeId> } {
  const items = new Map<string, TimedItem>();
  const hiddenParts = new Set(schedule.hiddenPartsAtStart);
  const hidden = new Set<NodeId>(schedule.hiddenAtStart);
  let order = 0;
  schedule.steps.forEach((step, index) => {
    const offset = timeline.steps[index]?.start ?? 0;
    for (const s of step) {
      if (s.part && hiddenParts.has(s.part)) hidden.add(s.target);
      if (only !== undefined && s.target !== only) continue;
      const iterations = s.iterations ?? 1;
      const start = offset + s.start;
      const end = start + s.duration * iterations;
      const found = items.get(s.source);
      if (found) {
        found.start = Math.min(found.start, start);
        found.end = Math.max(found.end, end);
        continue;
      }
      items.set(s.source, {
        target: s.target,
        start,
        end,
        duration: s.duration,
        iterations,
        cycles: Math.max(1, s.cycles ?? 1),
        easing: s.easing,
        fx: s.fx,
        move: s.move,
        ...(s.paint ? { paint: s.paint } : {}),
        show: s.show,
        hide: s.hide,
        order: order++,
      });
    }
  });
  // 开始的先后（同时开始的按列表顺序）就是盖住的先后
  const launched = [...items.values()].sort((a, b) => a.start - b.start || a.order - b.order);
  return { launched, hidden };
}

/**
 * 一条动画在某个时刻播到关键帧的哪里（0–1，没套整条动画的缓动）。几遍连着编成一段的（cycles，见 ScheduledAnimation），
 * 是在这一段里的位置：第几遍、这一遍里多少，换算到整段
 */
function itemProgress(item: TimedItem, time: number): number {
  const span = item.end - item.start;
  if (item.duration <= 0 || span <= 0) return 1;
  if (item.cycles > 1) {
    const done = Math.min(item.iterations, Math.max(0, (time - item.start) / item.duration));
    if (done >= item.iterations) {
      const rest = item.iterations % item.cycles;
      return rest === 0 ? 1 : rest / item.cycles;
    }
    return (done % item.cycles) / item.cycles;
  }
  if (time >= item.end) return 1;
  const elapsed = (time - item.start) / (span / item.iterations);
  return elapsed - Math.floor(elapsed);
}

/** 按时间轴上的动画算某个时刻的样子（只算碰到了的对象） */
function posesAt(launched: readonly TimedItem[], hidden: ReadonlySet<NodeId>, time: number): Map<NodeId, LayerPose> {
  const poses = new Map<NodeId, LayerPose>();
  const pose = (id: NodeId): LayerPose => {
    let p = poses.get(id);
    if (!p) {
      p = { ...REST_POSE, visible: !hidden.has(id) };
      poses.set(id, p);
    }
    return p;
  };
  for (const id of hidden) pose(id);

  // 显示、隐藏：开始时显示（进入效果），播完时隐藏（退出效果），按时刻先后
  const events: { at: number; target: NodeId; visible: boolean; order: number }[] = [];
  for (const item of launched) {
    if (item.show) events.push({ at: item.start, target: item.target, visible: true, order: item.order * 2 });
    if (item.hide) events.push({ at: item.end, target: item.target, visible: false, order: item.order * 2 + 1 });
  }
  events.sort((a, b) => a.at - b.at || a.order - b.order);
  for (const event of events) {
    if (event.at > time) break;
    pose(event.target).visible = event.visible;
  }

  // 每个属性：已经开始的动画里最后开始的那条说了算
  const winners = new Map<string, { item: TimedItem; value: number[] }>();
  /** 宽高、圆角、颜色的胶片：一格一格地换，取进度到了的最后一格 */
  const paints = new Map<NodeId, Keyframe>();
  for (const item of launched) {
    if (item.start > time) break;
    // 整条动画的缓动
    const p = cssEasingFunction(item.easing)(itemProgress(item, time));
    for (const channel of CHANNELS) {
      const frames = channel === 'translate' ? item.move : item.fx;
      if (!frames) continue;
      const value = framesChannel(frames, channel, p);
      if (value) winners.set(`${item.target}\u0000${channel}`, { item, value });
    }
    if (item.paint && item.paint.length > 0) {
      let frame = item.paint[0]!;
      for (const f of item.paint) if ((f.offset as number) <= p + 1e-9) frame = f;
      paints.set(item.target, frame);
    }
  }
  for (const [target, frame] of paints) pose(target).paint = paintOfFrame(frame);
  for (const [key, { item, value }] of winners) {
    const channel = key.slice(key.indexOf('\u0000') + 1) as Channel;
    const p = pose(item.target);
    if (channel === 'translate') {
      p.x = value[0]!;
      p.y = value[1]!;
    } else if (channel === 'transform') {
      p.rotate = value[0]!;
      p.scaleX = value[1]!;
      p.scaleY = value[2]!;
    } else p.opacity = Math.min(1, Math.max(0, value[0]!));
  }
  return poses;
}

/**
 * 某个时刻（毫秒，时间轴上的）这一页上每个对象的样子：只返回动画碰到了的对象（被藏起来的、正在动的、动完停在别处的）
 */
export function slidePoseAt(schedule: SlideSchedule, timeline: SlideTimeline, time: number): Map<NodeId, LayerPose> {
  const { launched, hidden } = timedItems(schedule, timeline);
  return posesAt(launched, hidden, time);
}

/**
 * 一个对象在各个时刻的样子（表达式引用别的对象时用，见 scheduleAnimations）：先挑出它的动画，之后每次只算它
 */
export function layerPoser(
  schedule: SlideSchedule,
  timeline: SlideTimeline,
  target: NodeId,
): (time: number) => LayerPose {
  const { launched, hidden } = timedItems(schedule, timeline, target);
  const rest: LayerPose = { ...REST_POSE, visible: !hidden.has(target) };
  return (time) => posesAt(launched, hidden, time).get(target) ?? rest;
}

/** 这个样子是不是和原来一样（不用另外画） */
export function isRestPose(pose: LayerPose): boolean {
  return (
    pose.visible &&
    Math.abs(pose.x) < 1e-6 &&
    Math.abs(pose.y) < 1e-6 &&
    Math.abs(pose.rotate) < 1e-6 &&
    Math.abs(pose.scaleX - 1) < 1e-6 &&
    Math.abs(pose.scaleY - 1) < 1e-6 &&
    Math.abs(pose.opacity - 1) < 1e-6 &&
    (!pose.paint ||
      (pose.paint.width === 0 &&
        pose.paint.height === 0 &&
        pose.paint.cornerRadius === 0 &&
        !pose.paint.strokeWidth &&
        !pose.paint.fill &&
        !pose.paint.stroke))
  );
}
