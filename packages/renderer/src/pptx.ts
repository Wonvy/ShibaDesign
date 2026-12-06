import type { Path } from 'canvaskit-wasm';
import {
  IDENTITY,
  PATH_CLOSE,
  PATH_CUBIC,
  PATH_LINE,
  PATH_MOVE,
  PATH_QUAD,
  activeEffects,
  applyToPoint,
  dashPattern,
  gradientGeometry,
  hasBoxCorners,
  hasShapeStyle,
  invert,
  isExtraBlendMode,
  maskParts,
  miterLimitOf,
  multiply,
  normalizeStops,
  paragraphStyles,
  rectCornerRadii,
  rectNeedsCorners,
  styleRuns,
  strokeAlignOf,
  transformRect,
  translation,
  unionRects,
  worldTransform,
  type ArtboardNode,
  type Color,
  type Fill,
  type GradientFill,
  type ImageFill,
  type Matrix,
  type NodeId,
  type Rect,
  type SceneNode,
  type Stroke,
  type TextNode,
} from '@shiba/core';
import {
  writePptx,
  type PptxCustomPath,
  type PptxEffect,
  type PptxElement,
  type PptxFill,
  type PptxGeometry,
  type PptxMedia,
  type PptxParagraph,
  type PptxPathCmd,
  type PptxSlide,
  type PptxStroke,
  type PptxTextRun,
  type PptxTransform,
} from '@shiba/io';
import { bakeImage } from './bake';
import { placeImage } from './images';
import { clipsChildren, isPlainShape, type NodeTypeDef } from './node-types';
import { transformed } from './nodes';
import { toPathData } from './path-data';
import { strokeOutline } from './path-ops';
import type { PdfExportContext } from './pdf';
import { toSkMatrix } from './skia';

/**
 * 把画板导出成静态 PPTX（Office Open XML）：
 * 形状、自定义贝塞尔路径、富文本（片段样式、段落间距与对齐、列表、超链接、中西文字体）、
 * 图片、编组/画框、画板背景、演讲者备注、隐藏幻灯片标志（show="0"）写成可编辑对象；
 * 混合模式、模糊、透明/亮度蒙版、路径文字、裁剪溢出的画框、锥形/椭圆渐变等退回成 2 倍 PNG 图片保真。
 */

export type PptxExportContext = PdfExportContext;

export interface PptxExportOptions {
  title?: string;
  /** 可选嵌入原始 .shiba 文档字节，再次在 ShibaDesign 打开时可无损继续编辑 */
  shibaSource?: Uint8Array;
}

const DEFAULT_SLIDE_SIZE: readonly [number, number] = [960, 540];

export async function exportPptx(
  context: PptxExportContext,
  roots: readonly NodeId[],
  options: PptxExportOptions = {},
): Promise<Uint8Array> {
  const nodes = roots.map((id) => context.store.get(id)).filter((n): n is SceneNode => !!n && n.type !== 'page');
  if (nodes.length === 0) throw new Error('没有可导出的画板');

  const first = nodes[0]!;
  const firstBounds =
    first.type === 'artboard'
      ? { x: 0, y: 0, w: first.size[0], h: first.size[1] }
      : transformRect(worldTransform(context.store, first.id), context.geometry.drawnBounds(first));
  const rawW = Math.max(1, Math.round(firstBounds.w) || DEFAULT_SLIDE_SIZE[0]);
  const rawH = Math.max(1, Math.round(firstBounds.h) || DEFAULT_SLIDE_SIZE[1]);
  // OOXML 幻灯片宽高上限为 51206400 EMU（56 英寸 = 5376 px），超过时等比缩小
  const scaleDown = Math.min(1, 5376 / rawW, 5376 / rawH);
  const slideW = Math.max(1, Math.round(rawW * scaleDown));
  const slideH = Math.max(1, Math.round(rawH * scaleDown));

  const exporter = new PptxExporter(context);
  const slides: PptxSlide[] = [];
  for (const root of nodes) {
    slides.push(exporter.exportRoot(root, slideW, slideH));
  }
  return writePptx({
    ...(options.title ? { title: options.title } : {}),
    ...(options.shibaSource ? { shibaSource: options.shibaSource } : {}),
    width: slideW,
    height: slideH,
    slides,
  });
}

class PptxExporter {
  constructor(private readonly c: PptxExportContext) {}

