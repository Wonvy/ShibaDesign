import type { Image, Paint, Surface } from 'canvaskit-wasm';
import {
  applyToPoint,
  invert,
  worldTransform,
  type ImageFill,
  type NodeId,
  type Point,
  type SceneNode,
} from '@shiba/core';
import { placeImage } from '@shiba/renderer';
import type { Editor } from '../editor';
import type { Tool } from './tool';

/**
 * 修蒙版的画笔：在去过背景的图片上涂抹，擦掉没去干净的背景，或者把误去掉的部分补回来。
 *
 * 蒙版（ImageFill.matte）是资源库里的一张 PNG，资源只增不改，所以每画一笔：
 * 拖动时在一张和蒙版一样大的离屏画布上画，画布上用 ImageCache.setOverride 临时顶替蒙版，边画边看；
 * 松手后把这张离屏画布编码成新的 PNG 放进资源库，再把节点的蒙版换成它——一笔是一步撤销。
 * 存资源要算哈希（异步），存好之前接着画也行：离屏画布一直留着，存好的结果按顺序换上去。
 *
 * 画的对象是选中的那一个有蒙版（而且没隐藏）的图片。笔刷直径是屏幕像素（放大以后笔刷在图片上变小，
 * 和 Photoshop 一样方便修细节），边缘稍微有点软。按住 Alt 临时换成另一种模式，X 切换模式，[ ] 改大小，Esc 退出。
 */

/** 边缘软的程度：外面这么宽（半径的比例）的一圈是渐变的软边 */
const SOFTNESS = 0.2;

interface Target {
  node: SceneNode;
  fill: ImageFill & { matte: NonNullable<ImageFill['matte']> };
  image: Image;
  matte: Image;
}

/** 现在能修的蒙版：选中了一个图片填充、有蒙版而且没隐藏、图片和蒙版都解码好了 */
export function matteBrushTarget(editor: Editor): Target | null {
  const nodes = editor.selectedNodes();
  if (nodes.length !== 1) return null;
  const node = nodes[0]!;
  const fill = 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
  if (!fill?.matte || fill.matte.hidden) return null;
  const image = editor.images.get(fill.assetId);
  const matte = editor.images.get(fill.matte.assetId);
  if (!image || !matte) return null;
  return { node, fill: fill as Target['fill'], image, matte };
}

/** 一份正在修的蒙版：离屏画布和它对应的节点 */
interface Session {
  nodeId: NodeId;
  surface: Surface;
  width: number;
  height: number;
  /** 这份蒙版最后提交（或者正在提交）的资源 id。节点上的蒙版和它对不上（撤销了、换了）时从节点上的重新开始 */
  assetId: string;
  /** 还没存好的笔数 */
  pending: number;
  /** 顶替蒙版显示的快照，归这里管 */
  preview: Image | null;
  /** 顶替的是哪个资源 id */
  overridden: string | null;
}

/** 正在画的一笔 */
interface Stroke {
  /** 世界坐标 → 蒙版像素 */
  toMatte: (p: Point) => Point;
  /** 笔刷半径，蒙版像素 */
  radius: number;
  paint: Paint;
  last: Point;
  /** 这一笔之前的蒙版，取消时恢复 */
  before: Image;
  /** 有没有画到蒙版上（整笔都在图片外面时不存，免得多一步什么都没变的撤销） */
  touched: boolean;
}

