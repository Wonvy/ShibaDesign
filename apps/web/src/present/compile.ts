import {
  AUDIO_ASSET_TYPES,
  actionFitsTrigger,
  activeEffects,
  ancestors,
  blurSigma,
  finestTextUnit,
  partFx,
  invert,
  isSafeLinkUrl,
  linkRuns,
  multiply,
  paintNode,
  paintOfFrame,
  IDENTITY,
  restFill,
  restStroke,
  samePaint,
  scheduleAnimations,
  gradientCss,
  toCssColor,
  transformRect,
  translation,
  unionRects,
  worldTransform,
  type FrameNode,
  type Interaction,
  type Keyframe,
  type LayerPaint,
  type Matrix,
  type NodeId,
  type Rect,
  type ScheduledAnimation,
  type SceneNode,
  type SlideAnimation,
  type SlideSound,
  type SoundRef,
  type TextNode,
  type TextPartBox,
} from '@shiba/core';
import {
  animationTargetOf,
  playableSlides,
  slideLayerNames,
  slideLayerOrder,
  textAnimationParts,
  type Editor,
} from '@shiba/editor';
import { svgPath } from '@shiba/io';
import type {
  PlayerBackdrop,
  PlayerKeyframe,
  PlayerLayer,
  PlayerLink,
  PlayerPart,
  PlayerPiece,
  PlayerSlide,
  PlayerSlideSound,
  PlayerSound,
  PlayerStrip,
  PlayerSwap,
  PresentationData,
} from '@shiba/player';
import { clipsChildren, toPathData, type PaintPart } from '@shiba/renderer';
import type { SvgLayers } from '@shiba/renderer/svg';

/**
 * 把文档里的幻灯片"编译"成播放器能直接播的数据：
 * 每一页上的每个对象写成一段 SVG（和导出 SVG 是同一套代码）：矢量，放大播放也清晰，文字是真正的文字，
 * 可以选中、复制、搜索；用到的字体做成子集，所有图层共用一份。写不成 SVG 的对象退回渲染成图片。
 * 动画列表排成带时刻和关键帧的步骤。
 *
 * 文本动画（按段落、词、逐字）：文本对象拆成几部分，放在同一个图层里（PlayerLayer.parts），每部分只写自己那几个字
 * （SvgLayers.textPart）。导出视频时图层是图片，各部分写成轮廓的 SVG 当图片用（不要字体，能画到画布上）。
 * 拆不了的文字（按原文件字形显示的、画成图片的、太长的）整体播放。
 */

export interface CompiledPresentation {
  data: PresentationData;
  /** 每一页对应的画板 id，和 data.slides 一一对应。演讲者视图按它读备注（备注不写进播放器的数据，导出的网页里没有） */
  slideIds: NodeId[];
  /** 用到的音频文件一共多少字节（同一个文件算一次）：导出的网页把它们整个内嵌，太大时提示（#206） */
  audioBytes: number;
  /** 释放预览时创建的临时图片地址 */
  dispose(): void;
}

export interface CompileOptions {
  /**
   * 图层写成什么：svg（默认，矢量）；png（渲染成图片，导出视频时用：录像要把图层画到画布上，
   * 内联 SVG 里的文字要用网页里的字体，画不到画布上）
   */
  layers?: 'svg' | 'png';
  /** 渲染成图片时的倍率，默认 2 */
  scale?: number;
  /** 只编译这几页（预览一条动画时只要它那一页），隐藏的幻灯片也算；省略时是演示时会播的所有页 */
  slides?: readonly NodeId[];
}

/** 退回成图片时的倍率：两倍图，在普通和高分屏上放大播放都够清晰 */
const SNAPSHOT_SCALE = 2;

