import type { Image, Surface } from 'canvaskit-wasm';
import {
  applyToPoint,
  assetIdsOf,
  invert,
  rectContainsPoint,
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
 * 一笔先画在一层单独的"笔迹"上（每个像素记这一笔盖了它多少，重叠的地方取大的，不越叠越多），
 * 再按不透明度合到这一笔之前的蒙版上：不透明度 50% 的一笔最多擦掉一半，来回涂也一样。
 * 笔刷的硬度决定边缘多软；智能画笔只擦（补）和下笔处颜色相近的像素，贴着主体的边擦背景时不会擦进主体。
 *
 * 画的对象是选中的、有蒙版（而且没隐藏）的图片；选了几张时画在下笔处的那一张上。笔刷直径是屏幕像素
 * （放大以后笔刷在图片上变小，和 Photoshop 一样方便修细节）。按住 Alt 临时换成另一种模式，X 切换模式，[ ] 改大小，Esc 退出。
 *
 * 内存：每一笔的结果是一张新的 PNG（2048 见方的蒙版一张几百 KB），换下来的那张蒙版的解码结果（16 MB）马上放掉；
 * 这个画笔存的中间结果，文档和撤销历史里都不再引用时从资源库里去掉（撤销历史最多 200 步，所以画多少笔都有上限）
 */

/** 智能画笔认"颜色相近"的范围：RGB 各 0 到 1 时的距离，这么近的全算，到两倍远逐渐不算 */
const SMART_TOLERANCE = 0.12;

interface Target {
  node: SceneNode;
  fill: ImageFill & { matte: NonNullable<ImageFill['matte']> };
  image: Image;
  matte: Image;
}

/** 一个对象能不能修蒙版：图片填充、有蒙版而且没隐藏、图片和蒙版都解码好了 */
function targetOf(editor: Editor, node: SceneNode): Target | null {
  const fill = 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
  if (!fill?.matte || fill.matte.hidden || node.locked) return null;
  const image = editor.images.get(fill.assetId);
  const matte = editor.images.get(fill.matte.assetId);
  if (!image || !matte) return null;
  return { node, fill: fill as Target['fill'], image, matte };
}

/**
 * 现在能修的蒙版：选中的对象里能修的那些。给了位置（世界坐标）时取盖住这个位置的最上面那一个，
 * 只有一个能修时不管位置就是它
 */
export function matteBrushTarget(editor: Editor, at?: Point): Target | null {
  const targets = editor.selectedNodes().flatMap((node) => targetOf(editor, node) ?? []);
  if (targets.length <= 1 || !at) return targets.length === 1 ? targets[0]! : null;
  // 选区是按层序排的，后面的在上面
  for (let i = targets.length - 1; i >= 0; i--) {
    if (rectContainsPoint(editor.geometry.worldBounds(targets[i]!.node), at.x, at.y)) return targets[i]!;
  }
  return null;
}

/** 有没有能修的蒙版（面板上决定显不显示画笔） */
export function hasMatteBrushTarget(editor: Editor): boolean {
  return editor.selectedNodes().some((node) => targetOf(editor, node) !== null);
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
  /** 原图缩放成蒙版大小的颜色（不预乘的 RGBA），智能画笔用，第一次用到时读 */
  colors: Uint8Array | null;
}

/** 正在画的一笔 */
interface Stroke {
  /** 世界坐标 → 蒙版像素 */
  toMatte: (p: Point) => Point;
  /** 笔刷半径，蒙版像素 */
  radius: number;
  /** 边缘软的那一圈占半径的比例（0 是硬边） */
  soft: number;
  erase: boolean;
  opacity: number;
  /** 智能画笔：下笔处的颜色（0 到 1），只改和它相近的像素 */
  sample: [number, number, number] | null;
  /** 这一笔盖了每个像素多少（0 到 255），重叠处取大的 */
  layer: Uint8Array;
  last: Point;
  /** 这一笔之前的蒙版，合成和取消时用 */
  before: Image;
  /** 有没有画到蒙版上（整笔都在图片外面时不存，免得多一步什么都没变的撤销） */
  touched: boolean;
}

/** 蒙版像素里的一个矩形，[x0, y0, x1, y1)，左闭右开 */
type Box = [number, number, number, number];

export function createMatteBrushTool(): Tool {
  let session: Session | null = null;
  let stroke: Stroke | null = null;
  /** 鼠标在画布上的位置（CSS 像素），画笔刷的圆圈 */
  let hover: Point | null = null;
  let active = false;
  /** 这个画笔存进资源库的中间结果：文档和撤销历史都不再用到时去掉 */
  const created = new Set<string>();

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
      colors: null,
    };
    return session;
  };

  /** 原图缩放成蒙版大小，读出颜色（智能画笔用） */
  const colorsOf = (editor: Editor, target: Target, current: Session): Uint8Array | null => {
    if (current.colors) return current.colors;
    const { ck } = editor;
    const surface = ck.MakeSurface(current.width, current.height);
    if (!surface) return null;
    const paint = new ck.Paint();
    const shader = target.image.makeShaderOptions(
      ck.TileMode.Clamp,
      ck.TileMode.Clamp,
      ck.FilterMode.Linear,
      ck.MipmapMode.Linear,
      [current.width / target.image.width(), 0, 0, 0, current.height / target.image.height(), 0, 0, 0, 1],
    );
    paint.setShader(shader);
    surface.getCanvas().drawRect(ck.LTRBRect(0, 0, current.width, current.height), paint);
    paint.delete();
    shader.delete();
    const snapshot = surface.makeImageSnapshot();
    const pixels = snapshot.readPixels(0, 0, {
      width: current.width,
      height: current.height,
      colorType: ck.ColorType.RGBA_8888,
      alphaType: ck.AlphaType.Unpremul,
      colorSpace: ck.ColorSpace.SRGB,
    });
    snapshot.delete();
    surface.delete();
    current.colors = pixels ? new Uint8Array(pixels) : null;
    return current.colors;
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

  /** 把这一笔的笔迹按不透明度合到这一笔之前的蒙版上（只重算 box 这一块） */
  const composite = (editor: Editor, box: Box): void => {
    if (!stroke || !session) return;
    const { ck } = editor;
    const [x0, y0, x1, y1] = box;
    const w = x1 - x0;
    const h = y1 - y0;
    if (w <= 0 || h <= 0) return;
    // 笔迹这一块做成白色、透明度是笔迹的图
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const row = (y0 + y) * session.width + x0;
      for (let x = 0; x < w; x++) {
        const at = (y * w + x) * 4;
        rgba[at] = 255;
        rgba[at + 1] = 255;
        rgba[at + 2] = 255;
        rgba[at + 3] = stroke.layer[row + x]!;
      }
    }
    const patch = ck.MakeImage(
      {
        width: w,
        height: h,
        alphaType: ck.AlphaType.Unpremul,
        colorType: ck.ColorType.RGBA_8888,
        colorSpace: ck.ColorSpace.SRGB,
      },
      rgba,
      w * 4,
    );
    if (!patch) return;
    const canvas = session.surface.getCanvas();
    const rect = ck.LTRBRect(x0, y0, x1, y1);
    canvas.save();
    canvas.clipRect(rect, ck.ClipOp.Intersect, false);
    const copy = new ck.Paint();
    copy.setBlendMode(ck.BlendMode.Src);
    canvas.drawImageRect(stroke.before, rect, rect, copy);
    copy.delete();
    // 擦掉：按笔迹挖掉蒙版；补回：白色盖上去，蒙版变回不透明。不透明度乘在笔迹上
    const paint = new ck.Paint();
    paint.setAlphaf(stroke.opacity);
    paint.setBlendMode(stroke.erase ? ck.BlendMode.DstOut : ck.BlendMode.SrcOver);
    canvas.drawImage(patch, x0, y0, paint);
    paint.delete();
    canvas.restore();
    patch.delete();
  };

  /** 把离屏画布恢复成这一笔之前的样子，结束这一笔 */
  const revertStroke = (editor: Editor): void => {
    if (!stroke || !session) return;
    const canvas = session.surface.getCanvas();
    const paint = new editor.ck.Paint();
    paint.setBlendMode(editor.ck.BlendMode.Src);
    canvas.drawImage(stroke.before, 0, 0, paint);
    paint.delete();
    stroke.before.delete();
    stroke = null;
    refreshPreview(editor);
  };

  /** 这个画笔存的中间结果里，文档和撤销历史都不再用到的，从资源库里去掉 */
  const collect = (editor: Editor): void => {
    if (created.size === 0) return;
    const used = new Set<string>();
    for (const node of editor.store.all()) for (const id of assetIdsOf(node)) used.add(id);
    for (const node of editor.store.historyNodes()) for (const id of assetIdsOf(node)) used.add(id);
    const unused = [...created].filter((id) => !used.has(id) && id !== session?.assetId);
    for (const id of unused) {
      created.delete(id);
      editor.images.release(id);
    }
    editor.assets.remove(unused);
  };

  const finishStroke = (editor: Editor): void => {
    if (!stroke || !session) return;
    if (!stroke.touched) {
      revertStroke(editor);
      return;
    }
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
          const previous = fill.matte.assetId;
          editor.store.transact('matte brush', (tx) =>
            tx.update(nodeId, { fill: { ...fill, matte: { ...fill.matte!, assetId: meta.id } } }),
          );
          editor.store.sealHistory();
          // 换下来的那张蒙版不再显示：放掉它的解码结果（撤销回去时再解码）
          if (previous !== meta.id) editor.images.release(previous);
        }
        created.add(meta.id);
        current.assetId = meta.id;
      })
      .catch((error: unknown) => console.error('[shiba] 蒙版存不进资源库', error))
      .finally(() => {
        current.pending--;
        if (session === current) {
          if (!active && current.pending === 0) disposeSession(editor);
          else syncOverride(editor);
        }
        collect(editor);
      });
  };

  /** 画一段（从 from 到 to 的一条两头圆的粗线）到笔迹上，返回改过的那一块 */
  const dab = (editor: Editor, from: Point, to: Point): Box | null => {
    if (!stroke || !session) return null;
    const { radius: r, soft, layer, sample } = stroke;
    const { width, height } = session;
    const x0 = Math.max(0, Math.floor(Math.min(from.x, to.x) - r - 1));
    const y0 = Math.max(0, Math.floor(Math.min(from.y, to.y) - r - 1));
    const x1 = Math.min(width, Math.ceil(Math.max(from.x, to.x) + r + 1));
    const y1 = Math.min(height, Math.ceil(Math.max(from.y, to.y) + r + 1));
    if (x0 >= x1 || y0 >= y1) return null;
    stroke.touched = true;
    const colors = sample ? session.colors : null;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length2 = dx * dx + dy * dy;
    // 实心的部分到哪：硬边时就是半径（边上一个像素抗锯齿），软边时往里缩
    const inner = r * (1 - soft);
    const band = Math.max(1, r - inner);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        // 像素中心到这一段的距离
        const px = x + 0.5 - from.x;
        const py = y + 0.5 - from.y;
        const t = length2 > 0 ? Math.min(1, Math.max(0, (px * dx + py * dy) / length2)) : 0;
        const d = Math.hypot(px - t * dx, py - t * dy);
        if (d >= r + 0.5) continue;
        let weight: number;
        if (soft <= 0) weight = Math.min(1, Math.max(0, r + 0.5 - d));
        else {
          const k = Math.min(1, Math.max(0, (d - inner) / band));
          weight = 1 - k * k * (3 - 2 * k);
        }
        if (colors && sample) {
          // 智能画笔：和下笔处的颜色差得越多越不改
          const at = (y * width + x) * 4;
          const distance = Math.hypot(
            colors[at]! / 255 - sample[0],
            colors[at + 1]! / 255 - sample[1],
            colors[at + 2]! / 255 - sample[2],
          );
          const k = Math.min(1, Math.max(0, (distance - SMART_TOLERANCE) / SMART_TOLERANCE));
          weight *= 1 - k * k * (3 - 2 * k);
        }
        const value = Math.round(weight * 255);
        const i = y * width + x;
        if (value > layer[i]!) layer[i] = value;
      }
    }
    void editor;
    return [x0, y0, x1, y1];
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
      const target = matteBrushTarget(editor, e.world);
      if (!target) return;
      const current = ensureSession(editor, target);
      if (!current) return;
      const toMatte = matteMapping(editor, target, current);
      if (!toMatte) return;
      // 笔刷半径：屏幕像素 → 世界单位 → 蒙版像素（节点可能缩放过、图片可能不等比，横竖各量一下取平均）
      const settings = editor.getState().matteBrush;
      const r = settings.size / 2 / editor.camera.zoom;
      const o = toMatte(e.world);
      const dx = toMatte({ x: e.world.x + r, y: e.world.y });
      const dy = toMatte({ x: e.world.x, y: e.world.y + r });
      const radius = Math.max(0.5, (Math.hypot(dx.x - o.x, dx.y - o.y) + Math.hypot(dy.x - o.x, dy.y - o.y)) / 2);
      const erase = (settings.mode === 'erase') !== e.alt;
      // 智能画笔：记下笔处的颜色
      let sample: Stroke['sample'] = null;
      if (settings.smart) {
        const colors = colorsOf(editor, target, current);
        const sx = Math.min(current.width - 1, Math.max(0, Math.floor(o.x)));
        const sy = Math.min(current.height - 1, Math.max(0, Math.floor(o.y)));
        const at = (sy * current.width + sx) * 4;
        if (colors) sample = [colors[at]! / 255, colors[at + 1]! / 255, colors[at + 2]! / 255];
      }
      stroke = {
        toMatte,
        radius,
        soft: Math.min(1, Math.max(0, 1 - settings.hardness)),
        erase,
        opacity: Math.min(1, Math.max(0.01, settings.opacity)),
        sample,
        layer: new Uint8Array(current.width * current.height),
        last: o,
        before: current.surface.makeImageSnapshot(),
        touched: false,
      };
      const box = dab(editor, o, o);
      if (box) composite(editor, box);
      refreshPreview(editor);
    },

    onPointerMove(e, editor) {
      hover = { x: e.x, y: e.y };
      if (!stroke || !e.down) {
        editor.requestRender();
        return;
      }
      const p = stroke.toMatte(e.world);
      // 挪得太少不画
      if (Math.hypot(p.x - stroke.last.x, p.y - stroke.last.y) < Math.max(0.5, stroke.radius * 0.1)) return;
      const box = dab(editor, stroke.last, p);
      stroke.last = p;
      if (box) composite(editor, box);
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
      const { size, mode, smart } = editor.getState().matteBrush;
      ctx.save();
      ctx.beginPath();
      ctx.arc(hover.x, hover.y, size / 2, 0, Math.PI * 2);
      // 智能画笔中间画一个十字：取颜色的地方
      if (smart) {
        ctx.moveTo(hover.x - 5, hover.y);
        ctx.lineTo(hover.x + 5, hover.y);
        ctx.moveTo(hover.x, hover.y - 5);
        ctx.lineTo(hover.x, hover.y + 5);
      }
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
