import {
  KEYFRAMES_EFFECT,
  applyToPoint,
  getEffect,
  invert,
  isRestPose,
  layerPoser,
  multiply,
  paintNode,
  rotation,
  scaling,
  scheduleAnimations,
  MIN_KEY_GAP,
  TRACK_REST,
  setTrackKey,
  slidePoseAt,
  tidySoundRef,
  trackKeyTimes,
  slideTimeline,
  tracksOf,
  tracksValueAt,
  transformRect,
  translation,
  worldTransform,
  type AnimationSpan,
  type ArtboardNode,
  type ExpressionContext,
  type KeyframeTracks,
  type LayerPose,
  type Matrix,
  type NodeId,
  type Point,
  type Rect,
  type SceneNode,
  type SlideAnimation,
  type SlideSchedule,
  type SlideTimeline,
  type TrackProperty,
} from '@shiba/core';
import type { NodePose } from '@shiba/renderer';
import { animationTargetOf, slideTransformOf } from './commands/animation';
import type { Editor } from './editor';
import type { Handle } from './resize';

/**
 * 在画布上看某个时刻、直接拖对象记关键帧（#199）。
 *
 * 时间轴上的时刻（editor.animationTime）设了以后，画布上那一页按那个时刻的样子画：每个对象的平移、旋转、缩放、
 * 不透明度、显示隐藏照 core 的 slidePoseAt 算（和播放器同一套规则），渲染器画的时候换掉它的变换（NodePose），
 * 文档本身不变。选中的对象在这个时刻正处在它的一条"关键帧"动画里时，在画布上拖它、转它、缩放它记成那条动画
 * 在这个时刻的关键帧（select.ts 的 pose-* 拖动），不改对象本身。
 */

/** 时间轴上的一个时刻：哪一页，从这一页开始过了多少毫秒 */
export interface AnimationTime {
  slideId: NodeId;
  time: number;
}

/** 一页在某个时刻的样子，渲染器、命中测试、选区框都用它 */
export interface AnimationScene {
  slideId: NodeId;
  time: number;
  schedule: SlideSchedule;
  timeline: SlideTimeline;
  /** 动画碰到的对象相对原来的样子 */
  layers: Map<NodeId, LayerPose>;
  /** 要换掉变换、不透明度的节点（和原来一样的不在里面） */
  poses: Map<NodeId, NodePose>;
}

/** 对象缩放、旋转的中心（本地坐标）：画出来的范围的中心，和播放器里图层盒子的中心一样（compile.ts 用 SVG 图层的范围） */
export function poseCenter(editor: Editor, node: SceneNode): Point {
  const box = editor.geometry.drawnBounds(node);
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
}

/** 一页上每个能做动画的对象在幻灯片坐标里的外框，和编译演示稿时一样 */
function animationBoxes(editor: Editor, slide: ArtboardNode): Map<NodeId, Rect> {
  const boxes = new Map<NodeId, Rect>();
  for (const animation of slide.deck?.animations ?? []) {
    if (boxes.has(animation.target)) continue;
    const node = editor.store.get(animation.target);
    if (!node || !node.visible) continue;
    const found = animationTargetOf(editor.store, node.id);
    if (!found || found.slide.id !== slide.id || found.target.id !== node.id) continue;
    const toSlide = slideTransformOf(editor.store, node.id);
    if (toSlide) boxes.set(node.id, transformRect(toSlide, editor.geometry.localBounds(node)));
  }
  return boxes;
}

/**
 * 这一页上每个动画对象的层序（After Effects 的图层序号：最上面是 1）和一共几层，关键帧表达式的 index、thisComp.numLayers 用。
 * 编组、画框里的对象按它所在的那个直接子对象算
 */
export function slideLayerOrder(
  store: Editor['store'],
  slide: ArtboardNode,
): { index: Map<NodeId, number>; count: number } {
  const children = store.children(slide.id);
  const top = new Map(children.map((child, i) => [child.id, children.length - i]));
  const index = new Map<NodeId, number>();
  for (const animation of slide.deck?.animations ?? []) {
    for (let node = store.get(animation.target); node; node = node.parent ? store.get(node.parent) : undefined) {
      const at = top.get(node.id);
      if (at !== undefined) {
        index.set(animation.target, at);
        break;
      }
    }
  }
  return { index, count: children.length };
}