  exportRoot(root: SceneNode, slideW: number, slideH: number): PptxSlide {
    if (root.type === 'artboard') {
      const [bw, bh] = root.size;
      const fit = fitTransform(bw, bh, slideW, slideH);
      const elements: PptxElement[] = [];
      for (const child of this.c.store.children(root.id)) {
        const el = this.exportNode(child, fit, 1);
        if (el) elements.push(el);
      }
      return {
        ...(root.name ? { name: root.name } : {}),
        ...(root.deck?.skip ? { hidden: true } : {}),
        ...(root.deck?.notes ? { notes: root.deck.notes } : {}),
        background: this.exportArtboardBg(root, bw, bh),
        elements,
      };
    }
    const world = worldTransform(this.c.store, root.id);
    const bounds = transformRect(world, this.c.geometry.drawnBounds(root));
    const bw = Math.max(1, bounds.w);
    const bh = Math.max(1, bounds.h);
    const fit = multiply(fitTransform(bw, bh, slideW, slideH), translation(-bounds.x, -bounds.y));
    const parentWorld = root.parent ? worldTransform(this.c.store, root.parent) : IDENTITY;
    const el = this.exportNode(root, multiply(fit, parentWorld), 1);
    return {
      ...(root.name ? { name: root.name } : {}),
      elements: el ? [el] : [],
    };
  }

  private exportArtboardBg(board: ArtboardNode, w: number, h: number): PptxFill | null {
    if (!board.fill) return null;
    if (board.fill.type === 'solid') return { kind: 'solid', color: board.fill.color };
    const g = this.exportGradient(board.fill, w, h, 1);
    if (g) return g;
    const png = this.c.rasterize?.(board)?.png;
    return png ? { kind: 'image', image: { bytes: png, ext: 'png' } } : null;
  }

  private exportNode(node: SceneNode, parentToSlide: Matrix, inheritedOpacity: number): PptxElement | null {
    if (!node.visible) return null;
    const def = this.c.registry.get(node.type);
    if (!def) return null;

    const toSlide = multiply(parentToSlide, node.transform);
    const opacity = inheritedOpacity * node.opacity;
    const effects = activeEffects(node);

    // 不支持的视觉特性回退为 2x PNG 图片保真
    if (isExtraBlendMode(node.blendMode) || effects.some((e) => e.type === 'backgroundBlur')) {
      const patch = this.c.rasterizeComposite?.(node);
      if (patch) {
        const inv = invert(worldTransform(this.c.store, node.id));
        if (inv) {
          const boxToSlide = multiply(toSlide, inv);
          const xfrm = decomposeBoxTransform(boxToSlide, patch.box);
          if (xfrm) {
            return {
              kind: 'picture',
              ...(node.name ? { name: node.name } : {}),
              xfrm,
              image: { bytes: patch.png, ext: 'png' },
            };
          }
        }
      }
    }
    if (node.blendMode !== 'normal' || effects.some((e) => e.type === 'layerBlur' || e.type === 'backgroundBlur')) {
      return this.rasterFallback(node, toSlide, opacity);
    }

    if (node.type === 'group') {
      return this.exportGroup(node, def, toSlide, opacity, effects);
    }
    if (node.type === 'frame') {
      return this.exportFrame(node, def, toSlide, opacity, effects);
    }
    if (node.type === 'text') {
      return this.exportText(node, toSlide, opacity, effects);
    }
    if (hasShapeStyle(node)) {
      return this.exportShape(node, toSlide, opacity, effects);
    }
    return this.rasterFallback(node, toSlide, opacity);
  }

  private exportGroup(
    node: SceneNode,
    _def: NodeTypeDef,
    toSlide: Matrix,
    opacity: number,
    effects: readonly ReturnType<typeof activeEffects>[number][],
  ): PptxElement | null {
    const { mask } = maskParts(this.c.store, node);
    if (mask?.visible || effects.length > 0) {
      return this.rasterFallback(node, toSlide, opacity);
    }
    const children = this.c.store.children(node.id).filter((c) => c.visible);
    if (children.length === 0) return null;
    if (opacity < 0.9999 && children.length > 1) {
      return this.rasterFallback(node, toSlide, opacity);
    }
    const local = this.c.geometry.localBounds(node);
    const xfrm = decomposeBoxTransform(toSlide, local);
    if (!xfrm) return this.rasterFallback(node, toSlide, opacity);

    // 编组子节点的坐标直接相对于编组的本地坐标（chOff / chExt 对齐 local）
    const out: PptxElement[] = [];
    for (const child of children) {
      const el = this.exportNode(child, IDENTITY, opacity);
      if (el) out.push(el);
    }
    if (out.length === 0) return null;
    return {
      kind: 'group',
      ...(node.name ? { name: node.name } : {}),
      xfrm,
      childOff: { x: local.x, y: local.y },
      childExt: { w: Math.max(1, local.w), h: Math.max(1, local.h) },
      children: out,
    };
  }