function toDataUrl(bytes: Uint8Array): string {
  return `data:image/png;base64,${base64(bytes)}`;
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

/**
 * @param mode preview：图片用临时地址，快，用完要 dispose；export：图片内嵌成 data: 地址，可以写进文件
 */
/**
 * 编译原型时要的上下文：弹窗的画板排在第几个、收集换样子的交互、哪些画框会滚动。
 * 省略时（单元测试里）弹窗和换样子的交互跳过，画框都不滚动
 */
export interface PrototypeContext {
  /** 弹窗的画板 → PresentationData.overlays 里的第几个；不能弹时返回 null */
  overlayIndex?(id: NodeId): number | null;
  /** 换样子的交互收集在这里，编译时再把目标的样子画出来填进 link.swap */
  swaps?: SwapRequest[];
  /** 会滚动的画框（这一页的直接子对象） */
  scrollFrames?: ReadonlySet<NodeId>;
}

export interface SwapRequest {
  link: PlayerLink;
  source: SceneNode;
  target: SceneNode;
  /** 热区跟着的图层（这一页的直接子对象） */
  layer: NodeId;
  /** 对象在会滚动的画框的滚动内容里 */
  scroll: boolean;
}

/** 一条交互在播放器里怎么做；做不了（目标页隐藏了、被删了，网址不能用）时返回 null */
function linkAction(
  editor: Editor,
  interaction: Interaction,
  slideIndex: ReadonlyMap<NodeId, number>,
  context: PrototypeContext,
): Pick<PlayerLink, 'target' | 'url' | 'overlay' | 'close'> | null {
  const { action } = interaction;
  switch (action.type) {
    case 'back':
      return { target: -1 };
    case 'navigate': {
      const target = slideIndex.get(action.target);
      return target === undefined ? null : { target };
    }
    case 'url':
      return isSafeLinkUrl(action.url) ? { target: 0, url: action.url } : null;
    case 'close':
      return { target: 0, close: true };
    case 'overlay': {
      const index = context.overlayIndex?.(action.target) ?? null;
      if (index === null) return null;
      return {
        target: 0,
        overlay: {
          index,
          position: action.position ?? 'center',
          closeOutside: action.closeOutside ?? true,
          dim: action.dim ?? true,
        },
      };
    }
    case 'swap': {
      const target = editor.store.get(action.target);
      return context.swaps && target?.visible && actionFitsTrigger('swap', interaction.trigger) ? { target: 0 } : null;
    }
  }
}

/**
 * 一页上的原型热区：这一页里（含编组、画框里面）看得见的、设了交互的对象，按层叠顺序从下到上，每条交互一个，
 * 同一个对象的几条带着同样的 node（播放器里共用一个热区）。热区是对象在这一页上的外框；
 * 在会滚动的画框里（不是固定的子对象）的，坐标换成画框的本地坐标，放进滚动的内容。目标页隐藏了、被删了的跳过
 */
export function prototypeLinks(
  editor: Editor,
  slideId: NodeId,
  slideIndex: ReadonlyMap<NodeId, number>,
  context: PrototypeContext = {},
): PlayerLink[] {
  const { store } = editor;
  const slide = store.get(slideId);
  if (!slide) return [];
  const origin = editor.geometry.worldBounds(slide);
  const links: PlayerLink[] = [];
  // layer：这个对象在这一页上属于哪一层（这一页的直接子对象），热区跟着那一层显示隐藏、移动；
  // scroll：在那一层（会滚动的画框）的滚动内容里
  const visit = (node: SceneNode, layer: NodeId, scroll: boolean): void => {
    if (!node.visible) return;
    let base: { x: number; y: number } = origin;
    if (scroll) {
      const frame = worldTransform(store, layer);
      base = { x: frame[4], y: frame[5] };
    }
    for (const interaction of node.interactions ?? []) {
      const action = linkAction(editor, interaction, slideIndex, context);
      if (!action) continue;
      const box = editor.geometry.worldBounds(node);
      const moves = action.target !== 0 || interaction.action.type === 'navigate' || !!action.overlay;
      const link: PlayerLink = {
        x: box.x - base.x,
        y: box.y - base.y,
        width: box.w,
        height: box.h,
        ...action,
        ...(interaction.trigger !== 'click' ? { trigger: interaction.trigger } : {}),
        ...(moves && interaction.transition ? { transition: interaction.transition } : {}),
        layer,
        node: node.id,
        ...(scroll ? { scroll: true } : {}),
      };
      links.push(link);
      if (interaction.action.type === 'swap') {
        const target = store.get(interaction.action.target);
        if (target) context.swaps?.push({ link, source: node, target, layer, scroll });
      }
    }
    // 文字里的超链接：链着的那几个字每一行一块热区，点了在新窗口打开（文字自己设了交互时以交互为准）
    if (node.type === 'text' && !(node.interactions?.length ?? 0)) {
      const world = worldTransform(store, node.id);
      for (const run of linkRuns(node)) {
        if (!isSafeLinkUrl(run.link)) continue;
        editor.textLayouts.selectionRects(node, run.start, run.end).forEach((rect, i) => {
          const box = transformRect(world, rect);
          links.push({
            x: box.x - base.x,
            y: box.y - base.y,
            width: box.w,
            height: box.h,
            target: 0,
            url: run.link,
            layer,
            node: `${node.id}#${run.start}:${i}`,
            ...(scroll ? { scroll: true } : {}),
          });
        });
      }
    }
    // 会滚动的画框：直接子对象除了固定的，都在滚动的内容里
    const frame = node.id === layer && context.scrollFrames?.has(node.id);
    store.children(node.id).forEach((child) => visit(child, layer, frame ? !child.scrollFixed : scroll));
  };
  store.children(slideId).forEach((node) => visit(node, node.id, false));
  return links;
}

/** 弹窗用到的画板：从要播的几页开始找（弹窗里还可以再弹），按第一次用到的顺序 */
function overlayArtboards(editor: Editor, roots: readonly SceneNode[]): SceneNode[] {
  const { store } = editor;
  const out: SceneNode[] = [];
  const seen = new Set<NodeId>(roots.map((root) => root.id));
  const queue = [...roots];
  const visit = (node: SceneNode): void => {
    if (!node.visible) return;
    for (const interaction of node.interactions ?? []) {
      if (interaction.action.type !== 'overlay') continue;
      const target = store.get(interaction.action.target);
      if (target?.type !== 'artboard' || seen.has(target.id)) continue;
      seen.add(target.id);
      out.push(target);
      queue.push(target);
    }
    store.children(node.id).forEach(visit);
  };
  while (queue.length > 0) store.children(queue.shift()!.id).forEach(visit);
  return out;
}

/** 变换只有平移（会滚动的画框要这样：滚动的内容按世界坐标画，和画框的本地坐标只差一个平移） */
function translationOnly(m: Matrix): boolean {
  const eps = 1e-9;
  return Math.abs(m[0] - 1) < eps && Math.abs(m[1]) < eps && Math.abs(m[2]) < eps && Math.abs(m[3] - 1) < eps;
}

export async function compilePresentation(
  editor: Editor,
  mode: 'preview' | 'export',
  title: string,
  options: CompileOptions = {},
): Promise<CompiledPresentation> {
  const scale = options.scale ?? SNAPSHOT_SCALE;
  const { store } = editor;
  const urls: string[] = [];
  const toSrc = (png: Uint8Array): string => {
    if (mode === 'export') return toDataUrl(png);
    const url = URL.createObjectURL(new Blob([new Uint8Array(png)], { type: 'image/png' }));
    urls.push(url);
    return url;
  };
  /** 一段声音：资源库里的音频文件换成地址（导出的网页里是 data:，演示时是 blob:）；资源不在、不是音频时没有 */
  /** 音频的地址：同一个文件只换一次（几条动画用同一段声音时，导出的网页里只嵌一份） */
  const soundSources = new Map<string, string | null>();
  const soundSource = (assetId: string): string | null => {
    const cached = soundSources.get(assetId);
    if (cached !== undefined) return cached;
    const bytes = editor.assets.get(assetId);
    const mime = editor.assets.meta(assetId)?.mime ?? '';
    let src: string | null = null;
    if (bytes && mime in AUDIO_ASSET_TYPES) {
      if (mode === 'export') src = `data:${mime};base64,${base64(bytes)}`;
      else {
        src = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mime }));
        urls.push(src);
      }
    }
    soundSources.set(assetId, src);
    return src;
  };
  /** 一段声音给播放器：地址、音量，剪辑和淡入淡出照搬 */
  const toSound = (sound: SoundRef | undefined): PlayerSound | undefined => {
    if (!sound) return undefined;
    const src = soundSource(sound.assetId);
    if (!src) return undefined;
    return {
      src,
      volume: sound.volume ?? 1,
      ...(sound.start ? { start: sound.start } : {}),
      ...(sound.end ? { end: sound.end } : {}),
      ...(sound.fadeIn ? { fadeIn: sound.fadeIn } : {}),
      ...(sound.fadeOut ? { fadeOut: sound.fadeOut } : {}),
    };
  };
  /** 一页的声音：另外带上延迟、跨几页 */
  const toSlideSound = (sound: SlideSound | undefined): PlayerSlideSound | undefined => {
    const base = toSound(sound);
    if (!base || !sound) return undefined;
    return {
      ...base,
      ...(sound.delay ? { delay: sound.delay } : {}),
      ...(sound.across && sound.across > 1 ? { across: sound.across } : {}),
      ...(sound.loop ? { loop: true } : {}),
    };
  };

  // 看不见的画板、隐藏的幻灯片都不放
  const visibleSlides = options.slides
    ? options.slides.flatMap((id) => {
        const node = store.get(id);
        return node?.type === 'artboard' && node.deck ? [node] : [];
      })
    : playableSlides(editor);
  // 原型的弹窗、换样子、滚动只在演示和导出的网页里有用，录视频（图层是图片）时不编
  const interactive = options.layers !== 'png';
  const overlaySlides = interactive ? overlayArtboards(editor, visibleSlides) : [];
  const overlayIndex = new Map(overlaySlides.map((slide, i) => [slide.id, i]));
  const allSlides = [...visibleSlides, ...overlaySlides];
  const svg =
    options.layers === 'png'
      ? null
      : await editor.svgLayers(
          allSlides.flatMap((slide) =>
            store
              .children(slide.id)
              .filter((node) => node.visible)
              .map((node) => node.id),
          ),
        );

  // 要拆开播放的文本：图层是 SVG 时用同一份，是图片时另外写一份轮廓
  const splitIds = allSlides.flatMap((slide) =>
    store
      .children(slide.id)
      .filter(
        (node) =>
          node.visible &&
          node.type === 'text' &&
          slide.type === 'artboard' &&
          finestTextUnit(slide.deck?.animations ?? [], node.id),
      )
      .map((node) => node.id),
  );
  const partsSvg: SvgLayers | null =
    splitIds.length === 0 ? null : (svg ?? (await editor.svgLayers(splitIds, 'outline')));

  const compiled: PlayerSlide[] = [];
  const overlays: PlayerSlide[] = [];
  const slideIds: NodeId[] = [];
  // 原型的热区指向第几页：按实际播放的页数
  const slideIndex = new Map(visibleSlides.map((slide, i) => [slide.id, i]));
  let fonts = '';

  /** 编译一页（或者一个弹窗的画板） */
  const compileSlide = async (slide: SceneNode): Promise<PlayerSlide | null> => {
    if (slide.type !== 'artboard') return null;
    const layers: PlayerLayer[] = [];
    const boxes = new Map<NodeId, Rect>();
    /** 每个图层的盒子（节点本地坐标里），换样子时按它换算位置 */
    const layerBoxes = new Map<NodeId, Rect>();
    const scrollFrames = new Set<NodeId>();
    const animations = slide.deck?.animations ?? [];
    const parts = new Map<NodeId, TextPartBox[]>();
    /** 拆开的文本：本地坐标 → 幻灯片的变换的逆（只要线性部分），部分的平移要换到图层里 */
    const inverses = new Map<NodeId, Matrix>();
    /** 里面有对象单独加了动画、拆成了几块的图层：最外层的 id → 它的几块的图层 id（它自己的动画作用在每一块上） */
    const pieces = new Map<NodeId, NodeId[]>();
    /** 编组、画框里单独加了动画的对象 → 放它的图层（它是图层里唯一的一部分，部分的 id 是它自己的 id） */
    const nestedPieces = new Map<NodeId, string>();
    /** 编组、画框里单独加了动画的对象那一部分怎么画（胶片用） */
    const nestedRenders = new Map<NodeId, NestedRender>();
    const nested = nestedTargets(editor, slide, animations);
    for (const node of store.children(slide.id)) {
      if (!node.visible) continue;
      // 编组、画框里有对象单独加了动画：拆成几块，加了动画的对象自己一块（会滚动的画框不拆）
      const inside = nested.get(node.id);
      const split =
        inside && !(node.type === 'frame' && node.scroll)
          ? await splitLayer(editor, node, inside, scale, toSrc, svg)
          : null;
      if (split) {
        const inverse = invert(node.transform);
        for (const piece of split) {
          layers.push(piece.layer);
          layerBoxes.set(piece.layer.id, piece.box);
          if (piece.target) {
            boxes.set(piece.target, piece.slideBox);
            // 它自己的动画作用在图层里的那一部分上：平移要换到最外层的本地坐标里
            nestedPieces.set(piece.target, piece.layer.id);
            if (piece.render) nestedRenders.set(piece.target, piece.render);
            if (inverse) inverses.set(piece.layer.id, inverse);
          }
        }
        pieces.set(
          node.id,
          split.map((piece) => piece.layer.id),
        );
        boxes.set(node.id, transformRect(node.transform, editor.geometry.localBounds(node)));
        continue;
      }
      const text = node.type === 'text' && partsSvg ? splitText(editor, node, animations, partsSvg, options) : null;
      if (text) {
        layers.push(text.layer);
        layerBoxes.set(node.id, text.box);
        parts.set(node.id, text.boxes);
        boxes.set(node.id, transformRect(node.transform, editor.geometry.localBounds(node)));
        const inverse = invert(node.transform);
        if (inverse) inverses.set(node.id, inverse);
        continue;
      }
      // 会滚动的画框：外壳、滚动的内容、固定的子对象分开画
      const scrolling =
        interactive &&
        node.type === 'frame' &&
        node.scroll &&
        node.clip &&
        translationOnly(worldTransform(store, node.id))
          ? await scrollLayer(editor, node, scale, toSrc)
          : null;
      if (scrolling) {
        layers.push({ ...scrolling.layer, ...backdropOf(editor, node, scrolling.box) });
        layerBoxes.set(node.id, scrolling.box);
        scrollFrames.add(node.id);
        boxes.set(node.id, transformRect(node.transform, editor.geometry.localBounds(node)));
        continue;
      }
      let content: { svg?: string; src?: string; box: Rect } | null = null;
      try {
        content = svg?.layer(node.id) ?? null;
      } catch (error) {
        console.warn('[shiba] 图层写不成 SVG，改用图片', error);
      }
      if (!content) {
        const snapshot = await editor.snapshot(node.id, scale);
        if (snapshot) content = { src: toSrc(snapshot.png), box: snapshot.box };
      }
      if (!content) continue;
      // 内容对应的是节点本地坐标里的 box；把"本地坐标 → 幻灯片"的变换平移到 box 的左上角
      const { box } = content;
      const m = multiply(node.transform, translation(box.x, box.y));
      layers.push({
        id: node.id,
        key: node.lineageId,
        svg: content.svg,
        src: content.src,
        width: box.w,
        height: box.h,
        matrix: [m[0], m[1], m[2], m[3], m[4], m[5]],
        blend: node.blendMode,
        hidden: false,
        ...backdropOf(editor, node, box),
      });
      layerBoxes.set(node.id, box);
      boxes.set(node.id, transformRect(node.transform, editor.geometry.localBounds(node)));
    }

    const [width, height] = slide.size;
    const schedule = scheduleAnimations(animations, {
      slide: { width, height },
      boxes,
      parts,
      layers: slideLayerOrder(store, slide),
      names: slideLayerNames(editor, boxes.keys()),
    });
    /** 拆开的各部分在图层盒子里的外框 */
    const partBoxes = new Map<string, Rect>();
    for (const layer of layers) {
      for (const part of layer.parts ?? []) {
        partBoxes.set(part.id, { x: part.x, y: part.y, w: part.width, h: part.height });
      }
    }
    const hidden = new Set(schedule.hiddenAtStart);
    // 拆成几块的：最外层一开始藏着时每一块都藏着
    for (const [outer, ids] of pieces) if (hidden.has(outer)) ids.forEach((id) => hidden.add(id));
    const hiddenParts = new Set(schedule.hiddenPartsAtStart);
    // 单独加了动画的对象一开始藏着时，藏的是图层里的那一部分（图层跟着最外层）
    for (const target of nestedPieces.keys()) if (hidden.has(target)) hiddenParts.add(target);
    for (const layer of layers) {
      layer.hidden = hidden.has(layer.id);
      for (const part of layer.parts ?? []) part.hidden = hiddenParts.has(part.id);
    }
    // 关键帧改了宽高、圆角、颜色：每一刻的样子各画一格，排成胶片
    const cells = await buildStrips(editor, schedule.steps.flat(), layers, layerBoxes, scale, toSrc, svg, {
      nested: nestedRenders,
      nestedLayers: nestedPieces,
      split: new Set(pieces.keys()),
    });

    const swaps: SwapRequest[] = [];
    const links = prototypeLinks(editor, slide.id, slideIndex, {
      overlayIndex: (id) => overlayIndex.get(id) ?? null,
      ...(interactive ? { swaps } : {}),
      scrollFrames,
    });
    // 换样子：把目标的样子画成图，摆到对象的位置上；画不出来的这条交互不要
    const failed = new Set<PlayerLink>();
    for (const request of swaps) {
      const swap = await swapLook(editor, request, layerBoxes.get(request.layer), scale, toSrc);
      if (swap) request.link.swap = swap;
      else failed.add(request.link);
    }
    const usable = failed.size > 0 ? links.filter((link) => !failed.has(link)) : links;
    const sound = toSlideSound(slide.deck?.sound);
    // 动画带的声音：放在这条动画编出来的第一项上（拆开的文字只在第一部分开始时放一次）
    const animationSounds = new Map(animations.flatMap((a) => (a.sound ? [[a.id, a] as const] : [])));
    const sounded = new Set<string>();
    const soundOf = (source: string): { sound?: PlayerSound } => {
      const animation = animationSounds.get(source);
      if (!animation || sounded.has(source)) return {};
      sounded.add(source);
      const sound = toSound(animation.sound);
      // 翻页时接着放完（#206）
      return sound ? { sound: animation.soundKeep ? { ...sound, keep: true } : sound } : {};
    };
    return {
      width,
      height,
      ...(usable.length > 0 ? { links: usable } : {}),
      background: !slide.fill
        ? 'transparent'
        : slide.fill.type === 'gradient'
          ? gradientCss(slide.fill, width, height)
          : toCssColor(slide.fill.color),
      layers,
      steps: schedule.steps.map((step) =>
        spreadPieces(nestedParts(step, nestedPieces), pieces).map(
          ({ source, target, part, group, move, fx, paint: _paint, cycles, ...rest }) => {
            // 部分的平移在图层里面做：幻灯片坐标里的位移换算到文本的本地坐标（文本转过、缩放过时方向才对）
            const inverse = part ? inverses.get(target) : undefined;
            // 一组一起播的几部分（按段落播、按字拆开）：缩放、旋转、擦除按整组的中心和范围做
            const box = part ? partBoxes.get(part) : undefined;
            const groupBox = box && group ? unionRects(group.flatMap((id) => partBoxes.get(id) ?? [])) : null;
            return {
              layer: target,
              ...(part ? { part } : {}),
              ...(move ? { move: inverse ? localMove(move, inverse) : move } : {}),
              ...(fx ? { fx: box ? partFx(fx, box, groupBox) : fx } : {}),
              // 胶片：整个图层的，或者编组、画框里单独加了动画的对象那一部分的（拆开的文字没有）
              ...(cells.has(source) && (!part || nestedPieces.has(part)) ? { cells: cells.get(source) } : {}),
              ...soundOf(source),
              ...rest,
              // 几遍连着编成一段的：播放时一段一段地播（见 ScheduledAnimation.cycles）
              ...cycleTiming(rest, cycles),
            };
          },
        ),
      ),
      transition: slide.deck?.transition ?? { effect: 'none', duration: 0 },
      ...(slide.deck?.advance !== undefined ? { advance: slide.deck.advance } : {}),
      ...(sound ? { sound } : {}),
    };
  };

  try {
    for (const slide of visibleSlides) {
      const result = await compileSlide(slide);
      if (!result) continue;
      slideIds.push(slide.id);
      compiled.push(result);
    }
    for (const slide of overlaySlides) {
      // 弹窗没有切换效果、不自动翻页
      const result = await compileSlide(slide);
      overlays.push(
        result
          ? { ...result, transition: { effect: 'none', duration: 0 }, advance: undefined }
          : {
              width: 0,
              height: 0,
              background: 'transparent',
              layers: [],
              steps: [[]],
              transition: { effect: 'none', duration: 0 },
            },
      );
    }
    fonts = svg?.fontCss() ?? '';
  } finally {
    svg?.dispose();
    if (partsSvg && partsSvg !== svg) partsSvg.dispose();
  }
  // 循环播放只在放整个演示稿时有用（预览一条动画时只放一页，不循环）
  const loop = !options.slides && store.root.type === 'page' && store.root.loop === true;
  // 背景音乐：放整个演示稿时才放（预览一条动画、一页时不放）
  const soundtrack = !options.slides && store.root.type === 'page' ? toSound(store.root.soundtrack) : undefined;
  return {
    data: {
      title,
      slides: compiled,
      fonts: fonts || undefined,
      ...(loop ? { loop: true } : {}),
      ...(overlays.length > 0 ? { overlays } : {}),
      ...(soundtrack ? { soundtrack } : {}),
    },
    slideIds,
    audioBytes: [...soundSources].reduce(
      (sum, [assetId, src]) => sum + (src ? (editor.assets.get(assetId)?.length ?? 0) : 0),
      0,
    ),
    dispose: () => urls.forEach((url) => URL.revokeObjectURL(url)),
  };
}