/** 对象的名字（表达式的 thisComp.layer("名字")）：和图层面板里显示的一样（editor.labelOf，界面层按语言注入） */
export function slideLayerNames(editor: Editor, ids: Iterable<NodeId>): Map<NodeId, string> {
  const names = new Map<NodeId, string>();
  for (const id of ids) {
    const node = editor.store.get(id);
    if (node && node.type !== 'page') names.set(id, editor.labelOf(node as SceneNode));
  }
  return names;
}

/**
 * 算表达式时这条动画的情况（层序、对象和这一页的大小、名字），和排时间、编译时给的一样。
 * 别的对象（thisComp.layer）按这一页排好的样子取值（第一次用到时才排），界面上画表达式的走向、检查写错的地方用
 */
export function expressionContextOf(editor: Editor, slide: ArtboardNode, animation: SlideAnimation): ExpressionContext {
  const order = slideLayerOrder(editor.store, slide);
  const node = editor.store.get(animation.target);
  const toSlide = node ? slideTransformOf(editor.store, node.id) : null;
  const box = node && toSlide ? transformRect(toSlide, editor.geometry.localBounds(node)) : null;
  const boxes = animationBoxes(editor, slide);
  const names = slideLayerNames(editor, boxes.keys());
  let timed: { schedule: SlideSchedule; timeline: SlideTimeline } | null = null;
  const posers = new Map<NodeId, (time: number) => LayerPose>();
  const indexOf = (id: NodeId): number => order.index.get(id) ?? 1;
  return {
    seed: animation.id,
    index: indexOf(animation.target),
    layer: { width: box?.w ?? 0, height: box?.h ?? 0 },
    comp: { width: slide.size[0], height: slide.size[1], numLayers: order.count },
    target: animation.target,
    ...(node ? { name: editor.labelOf(node) } : {}),
    others: {
      find: (ref) => {
        let id: NodeId | undefined;
        for (const candidate of boxes.keys()) {
          const match = typeof ref === 'number' ? indexOf(candidate) === ref : names.get(candidate) === ref;
          if (match && (id === undefined || indexOf(candidate) < indexOf(id))) id = candidate;
        }
        if (id === undefined) return null;
        const b = boxes.get(id)!;
        return { id, name: names.get(id) ?? '', index: indexOf(id), width: b.w, height: b.h };
      },
      value: (id, property, time) => {
        timed ??= slideAnimationTimeline(editor, slide);
        const span = timed.timeline.spans.get(animation.id);
        let poser = posers.get(id);
        if (!poser) posers.set(id, (poser = layerPoser(timed.schedule, timed.timeline, id)));
        const pose = poser((span?.start ?? 0) + time * 1000);
        if (property === 'width' || property === 'height' || property === 'cornerRadius' || property === 'strokeWidth')
          return pose.paint?.[property] ?? TRACK_REST[property];
        return pose[property];
      },
    },
  };
}

/** 这一页排好的步骤和时间轴（文字不拆开，按整个对象播） */
export function slideAnimationTimeline(
  editor: Editor,
  slide: ArtboardNode,
): { schedule: SlideSchedule; timeline: SlideTimeline } {
  const boxes = animationBoxes(editor, slide);
  const schedule = scheduleAnimations(slide.deck?.animations ?? [], {
    slide: { width: slide.size[0], height: slide.size[1] },
    boxes,
    layers: slideLayerOrder(editor.store, slide),
    names: slideLayerNames(editor, boxes.keys()),
  });
  return { schedule, timeline: slideTimeline(schedule) };
}

/**
 * 对象在某个样子下的"本地坐标 → 父节点坐标"：先以中心为原点旋转缩放（本地坐标里），再放到原来的位置，
 * 最后在幻灯片坐标里整体平移（换算到父节点的坐标里）
 */