  private exportFrame(
    node: SceneNode,
    def: NodeTypeDef,
    toSlide: Matrix,
    opacity: number,
    effects: readonly ReturnType<typeof activeEffects>[number][],
  ): PptxElement | null {
    if (node.type !== 'frame') return null;
    const [w, h] = node.size;
    const children = this.c.store.children(node.id).filter((c) => c.visible);
    const clips = clipsChildren(def, node);
    // 带裁剪的画框若内容超出范围，或容器整体有半透明/圆角裁剪溢出，退回图片保真
    if (clips && this.childrenOverflow(node, children)) {
      return this.rasterFallback(node, toSlide, opacity);
    }
    if (opacity < 0.9999 && (children.length > 0 || (node.fill && node.stroke))) {
      return this.rasterFallback(node, toSlide, opacity);
    }
    const xfrm = decomposeBoxTransform(toSlide, { x: 0, y: 0, w, h });
    if (!xfrm) return this.rasterFallback(node, toSlide, opacity);

    const groupChildren: PptxElement[] = [];
    if (node.fill) {
      const bg = this.exportShapeFillOnly(node, w, h, opacity, effects);
      if (bg) groupChildren.push(...bg);
    }
    for (const child of children) {
      const el = this.exportNode(child, IDENTITY, opacity);
      if (el) groupChildren.push(el);
    }
    if (node.stroke) {
      const border = this.exportShapeStrokeOnly(node, w, h, opacity);
      if (border) groupChildren.push(border);
    }
    if (groupChildren.length === 0) return null;
    return {
      kind: 'group',
      ...(node.name ? { name: node.name } : {}),
      xfrm,
      childOff: { x: 0, y: 0 },
      childExt: { w: Math.max(1, w), h: Math.max(1, h) },
      children: groupChildren,
    };
  }

  private childrenOverflow(frame: SceneNode, children: readonly SceneNode[]): boolean {
    const [fw, fh] = frame.size;
    for (const child of children) {
      const b = transformRect(child.transform, this.c.geometry.drawnBounds(child));
      if (b.x < -0.5 || b.y < -0.5 || b.x + b.w > fw + 0.5 || b.y + b.h > fh + 0.5) return true;
    }
    return false;
  }

