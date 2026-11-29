import {
  clickInteraction,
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
import type { PlayerLayer, PlayerLink, PlayerPart, PlayerSlide, PresentationData } from '@shiba/player';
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
 * 一页上的原型热区：这一页里（含编组、画框里面）看得见的、设了点击交互的对象，按层叠顺序从下到上。
 * 热区是对象在这一页上的外框；目标页隐藏了、被删了的跳过
 */
export function prototypeLinks(editor: Editor, slideId: NodeId, slideIndex: ReadonlyMap<NodeId, number>): PlayerLink[] {
  const { store } = editor;
  const slide = store.get(slideId);
  if (!slide) return [];
  const origin = editor.geometry.worldBounds(slide);
  const links: PlayerLink[] = [];
  // layer：这个对象在这一页上属于哪一层（这一页的直接子对象），热区跟着那一层显示隐藏、移动
  const visit = (node: SceneNode, layer: NodeId): void => {
    if (!node.visible) return;
    const interaction = clickInteraction(node);
    if (interaction) {
      const { action } = interaction;
      const url = action.type === 'url' && isSafeLinkUrl(action.url) ? action.url : null;
      const target =
        action.type === 'back'
          ? -1
          : action.type === 'navigate'
            ? (slideIndex.get(action.target) ?? null)
            : url
              ? 0
              : null;
      if (target !== null) {
        const box = editor.geometry.worldBounds(node);
        links.push({
          x: box.x - origin.x,
          y: box.y - origin.y,
          width: box.w,
          height: box.h,
          target,
          layer,
          ...(url ? { url } : {}),
          ...(!url && interaction.transition ? { transition: interaction.transition } : {}),
        });
      }
    }
    store.children(node.id).forEach((child) => visit(child, layer));
  };
  store.children(slideId).forEach((node) => visit(node, node.id));
  return links;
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
  const svg =
    options.layers === 'png'
      ? null
      : await editor.svgLayers(
          visibleSlides.flatMap((slide) =>
            store
              .children(slide.id)
              .filter((node) => node.visible)
              .map((node) => node.id),
          ),
        );

  // 要拆开播放的文本：图层是 SVG 时用同一份，是图片时另外写一份轮廓
  const splitIds = visibleSlides.flatMap((slide) =>
    store
      .children(slide.id)
      .filter((node) => node.visible && node.type === 'text' && finestTextUnit(slide.deck?.animations ?? [], node.id))
      .map((node) => node.id),
  );
  const partsSvg: SvgLayers | null =
    splitIds.length === 0 ? null : (svg ?? (await editor.svgLayers(splitIds, 'outline')));

  const compiled: PlayerSlide[] = [];
  const slideIds: NodeId[] = [];
  // 原型的热区指向第几页：按实际播放的页数
  const slideIndex = new Map(visibleSlides.map((slide, i) => [slide.id, i]));
  let fonts = '';
  try {
    for (const slide of visibleSlides) {
      const layers: PlayerLayer[] = [];
      const boxes = new Map<NodeId, Rect>();
      const animations = slide.deck?.animations ?? [];
      const parts = new Map<NodeId, TextPartBox[]>();
      /** 拆开的文本：本地坐标 → 幻灯片的变换的逆（只要线性部分），部分的平移要换到图层里 */
      const inverses = new Map<NodeId, Matrix>();
      for (const node of store.children(slide.id)) {
        if (!node.visible) continue;
        const split = node.type === 'text' && partsSvg ? splitText(editor, node, animations, partsSvg, options) : null;
        if (split) {
          layers.push(split.layer);
          parts.set(node.id, split.boxes);
          boxes.set(node.id, transformRect(node.transform, editor.geometry.localBounds(node)));
          const inverse = invert(node.transform);
          if (inverse) inverses.set(node.id, inverse);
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
        });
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

      slideIds.push(slide.id);
      const links = prototypeLinks(editor, slide.id, slideIndex);
      compiled.push({
        width,
        height,
        ...(links.length > 0 ? { links } : {}),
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
      });
    }
    fonts = svg?.fontCss() ?? '';
  } finally {
    svg?.dispose();
    if (partsSvg && partsSvg !== svg) partsSvg.dispose();
  }
  // 循环播放只在放整个演示稿时有用（预览一条动画时只放一页，不循环）
  const loop = !options.slides && store.root.type === 'page' && store.root.loop === true;
  return {
    data: { title, slides: compiled, fonts: fonts || undefined, ...(loop ? { loop: true } : {}) },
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
): { layer: PlayerLayer; boxes: TextPartBox[] } | null {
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