export function posedTransform(editor: Editor, node: SceneNode, pose: LayerPose): Matrix {
  const c = poseCenter(editor, node);
  const fx = multiply(
    translation(c.x, c.y),
    multiply(
      multiply(rotation((pose.rotate * Math.PI) / 180), scaling(pose.scaleX, pose.scaleY)),
      translation(-c.x, -c.y),
    ),
  );
  let shift = translation(pose.x, pose.y);
  const parentToSlide = node.parent ? slideTransformOf(editor.store, node.parent) : null;
  const slideToParent = parentToSlide ? invert(parentToSlide) : null;
  if (parentToSlide && slideToParent) shift = multiply(slideToParent, multiply(shift, parentToSlide));
  return multiply(shift, multiply(node.transform, fx));
}

/** 算一页在某个时刻的样子 */
export function computeAnimationScene(editor: Editor, at: AnimationTime): AnimationScene | null {
  const slide = editor.store.get(at.slideId);
  if (slide?.type !== 'artboard' || !slide.deck) return null;
  const { schedule, timeline } = slideAnimationTimeline(editor, slide);
  const layers = slidePoseAt(schedule, timeline, at.time);
  const poses = new Map<NodeId, NodePose>();
  for (const [id, pose] of layers) {
    const node = editor.store.get(id);
    if (!node || isRestPose(pose)) continue;
    const transform = posedTransform(editor, node, pose);
    // 宽高、圆角、颜色：换一个改过的节点画；宽高以中心为准往两边长，本地坐标的原点跟着挪
    const painted = pose.paint ? paintNode(node, pose.paint) : node;
    poses.set(id, {
      transform:
        painted === node
          ? transform
          : multiply(
              transform,
              translation((node.size[0] - painted.size[0]) / 2, (node.size[1] - painted.size[1]) / 2),
            ),
      opacity: pose.opacity,
      hidden: !pose.visible,
      ...(painted !== node ? { node: painted } : {}),
    });
  }
  return { slideId: slide.id, time: at.time, schedule, timeline, layers, poses };
}

/**
 * 节点画出来时的"本地坐标 → 世界坐标"：自己或者外面哪一层换了样子，就按换过的算（选区框、悬停描边、命中测试用）
 */
export function displayTransform(editor: Editor, id: NodeId): Matrix {
  const poses = editor.animationScene()?.poses;
  if (!poses || poses.size === 0) return worldTransform(editor.store, id);
  let m: Matrix | null = null;
  let node = editor.store.get(id);
  while (node) {
    const own = poses.get(node.id)?.transform ?? node.transform;
    m = m ? multiply(own, m) : own;
    node = node.parent ? editor.store.get(node.parent) : undefined;
  }
  return m ?? worldTransform(editor.store, id);
}

/** 节点自己或外面哪一层在这个时刻换了样子（藏起来也算） */
export function posedAncestor(editor: Editor, id: NodeId): NodeId | null {
  const poses = editor.animationScene()?.poses;
  if (!poses || poses.size === 0) return null;
  for (let node = editor.store.get(id); node; node = node.parent ? editor.store.get(node.parent) : undefined) {
    if (poses.has(node.id)) return node.id;
  }
  return null;
}

/**
 * 看某个时刻时的命中测试：先在换了样子的对象里找（把鼠标的位置换回它原来的样子再测，从上往下），
 * 找不到时用原来的结果，但原来的结果落在换了样子的对象里（那里现在其实没有它）时当作没点中
 */
export function posedHit(editor: Editor, world: Point, hit: SceneNode | null, tolerance: number): SceneNode | null {
  const scene = editor.animationScene();
  if (!scene || scene.poses.size === 0) return hit;
  const { store } = editor;
  const slide = store.get(scene.slideId);
  if (!slide) return hit;
  // 按层序从上往下（编组、画框里的按它所在的那个直接子对象排）
  const order = new Map(store.children(slide.id).map((child, i) => [child.id, i]));
  const rank = (id: NodeId): number => {
    for (let node = store.get(id); node; node = node.parent ? store.get(node.parent) : undefined) {
      if (node.parent === slide.id) return order.get(node.id) ?? -1;
    }
    return -1;
  };
  const posed = [...scene.poses.entries()].filter(([, pose]) => !pose.hidden).sort((a, b) => rank(b[0]) - rank(a[0]));
  for (const [id] of posed) {
    const node = store.get(id);
    if (!node || !node.visible || node.locked) continue;
    const shown = displayTransform(editor, id);
    const base = worldTransform(store, id);
    const back = invert(shown);
    if (!back) continue;
    const [lx, ly] = applyToPoint(back, world.x, world.y);
    const [bx, by] = applyToPoint(base, lx, ly);
    const found = editor.geometry.hitTest(bx, by, [id], tolerance);
    if (found) return found;
  }
  if (hit && posedAncestor(editor, hit.id)) {
    const board = store.get(scene.slideId);
    return board ?? null;
  }
  return hit;
}