/**
 * 把一个文本拆成文本动画要的几部分：按这一页的动画里最细的单位拆，每部分只写自己的字。
 * 图层的盒子是各部分外框的并集；拆不了时返回 null（整体播放）
 */
function splitText(
  editor: Editor,
  node: TextNode,
  animations: readonly SlideAnimation[],
  svg: SvgLayers,
  options: CompileOptions,
): { layer: PlayerLayer; box: Rect; boxes: TextPartBox[] } | null {
  const unit = finestTextUnit(animations, node.id);
  const pieces = unit ? textAnimationParts(editor, node, unit) : null;
  if (!pieces) return null;
  const contents = pieces.map((piece) => svg.textPart(node.id, piece.start, piece.end, piece.box));
  if (contents.some((content) => content === null)) return null;
  const x = Math.min(...pieces.map((p) => p.box.x));
  const y = Math.min(...pieces.map((p) => p.box.y));
  const box = {
    x,
    y,
    w: Math.max(...pieces.map((p) => p.box.x + p.box.w)) - x,
    h: Math.max(...pieces.map((p) => p.box.y + p.box.h)) - y,
  };
  const scale = options.scale ?? SNAPSHOT_SCALE;
  // 文字有背景模糊：每一部分一块，是字的轮廓在这一部分盒子里的那一截
  const blurred = backdropOf(editor, node, { x: 0, y: 0, w: 0, h: 0 }).backdrop;
  const parts: PlayerPart[] = pieces.map((piece, i) => {
    const id = `${node.id}~${i}`;
    const content = contents[i]!;
    // 一段的最后一部分：跨部分复制文字时它后面换行
    const br = i + 1 < pieces.length && pieces[i + 1]!.paragraph !== piece.paragraph;
    const common = {
      id,
      x: piece.box.x - box.x,
      y: piece.box.y - box.y,
      width: piece.box.w,
      height: piece.box.h,
      hidden: false,
      ...(br ? { br: true } : {}),
      ...(blurred ? partBackdrop(editor, node, piece.box, blurred.blur) : {}),
    };
    if (options.layers !== 'png') return { ...common, svg: content };
    // 当图片用：id 的占位符换成普通的字（单独一张图，不会和别的冲突），写明像素大小，画到画布上时按这个清晰度
    const sized = content
      .split('\u0001')
      .join('p')
      .replace('width="100%"', `width="${Math.ceil(piece.box.w * scale)}"`)
      .replace('height="100%"', `height="${Math.ceil(piece.box.h * scale)}"`);
    return { ...common, src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(sized)}` };
  });
  const m = multiply(node.transform, translation(box.x, box.y));
  return {
    box,
    layer: {
      id: node.id,
      key: node.lineageId,
      width: box.w,
      height: box.h,
      matrix: [m[0], m[1], m[2], m[3], m[4], m[5]],
      blend: node.blendMode,
      hidden: false,
      parts,
    },
    boxes: pieces.map((piece, i) => ({
      id: parts[i]!.id,
      box: transformRect(node.transform, piece.box),
      paragraph: piece.paragraph,
      word: piece.word,
    })),
  };
}

/**
 * 背景模糊：对象的轮廓换到图层盒子的坐标里（播放器按它裁出模糊的范围），模糊的程度换成 CSS 的标准差。
 * 没有轮廓的对象（编组）按外框
 */
export function backdropOf(editor: Editor, node: SceneNode, box: Rect): { backdrop?: PlayerBackdrop } {
  const effect = activeEffects(node).find((e) => e.type === 'backgroundBlur');
  if (effect?.type !== 'backgroundBlur' || !(effect.radius > 0)) return {};
  const blur = Math.round(blurSigma(effect.radius) * 100) / 100;
  const outline = editor.geometry.outlineOf(node);
  if (outline.isEmpty()) {
    const b = editor.geometry.localBounds(node);
    if (!(b.w > 0 && b.h > 0)) return {};
    return { backdrop: { blur, path: `M${b.x - box.x} ${b.y - box.y}h${b.w}v${b.h}h${-b.w}Z` } };
  }
  const path = svgPath(toPathData(editor.ck, outline), (x, y) => [x - box.x, y - box.y]);
  const evenOdd = outline.getFillType() === editor.ck.FillType.EvenOdd;
  return { backdrop: { blur, path, ...(evenOdd ? { evenOdd: true } : {}) } };
}

/**
 * 拆开的文字的一部分的背景模糊：字的轮廓和这一部分的盒子（文本的本地坐标）取交集，换到这一部分的盒子里。
 * 没有轮廓的（交集是空的）时按整个盒子
 */
export function partBackdrop(
  editor: Editor,
  node: TextNode,
  box: Rect,
  blur: number,
): { backdrop: PlayerBackdrop } | Record<string, never> {
  const { ck } = editor;
  const builder = new ck.PathBuilder();
  builder.addRect(ck.XYWHRect(box.x, box.y, box.w, box.h));
  const rect = builder.detach();
  builder.delete();
  const piece = ck.Path.MakeFromOp(editor.geometry.outlineOf(node), rect, ck.PathOp.Intersect);
  rect.delete();
  try {
    if (!piece || piece.isEmpty()) {
      return { backdrop: { blur, path: `M0 0h${box.w}v${box.h}h${-box.w}Z` } };
    }
    const path = svgPath(toPathData(ck, piece), (x, y) => [x - box.x, y - box.y]);
    const evenOdd = piece.getFillType() === ck.FillType.EvenOdd;
    return { backdrop: { blur, path, ...(evenOdd ? { evenOdd: true } : {}) } };
  } finally {
    piece?.delete();
  }
}

/**
 * 这一页上单独加了动画的、在编组或画框里面的对象，按所在的最外层（这一页的直接子对象）分好。
 * 只要最外面的那些：加了动画的对象里面的对象再加动画，跟着外面那个一起（拆不了那么细）
 */
export function nestedTargets(
  editor: Editor,
  slide: SceneNode,
  animations: readonly SlideAnimation[],
): Map<NodeId, NodeId[]> {
  const { store } = editor;
  const all = new Set<NodeId>();
  const out = new Map<NodeId, NodeId[]>();
  for (const animation of animations) {
    const found = animationTargetOf(store, animation.target);
    if (!found || found.slide.id !== slide.id || found.target.id !== animation.target) continue;
    if (found.layer.id === animation.target) continue;
    all.add(animation.target);
  }
  for (const id of all) {
    // 外面已经有一个加了动画的对象：跟着它
    if (ancestors(store, id).some((up) => all.has(up.id))) continue;
    // 自己或者外面哪一层看不见：不画
    if ([store.get(id)!, ...ancestors(store, id)].some((n) => !n.visible)) continue;
    const layer = animationTargetOf(store, id)!.layer.id;
    out.set(layer, [...(out.get(layer) ?? []), id]);
  }
  return out;
}

interface Piece {
  layer: PlayerLayer;
  /** 图层盒子在最外层节点本地坐标里的范围 */
  box: Rect;
  /** 这一块是一个加了动画的对象：它的 id 和在幻灯片上的外框（排动画用）。它是图层里唯一的一部分 */
  target?: NodeId;
  slideBox: Rect;
  /** 加了动画的对象那一部分是怎么画的（胶片的每一格照这样画、换上改过的节点，见 buildStrips） */
  render?: NestedRender;
}

/** 编组、画框里单独加了动画的对象那一部分怎么画：从最外层开始、按 filter 画，范围 box（最外层本地坐标） */
interface NestedRender {
  root: SceneNode;
  filter: (node: SceneNode) => PaintPart;
  box: Rect;
  /** 它的父节点到最外层的变换（改过宽高的节点按它算范围） */
  parentToRoot: Matrix;
}

/**
 * 把一个编组（画框）拆成几块：按画的顺序（容器先画自己再画里面的东西）往下走，加了动画的对象连同里面的东西是一块，
 * 它前面、后面没加动画的各是一块。每块都是从最外层开始画、只画属于这一块的节点（渲染器的 paintFilter，
 * SVG 的 piece），所以外面几层的变换、透明度都还在。能写成 SVG 时是 SVG（文字可以选中），否则是图片。
 *
 * 每块的图层都和最外层一样大（最外层的动画在每一块上按同一个中心转、缩放）。加了动画的对象在它那一块的图层里是
 * 唯一的一部分（PlayerPart），自己的动画作用在这一部分上、最外层的作用在图层上，两边改同一个属性时叠在一起；
 * 外面裁着它的画框不烤进它的画面，而是这一部分的固定裁剪（不跟着它挪，飞出画框时照样被裁）。
 * 画不出来时返回 null（照旧整个一层，里面的动画不播）
 */
async function splitLayer(
  editor: Editor,
  root: SceneNode,
  targets: readonly NodeId[],
  scale: number,
  toSrc: (png: Uint8Array) => string,
  svg: SvgLayers | null,
): Promise<Piece[] | null> {
  const { store } = editor;
  const wanted = new Set(targets);
  const units: { target?: NodeId; selfs: Set<NodeId> }[] = [];
  let run: Set<NodeId> | null = null;
  const subtree = (node: SceneNode, into: Set<NodeId>): void => {
    into.add(node.id);
    store.children(node.id).forEach((child) => subtree(child, into));
  };
  const walk = (node: SceneNode): void => {
    if (!node.visible) return;
    if (wanted.has(node.id)) {
      run = null;
      const selfs = new Set<NodeId>();
      subtree(node, selfs);
      units.push({ target: node.id, selfs });
      return;
    }
    if (!run) {
      run = new Set();
      units.push({ selfs: run });
    }
    run.add(node.id);
    store.children(node.id).forEach(walk);
  };
  walk(root);
  if (!units.some((unit) => unit.target)) return null;

  /** 一块的内容：先试 SVG，写不成时画成图片 */
  const content = async (
    box: Rect,
    filter: (node: SceneNode) => PaintPart,
  ): Promise<{ svg: string } | { src: string } | null> => {
    if (svg) {
      try {
        const markup = svg.piece(root.id, box, filter);
        if (markup) return { svg: markup };
      } catch (error) {
        console.warn('[shiba] 拆开的一块写不成 SVG，改用图片', error);
      }
    }
    const png = await editor.snapshotPart(root.id, scale, box, filter);
    return png ? { src: toSrc(png) } : null;
  };

  const drawn = editor.geometry.drawnBounds(root);
  const whole = { x: drawn.x - 1, y: drawn.y - 1, w: drawn.w + 2, h: drawn.h + 2 };
  const m = multiply(root.transform, translation(whole.x, whole.y));
  const matrix: PlayerLayer['matrix'] = [m[0], m[1], m[2], m[3], m[4], m[5]];
  const out: Piece[] = [];
  let runIndex = 0;
  for (const unit of units) {
    // 属于这一块的节点画自己；它们外面的几层只往里面找（加了动画的对象外面的几层不裁它）；别的跳过
    const outer = new Set<NodeId>();
    for (const id of unit.selfs) for (const up of ancestors(store, id)) outer.add(up.id);
    const wrap: PaintPart = unit.target ? 'open' : 'children';
    const filter = (node: SceneNode): PaintPart =>
      unit.selfs.has(node.id) ? 'all' : outer.has(node.id) ? wrap : 'skip';
    if (!unit.target) {
      const body = await content(whole, filter);
      if (!body) return null;
      const id = runIndex === 0 ? root.id : `${root.id}~${runIndex}`;
      const key = runIndex === 0 ? root.lineageId : `${root.lineageId}~${runIndex}`;
      runIndex += 1;
      out.push({
        box: whole,
        slideBox: transformRect(root.transform, editor.geometry.localBounds(root)),
        layer: { id, key, ...body, width: whole.w, height: whole.h, matrix, blend: root.blendMode, hidden: false },
      });
      continue;
    }
    const node = store.get(unit.target)!;
    const toRoot = relativeTransform(store, node, root.id);
    const area = transformRect(toRoot, editor.geometry.drawnBounds(node));
    const box = { x: area.x - 1, y: area.y - 1, w: area.w + 2, h: area.h + 2 };
    const body = await content(box, filter);
    if (!body) return null;
    const clip = fixedClip(editor, root, node, whole);
    const parentToRoot = multiply(toRoot, invert(node.transform) ?? IDENTITY);
    out.push({
      box: whole,
      target: unit.target,
      render: { root, filter, box, parentToRoot },
      slideBox: transformRect(multiply(root.transform, toRoot), editor.geometry.localBounds(node)),
      layer: {
        id: `${unit.target}~piece`,
        key: node.lineageId,
        width: whole.w,
        height: whole.h,
        matrix,
        blend: root.blendMode,
        hidden: false,
        parts: [
          {
            id: unit.target,
            ...body,
            x: box.x - whole.x,
            y: box.y - whole.y,
            width: box.w,
            height: box.h,
            hidden: false,
            ...(clip ? { clip } : {}),
          },
        ],
      },
    });
  }
  // 最外层自己总在第一块没加动画的块里（它不会是加了动画的对象），那一块用它的 id（热区、动画都按它找）
  return out;
}

/**
 * 加了动画的对象外面裁着它的几层（画框、画板，到最外层为止）的轮廓取交集，换到图层盒子（最外层本地坐标里的 box）
 * 的坐标里。没有裁它的时返回 null
 */
export function fixedClip(editor: Editor, root: SceneNode, node: SceneNode, box: Rect): PlayerPart['clip'] | null {
  const { store, ck } = editor;
  const clippers: SceneNode[] = [];
  for (const up of ancestors(store, node.id)) {
    const def = editor.nodeTypes.get(up.type);
    if (def && clipsChildren(def, up)) clippers.push(up);
    if (up.id === root.id) break;
  }
  if (clippers.length === 0) return null;
  let result: ReturnType<typeof ck.Path.MakeFromOp> = null;
  for (const clipper of clippers) {
    const m = clipper.id === root.id ? null : relativeTransform(store, clipper, root.id);
    const outline = editor.geometry.outlineOf(clipper);
    const builder = new ck.PathBuilder();
    builder.setFillType(outline.getFillType());
    if (m) builder.addPath(outline, [m[0], m[2], m[4], m[1], m[3], m[5], 0, 0, 1]);
    else builder.addPath(outline);
    const path = builder.detach();
    builder.delete();
    if (!result) {
      result = path;
      continue;
    }
    const next = ck.Path.MakeFromOp(result, path, ck.PathOp.Intersect);
    result.delete();
    path.delete();
    result = next;
    if (!result) return null;
  }
  if (!result) return null;
  try {
    // 交集是空的（整个被裁掉）：裁成什么都看不见
    const path = result.isEmpty() ? 'M0 0Z' : svgPath(toPathData(ck, result), (x, y) => [x - box.x, y - box.y]);
    const evenOdd = result.getFillType() === ck.FillType.EvenOdd;
    return { path, ...(evenOdd ? { evenOdd: true } : {}) };
  } finally {
    result.delete();
  }
}

/** 节点的本地坐标 → 外面某一层（不含它自己的变换）的坐标 */
function relativeTransform(store: Editor['store'], node: SceneNode, rootId: NodeId): Matrix {
  let m: Matrix = node.transform;
  let up = node.parent ? store.get(node.parent) : undefined;
  while (up && up.id !== rootId) {
    m = multiply(up.transform, m);
    up = up.parent ? store.get(up.parent) : undefined;
  }
  return m;
}

/**
 * 编组、画框里单独加了动画的对象：它的动画作用在放它的那块图层里的那一部分上（部分的 id 就是它的 id），
 * 不是一个单独的图层
 */
/**
 * 胶片（#203）：关键帧改了宽高、圆角、颜色、描边的对象，按胶片的每一帧（ScheduledAnimation.paint）把它那一刻的样子
 * 画一格（core 的 paintNode 改出来的节点，写成 SVG，写不成或者导出视频时画成图片），竖着排成一列放进图层（PlayerLayer.strip），
 * 这条动画按时刻一格格地换（返回的 cells 关键帧，按动画的 id）。连着一样的帧只画一张，和原来一样的用第 0 格（图层本来的内容）。
 * 编组、画框里单独加了动画的对象（#205）：胶片放在它那一部分上（PlayerPart.strip），每一格照那一部分的画法从最外层开始画、
 * 换上改过的节点（外面几层的变换、透明度还在）。拆开的文字、会滚动的画框、里面拆成了几块的最外层自己不做，画布上照样看得到
 */
async function buildStrips(
  editor: Editor,
  scheduled: readonly ScheduledAnimation[],
  layers: PlayerLayer[],
  layerBoxes: ReadonlyMap<NodeId, Rect>,
  scale: number,
  toSrc: (png: Uint8Array) => string,
  svg: SvgLayers | null,
  nesting: {
    nested: ReadonlyMap<NodeId, NestedRender>;
    nestedLayers: ReadonlyMap<NodeId, string>;
    split: ReadonlySet<NodeId>;
  },
): Promise<Map<string, PlayerKeyframe[]>> {
  const out = new Map<string, PlayerKeyframe[]>();
  const strips = new Map<
    NodeId,
    {
      /** 胶片放在哪：整个图层，或者图层里的那一部分 */
      owner: { width: number; height: number; strip?: PlayerStrip };
      cells: PlayerPiece[];
      uses: { source: string; frames: { offset: number; index: number }[] }[];
    }
  >();
  for (const item of scheduled) {
    if (!item.paint || item.paint.length === 0 || item.part) continue;
    const node = editor.store.get(item.target);
    if (!node || nesting.split.has(item.target)) continue;
    const nested = nesting.nested.get(item.target);
    let owner: { width: number; height: number; strip?: PlayerStrip };
    /** 画一格：改过的节点 → 内容和它在胶片所在的盒子里的范围 */
    let draw: (painted: SceneNode) => Promise<{ svg?: string; src?: string; box: Rect } | null>;
    if (nested) {
      const layer = layers.find((l) => l.id === nesting.nestedLayers.get(item.target));
      const part = layer?.parts?.find((p) => p.id === item.target);
      if (!part) continue;
      owner = part;
      draw = async (painted) => {
        const drawn = editor.geometry.drawnBounds(painted);
        const area = transformRect(multiply(nested.parentToRoot, painted.transform), drawn);
        const box = { x: area.x - 1, y: area.y - 1, w: area.w + 2, h: area.h + 2 };
        const overrides = new Map([[painted.id, painted]]);
        let markup: string | null = null;
        try {
          markup = svg?.piece(nested.root.id, box, nested.filter, overrides) ?? null;
        } catch (error) {
          console.warn('[shiba] 胶片的一格写不成 SVG，改用图片', error);
        }
        // 位置换到那一部分的盒子里
        const local = { x: box.x - nested.box.x, y: box.y - nested.box.y, w: box.w, h: box.h };
        if (markup) return { svg: markup, box: local };
        const png = await editor.snapshotPart(nested.root.id, scale, box, nested.filter, overrides);
        return png ? { src: toSrc(png), box: local } : null;
      };
    } else {
      const layer = layers.find((l) => l.id === item.target);
      const box = layerBoxes.get(item.target);
      if (!layer || !box || layer.parts || layer.scroll) continue;
      owner = layer;
      draw = async (painted) => {
        let content: { svg?: string; src?: string; box: Rect } | null = null;
        try {
          content = svg?.layerOf(painted) ?? null;
        } catch (error) {
          console.warn('[shiba] 胶片的一格写不成 SVG，改用图片', error);
        }
        if (!content) {
          const snapshot = await editor.snapshotNode(painted, scale);
          if (snapshot) content = { src: toSrc(snapshot.png), box: snapshot.box };
        }
        if (!content) return null;
        // 改过的节点的本地坐标原点挪过（宽高以中心为准往两边长）：换回原来的本地坐标，再按图层盒子算
        const dx = (node.size[0] - painted.size[0]) / 2;
        const dy = (node.size[1] - painted.size[1]) / 2;
        return {
          ...content,
          box: { x: content.box.x + dx - box.x, y: content.box.y + dy - box.y, w: content.box.w, h: content.box.h },
        };
      };
    }
    let strip = strips.get(node.id);
    if (!strip) {
      strip = { owner, cells: [], uses: [] };
      strips.set(node.id, strip);
    }
    // 原来的样子（第 0 格）：颜色是对象自己的颜色。和它一样的帧直接用第 0 格
    const restColor = restFill(node);
    const restLine = restStroke(node);
    const rest: LayerPaint = {
      width: 0,
      height: 0,
      cornerRadius: 0,
      ...(restColor ? { fill: restColor } : {}),
      ...(restLine ? { stroke: restLine } : {}),
    };
    let previous: { paint: LayerPaint; index: number } = { paint: rest, index: 0 };
    const frames: { offset: number; index: number }[] = [];
    for (const frame of item.paint) {
      const raw = paintOfFrame(frame);
      const paint: LayerPaint = {
        ...raw,
        ...(!raw.fill && restColor ? { fill: restColor } : {}),
        ...(!raw.stroke && restLine ? { stroke: restLine } : {}),
      };
      let index = previous.index;
      if (samePaint(paint, rest)) index = 0;
      else if (!samePaint(paint, previous.paint)) {
        const content = await draw(paintNode(node, paint));
        if (content) {
          strip.cells.push({
            id: `${node.id}~f${strip.cells.length + 1}`,
            ...(content.svg ? { svg: content.svg } : { src: content.src }),
            x: content.box.x,
            y: content.box.y,
            width: content.box.w,
            height: content.box.h,
          });
          index = strip.cells.length;
        }
      }
      previous = { paint, index };
      frames.push({ offset: frame.offset as number, index });
    }
    strip.uses.push({ source: item.source, frames });
  }
  for (const strip of strips.values()) {
    if (strip.cells.length === 0) continue;
    const { owner } = strip;
    // 窗口：图层（那一部分）的盒子和所有格子的范围合起来
    const area = unionRects([
      { x: 0, y: 0, w: owner.width, h: owner.height },
      ...strip.cells.map((c) => ({ x: c.x, y: c.y, w: c.width, h: c.height })),
    ]);
    if (!area) continue;
    owner.strip = { x: area.x, y: area.y, width: area.w, height: area.h, cells: strip.cells };
    for (const use of strip.uses) {
      out.set(
        use.source,
        use.frames.map((f) => ({
          offset: f.offset,
          translate: `0px ${-Math.round(f.index * area.h * 1000) / 1000}px`,
          easing: 'steps(1, end)',
        })),
      );
    }
  }
  return out;
}

/**
 * 几遍连着编成一段（有表达式又重复播放，见 core 的 ScheduledAnimation.cycles）：播放器按一段的时长、段数播，
 * 一直重复到单击的照样一直重复
 */
export function cycleTiming(
  timing: { duration: number; iterations?: number },
  cycles: number | undefined,
): { duration?: number; iterations?: number } {
  if (!cycles || cycles <= 1) return {};
  const iterations = (timing.iterations ?? 1) / cycles;
  return { duration: timing.duration * cycles, ...(iterations > 1 ? { iterations } : { iterations: undefined }) };
}

export function nestedParts<T extends { target: NodeId; part?: string }>(
  step: readonly T[],
  nested: ReadonlyMap<NodeId, string>,
): T[] {
  if (nested.size === 0) return [...step];
  return step.map((entry) => {
    const layer = entry.part ? undefined : nested.get(entry.target);
    return layer ? { ...entry, target: layer, part: entry.target } : entry;
  });
}

/** 拆成几块的图层：作用在最外层的动画，每一块都要一份（一起动） */
export function spreadPieces<T extends { target: NodeId; part?: string }>(
  step: readonly T[],
  pieces: ReadonlyMap<NodeId, readonly NodeId[]>,
): T[] {
  if (pieces.size === 0) return [...step];
  return step.flatMap((entry) => {
    const ids = entry.part ? undefined : pieces.get(entry.target);
    if (!ids) return [entry];
    return ids.map((id) => ({ ...entry, target: id }));
  });
}

/**
 * 会滚动的画框画成三样：外壳（画框自己的填充、描边、效果，图层的内容）、滚动的内容（不固定的子对象合成一张图）、
 * 固定的子对象（各自一张图）。都是图片（文字不能选中）。位置换成画框的本地坐标（画框只有平移，见 translationOnly）。
 * 没有会滚的内容、画不出来时返回 null（照普通的图层放）
 */
async function scrollLayer(
  editor: Editor,
  node: FrameNode,
  scale: number,
  toSrc: (png: Uint8Array) => string,
): Promise<{ layer: PlayerLayer; box: Rect } | null> {
  const { store } = editor;
  const children = store.children(node.id).filter((child) => child.visible);
  const moving = children.filter((child) => !child.scrollFixed);
  if (moving.length === 0 || !node.scroll) return null;
  const shell = editor.snapshotShell(node.id, scale);
  if (!shell) return null;
  const world = worldTransform(store, node.id);
  const piece = async (ids: NodeId[], id: string): Promise<PlayerPiece | null> => {
    const shot = await editor.snapshotNodes(ids, scale);
    if (!shot) return null;
    const { box } = shot;
    return { id, src: toSrc(shot.png), x: box.x - world[4], y: box.y - world[5], width: box.w, height: box.h };
  };
  const content = await piece(
    moving.map((child) => child.id),
    `${node.id}~scroll`,
  );
  if (!content) return null;
  const fixed: PlayerPiece[] = [];
  for (const [i, child] of children.filter((c) => c.scrollFixed).entries()) {
    const shot = await piece([child.id], `${node.id}~fixed${i}`);
    if (shot) fixed.push(shot);
  }
  const box = shell.box;
  const [w, h] = node.size;
  // 有圆角时按轮廓裁（画框本地坐标就是可视范围的坐标）
  const rounded = node.cornerRadius > 0 || (node.cornerRadii?.some((r) => r > 0) ?? false);
  const path = rounded ? svgPath(toPathData(editor.ck, editor.geometry.outlineOf(node))) : undefined;
  const m = multiply(node.transform, translation(box.x, box.y));
  return {
    box,
    layer: {
      id: node.id,
      key: node.lineageId,
      src: toSrc(shell.png),
      width: box.w,
      height: box.h,
      matrix: [m[0], m[1], m[2], m[3], m[4], m[5]],
      blend: node.blendMode,
      hidden: false,
      scroll: {
        direction: node.scroll,
        x: -box.x,
        y: -box.y,
        width: w,
        height: h,
        ...(path ? { path } : {}),
        content,
        ...(fixed.length > 0 ? { fixed } : {}),
      },
    },
  };
}

/**
 * 换样子：目标的样子画成一张图，在对象的本地坐标里让目标的外框左上角对齐对象的外框左上角，
 * 再换算到热区所在的地方（图层的盒子，或者会滚动的画框的滚动内容）
 */
async function swapLook(
  editor: Editor,
  request: SwapRequest,
  layerBox: Rect | undefined,
  scale: number,
  toSrc: (png: Uint8Array) => string,
): Promise<PlayerSwap | null> {
  const { store } = editor;
  const shot = await editor.snapshot(request.target.id, scale);
  if (!shot) return null;
  const source = editor.geometry.localBounds(request.source);
  const target = editor.geometry.localBounds(request.target);
  let m = translation(source.x - target.x + shot.box.x, source.y - target.y + shot.box.y);
  // 对象的本地坐标 → 图层节点（画框）的本地坐标
  let node: SceneNode | undefined = request.source;
  while (node && node.id !== request.layer) {
    m = multiply(node.transform, m);
    node = node.parent ? store.get(node.parent) : undefined;
  }
  if (!node) return null;
  if (!request.scroll) {
    if (!layerBox) return null;
    m = multiply(translation(-layerBox.x, -layerBox.y), m);
  }
  return {
    src: toSrc(shot.png),
    width: shot.box.w,
    height: shot.box.h,
    matrix: [m[0], m[1], m[2], m[3], m[4], m[5]],
    ...(request.source.id === request.layer && !request.scroll ? { hide: true } : {}),
  };
}

/** 平移关键帧里的位移（幻灯片坐标）换算到本地坐标：只用变换的线性部分 */
function localMove(frames: readonly Keyframe[], inverse: Matrix): Keyframe[] {
  return frames.map((frame) => {
    const match = typeof frame.translate === 'string' ? /^(\S+)px (\S+)px$/.exec(frame.translate) : null;
    if (!match) return frame;
    const dx = Number(match[1]);
    const dy = Number(match[2]);
    const x = inverse[0] * dx + inverse[2] * dy;
    const y = inverse[1] * dx + inverse[3] * dy;
    return { ...frame, translate: `${Math.round(x * 100) / 100}px ${Math.round(y * 100) / 100}px` };
  });
}