  private exportShape(
    node: SceneNode & { fill: Fill | null; stroke: Stroke | null },
    toSlide: Matrix,
    opacity: number,
    effects: readonly ReturnType<typeof activeEffects>[number][],
  ): PptxElement | null {
    const local = this.c.geometry.localBounds(node);
    const hasSkew = !isOrthogonal(toSlide);
    if (hasSkew && node.fill?.type === 'image') {
      return this.rasterFallback(node, toSlide, opacity);
    }

    if (node.fill?.type === 'image') {
      return this.exportImageShape(node, node.fill, local, toSlide, opacity, effects);
    }

    const [w, h] = node.size;
    const geom = this.shapeGeometry(node, local);
    const ptEffects = exportEffects(effects, opacity);
    const fill = this.exportFill(node.fill, Math.max(1, local.w), Math.max(1, local.h), opacity);
    if (node.fill && !fill) {
      // 锥形渐变、椭圆径向渐变等退回成图片
      return this.rasterFallback(node, toSlide, opacity);
    }

    // 检查是否需要把描边拆成轮廓（内侧/外侧描边，或 PowerPoint 不支持的 bar/square 端点）
    const align = node.stroke ? strokeAlignOf(node) : 'center';
    const specialArrow =
      node.stroke &&
      ((node.stroke.arrowStart && (node.stroke.arrowStart === 'bar' || node.stroke.arrowStart === 'square')) ||
        (node.stroke.arrowEnd && (node.stroke.arrowEnd === 'bar' || node.stroke.arrowEnd === 'square')));
    const splitStroke = Boolean(node.stroke && (align !== 'center' || specialArrow || node.stroke.gradient));

    const box = geom.kind === 'custom' ? local : { x: 0, y: 0, w, h };
    const xfrm = hasSkew
      ? decomposeBoxTransform(IDENTITY, transformRect(toSlide, box))
      : decomposeBoxTransform(toSlide, box);
    if (!xfrm) return this.rasterFallback(node, toSlide, opacity);

    const resolvedGeom = hasSkew ? this.customPathGeometry(node, toSlide, transformRect(toSlide, box)) : geom;

    if (!splitStroke) {
      return {
        kind: 'shape',
        ...(node.name ? { name: node.name } : {}),
        xfrm,
        geometry: resolvedGeom,
        fill: fill ?? { kind: 'none' },
        ...(node.stroke ? { stroke: this.exportStroke(node.stroke, opacity) } : {}),
        ...(ptEffects.length > 0 ? { effects: ptEffects } : {}),
      };
    }

    // 渐变描边 / 内外侧描边 / bar 或 square 箭头：把描边转成轮廓路径，和填充一起放进编组
    const strokeEl = this.strokeOutlineElement(node, hasSkew ? toSlide : IDENTITY, opacity);
    if (!node.fill) {
      return strokeEl ?? this.rasterFallback(node, toSlide, opacity);
    }
    const fillEl: PptxElement = {
      kind: 'shape',
      ...(node.name ? { name: `${node.name} fill` } : {}),
      xfrm: {
        x: xfrm.x,
        y: xfrm.y,
        w: xfrm.w,
        h: xfrm.h,
        ...(xfrm.rot ? { rot: xfrm.rot } : {}),
        ...(xfrm.flipH ? { flipH: true } : {}),
        ...(xfrm.flipV ? { flipV: true } : {}),
      },
      geometry: resolvedGeom,
      fill: fill ?? { kind: 'none' },
      ...(ptEffects.length > 0 ? { effects: ptEffects } : {}),
    };
    if (!strokeEl) return fillEl;
    const union = unionRects([
      { x: xfrm.x, y: xfrm.y, w: xfrm.w, h: xfrm.h },
      { x: strokeEl.xfrm.x, y: strokeEl.xfrm.y, w: strokeEl.xfrm.w, h: strokeEl.xfrm.h },
    ])!;
    return {
      kind: 'group',
      ...(node.name ? { name: node.name } : {}),
      xfrm: { x: union.x, y: union.y, w: union.w, h: union.h },
      childOff: { x: union.x, y: union.y },
      childExt: { w: Math.max(1, union.w), h: Math.max(1, union.h) },
      children: [fillEl, strokeEl],
    };
  }

  private exportShapeFillOnly(
    node: SceneNode & { fill: Fill | null },
    w: number,
    h: number,
    opacity: number,
    effects: readonly ReturnType<typeof activeEffects>[number][],
  ): PptxElement[] | null {
    if (!node.fill) return null;
    if (node.fill.type === 'image') {
      const el = this.exportImageShape(node, node.fill, { x: 0, y: 0, w, h }, IDENTITY, opacity, effects);
      return el ? [el] : null;
    }
    const fill = this.exportFill(node.fill, w, h, opacity);
    if (!fill) {
      const fallback = this.rasterFallback(node, IDENTITY, opacity);
      return fallback ? [fallback] : null;
    }
    const ptEffects = exportEffects(effects, opacity);
    return [
      {
        kind: 'shape',
        ...(node.name ? { name: node.name } : {}),
        xfrm: { x: 0, y: 0, w: Math.max(1, w), h: Math.max(1, h) },
        geometry: this.shapeGeometry(node, { x: 0, y: 0, w, h }),
        fill,
        ...(ptEffects.length > 0 ? { effects: ptEffects } : {}),
      },
    ];
  }

  private exportShapeStrokeOnly(
    node: SceneNode & { stroke: Stroke | null },
    w: number,
    h: number,
    opacity: number,
  ): PptxElement | null {
    if (!node.stroke) return null;
    const align = strokeAlignOf(node);
    if (align !== 'center' || node.stroke.gradient) {
      return this.strokeOutlineElement(node, IDENTITY, opacity);
    }
    return {
      kind: 'shape',
      xfrm: { x: 0, y: 0, w: Math.max(1, w), h: Math.max(1, h) },
      geometry: this.shapeGeometry(node, { x: 0, y: 0, w, h }),
      fill: { kind: 'none' },
      stroke: this.exportStroke(node.stroke, opacity),
    };
  }