/** 一条关键帧动画和现在的时刻在它里面的位置 */
export interface KeyframeTarget {
  slideId: NodeId;
  animation: SlideAnimation;
  target: NodeId;
  /** 时刻在这条动画里的位置，0–1 */
  at: number;
  span: AnimationSpan;
  tracks: KeyframeTracks;
}

/** 时刻在一条动画里的位置（0–1）：重复播的按播到第几遍里的位置算，不在它的时间里时返回 null */
export function positionInSpan(span: AnimationSpan, time: number): number | null {
  if (span.duration <= 0 || time < span.start - 0.5 || time > span.end + 0.5) return null;
  const elapsed = Math.max(0, time - span.start);
  if (elapsed >= span.duration * span.iterations) return 1;
  const p = (elapsed / span.duration) % 1;
  return Math.round(p * 10000) / 10000;
}

/**
 * 现在拖它会记关键帧的那条动画：看着某个时刻、只选了一个对象、它是这一页上一条"关键帧"动画的目标、
 * 这个时刻在那条动画的时间里（几条都在时用列表里靠后的，播放时它盖住前面的）。不是时返回 null
 */
export function keyframeTarget(editor: Editor): KeyframeTarget | null {
  if (editor.selection.length !== 1) return null;
  return keyframeTargetOf(editor, editor.selection[0]!);
}

/**
 * 选中了几个对象时（#205）：每个对象各自要记关键帧的那条动画。有一个记不了（不是关键帧动画的目标、时刻不在它的时间里）
 * 就返回空的：混着记会让人搞不清哪些记上了。挪动、方向键几个一起记，转、缩放还是只能一个一个来（转的中心不好定）
 */
export function keyframeTargets(editor: Editor): KeyframeTarget[] {
  const out: KeyframeTarget[] = [];
  for (const id of editor.selection) {
    const target = keyframeTargetOf(editor, id);
    if (!target) return [];
    out.push(target);
  }
  return out;
}

function keyframeTargetOf(editor: Editor, id: NodeId): KeyframeTarget | null {
  const at = editor.animationTime;
  if (!at) return null;
  const scene = editor.animationScene();
  const slide = editor.store.get(at.slideId);
  if (!scene || slide?.type !== 'artboard' || !slide.deck) return null;
  const found = animationTargetOf(editor.store, id);
  if (!found || found.slide.id !== slide.id || found.target.id !== id) return null;
  let result: KeyframeTarget | null = null;
  for (const animation of slide.deck.animations ?? []) {
    if (animation.target !== id || animation.effect !== KEYFRAMES_EFFECT || !getEffect(animation.effect)) continue;
    const span = scene.timeline.spans.get(animation.id);
    const position = span ? positionInSpan(span, at.time) : null;
    if (!span || position === null) continue;
    const tracks = tracksOf(animation);
    // 时刻离已有的关键帧很近（点刻度点不准）时就记在那一帧上，不在旁边另加一帧
    const near = trackKeyTimes(tracks).find((t) => Math.abs(t - position) * span.duration <= SNAP_KEY_MS);
    result = { slideId: slide.id, animation, target: id, at: near ?? position, span, tracks };
  }
  return result;
}

/** 时刻离已有的关键帧不超过这么多毫秒时，记在那一帧上 */
const SNAP_KEY_MS = 25;

/**
 * 记一个关键帧。这个属性还没有轨道、时刻又不在开头时，开头先记一帧原来的值：从原来的样子变过去，
 * 而不是整条动画都挪着（只有一帧的轨道一直是那个值）
 */
function recordKey(tracks: KeyframeTracks, property: TrackProperty, at: number, value: number): KeyframeTracks {
  let next = tracks;
  if (!(tracks[property]?.length ?? 0) && at > MIN_KEY_GAP) next = setTrackKey(next, property, 0, TRACK_REST[property]);
  return setTrackKey(next, property, at, value);
}