export function createMatteBrushTool(): Tool {
  let session: Session | null = null;
  let stroke: Stroke | null = null;
  /** 鼠标在画布上的位置（CSS 像素），画笔刷的圆圈 */
  let hover: Point | null = null;
  let active = false;

  /** 节点上现在的蒙版 id */
  const currentMatteId = (editor: Editor): string | null => {
    if (!session) return null;
    const node = editor.store.get(session.nodeId);
    const fill = node && 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
    return fill?.matte?.assetId ?? null;
  };

  /** 让画布显示离屏画布上的蒙版（正在画或者还没存好时），否则去掉顶替 */
  const syncOverride = (editor: Editor): void => {
    if (!session) return;
    const want = session.preview && (stroke || session.pending > 0) ? currentMatteId(editor) : null;
    if (session.overridden && session.overridden !== want) editor.images.setOverride(session.overridden, null);
    if (want && session.preview) editor.images.setOverride(want, session.preview);
    session.overridden = want;
    if (!want && session.preview) {
      session.preview.delete();
      session.preview = null;
    }
    editor.requestRender();
  };

  const refreshPreview = (editor: Editor): void => {
    if (!session) return;
    const old = session.preview;
    session.preview = session.surface.makeImageSnapshot();
    syncOverride(editor);
    old?.delete();
  };

  const disposeSession = (editor: Editor): void => {
    if (!session) return;
    if (session.overridden) editor.images.setOverride(session.overridden, null);
    session.preview?.delete();
    session.surface.delete();
    session = null;
    editor.requestRender();
  };

  /** 从节点现在的蒙版开始（或者接着用还没存好的那份） */
  const ensureSession = (editor: Editor, target: Target): Session | null => {
    if (session && session.nodeId === target.node.id) {
      if (session.pending > 0 || session.assetId === target.fill.matte.assetId) return session;
    }
    if (session && session.pending > 0) return null;
    disposeSession(editor);
    const { ck } = editor;
    const width = target.matte.width();
    const height = target.matte.height();
    const surface = ck.MakeSurface(width, height);
    if (!surface) return null;
    const canvas = surface.getCanvas();
    canvas.clear(ck.TRANSPARENT);
    const paint = new ck.Paint();
    paint.setBlendMode(ck.BlendMode.Src);
    canvas.drawImage(target.matte, 0, 0, paint);
    paint.delete();
    session = {
      nodeId: target.node.id,
      surface,
      width,
      height,
      assetId: target.fill.matte.assetId,
      pending: 0,
      preview: null,
      overridden: null,
    };
    return session;
  };

  /** 世界坐标 → 蒙版像素：先到节点本地坐标，再按图片的摆放到图片像素，再按比例到蒙版像素 */
  const matteMapping = (editor: Editor, target: Target, current: Session): ((p: Point) => Point) | null => {
    const inverse = invert(worldTransform(editor.store, target.node.id));
    if (!inverse) return null;
    const bounds = editor.geometry.localBounds(target.node);
    const place = placeImage(target.image.width(), target.image.height(), bounds, target.fill);
    const kx = current.width / target.image.width();
    const ky = current.height / target.image.height();
    return (p) => {
      const [x, y] = applyToPoint(inverse, p.x, p.y);
      return { x: ((x - place.tx) / place.sx) * kx, y: ((y - place.ty) / place.sy) * ky };
    };
  };

  /** 把离屏画布恢复成这一笔之前的样子，结束这一笔 */
  const revertStroke = (editor: Editor): void => {
    if (!stroke || !session) return;
    const canvas = session.surface.getCanvas();
    const paint = new editor.ck.Paint();
    paint.setBlendMode(editor.ck.BlendMode.Src);
    canvas.drawImage(stroke.before, 0, 0, paint);
    paint.delete();
    stroke.paint.delete();
    stroke.before.delete();
    stroke = null;
    refreshPreview(editor);
  };

  const finishStroke = (editor: Editor): void => {
    if (!stroke || !session) return;
    if (!stroke.touched) {
      revertStroke(editor);
      return;
    }
    stroke.paint.delete();
    stroke.before.delete();
    stroke = null;
    const current = session;
    const snapshot = current.surface.makeImageSnapshot();
    const bytes = snapshot.encodeToBytes();
    snapshot.delete();
    if (!bytes) {
      syncOverride(editor);
      return;
    }
    current.pending++;
    const nodeId = current.nodeId;
    editor.assets
      .add(bytes.slice(), { mime: 'image/png', width: current.width, height: current.height })
      .then((meta) => {
        const node = editor.store.get(nodeId);
        const fill = node && 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
        // 存好之前对象被删了、蒙版被去掉了：这一笔不要了
        if (fill?.matte) {
          editor.store.transact('matte brush', (tx) =>
            tx.update(nodeId, { fill: { ...fill, matte: { ...fill.matte!, assetId: meta.id } } }),
          );
          editor.store.sealHistory();
        }
        current.assetId = meta.id;
      })
      .catch((error: unknown) => console.error('[shiba] 蒙版存不进资源库', error))
      .finally(() => {
        current.pending--;
        if (session !== current) return;
        if (!active && current.pending === 0) disposeSession(editor);
        else syncOverride(editor);
      });
  };

  const dab = (from: Point, to: Point): void => {
    if (!stroke || !session) return;
    // 这一段（连同笔刷半径）碰没碰到蒙版
    const r = stroke.radius;
    if (
      Math.max(from.x, to.x) + r > 0 &&
      Math.min(from.x, to.x) - r < session.width &&
      Math.max(from.y, to.y) + r > 0 &&
      Math.min(from.y, to.y) - r < session.height
    ) {
      stroke.touched = true;
    }
    const canvas = session.surface.getCanvas();
    canvas.drawLine(from.x, from.y, to.x, to.y, stroke.paint);
  };

  return {
    id: 'matte-brush',
    cursor: 'crosshair',

    onActivate() {
      active = true;
    },

    onDeactivate(editor) {
      active = false;
      hover = null;
      if (stroke) finishStroke(editor);
      if (session && session.pending === 0) disposeSession(editor);
    },

    onCancel(editor) {
      revertStroke(editor);
    },

    onPointerDown(e, editor) {
      if (e.button !== 0 || stroke) return;
      const target = matteBrushTarget(editor);
      if (!target) return;
      const current = ensureSession(editor, target);
      if (!current) return;
      const toMatte = matteMapping(editor, target, current);
      if (!toMatte) return;
      const { ck } = editor;
      // 笔刷半径：屏幕像素 → 世界单位 → 蒙版像素（节点可能缩放过、图片可能不等比，横竖各量一下取平均）
      const r = editor.getState().matteBrush.size / 2 / editor.camera.zoom;
      const o = toMatte(e.world);
      const dx = toMatte({ x: e.world.x + r, y: e.world.y });
      const dy = toMatte({ x: e.world.x, y: e.world.y + r });
      const radius = Math.max(0.5, (Math.hypot(dx.x - o.x, dx.y - o.y) + Math.hypot(dy.x - o.x, dy.y - o.y)) / 2);
      const settings = editor.getState().matteBrush;
      const erase = (settings.mode === 'erase') !== e.alt;
      const paint = new ck.Paint();
      paint.setAntiAlias(true);
      paint.setStyle(ck.PaintStyle.Stroke);
      paint.setStrokeCap(ck.StrokeCap.Round);
      paint.setStrokeJoin(ck.StrokeJoin.Round);
      paint.setStrokeWidth(radius * 2 * (1 - SOFTNESS));
      paint.setColor(ck.Color4f(1, 1, 1, 1));
      // 擦掉：按笔刷的透明度挖掉蒙版；补回：白色盖上去，蒙版变回不透明
      paint.setBlendMode(erase ? ck.BlendMode.DstOut : ck.BlendMode.SrcOver);
      // 里面实心、只往外糊（Solid）：笔刷中间一定擦干净（补回时一定补满），软边在外面那一圈
      const blur = ck.MaskFilter.MakeBlur(ck.BlurStyle.Solid, Math.max(0.3, radius * SOFTNESS * 0.5), false);
      paint.setMaskFilter(blur);
      blur.delete();
      stroke = { toMatte, radius, paint, last: o, before: current.surface.makeImageSnapshot(), touched: false };
      dab(o, o);
      refreshPreview(editor);
    },

    onPointerMove(e, editor) {
      hover = { x: e.x, y: e.y };
      if (!stroke || !e.down) {
        editor.requestRender();
        return;
      }
      const p = stroke.toMatte(e.world);
      // 挪得太少不画（同一个地方叠很多次，软边会越叠越硬）
      if (Math.hypot(p.x - stroke.last.x, p.y - stroke.last.y) < Math.max(0.5, stroke.radius * 0.1)) return;
      dab(stroke.last, p);
      stroke.last = p;
      refreshPreview(editor);
    },

    onPointerUp(_e, editor) {
      if (stroke) finishStroke(editor);
    },

    onKeyDown(event, editor) {
      if (event.metaKey || event.ctrlKey) return false;
      const { size, mode } = editor.getState().matteBrush;
      if (event.key === '[' || event.key === ']') {
        // 小的时候一次变得少，大的时候一次变得多
        const step = Math.max(1, Math.round(size * 0.15));
        editor.setMatteBrush({ size: size + (event.key === ']' ? step : -step) });
        editor.requestRender();
        return true;
      }
      if (event.key === 'x' || event.key === 'X') {
        editor.setMatteBrush({ mode: mode === 'erase' ? 'restore' : 'erase' });
        return true;
      }
      if (event.key === 'Escape' && !stroke) {
        editor.setTool('select');
        return true;
      }
      return false;
    },

    drawOverlay(ctx, editor) {
      if (!hover) return;
      const { size, mode } = editor.getState().matteBrush;
      ctx.save();
      ctx.beginPath();
      ctx.arc(hover.x, hover.y, size / 2, 0, Math.PI * 2);
      // 两圈（深、浅）在什么底色上都看得见；补回模式用虚线区分
      ctx.setLineDash(mode === 'erase' ? [] : [4, 3]);
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0, 0, 0, 0.45)';
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
      ctx.stroke();
      ctx.restore();
    },
  };
}