  private strokeOutlineElement(
    node: SceneNode & { stroke: Stroke | null },
    toSlide: Matrix,
    opacity: number,
  ): PptxElement | null {
    if (!node.stroke) return null;
    const outline = this.c.geometry.outlineOf(node);
    const outlined = strokeOutline(this.c.ck, outline, node.stroke, strokeAlignOf(node));
    if (!outlined) return null;
    const copy = toSlide === IDENTITY ? outlined : transformed(this.c.ck, outlined, toSkMatrix(toSlide));
    if (copy !== outlined) outlined.delete();
    try {
      const b = copy.computeTightBounds();
      const box: Rect = { x: b[0]!, y: b[1]!, w: Math.max(1, b[2]! - b[0]!), h: Math.max(1, b[3]! - b[1]!) };
      const cmds = pathToPptxCmds(toPathData(this.c.ck, copy), box.x, box.y);
      const fill: PptxFill = node.stroke.gradient
        ? (this.exportGradient(node.stroke.gradient, box.w, box.h, opacity) ?? {
            kind: 'solid',
            color: withAlpha(node.stroke.color, opacity),
          })
        : { kind: 'solid', color: withAlpha(node.stroke.color, opacity) };
      return {
        kind: 'shape',
        ...(node.name ? { name: `${node.name} stroke` } : {}),
        xfrm: { x: box.x, y: box.y, w: box.w, h: box.h },
        geometry: { kind: 'custom', paths: [{ w: box.w, h: box.h, fill: true, cmds }] },
        fill,
      };
    } finally {
      copy.delete();
    }
  }

  private exportImageShape(
    node: SceneNode,
    fill: ImageFill,
    local: Rect,
    toSlide: Matrix,
    opacity: number,
    effects: readonly ReturnType<typeof activeEffects>[number][],
  ): PptxElement | null {
    const [w, h] = node.size;
    // 有复杂裁剪（pan/zoom/contain）或内/外侧描边时直接走 2x PNG，保证视觉一致
    const hasCropAdjust =
      fill.fit === 'contain' ||
      (fill.zoom !== undefined && fill.zoom > 1.001) ||
      Boolean(fill.panX) ||
      Boolean(fill.panY);
    const stroke = hasShapeStyle(node) ? node.stroke : null;
    if (hasCropAdjust || (stroke && strokeAlignOf(node) !== 'center')) {
      return this.rasterFallback(node, toSlide, opacity);
    }
    const decoded = this.c.images.get(fill.assetId);
    const rawBytes = this.c.assets.get(fill.assetId);
    const meta = this.c.assets.meta(fill.assetId);
    if (!decoded || !rawBytes || !meta) return this.rasterFallback(node, toSlide, opacity);

    const placed = placeImage(decoded.width(), decoded.height(), { x: 0, y: 0, w, h }, fill);
    const cube = fill.lut ? this.c.images.lut(fill.lut.assetId) : null;
    const matte = fill.matte && !fill.matte.hidden ? this.c.images.get(fill.matte.assetId) : null;
    const retouch = fill.retouch && !fill.retouch.hidden ? this.c.images.get(fill.retouch.assetId) : null;
    const baked = bakeImage(
      this.c.ck,
      fill,
      decoded,
      Math.max(placed.sx, placed.sy),
      cube,
      matte,
      retouch,
      this.c.images,
    );
    if (!baked) return this.rasterFallback(node, toSlide, opacity);

    let media: PptxMedia;
    try {
      if (baked.image === decoded && (meta.mime === 'image/png' || meta.mime === 'image/jpeg')) {
        media = { bytes: rawBytes, ext: meta.mime === 'image/jpeg' ? 'jpg' : 'png' };
      } else {
        const snap = baked.image.encodeToBytes();
        if (!snap) return this.rasterFallback(node, toSlide, opacity);
        media = { bytes: snap.slice(), ext: 'png' };
      }
    } finally {
      baked.dispose();
    }

    const xfrm = decomposeBoxTransform(toSlide, { x: 0, y: 0, w, h });
    if (!xfrm) return this.rasterFallback(node, toSlide, opacity);

    const pw = decoded.width() * placed.sx;
    const ph = decoded.height() * placed.sy;
    let crop: { l: number; t: number; r: number; b: number } | undefined;
    if (fill.fit === 'cover' && pw > 0 && ph > 0) {
      const l = Math.max(0, -placed.tx / pw);
      const t = Math.max(0, -placed.ty / ph);
      const r = Math.max(0, (placed.tx + pw - w) / pw);
      const b = Math.max(0, (placed.ty + ph - h) / ph);
      if (l > 1e-4 || t > 1e-4 || r > 1e-4 || b > 1e-4) crop = { l, t, r, b };
    }
    const geom = this.shapeGeometry(node, local);
    const ptEffects = exportEffects(effects, opacity);
    return {
      kind: 'picture',
      ...(node.name ? { name: node.name } : {}),
      xfrm,
      image: media,
      ...(opacity < 0.9999 ? { alpha: opacity } : {}),
      ...(crop ? { crop } : {}),
      ...(geom.kind !== 'rect' ? { geometry: geom } : {}),
      ...(stroke ? { stroke: this.exportStroke(stroke, opacity) } : {}),
      ...(ptEffects.length > 0 ? { effects: ptEffects } : {}),
    };
  }