/** 改一条动画的轨道（以前的关键帧一起去掉，存成轨道）。拖动这类连续操作传同一个合并键 */
export function writeTracks(
  editor: Editor,
  slideId: NodeId,
  animationId: string,
  tracks: KeyframeTracks,
  mergeKey?: string,
): void {
  const slide = editor.store.get(slideId);
  if (slide?.type !== 'artboard' || !slide.deck?.animations) return;
  const animations = slide.deck.animations.map((a) => {
    if (a.id !== animationId) return a;
    const { keyframes: _legacy, ...rest } = a;
    return { ...rest, tracks };
  });
  editor.store.transact('keyframe', (tx) => tx.update(slideId, { deck: { ...slide.deck!, animations } }), {
    ...(mergeKey ? { mergeKey } : {}),
  });
}

/**
 * 改一条动画的表达式、速度曲线、颜色关键帧、延迟和时长这类字段，一步撤销；patch 里值是 undefined 的字段去掉
 * （文档里不留空字段）。拖动这类连续操作传同一个合并键，结束时调用方 sealHistory
 */
export function patchAnimation(
  editor: Editor,
  slideId: NodeId,
  animationId: string,
  patch: Partial<
    Pick<SlideAnimation, 'expressions' | 'easing' | 'colorTracks' | 'delay' | 'duration' | 'sound' | 'soundKeep'>
  >,
  mergeKey?: string,
): void {
  const slide = editor.store.get(slideId);
  if (slide?.type !== 'artboard' || !slide.deck?.animations) return;
  const animations = slide.deck.animations.map((a) => {
    if (a.id !== animationId) return a;
    const next: Record<string, unknown> = {
      ...a,
      ...patch,
      ...(patch.sound ? { sound: tidySoundRef(patch.sound) } : {}),
    };
    for (const [key, value] of Object.entries(patch)) if (value === undefined) delete next[key];
    return next as unknown as SlideAnimation;
  });
  editor.store.transact('update animation', (tx) => tx.update(slideId, { deck: { ...slide.deck!, animations } }), {
    ...(mergeKey ? { mergeKey } : {}),
  });
  if (!mergeKey) editor.store.sealHistory();
}

/** 世界坐标里的一段位移换成幻灯片坐标里的 */
export function worldToSlideVector(editor: Editor, slideId: NodeId, dx: number, dy: number): Point {
  const back = invert(worldTransform(editor.store, slideId));
  if (!back) return { x: dx, y: dy };
  return { x: back[0] * dx + back[2] * dy, y: back[1] * dx + back[3] * dy };
}

/** 在画布上拖关键帧动画的对象：挪动、转、缩放（缩放按住的是哪个控制柄） */
export type PoseDrag =
  | { mode: 'move'; target: KeyframeTarget; start: Point; from: Point }
  | { mode: 'rotate'; target: KeyframeTarget; pivot: Point; startAngle: number; from: number }
  | {
      mode: 'scale';
      target: KeyframeTarget;
      handle: Handle;
      /** 拖动开始时画出来的样子的"世界 → 本地" */
      toLocal: Matrix;
      center: Point;
      /** 按下的点相对中心（本地坐标） */
      grab: Point;
      from: { sx: number; sy: number };
    };

/** 开始拖：记下拖动开始时的轨道和这个时刻的值，之后每一帧都从它重新算（拖回原处就是原样） */
export function beginPoseDrag(
  editor: Editor,
  target: KeyframeTarget,
  mode: PoseDrag['mode'],
  world: Point,
  handle?: Handle,
): PoseDrag | null {
  const node = editor.store.get(target.target);
  if (!node) return null;
  const value = tracksValueAt(target.tracks, target.at);
  const center = poseCenter(editor, node);
  // 画出来的"本地 → 世界"，按对象原来的本地坐标（宽高被关键帧改了时，换上的节点原点挪过，这里挪回来）
  let shown = displayTransform(editor, node.id);
  const painted = editor.animationScene()?.poses.get(node.id)?.node;
  if (painted) {
    shown = multiply(shown, translation(-(node.size[0] - painted.size[0]) / 2, -(node.size[1] - painted.size[1]) / 2));
  }
  if (mode === 'move') return { mode, target, start: world, from: { x: value.x, y: value.y } };
  if (mode === 'rotate') {
    const [px, py] = applyToPoint(shown, center.x, center.y);
    return {
      mode,
      target,
      pivot: { x: px, y: py },
      startAngle: Math.atan2(world.y - py, world.x - px),
      from: value.rotate,
    };
  }
  const toLocal = invert(shown);
  if (!toLocal || !handle) return null;
  const [lx, ly] = applyToPoint(toLocal, world.x, world.y);
  return {
    mode,
    target,
    handle,
    toLocal,
    center,
    grab: { x: lx - center.x, y: ly - center.y },
    from: { sx: value.scaleX, sy: value.scaleY },
  };
}

