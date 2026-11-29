import {
  actionFitsTrigger,
  activeEffects,
  blurSigma,
  finestTextUnit,
  partFx,
  invert,
  isSafeLinkUrl,
  multiply,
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
  type Matrix,
  type NodeId,
  type Rect,
  type SceneNode,
  type SlideAnimation,
  type TextNode,
  type TextPartBox,
} from '@shiba/core';
import { playableSlides, textAnimationParts, type Editor } from '@shiba/editor';
import { svgPath } from '@shiba/io';
import type {
  PlayerBackdrop,
  PlayerLayer,
  PlayerLink,
  PlayerPart,
  PlayerPiece,
  PlayerSlide,
  PlayerSwap,
  PresentationData,
} from '@shiba/player';
import { toPathData } from '@shiba/renderer';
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
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return `data:image/png;base64,${btoa(binary)}`;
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
    for (const node of store.children(slide.id)) {
      if (!node.visible) continue;
      const split = node.type === 'text' && partsSvg ? splitText(editor, node, animations, partsSvg, options) : null;
      if (split) {
        layers.push(split.layer);
        layerBoxes.set(node.id, split.box);
        parts.set(node.id, split.boxes);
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
    const schedule = scheduleAnimations(animations, { slide: { width, height }, boxes, parts });
    /** 拆开的各部分在图层盒子里的外框 */
    const partBoxes = new Map<string, Rect>();
    for (const layer of layers) {
      for (const part of layer.parts ?? []) {
        partBoxes.set(part.id, { x: part.x, y: part.y, w: part.width, h: part.height });
      }
    }
    const hidden = new Set(schedule.hiddenAtStart);
    const hiddenParts = new Set(schedule.hiddenPartsAtStart);
    for (const layer of layers) {
      layer.hidden = hidden.has(layer.id);
      for (const part of layer.parts ?? []) part.hidden = hiddenParts.has(part.id);
    }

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
        step.map(({ target, part, group, move, fx, ...rest }) => {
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
            ...rest,
          };
        }),
      ),
      transition: slide.deck?.transition ?? { effect: 'none', duration: 0 },
      ...(slide.deck?.advance !== undefined ? { advance: slide.deck.advance } : {}),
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
  return {
    data: {
      title,
      slides: compiled,
      fonts: fonts || undefined,
      ...(loop ? { loop: true } : {}),
      ...(overlays.length > 0 ? { overlays } : {}),
    },
    slideIds,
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