  private exportText(
    node: TextNode,
    toSlide: Matrix,
    opacity: number,
    effects: readonly ReturnType<typeof activeEffects>[number][],
  ): PptxElement | null {
    // 沿路径排列、保真外观字形、纵中横、倾斜变换、渐变或无法用纯文本框精确表达的情况回退为 2x 图片
    if (
      node.onPath ||
      node.appearance ||
      !isOrthogonal(toSlide) ||
      (node.vertical && /\d{2}/.test(node.text)) ||
      node.spans?.some((s) => s.style.tcy)
    ) {
      return this.rasterFallback(node, toSlide, opacity);
    }

    const bounds = this.c.geometry.localBounds(node);
    const w = node.sizing === 'fixed' ? node.size[0] : Math.max(1, bounds.w + 4);
    const h = Math.max(1, bounds.h + 2);
    const box: Rect = node.vertical ? { x: bounds.x, y: bounds.y, w: Math.max(1, bounds.w), h } : { x: 0, y: 0, w, h };
    const xfrm = decomposeBoxTransform(toSlide, box);
    if (!xfrm) return this.rasterFallback(node, toSlide, opacity);

    const fillGrad = node.fillGradient ? this.exportGradient(node.fillGradient, box.w, box.h, opacity) : undefined;
    if (node.fillGradient && !fillGrad) return this.rasterFallback(node, toSlide, opacity);

    const paras = paragraphStyles(node);
    const lines = node.text.split('\n');
    const runs = styleRuns(node);
    let charAt = 0;
    const pptxParas: PptxParagraph[] = [];

    for (let pi = 0; pi < lines.length; pi++) {
      const lineText = lines[pi]!;
      const lineStart = charAt;
      const lineEnd = lineStart + lineText.length;
      charAt = lineEnd + 1;
      const pStyle = paras[pi]!;

      const pRuns: PptxTextRun[] = [];
      for (const run of runs) {
        const s = Math.max(run.start, lineStart);
        const e = Math.min(run.end, lineEnd);
        if (s >= e) continue;
        const segment = node.text.slice(s, e);
        const st = run.style;
        pRuns.push({
          text: segment,
          latinFont: this.resolveFontName(st.fontFamily.latin, 'Inter'),
          cjkFont: this.resolveFontName(st.fontFamily.cjk, 'Noto Sans SC'),
          fontSize: st.fontSize,
          bold: st.fontWeight >= 600,
          italic: Boolean(st.italic),
          underline: Boolean(st.underline),
          strikethrough: Boolean(st.strikethrough),
          letterSpacing: st.letterSpacing,
          ...(st.script !== 'normal' ? { script: st.script } : {}),
          ...(fillGrad ? { gradient: fillGrad } : { color: st.color ? withAlpha(st.color, opacity) : null }),
          ...(st.link ? { link: st.link } : {}),
        });
      }
      if (pRuns.length === 0) {
        pRuns.push({
          text: '',
          latinFont: this.resolveFontName(node.style.fontFamily.latin, 'Inter'),
          cjkFont: this.resolveFontName(node.style.fontFamily.cjk, 'Noto Sans SC'),
          fontSize: node.style.fontSize,
          bold: node.style.fontWeight >= 600,
          italic: Boolean(node.style.italic),
          color: node.fill ? withAlpha(node.fill.color, opacity) : null,
        });
      }
      pptxParas.push({
        align: pStyle.align,
        lineHeight: pStyle.lineHeight,
        ...(pStyle.spaceBefore > 0 ? { spaceBefore: pStyle.spaceBefore } : {}),
        ...(pStyle.spaceAfter > 0 ? { spaceAfter: pStyle.spaceAfter } : {}),
        ...(pStyle.indent > 0 ? { indent: pStyle.indent } : {}),
        ...(pStyle.firstLine !== 0 ? { firstLine: pStyle.firstLine } : {}),
        ...(pStyle.list !== null ? { list: pStyle.list } : {}),
        ...(pStyle.bullet !== null && pStyle.bullet !== '•' ? { bullet: pStyle.bullet } : {}),
        ...(pStyle.listStart !== null ? { listStart: pStyle.listStart } : {}),
        ...(pStyle.level > 0 ? { level: pStyle.level } : {}),
        runs: pRuns,
      });
    }

    const ptEffects = exportEffects(effects, opacity);
    return {
      kind: 'text',
      ...(node.name ? { name: node.name } : {}),
      xfrm,
      ...(node.vertical ? { vertical: true } : {}),
      wrap: node.sizing === 'fixed',
      autoFit: node.sizing === 'auto',
      paragraphs: pptxParas,
      ...(ptEffects.length > 0 ? { effects: ptEffects } : {}),
    };
  }