const round2 = (v: number): number => Math.round(v * 100) / 100 || 0;
const round4 = (v: number): number => Math.round(v * 10000) / 10000 || 0;

/** 拖到这里：把这个时刻的值记进轨道（按住 Shift：挪动只沿横竖、旋转每 15°、缩放保持比例） */
export function updatePoseDrag(editor: Editor, drag: PoseDrag, world: Point, shift: boolean, mergeKey: string): void {
  const { target } = drag;
  let tracks = target.tracks;
  if (drag.mode === 'move') {
    let d = worldToSlideVector(editor, target.slideId, world.x - drag.start.x, world.y - drag.start.y);
    if (shift) d = Math.abs(d.x) >= Math.abs(d.y) ? { x: d.x, y: 0 } : { x: 0, y: d.y };
    tracks = recordKey(tracks, 'x', target.at, round2(drag.from.x + d.x));
    tracks = recordKey(tracks, 'y', target.at, round2(drag.from.y + d.y));
  } else if (drag.mode === 'rotate') {
    const angle = Math.atan2(world.y - drag.pivot.y, world.x - drag.pivot.x);
    let delta = ((angle - drag.startAngle) * 180) / Math.PI;
    if (shift) delta = Math.round(delta / 15) * 15;
    tracks = recordKey(tracks, 'rotate', target.at, round2(drag.from + delta));
  } else {
    const [lx, ly] = applyToPoint(drag.toLocal, world.x, world.y);
    const q = { x: lx - drag.center.x, y: ly - drag.center.y };
    const g = drag.grab;
    const horizontal = drag.handle !== 'n' && drag.handle !== 's';
    const vertical = drag.handle !== 'e' && drag.handle !== 'w';
    let rx = horizontal && Math.abs(g.x) > 1e-6 ? q.x / g.x : 1;
    let ry = vertical && Math.abs(g.y) > 1e-6 ? q.y / g.y : 1;
    if (shift) {
      // 保持比例：边上的控制柄两个方向一起缩，角上的按对角线方向投影
      const len = g.x * g.x + g.y * g.y;
      const r =
        horizontal && vertical && len > 1e-9 ? (q.x * g.x + q.y * g.y) / len : horizontal ? rx : vertical ? ry : 1;
      rx = r;
      ry = r;
    }
    tracks = recordKey(tracks, 'scaleX', target.at, round4(Math.max(0, drag.from.sx * rx)));
    tracks = recordKey(tracks, 'scaleY', target.at, round4(Math.max(0, drag.from.sy * ry)));
  }
  writeTracks(editor, target.slideId, target.animation.id, tracks, mergeKey);
}

/** 方向键：看着某个时刻、选中的是关键帧动画的对象时（几个也行），挪动记成这个时刻的关键帧。记了返回 true */
export function nudgePose(editor: Editor, dx: number, dy: number): boolean {
  const targets = keyframeTargets(editor);
  if (targets.length === 0) return false;
  const key = `nudge-key:${targets.map((target) => target.animation.id).join(',')}`;
  for (const target of targets) {
    const value = tracksValueAt(target.tracks, target.at);
    let tracks = recordKey(target.tracks, 'x', target.at, round2(value.x + dx));
    tracks = recordKey(tracks, 'y', target.at, round2(value.y + dy));
    writeTracks(editor, target.slideId, target.animation.id, tracks, key);
  }
  return true;
}