  /** 把内部内嵌字体标识（"asset:..."）解析成真正可读的字体名字，避免写进 OOXML typeface */
  private resolveFontName(raw: string, fallback: string): string {
    const label = this.c.fonts.label(raw).trim();
    if (!label || label.startsWith('asset:')) return fallback;
    return label;
  }

  private shapeGeometry(node: SceneNode, local: Rect): PptxGeometry {
    if (hasBoxCorners(node) && !rectNeedsCorners(node)) {
      const radius = rectCornerRadii(node)[0];
      return radius > 0 ? { kind: 'roundRect', radius } : { kind: 'rect' };
    }
    if (node.type === 'ellipse') return { kind: 'ellipse' };
    return this.customPathGeometry(node, IDENTITY, local);
  }

  private customPathGeometry(node: SceneNode, matrix: Matrix, box: Rect): PptxGeometry {
    const base = this.c.geometry.outlineOf(node);
    const copy = matrix === IDENTITY ? base : transformed(this.c.ck, base, toSkMatrix(matrix));
    try {
      const cmds = pathToPptxCmds(toPathData(this.c.ck, copy), box.x, box.y);
      const isFilled = hasShapeStyle(node) && node.fill !== null;
      return {
        kind: 'custom',
        paths: [{ w: Math.max(1, box.w), h: Math.max(1, box.h), fill: isFilled, cmds }],
      };
    } finally {
      if (copy !== base) copy.delete();
    }
  }

  private exportFill(fill: Fill | null, w: number, h: number, opacity: number): PptxFill | null {
    if (!fill) return { kind: 'none' };
    if (fill.type === 'solid') return { kind: 'solid', color: withAlpha(fill.color, opacity) };
    if (fill.type === 'gradient') return this.exportGradient(fill, w, h, opacity);
    return null;
  }

  private exportGradient(fill: GradientFill, w: number, h: number, opacity: number): PptxFill | null {
    const stops = normalizeStops(fill.stops).map((s) => ({
      offset: s.offset,
      color: withAlpha(s.color, opacity),
    }));
    if (fill.kind === 'linear') {
      const g = gradientGeometry(fill, { x: 0, y: 0, w, h });
      const deg = (Math.atan2(g.y1 - g.y0, g.x1 - g.x0) * 180) / Math.PI;
      return { kind: 'linear', angle: deg, stops };
    }
    if (fill.kind === 'radial' && (fill.aspect === undefined || Math.abs(fill.aspect - 1) <= 0.02)) {
      return { kind: 'radial', cx: fill.start.x, cy: fill.start.y, stops };
    }
    return null;
  }

  private exportStroke(stroke: Stroke, opacity: number): PptxStroke {
    const dash = dashPattern(stroke);
    return {
      fill: { kind: 'solid', color: withAlpha(stroke.color, opacity) },
      width: stroke.width,
      ...(stroke.cap ? { cap: stroke.cap } : {}),
      ...(stroke.join ? { join: stroke.join } : {}),
      miterLimit: miterLimitOf(stroke),
      ...(dash ? { dash } : {}),
      ...(stroke.arrowStart ? { head: stroke.arrowStart } : {}),
      ...(stroke.arrowEnd ? { tail: stroke.arrowEnd } : {}),
    };
  }

  private rasterFallback(node: SceneNode, toSlide: Matrix, opacity: number): PptxElement | null {
    const raster = this.c.rasterize?.(node);
    if (!raster) return null;
    const xfrm = decomposeBoxTransform(toSlide, raster.box);
    if (!xfrm) {
      // 存在倾斜矩阵时直接取中心平移包络框
      const rect = transformRect(toSlide, raster.box);
      return {
        kind: 'picture',
        ...(node.name ? { name: node.name } : {}),
        xfrm: { x: rect.x, y: rect.y, w: Math.max(1, rect.w), h: Math.max(1, rect.h) },
        image: { bytes: raster.png, ext: 'png' },
        ...(opacity < 0.9999 ? { alpha: opacity } : {}),
      };
    }
    return {
      kind: 'picture',
      ...(node.name ? { name: node.name } : {}),
      xfrm,
      image: { bytes: raster.png, ext: 'png' },
      ...(opacity < 0.9999 ? { alpha: opacity } : {}),
    };
  }
}

function fitTransform(srcW: number, srcH: number, dstW: number, dstH: number): Matrix {
  if (Math.abs(srcW - dstW) < 0.5 && Math.abs(srcH - dstH) < 0.5) return IDENTITY;
  const s = Math.min(dstW / Math.max(1, srcW), dstH / Math.max(1, srcH));
  const dx = (dstW - srcW * s) / 2;
  const dy = (dstH - srcH * s) / 2;
  return [s, 0, 0, s, dx, dy];
}

function isOrthogonal(m: Matrix): boolean {
  const sx = Math.hypot(m[0], m[1]);
  const sy = Math.hypot(m[2], m[3]);
  if (sx < 1e-6 || sy < 1e-6) return false;
  return Math.abs(m[0] * m[2] + m[1] * m[3]) <= 1e-3 * sx * sy;
}

function decomposeBoxTransform(m: Matrix, box: Rect): PptxTransform | null {
  if (!isOrthogonal(m)) return null;
  const sx = Math.hypot(m[0], m[1]);
  const sy = Math.hypot(m[2], m[3]);
  const det = m[0] * m[3] - m[1] * m[2];
  const flipH = det < 0;
  const fx = flipH ? -1 : 1;
  const rot = (Math.atan2((m[1] / sx) * fx, (m[0] / sx) * fx) * 180) / Math.PI;
  const extW = Math.max(1, box.w * sx);
  const extH = Math.max(1, box.h * sy);
  const [cx, cy] = applyToPoint(m, box.x + box.w / 2, box.y + box.h / 2);
  return {
    x: cx - extW / 2,
    y: cy - extH / 2,
    w: extW,
    h: extH,
    ...(Math.abs(rot) > 1e-4 ? { rot } : {}),
    ...(flipH ? { flipH: true } : {}),
  };
}

function withAlpha(color: Color, opacity: number): Color {
  if (opacity >= 0.9999) return color;
  return { ...color, a: Math.max(0, Math.min(1, color.a * opacity)) };
}

function exportEffects(effects: readonly ReturnType<typeof activeEffects>[number][], opacity: number): PptxEffect[] {
  const out: PptxEffect[] = [];
  for (const e of effects) {
    if (e.type === 'dropShadow' || e.type === 'innerShadow') {
      out.push({
        type: e.type,
        color: withAlpha(e.color, opacity),
        x: e.x,
        y: e.y,
        blur: e.blur,
        ...(e.spread !== 0 ? { spread: e.spread } : {}),
      });
    }
  }
  return out;
}

function pathToPptxCmds(data: readonly number[], ox: number, oy: number): PptxPathCmd[] {
  const cmds: PptxPathCmd[] = [];
  for (let i = 0; i < data.length;) {
    const op = data[i++]!;
    if (op === PATH_MOVE) {
      cmds.push({ op: 'move', x: data[i++]! - ox, y: data[i++]! - oy });
    } else if (op === PATH_LINE) {
      cmds.push({ op: 'line', x: data[i++]! - ox, y: data[i++]! - oy });
    } else if (op === PATH_CUBIC) {
      cmds.push({
        op: 'cubic',
        x1: data[i++]! - ox,
        y1: data[i++]! - oy,
        x2: data[i++]! - ox,
        y2: data[i++]! - oy,
        x: data[i++]! - ox,
        y: data[i++]! - oy,
      });
    } else if (op === PATH_QUAD) {
      cmds.push({
        op: 'quad',
        x1: data[i++]! - ox,
        y1: data[i++]! - oy,
        x: data[i++]! - ox,
        y: data[i++]! - oy,
      });
    } else if (op === PATH_CLOSE) {
      cmds.push({ op: 'close' });
    }
  }
  return cmds;
}
