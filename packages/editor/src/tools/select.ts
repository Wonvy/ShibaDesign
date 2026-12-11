import {
  hasBoxCorners,
  maxRectRadius,
  isEnterable,
  applyToPoint,
  isInstanceCopy,
  rotationOf,
  invert,
  isDescendantOf,
  rectContainsPoint,
  rectFromPoints,
  rectsIntersect,
  topLevelOnly,
  transformRect,
  worldTransform,
  type GradientFill,
  type ImageFill,
  type Matrix,
  type Subpath,
  type TextPath,
  type NodeId,
  type Point,
  type Rect,
  type SceneNode,
  withClickNavigate,
  type ArtboardNode,
  type AutoLayout,
} from '@shiba/core';
import { flowSequence, hasAutoLayout, layoutFrames, layoutInsertion } from '../auto-layout';
import { pruneAnimations, setAnimationPath } from '../commands/animation';
import {
  beginPoseDrag,
  keyframeTarget,
  keyframeTargets,
  posedAncestor,
  updatePoseDrag,
  type PoseDrag,
} from '../keyframe-time';
import { cloneNodes } from '../commands/edit';
import {
  cornerPatch,
  cornerTargets,
  hitCornerWidget,
  nextCornerStyle,
  radiusFromDrag,
  toNodeLocal,
  type CornerTarget,
  type CornerWidget,
} from '../corner-handles';
import { drawLinkDrag, hitLinkHandle, linkHandle, linkTargetAt } from '../prototype-handles';
import {
  frameLocal,
  hitLayoutHandle,
  layoutAfterDrag,
  setHoveredLayoutHandle,
  type LayoutHandle,
} from '../layout-handles';
import { hitSpacingHandle, setHoveredSpacingHandle, spacingDeltas, type SelectionSpacing } from '../spacing-handles';
import { drawPill, formatNumber } from '../overlay-guides';
import { hitPolygonHandle, innerRatioAt, sidesFromDrag, type PolygonHandle } from '../polygon-handles';
import { hitTextPathHandle, textPathFromDrag, type TextPathHandle } from '../text-path-handles';
import { snapMove, snapPoint, snapSize, snapValue, type GuideLine, type SnapTargets, type SpacingMark } from '../snap';
import type { PointerInfo } from '../types';
import type { Editor, LayoutDragPreview } from '../editor';
import {
  addGradientStop,
  dragGradientPoint,
  dragGradientStop,
  gradientSnapPoints,
  imageRect,
  panImage,
  projectOnGradient,
  zoomImage,
  type GradientPoint,
} from '../fill-handles';
import {
  addMotionAnchor,
  constrainMotionPoint,
  deleteMotionAnchor,
  dragMotionPoint,
  hitMotionHandle,
  hitMotionSegment,
  moveMotionPath,
  toPathPoint,
  toggleMotionAnchor,
  type MotionPart,
  type MotionPathView,
} from '../motion-handles';
import { isImagePlaceholder } from '../placeholders';
import { reparentByPosition, translateFromOriginals, translateNode } from '../ops';
import {
  captureOriginals,
  textBoxOf,
  handleCursor,
  resizeBounds,
  resizeInWorld,
  resizeLocal,
  rotateNodes,
  type Handle,
} from '../resize';
import { rotateCursor } from './cursors';
import type { Tool } from './tool';

const DRAG_THRESHOLD = 3;

/** 从连线的圆点拖出去多远才算拖了（没拖开就松手，不改连线），屏幕像素 */
const LINK_DRAG_MIN = 8;
/** 按住 Shift 旋转时吸附的步长：15° */
const ROTATE_SNAP = Math.PI / 12;
/** 空着的文字占位框：单击就开始打字（PPT 的"单击此处添加标题"） */
function isEmptyPlaceholder(node: SceneNode | undefined): boolean {
  return node?.type === 'text' && node.text === '' && !!node.placeholder && !node.locked;
}

/** 未锁定的文本节点：选中后再单击文字区域可以直接进入编辑并把光标放到点击处 */
function isEditableText(node: SceneNode | undefined): boolean {
  return node?.type === 'text' && !node.locked;
}

/** 按住 Shift 移动时方向吸附的步长：45° */
const MOVE_SNAP = Math.PI / 4;

type Drag =
  | {
      kind: 'pending';
      x: number;
      y: number;
      world: Point;
      collapseTo: NodeId | null;
      /** ⌥ 单击多选中的某一个、没有拖动：松开时把它设为对齐基准（已经是就取消） */
      keyToggle: NodeId | null;
      /**
       * 点在空占位框上，或者点在已经单独选中的文本框上、且没有拖动：
       * 松开时直接进入文本编辑并把光标定位到点击处（拖动仍移动文本框）
       */
      editText: NodeId | null;
    }
  // copies：按着 Alt 拖动时复制出来的副本（原件 id → 副本 id），拖动的是副本，原件留在原处
  | {
      kind: 'move';
      world: Point;
      originals: Map<NodeId, SceneNode>;
      key: string;
      canCopy: boolean;
      copies: Map<NodeId, NodeId> | null;
      /** 吸附用：开始时选区的外框和候选 */
      bounds: Rect | null;
      targets: SnapTargets | null;
      /**
       * 拖动中碰过的自动布局画框（拖的东西原来所在的、鼠标经过的）：拖动中它们按预览排（见 Editor.layoutDrag），
       * 松手后按位置调整顺序再排一遍。拖的东西都不参与自动布局时是 null，不做预览
       */
      touched: Set<NodeId> | null;
    }
  // base 是框选开始时保留的选区（按着 Shift 时），before 是按下鼠标之前的选区，取消时换回去；
  // deep：按着 ⌘ 框选，选的是编组里面的成员
  | {
      kind: 'marquee';
      start: Point;
      current: Point;
      base: readonly NodeId[];
      before: readonly NodeId[];
      deep: boolean;
      remove: boolean;
    }
  // 只选一个对象：沿对象自己的方向缩放
  | {
      kind: 'resize-local';
      handle: Handle;
      id: NodeId;
      box: Rect;
      toLocal: Matrix;
      /** 本地坐标 → 世界坐标 */
      world: Matrix;
      originals: Map<NodeId, SceneNode>;
      key: string;
      targets: SnapTargets | null;
      /**
       * 对象没转过角度：拖的那条边直接吸，宽高也能吸成和别的对象一样大。转过角度的对象沿自己的方向缩放，
       * 边不和画布对齐，改成吸它转过之后的外接框正在动的那条边
       */
      axisAligned: boolean;
    }
  // 多选：缩放整体的外接矩形
  | {
      kind: 'resize-world';
      handle: Handle;
      from: Rect;
      ids: NodeId[];
      originals: Map<NodeId, SceneNode>;
      key: string;
      targets: SnapTargets | null;
    }
  | {
      kind: 'rotate';
      pivot: Point;
      startAngle: number;
      ids: NodeId[];
      originals: Map<NodeId, SceneNode>;
      key: string;
      /** 鼠标在屏幕上的位置，旁边显示角度 */
      at?: Point;
    }
  // 在画布上调整填充：拖渐变的手柄、在形状里拖动或缩放图片。坐标都换算到节点本地
  | {
      kind: 'gradient';
      id: NodeId;
      point: GradientPoint;
      original: GradientFill;
      box: Rect;
      toLocal: Matrix;
      key: string;
    }
  // 拖渐变线上的色标（按位置排好的第几个）；拖离线太远松手是去掉它
  | {
      kind: 'gradient-stop';
      id: NodeId;
      index: number;
      original: GradientFill;
      box: Rect;
      toLocal: Matrix;
      /** 本地坐标的一个单位在屏幕上是多少像素：离线多远按屏幕像素算 */
      scale: number;
      key: string;
    }
  | {
      kind: 'image-pan';
      id: NodeId;
      original: ImageFill;
      box: Rect;
      image: { width: number; height: number };
      toLocal: Matrix;
      start: Point;
      key: string;
    }
  | {
      kind: 'image-zoom';
      id: NodeId;
      original: ImageFill;
      box: Rect;
      image: { width: number; height: number };
      toLocal: Matrix;
      center: Point;
      distance: number;
      key: string;
    }
  // 拖自动布局的间距、内边距拖柄，见 layout-handles.ts
  | { kind: 'layout'; handle: LayoutHandle; start: Point; original: AutoLayout; key: string }
  // 拖选区的间距拖柄：applied 记着每个对象到上一帧为止已经挪了多少，见 spacing-handles.ts
  | { kind: 'spacing'; spacing: SelectionSpacing; start: Point; applied: Map<NodeId, number>; key: string }
  // 从连线的圆点拖出原型的连线，松手处是哪一页就连到哪一页，见 prototype-handles.ts
  | { kind: 'link'; id: NodeId; from: Point; to: Point; target: ArtboardNode | null; moved: boolean }
  // 拖圆角控件：所有的角一起（选中了好几个时它们的角也一起），或者（按着 Alt）只改这一个
  | {
      kind: 'corner';
      id: NodeId;
      /** 一起改的其他对象（不按 Alt 时，选中的别的能加圆角的对象） */
      others: NodeId[];
      target: CornerTarget;
      widget: CornerWidget;
      startLocal: Point;
      single: boolean;
      moved: boolean;
      key: string;
      /** 鼠标在屏幕上的位置，旁边显示半径 */
      at: Point;
      radius: number;
    }
  // 拖多边形、星形的边数或内径控件，见 polygon-handles.ts
  | { kind: 'polygon'; handle: PolygonHandle; start: Point; sides: number; key: string }
  // 拖沿路径排列的文字的起点控件，见 text-path-handles.ts
  | { kind: 'textPath'; handle: TextPathHandle; original: TextPath; key: string }
  // 拖动作路径上的锚点或控制柄
  | {
      kind: 'motion';
      view: MotionPathView;
      index: number;
      part: MotionPart;
      original: Subpath;
      key: string;
    }
  // 看着时间轴上的某个时刻时拖关键帧动画的对象：挪动、转、缩放记成那个时刻的关键帧（见 keyframe-time.ts）
  | { kind: 'pose'; poses: PoseDrag[]; key: string }
  // 按住动作路径的线拖：整条路径一起挪
  | {
      kind: 'motionPath';
      view: MotionPathView;
      original: Subpath;
      /** 按下的位置，路径自己的坐标 */
      start: Point;
      key: string;
    };

/** 拖渐变手柄时吸附的距离，屏幕像素 */
const GRADIENT_SNAP = 8;
/** 色标拖离渐变线超过这么多屏幕像素时松手就去掉它（至少留两个） */
const STOP_REMOVE_DISTANCE = 32;

/** 正在画布上调整的那个节点的填充、外框、本地坐标换算；没在调整时返回 null */
function fillTarget(
  editor: Editor,
): { node: SceneNode; fill: GradientFill | ImageFill; box: Rect; toLocal: Matrix } | null {
  const editing = editor.fillEditing;
  const node = editing ? editor.store.get(editing.id) : undefined;
  const fill = node && 'fill' in node ? node.fill : null;
  if (!node || !fill || (fill.type !== 'gradient' && fill.type !== 'image')) return null;
  const toLocal = invert(worldTransform(editor.store, node.id));
  if (!toLocal) return null;
  return { node, fill, box: editor.geometry.localBounds(node), toLocal };
}

function toLocalPoint(m: Matrix, p: Point): Point {
  const [x, y] = applyToPoint(m, p.x, p.y);
  return { x, y };
}

/** 图片的像素大小（资源库里记着），读不到时返回 null */
function imageSize(editor: Editor, fill: ImageFill): { width: number; height: number } | null {
  const meta = editor.assets.meta(fill.assetId);
  return meta && meta.width > 0 && meta.height > 0 ? { width: meta.width, height: meta.height } : null;
}

/** 选择工具：点选、加选、框选、拖动移动、拖控制柄缩放、拖旋转手柄旋转、双击进入编组 */
export function createSelectTool(): Tool {
  let selectionBeforeClick: NodeId[] = [];
  let drag: Drag | null = null;

  // 按原文件字形显示的文字，文本框就是原文件里那段字的范围，不看排版结果
  const textWidth = (editor: Editor) => textBoxOf(editor.textLayouts);

  /**
   * 在画布上调整填充时按下鼠标：按在手柄上就拖手柄；调整图片时按在形状或图片范围里就拖动图片。
   * 按在别处返回 false，照常处理（点到别处会换选区，自然就退出了调整）
   */
  const beginFillEdit = (editor: Editor, world: Point, x: number, y: number): boolean => {
    const target = fillTarget(editor);
    if (!target) return false;
    const { node, fill, box, toLocal } = target;
    const hit = editor.overlayLayer?.hitHandle(x, y) ?? null;
    const local = toLocalPoint(toLocal, world);
    if ((hit?.kind === 'gradient-stop' || hit?.kind === 'gradient-line') && fill.type === 'gradient') {
      const key = editor.newMergeKey('gradient stop');
      let original = fill;
      let index = hit.kind === 'gradient-stop' ? hit.index : 0;
      if (hit.kind === 'gradient-line') {
        // 单击线上：在那里加一个色标（颜色就是那里原来的颜色），接着就能拖它
        const added = addGradientStop(fill, hit.t);
        original = added.fill;
        index = added.index;
        editor.store.transact('gradient stop', (tx) => tx.update(node.id, { fill: original }), { mergeKey: key });
      }
      const m = worldTransform(editor.store, node.id);
      const scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) * editor.camera.zoom || 1;
      drag = { kind: 'gradient-stop', id: node.id, index, original, box, toLocal, scale, key };
      return true;
    }
    if (hit?.kind === 'gradient' && fill.type === 'gradient') {
      drag = {
        kind: 'gradient',
        id: node.id,
        point: hit.point,
        original: fill,
        box,
        toLocal,
        key: editor.newMergeKey('gradient'),
      };
      return true;
    }
    if (fill.type !== 'image') return false;
    const image = imageSize(editor, fill);
    if (!image) return false;
    const rect = imageRect(fill, box, image);
    if (hit?.kind === 'image') {
      const center = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
      drag = {
        kind: 'image-zoom',
        id: node.id,
        original: fill,
        box,
        image,
        toLocal,
        center,
        distance: Math.max(1e-6, Math.hypot(local.x - center.x, local.y - center.y)),
        key: editor.newMergeKey('image-zoom'),
      };
      return true;
    }
    if (editor.geometry.outlineOf(node).contains(local.x, local.y) || rectContainsPoint(rect, local.x, local.y)) {
      drag = {
        kind: 'image-pan',
        id: node.id,
        original: fill,
        box,
        image,
        toLocal,
        start: local,
        key: editor.newMergeKey('image-pan'),
      };
      return true;
    }
    return false;
  };

  /** 鼠标按在控制柄或旋转手柄上：开始缩放或旋转 */
  const beginTransform = (editor: Editor, world: Point, x: number, y: number): boolean => {
    const hit = editor.selection.length > 0 ? editor.overlayLayer?.hitHandle(x, y) : null;
    const frame = hit ? editor.selectionFrame({ display: true }) : null;
    if (!hit || !frame || (hit.kind !== 'resize' && hit.kind !== 'rotate')) return false;
    if (editor.animationTime) {
      // 看着某个时刻：关键帧动画的对象转、缩放记成关键帧；别的换了样子的对象这时不能转、缩放
      // （控制柄画在它那时的样子上，按原来的样子算会把动画的样子写进对象本身）
      const target = keyframeTarget(editor);
      if (target) {
        const pose =
          hit.kind === 'rotate'
            ? beginPoseDrag(editor, target, 'rotate', world)
            : beginPoseDrag(editor, target, 'scale', world, hit.handle);
        if (pose) drag = { kind: 'pose', poses: [pose], key: editor.newMergeKey('keyframe') };
        return true;
      }
      if (editor.selection.some((id) => posedAncestor(editor, id))) return true;
    }
    const ids = topLevelOnly(editor.store, editor.selection);
    const originals = captureOriginals(editor.store, ids, textWidth(editor));

    if (hit.kind === 'rotate') {
      const [tl, , br] = frame.corners;
      const pivot = { x: (tl.x + br.x) / 2, y: (tl.y + br.y) / 2 };
      drag = {
        kind: 'rotate',
        pivot,
        startAngle: Math.atan2(world.y - pivot.y, world.x - pivot.x),
        ids,
        originals,
        key: editor.newMergeKey('rotate'),
      };
      return true;
    }

    const toLocal = frame.single ? invert(frame.single.world) : null;
    if (frame.single && toLocal) {
      const m = frame.single.world;
      const axisAligned = Math.abs(m[1]) < 1e-9 && Math.abs(m[2]) < 1e-9;
      drag = {
        kind: 'resize-local',
        handle: hit.handle,
        id: frame.single.id,
        box: frame.single.box,
        toLocal,
        world: m,
        originals,
        key: editor.newMergeKey('resize'),
        targets: editor.snapTargets(ids),
        axisAligned,
      };
    } else {
      drag = {
        kind: 'resize-world',
        handle: hit.handle,
        from: editor.selectionBounds()!,
        ids,
        originals,
        key: editor.newMergeKey('resize'),
        targets: editor.snapTargets(ids),
      };
    }
    return true;
  };

  return {
    id: 'select',
    cursor: 'default',

    dragHint() {
      switch (drag?.kind) {
        case 'move':
          return 'move';
        case 'resize-local':
        case 'resize-world':
          return 'resize';
        case 'rotate':
          return 'rotate';
        case 'pose':
          return drag.poses[0]!.mode === 'move' ? 'move' : drag.poses[0]!.mode === 'rotate' ? 'rotate' : 'resize';
        case 'marquee':
          return 'marquee';
        case 'corner':
          return 'corner';
        default:
          return null;
      }
    },

    onDeactivate(editor) {
      drag = null;
      editor.setHover(null);
    },

    onPointerDown(e, editor) {
      // 记下按下之前的选区：双击空白处时（第一下已经把选区清掉了）靠它知道刚才在哪个组里
      selectionBeforeClick = [...editor.selection];
      if (beginFillEdit(editor, e.world, e.x, e.y)) return;
      // 自动布局的间距、内边距拖柄（很小一块，画框里别的地方照常是移动）
      const spacing = hitLayoutHandle(editor, e.x, e.y);
      if (spacing) {
        const frame = editor.store.get(spacing.frame);
        const start = frameLocal(editor, spacing.frame, e.world);
        if (frame?.type === 'frame' && frame.layout && start) {
          drag = { kind: 'layout', handle: spacing, start, original: frame.layout, key: editor.newMergeKey('layout') };
          setHoveredLayoutHandle(editor, spacing);
          return;
        }
      }
      // 选中的几个对象等间距排成一排时，空隙正中的间距拖柄
      const row = hitSpacingHandle(editor, e.x, e.y);
      if (row) {
        drag = {
          kind: 'spacing',
          spacing: row,
          start: e.world,
          applied: new Map(),
          key: editor.newMergeKey('spacing'),
        };
        setHoveredSpacingHandle(editor, true);
        return;
      }
      // 原型连线的圆点在选区外面，不会和控制柄重叠
      const linked = hitLinkHandle(editor, e.x, e.y);
      if (linked) {
        const at = { x: e.x, y: e.y };
        drag = { kind: 'link', id: linked.id, from: linkHandle(editor)!.at, to: at, target: null, moved: false };
        return;
      }
      // 沿路径排列的文字的起点控件
      const textPath = hitTextPathHandle(editor, e.x, e.y);
      if (textPath?.node.onPath) {
        drag = {
          kind: 'textPath',
          handle: textPath,
          original: textPath.node.onPath,
          key: editor.newMergeKey('text-path'),
        };
        return;
      }
      // 多边形、星形的边数和内径控件
      const polygon = hitPolygonHandle(editor, e.x, e.y);
      if (polygon) {
        drag = {
          kind: 'polygon',
          handle: polygon,
          start: { x: e.x, y: e.y },
          sides: polygon.node.sides,
          key: editor.newMergeKey('polygon'),
        };
        return;
      }
      // 圆角控件在形状里面，离控制柄远，先看它
      const corner = hitCornerWidget(editor, e.x, e.y);
      if (corner) {
        const local = toNodeLocal(corner.target, e.world);
        if (local) {
          drag = {
            kind: 'corner',
            id: corner.target.node.id,
            others: e.alt
              ? []
              : cornerTargets(editor)
                  .map((t) => t.node.id)
                  .filter((id) => id !== corner.target.node.id),
            target: corner.target,
            widget: corner.widget,
            startLocal: local,
            single: e.alt,
            moved: false,
            key: editor.newMergeKey('corner'),
            at: { x: e.x, y: e.y },
            radius: corner.widget.radius,
          };
          return;
        }
      }
      // 动作路径的手柄优先：路径的起点在对象中心，终点常常落在别的控制柄附近
      const motion = hitMotionHandle(editor, e.x, e.y);
      // 按住 Alt 点锚点：删掉它（至少留两个）
      if (motion && e.alt && motion.part === 'anchor') {
        const next = deleteMotionAnchor(motion.view.path, motion.index);
        if (next) {
          setAnimationPath(editor, motion.view.slideId, motion.view.animationId, next);
          editor.store.sealHistory();
        }
        return;
      }
      if (!motion) {
        const segment = hitMotionSegment(editor, e.x, e.y);
        const start = segment ? toPathPoint(segment.view, e.world) : null;
        if (segment && start) {
          drag = {
            kind: 'motionPath',
            view: segment.view,
            original: segment.view.path,
            start,
            key: editor.newMergeKey('motion-path'),
          };
          return;
        }
      }
      if (motion) {
        drag = {
          kind: 'motion',
          view: motion.view,
          index: motion.index,
          part: motion.part,
          original: motion.view.path,
          key: editor.newMergeKey('motion-path'),
        };
        return;
      }
      if (beginTransform(editor, e.world, e.x, e.y)) return;

      editor.setHover(null);
      editor.setMeasuring(false);
      // ⌘ 单击直接选中最里面的对象（深选），不管套了几层编组
      const picked = e.mod ? editor.pickDeep(e.world) : editor.pick(e.world).node;
      const target = editor.overlayLayer?.hitArtboardLabel(e.x, e.y) ?? picked?.id ?? null;
      if (!target) {
        const before = [...editor.selection];
        const keep = e.shift || e.alt;
        if (!keep) editor.clearSelection();
        drag = {
          kind: 'marquee',
          start: e.world,
          current: e.world,
          base: keep ? before : [],
          before,
          deep: e.mod,
          remove: e.alt && !e.shift,
        };
        return;
      }

      // 在图层面板里选中了布尔组内部的对象时，点它所在的布尔组不改变选择，这样可以直接拖动内部对象
      const keepsInner = !e.shift && editor.selection.some((id) => isDescendantOf(editor.store, id, target));
      const wasSelected = keepsInner || editor.selection.includes(target);
      const soleSelected =
        !keepsInner && wasSelected && editor.selection.length === 1 && editor.selection[0] === target;
      const targetNode = editor.store.get(target);
      if (e.shift) {
        if (wasSelected) {
          editor.select(editor.selection.filter((id) => id !== target));
          drag = null;
          return;
        }
        editor.select([...editor.selection, target]);
      } else if (!wasSelected) {
        editor.select([target]);
      }
      const canClickEditText =
        !e.shift &&
        !e.alt &&
        !e.mod &&
        !editor.fillEditing &&
        (isEmptyPlaceholder(targetNode) || (soleSelected && isEditableText(targetNode)));
      drag = {
        kind: 'pending',
        x: e.x,
        y: e.y,
        world: e.world,
        // 点在多选中的某一个上且没有拖动：松开时收拢成只选它；按着 ⌥ 时改成设为对齐基准
        collapseTo: !e.shift && !e.alt && !keepsInner && wasSelected && editor.selection.length > 1 ? target : null,
        keyToggle: !e.shift && e.alt && !keepsInner && wasSelected && editor.selection.length > 1 ? target : null,
        editText: canClickEditText ? target : null,
      };
    },

    onPointerMove(e, editor) {
      const { store } = editor;
      if (!e.down || !drag) {
        // 按着 Alt：画出选区到鼠标下对象的距离
        editor.setMeasuring(e.alt && !e.down && editor.selection.length > 0);
        const overlay = editor.overlayLayer;
        if (hitMotionHandle(editor, e.x, e.y) || hitMotionSegment(editor, e.x, e.y)) {
          editor.setCursor('move');
          return;
        }
        const spacing = hitLayoutHandle(editor, e.x, e.y);
        setHoveredLayoutHandle(editor, spacing);
        if (spacing) {
          editor.setCursor(spacing.axis === 'x' ? 'ew-resize' : 'ns-resize');
          editor.setHover(null);
          return;
        }
        const row = hitSpacingHandle(editor, e.x, e.y);
        setHoveredSpacingHandle(editor, row !== null);
        if (row) {
          editor.setCursor(row.axis === 'x' ? 'ew-resize' : 'ns-resize');
          editor.setHover(null);
          return;
        }
        if (hitTextPathHandle(editor, e.x, e.y)) {
          editor.setCursor('move');
          editor.setHover(null);
          return;
        }
        const polygonHandle = hitPolygonHandle(editor, e.x, e.y);
        if (polygonHandle) {
          editor.setCursor(polygonHandle.kind === 'sides' ? 'ew-resize' : 'move');
          editor.setHover(null);
          return;
        }
        if (hitCornerWidget(editor, e.x, e.y) || hitLinkHandle(editor, e.x, e.y)) {
          editor.setCursor('pointer');
          editor.setHover(null);
          return;
        }
        const hit = editor.selection.length > 0 ? overlay?.hitHandle(e.x, e.y) : null;
        if (hit?.kind === 'rotate') editor.setCursor(rotateCursor(hit.angle));
        else if (hit?.kind === 'resize') editor.setCursor(handleCursor(hit.handle, overlay?.frameAngle() ?? 0));
        else if (hit) editor.setCursor('pointer');
        else {
          // 悬停高亮：单击会选中的那个对象（按着 ⌘ 时是深选会选中的那个）
          const hovered = e.mod ? editor.pickDeep(e.world) : editor.pick(e.world).node;
          if (!hit) editor.setHover(hovered?.id ?? null);

          // 调整图片时，形状里面可以直接拖动图片
          const target = fillTarget(editor);
          const local = target ? toLocalPoint(target.toLocal, e.world) : null;
          const inside =
            target?.fill.type === 'image' && local && editor.geometry.outlineOf(target.node).contains(local.x, local.y);
          // 停在空占位框或已单独选中的文本框上：换成文本光标，提示单击即可落光标编辑
          const textCursor =
            !e.shift &&
            !e.alt &&
            !e.mod &&
            !editor.fillEditing &&
            hovered !== null &&
            (isEmptyPlaceholder(hovered) ||
              (isEditableText(hovered) && editor.selection.length === 1 && editor.selection[0] === hovered.id));
          editor.setCursor(inside ? 'move' : textCursor ? 'text' : 'default');
        }
        return;
      }

      if (drag.kind === 'pending') {
        if (Math.hypot(e.x - drag.x, e.y - drag.y) < DRAG_THRESHOLD) return;
        // 看着某个时刻、选中的是关键帧动画的对象（几个也行，#205）：挪动记成这个时刻的关键帧
        const targets = editor.animationTime ? keyframeTargets(editor) : [];
        const from = drag.world;
        const poses = targets.flatMap((target) => beginPoseDrag(editor, target, 'move', from) ?? []);
        if (poses.length > 0 && poses.length === targets.length) {
          drag = { kind: 'pose', poses, key: editor.newMergeKey('keyframe') };
        }
      }
      if (drag.kind === 'pose') {
        // 几个一起记：同一个合并键，整个拖动是一步撤销
        for (const pose of drag.poses) updatePoseDrag(editor, pose, e.world, e.shift, drag.key);
        return;
      }

      if (drag.kind === 'pending') {
        const ids = topLevelOnly(store, editor.selection);
        // 拖的东西里有参与自动布局的：拖动中按预览排（拖的东西跟着鼠标走，别的让出空位）
        const flows = ids.some((id) => !store.get(id)?.layoutIgnore);
        const touched = flows
          ? new Set(
              ids.flatMap((id) => {
                const node = store.get(id);
                const parent = node?.parent ? store.get(node.parent) : undefined;
                return hasAutoLayout(parent) ? [parent!.id] : [];
              }),
            )
          : null;
        drag = {
          kind: 'move',
          world: drag.world,
          originals: new Map(ids.map((id) => [id, store.require(id)])),
          key: editor.newMergeKey('move'),
          // 实例里的东西不能复制（会往实例里加东西），这时 Alt 不起作用
          canCopy: ids.every((id) => !isInstanceCopy(store.get(id))),
          copies: null,
          bounds: editor.selectionBounds(),
          targets: editor.snapTargets(ids),
          touched,
        };
        // 一开始空位就在它原来的位置上，别的东西不动
        if (touched) editor.layoutDrag = layoutPreview(editor, new Set(ids), null);
        // 如果刚才悬停在已选中的文本框上光标变成了 text，开始拖动移动时恢复默认箭头
        editor.setCursor('default');
      }

      if (drag.kind === 'move') {
        let dx = e.world.x - drag.world.x;
        let dy = e.world.y - drag.world.y;
        if (e.shift) {
          // 锁定在 0°、45°、90°……的方向上，长度取在这个方向上的投影
          const angle = Math.round(Math.atan2(dy, dx) / MOVE_SNAP) * MOVE_SNAP;
          const length = dx * Math.cos(angle) + dy * Math.sin(angle);
          dx = Math.abs(Math.cos(angle)) < 1e-9 ? 0 : length * Math.cos(angle);
          dy = Math.abs(Math.sin(angle)) < 1e-9 ? 0 : length * Math.sin(angle);
        }
        const move = drag;
        const { originals, key } = move;
        // 吸附：按着 ⌘ 时不吸；Shift 锁定在斜线方向上时也不吸（吸了就离开那条斜线了）
        if (move.bounds && move.targets && editor.snapping && !e.mod) {
          const axes = e.shift ? { x: dy === 0 && dx !== 0, y: dx === 0 && dy !== 0 } : { x: true, y: true };
          const box = { ...move.bounds, x: move.bounds.x + dx, y: move.bounds.y + dy };
          const hit = snapMove(move.targets, box, {
            threshold: editor.snapThreshold,
            axes,
            pixels: editor.view.snapPixels,
          });
          dx += hit.dx;
          dy += hit.dy;
          editor.setSnapFeedback(hit);
        } else {
          editor.setSnapFeedback(null);
        }
        const wantCopy = e.alt && move.canCopy;
        if (wantCopy && !move.copies) {
          // 按下 Alt：原件回到原处，在它上面复制一份，拖动的换成副本
          store.transact(
            'move',
            (tx) => {
              translateFromOriginals(tx, store, originals, 0, 0);
              move.copies = cloneNodes(editor, tx, [...originals.keys()], 0, 0);
            },
            { mergeKey: key },
          );
          editor.select([...move.copies!.values()]);
          editor.setCursor('copy');
        } else if (!wantCopy && move.copies) {
          // 松开 Alt：副本删掉，拖动的换回原件
          const copies = move.copies;
          store.transact('move', (tx) => copies.forEach((copy) => tx.remove(copy)), { mergeKey: key });
          move.copies = null;
          editor.select([...originals.keys()]);
          editor.setCursor('default');
        }
        const moving = move.copies ? copyOriginals(originals, move.copies) : originals;
        store.transact('move', (tx) => translateFromOriginals(tx, store, moving, dx, dy), { mergeKey: key });
        if (move.touched) updateLayoutPreview(editor, move.touched, new Set(moving.keys()), key);
        return;
      }

      if (drag.kind === 'marquee') {
        if (e.space) {
          // 按住空格挪动整个选框
          drag.start = { x: drag.start.x + e.world.x - drag.current.x, y: drag.start.y + e.world.y - drag.current.y };
        }
        drag.current = e.world;
        const rect = rectFromPoints(drag.start.x, drag.start.y, e.world.x, e.world.y);
        const candidates = drag.deep ? groupMembersOf(editor, editor.selectableNodes()) : editor.selectableNodes();
        // 参考 CAD：打开"必须完全框住"或者向右拖动（如左上到右下）时完全框住才选，向左拖动经过即选
        const contain = editor.view.marqueeContain || drag.current.x >= drag.start.x;
        const hits = candidates
          .filter((node) => {
            const b = editor.geometry.worldBounds(node);
            return contain
              ? b.x >= rect.x && b.y >= rect.y && b.x + b.w <= rect.x + rect.w && b.y + b.h <= rect.y + rect.h
              : rectsIntersect(b, rect);
          })
          .map((node) => node.id);
        if (drag.remove) {
          // 按着 Alt 框选：从原来的选区里减掉框到的
          const removed = new Set(hits);
          editor.select(drag.base.filter((id) => !removed.has(id)));
        } else {
          editor.select([...new Set([...drag.base, ...hits])]);
        }
        return;
      }

      if (drag.kind === 'resize-local') {
        const { id, box, originals, key, handle, world } = drag;
        // 拖过对边时翻转（画板不翻，在对边停住）
        const flip = store.get(id)?.type !== 'artboard';
        const resized = (p: Point): Rect => resizeBounds(box, handle, p, e.shift, e.alt, flip);
        let local: Point;
        if (drag.axisAligned) {
          const snapped = snapResizePointer(editor, drag.targets, handle, e);
          const [lx, ly] = applyToPoint(drag.toLocal, snapped.point.x, snapped.point.y);
          local = snapResizeSize(editor, drag.targets, handle, e, { x: lx, y: ly }, snapped, (p) =>
            transformRect(world, resized(p)),
          );
        } else {
          const [lx, ly] = applyToPoint(drag.toLocal, e.world.x, e.world.y);
          local = snapRotatedResize(editor, drag.targets, handle, e, { x: lx, y: ly }, (p) =>
            transformRect(world, resized(p)),
          );
        }
        const next = resized(local);
        // 按住 ⌘：画框、画板里的东西不按约束跟着变
        const mode = e.mod ? 'fixed' : 'constraints';
        store.transact('resize', (tx) => resizeLocal(tx, store, originals, id, box, next, mode), { mergeKey: key });
        return;
      }

      if (drag.kind === 'resize-world') {
        const { ids, originals, from, key, handle } = drag;
        const snapped = snapResizePointer(editor, drag.targets, handle, e);
        const flip = ids.every((id) => store.get(id)?.type !== 'artboard');
        const resized = (p: Point): Rect => resizeBounds(from, handle, p, e.shift, e.alt, flip);
        const pointer = snapResizeSize(editor, drag.targets, handle, e, snapped.point, snapped, resized);
        const to = resized(pointer);
        const mode = e.mod ? 'fixed' : 'constraints';
        store.transact('resize', (tx) => resizeInWorld(tx, store, originals, ids, from, to, mode), {
          mergeKey: key,
        });
        return;
      }

      if (drag.kind === 'gradient-stop') {
        const { id, original, box, index, scale, key } = drag;
        const { t, distance } = projectOnGradient(original, box, toLocalPoint(drag.toLocal, e.world));
        const fill = dragGradientStop(original, index, t, distance * scale > STOP_REMOVE_DISTANCE);
        store.transact('gradient stop', (tx) => tx.update(id, { fill }), { mergeKey: key });
        return;
      }

      if (drag.kind === 'gradient') {
        const { id, original, box, point, key } = drag;
        // 起点、终点、圆心吸到外框的角、边的中点、正中间（离 8 个屏幕像素以内）；按住 ⌘ 不吸
        const m = worldTransform(store, id);
        const scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) * editor.camera.zoom || 1;
        const snap = e.mod ? undefined : { points: gradientSnapPoints(box), tolerance: GRADIENT_SNAP / scale };
        const fill = dragGradientPoint(original, box, point, toLocalPoint(drag.toLocal, e.world), e.shift, snap);
        store.transact('gradient', (tx) => tx.update(id, { fill }), { mergeKey: key });
        return;
      }

      if (drag.kind === 'image-pan') {
        const { id, original, box, image, start, key } = drag;
        const local = toLocalPoint(drag.toLocal, e.world);
        const fill = panImage(original, box, image, local.x - start.x, local.y - start.y);
        store.transact('move image', (tx) => tx.update(id, { fill }), { mergeKey: key });
        return;
      }

      if (drag.kind === 'image-zoom') {
        const { id, original, box, image, center, distance, key } = drag;
        const local = toLocalPoint(drag.toLocal, e.world);
        const fill = zoomImage(original, box, image, Math.hypot(local.x - center.x, local.y - center.y) / distance);
        store.transact('zoom image', (tx) => tx.update(id, { fill }), { mergeKey: key });
        return;
      }

      if (drag.kind === 'layout') {
        const { handle, start, original, key } = drag;
        const local = frameLocal(editor, handle.frame, e.world);
        if (!local) return;
        const delta = handle.axis === 'x' ? local.x - start.x : local.y - start.y;
        const layout = layoutAfterDrag(original, handle, delta, e.alt, e.shift);
        store.transact('layout spacing', (tx) => tx.update(handle.frame, { layout }), { mergeKey: key });
        return;
      }

      if (drag.kind === 'spacing') {
        const { spacing, start, applied, key } = drag;
        const delta = spacing.axis === 'x' ? e.world.x - start.x : e.world.y - start.y;
        const wanted = spacingDeltas(spacing, spacing.gap + delta);
        store.transact(
          'spacing',
          (tx) => {
            for (const [id, d] of wanted) {
              const step = d - (applied.get(id) ?? 0);
              if (step === 0) continue;
              translateNode(tx, store, id, spacing.axis === 'x' ? step : 0, spacing.axis === 'y' ? step : 0);
              applied.set(id, d);
            }
          },
          { mergeKey: key },
        );
        return;
      }

      if (drag.kind === 'link') {
        drag.to = { x: e.x, y: e.y };
        drag.moved ||= Math.hypot(e.x - drag.from.x, e.y - drag.from.y) > LINK_DRAG_MIN;
        const node = store.get(drag.id);
        drag.target = node ? linkTargetAt(editor, e.world, node) : null;
        editor.requestRender();
        return;
      }

      if (drag.kind === 'textPath') {
        const { handle, key } = drag;
        const onPath = textPathFromDrag(editor, handle, drag.original, e.world);
        if (onPath) store.transact('text path start', (tx) => tx.update(handle.node.id, { onPath }), { mergeKey: key });
        return;
      }

      if (drag.kind === 'polygon') {
        const { handle, key } = drag;
        const id = handle.node.id;
        if (handle.kind === 'sides') {
          const sides = sidesFromDrag(drag.sides, e.x - drag.start.x);
          store.transact('polygon sides', (tx) => tx.update(id, { sides }), { mergeKey: key });
        } else {
          const innerRatio = innerRatioAt(handle.node, handle.world, e.world);
          if (innerRatio !== null)
            store.transact('star ratio', (tx) => tx.update(id, { innerRatio }), { mergeKey: key });
        }
        return;
      }

      if (drag.kind === 'corner') {
        const local = toNodeLocal(drag.target, e.world);
        if (!local) return;
        drag.moved = true;
        drag.at = { x: e.x, y: e.y };
        const radius = radiusFromDrag(drag.widget, drag.widget.radius, drag.startLocal, local);
        drag.radius = radius;
        const single = drag.single;
        const key = drag.widget.key;
        const ids = [drag.id, ...drag.others];
        store.transact(
          'corner radius',
          (tx) => {
            for (const id of ids) {
              const node = store.get(id);
              // 矩形、画框按角，路径按锚点；画框以前漏了，控件显示了却拖不动
              if (!node || (!hasBoxCorners(node) && node.type !== 'path')) continue;
              // 一起改的别的矩形可能小一些：按它自己能放下的最大半径夹住
              const own = hasBoxCorners(node) ? Math.min(radius, maxRectRadius(node.size[0], node.size[1])) : radius;
              tx.update(id, cornerPatch(node, key, own, single));
            }
          },
          { mergeKey: drag.key },
        );
        return;
      }

      if (drag.kind === 'motion') {
        const { view, index, part, original, key } = drag;
        const point = toPathPoint(view, e.world);
        if (!point) return;
        // 按住 Shift：方向吸到 45° 的倍数
        const to = e.shift ? constrainMotionPoint(original, index, part, point) : point;
        setAnimationPath(editor, view.slideId, view.animationId, dragMotionPoint(original, index, part, to), key);
        return;
      }

      if (drag.kind === 'motionPath') {
        const { view, original, start, key } = drag;
        const point = toPathPoint(view, e.world);
        if (!point) return;
        let dx = point.x - start.x;
        let dy = point.y - start.y;
        // 按住 Shift：只横着或竖着挪
        if (e.shift) {
          if (Math.abs(dx) > Math.abs(dy)) dy = 0;
          else dx = 0;
        }
        setAnimationPath(editor, view.slideId, view.animationId, moveMotionPath(original, dx, dy), key);
        return;
      }

      if (drag.kind === 'rotate') {
        const { ids, originals, pivot, key } = drag;
        const currentAngle = Math.atan2(e.world.y - pivot.y, e.world.x - pivot.x);
        let angle = currentAngle - drag.startAngle;
        if (e.shift) angle = Math.round(angle / ROTATE_SNAP) * ROTATE_SNAP;
        drag.at = { x: e.x, y: e.y };
        editor.setCursor(rotateCursor(currentAngle));
        store.transact('rotate', (tx) => rotateNodes(tx, store, originals, ids, pivot, angle), { mergeKey: key });
      }
    },

    onCancel(editor) {
      const cancelled = drag;
      drag = null;
      editor.setSnapFeedback(null);
      if (!cancelled) return;
      if (cancelled.kind === 'move') editor.layoutDrag = null;
      if (cancelled.kind === 'marquee') editor.select(cancelled.before);
      else if ('key' in cancelled) editor.store.abandon(cancelled.key);
      if (cancelled.kind === 'move' && cancelled.copies) editor.select([...cancelled.originals.keys()]);
      editor.setCursor('default');
    },

    onPointerUp(_e, editor) {
      const finished = drag;
      drag = null;
      editor.setSnapFeedback(null);
      if (!finished) return;
      if (finished.kind === 'layout') {
        editor.store.sealHistory();
        setHoveredLayoutHandle(editor, null);
        return;
      }
      if (finished.kind === 'spacing') {
        editor.store.sealHistory();
        setHoveredSpacingHandle(editor, false);
        return;
      }
      if (finished.kind === 'link') {
        // 拖到一页上：点击时跳到那一页；拖到空白处：去掉点击交互。只是点了一下圆点：什么都不做
        const node = editor.store.get(finished.id);
        if (node && finished.moved) {
          const interactions = withClickNavigate(node, finished.target?.id ?? null);
          editor.store.transact('prototype link', (tx) => tx.update(node.id, { interactions }));
          editor.store.sealHistory();
        }
        editor.requestRender();
        return;
      }
      if (finished.kind === 'pending' && finished.collapseTo) editor.select([finished.collapseTo]);
      if (finished.kind === 'pending' && finished.editText) {
        editor.select([finished.editText]);
        editor.commands.run('text.edit', { id: finished.editText, world: finished.world });
      }
      if (finished.kind === 'pending' && finished.keyToggle) {
        editor.setKeyObject(editor.keyObject === finished.keyToggle ? null : finished.keyToggle);
      }
      if (finished.kind === 'corner' && !finished.moved && finished.single) {
        // Alt 单击控件：换圆角样式
        const node = editor.store.get(finished.id);
        if (hasBoxCorners(node) || node?.type === 'path') {
          editor.store.transact('corner style', (tx) => tx.update(node.id, { cornerStyle: nextCornerStyle(node) }));
        }
      }
      if (finished.kind === 'move') {
        const moved = finished.copies ? [...finished.copies.values()] : [...finished.originals.keys()];
        editor.layoutDrag = null;
        editor.store.transact(
          'move',
          (tx) => {
            reparentByPosition(editor, tx, moved);
            // 拖动中按预览排过的自动布局画框按新的顺序排回去（东西拖出去了的也要把空位收起来）
            layoutFrames(editor, tx, finished.touched ?? []);
            // 对象被拖到别的幻灯片上之后，它在原来那一页的动画就没有意义了
            pruneAnimations(tx, editor.store);
          },
          { mergeKey: finished.key },
        );
      }
      if (finished.kind !== 'pending' && finished.kind !== 'marquee') editor.store.sealHistory();
      if (finished.kind === 'rotate' || (finished.kind === 'move' && finished.copies)) editor.setCursor('default');
    },

    onDoubleClick(e, editor) {
      // 双击动作路径：双击锚点在尖角和平滑之间切换，双击线上加一个锚点
      const motionAnchor = hitMotionHandle(editor, e.x, e.y);
      if (motionAnchor?.part === 'anchor') {
        const { view, index } = motionAnchor;
        setAnimationPath(editor, view.slideId, view.animationId, toggleMotionAnchor(view.path, index));
        editor.store.sealHistory();
        return;
      }
      const motionSegment = motionAnchor ? null : hitMotionSegment(editor, e.x, e.y);
      if (motionSegment) {
        const { view, index, t } = motionSegment;
        setAnimationPath(editor, view.slideId, view.animationId, addMotionAnchor(view.path, index, t));
        editor.store.sealHistory();
        return;
      }
      // 双击圆角控件：弹出圆角的小面板（半径、样式、平滑度）
      if (editor.cornerEditHandler && hitCornerWidget(editor, e.x, e.y)) {
        editor.cornerEditHandler({ x: e.x, y: e.y });
        return;
      }
      const picked = editor.pick(e.world);
      const hit = picked.node;
      // 双击图片占位框：选一张图片放进去
      if (hit && isImagePlaceholder(hit) && editor.imagePlaceholderHandler) {
        editor.select([hit.id]);
        editor.imagePlaceholderHandler(hit.id);
        return;
      }
      // 在组（画框）里双击空白处：退回上一层，选中这个组
      const outer = enteredContainer(editor, selectionBeforeClick);
      if (outer && (!hit || !isDescendantOf(editor.store, hit.id, outer.id))) {
        editor.select([outer.id]);
        return;
      }
      if (!hit) {
        // 双击画板的空白处：画板背景是渐变时，在画布上调整它
        const board = picked.artboard;
        if (board?.fill?.type === 'gradient') editor.setFillEditing({ id: board.id, kind: 'gradient' });
        return;
      }
      if (hit.type === 'text') {
        editor.commands.run('text.edit', { id: hit.id, world: e.world });
        return;
      }
      // 双击钢笔路径：改它的锚点
      if (hit.type === 'path' && !hit.locked) {
        editor.select([hit.id]);
        editor.setTool('direct');
        return;
      }
      // 双击编组、画框：进入它，选中鼠标下面的那个成员。之后单击里面的其他成员也是选成员。
      // 蒙版组也一样：蒙版本身点不中，选中的是被遮住的内容，拖动它时蒙版不动。
      // 双击画框的空白处（下面没有它里面的东西）：画框填了渐变或图片时在画布上调整它
      // 布尔组也一样：双击选中鼠标下面的那个运算对象（被减掉的部分也点得中），改它时结果跟着变
      if (hit.type === 'group' || hit.type === 'frame' || hit.type === 'boolean') {
        const inner = editor.pickInside(e.world, hit.id);
        if (inner) {
          editor.select([inner.id]);
          return;
        }
        if (hit.type === 'group') return;
      }
      // 双击填了渐变或图片的形状：在画布上调整渐变的起点终点，或者图片在形状里的位置和大小
      const fill = 'fill' in hit ? hit.fill : null;
      if (fill?.type === 'gradient' || fill?.type === 'image') editor.setFillEditing({ id: hit.id, kind: fill.type });
    },

    onKeyDown(event, editor) {
      if (event.key === 'Escape' && editor.fillEditing) {
        editor.setFillEditing(null);
        return true;
      }
      return false;
    },

    drawOverlay(ctx, editor) {
      if (drag?.kind === 'link') {
        drawLinkDrag(ctx, editor, drag.from, drag.to, drag.target);
        return;
      }
      if (drag?.kind === 'corner' && drag.moved) {
        drawPill(ctx, `R ${formatNumber(drag.radius)}`, drag.at.x + 22, drag.at.y + 18, editor.theme.accent);
        return;
      }
      if (drag?.kind === 'rotate' && drag.at && drag.ids[0]) {
        // 旋转时鼠标旁边显示第一个对象现在转了多少度
        const degrees = (rotationOf(worldTransform(editor.store, drag.ids[0])) * 180) / Math.PI;
        drawPill(ctx, `${formatNumber(degrees)}°`, drag.at.x + 24, drag.at.y + 20, editor.theme.accent);
        return;
      }
      if (drag?.kind !== 'marquee') return;
      const a = editor.worldToScreen(drag.start.x, drag.start.y);
      const b = editor.worldToScreen(drag.current.x, drag.current.y);
      const rect = rectFromPoints(a.x, a.y, b.x, b.y);
      const contain = editor.view.marqueeContain || drag.current.x >= drag.start.x;
      ctx.save();
      if (contain) {
        ctx.fillStyle = editor.theme.accent;
        ctx.globalAlpha = 0.1;
        ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = editor.theme.accent;
      } else {
        // 向左框选：绿色虚线表示"经过即选中"
        ctx.fillStyle = '#16a34a';
        ctx.globalAlpha = 0.12;
        ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = '#16a34a';
        ctx.setLineDash([5, 3]);
      }
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.round(rect.x) + 0.5, Math.round(rect.y) + 0.5, Math.round(rect.w), Math.round(rect.h));
      ctx.restore();
    },
  };
}

/**
 * 拖动中自动布局的预览：鼠标（拖的东西的中心）在哪个自动布局画框上、排在第几个，空位多大。
 * 拖的东西都不参与自动布局（`layoutIgnore`）时不留空位
 */
function layoutPreview(
  editor: Editor,
  moving: ReadonlySet<NodeId>,
  previous: LayoutDragPreview | null,
): LayoutDragPreview {
  const { store } = editor;
  const bounds = editor.selectionBounds();
  const flowing = [...moving].map((id) => store.get(id)).filter((n) => n && !n.layoutIgnore) as SceneNode[];
  if (!bounds || flowing.length === 0) return { moving, target: null, position: 0, sizes: [] };
  const center = { x: bounds.x + bounds.w / 2, y: bounds.y + bounds.h / 2 };
  const target = editor.containerAt(center, moving);
  const slot = layoutInsertion(editor, target.id, center, moving);
  if (!slot) return { moving, target: null, position: 0, sizes: previous?.sizes ?? [] };
  // 空位：拖的每个东西一个（它在父坐标里的外框），按松手后排的先后挨着放
  const sizes = flowSequence(editor, target.id, flowing).map((node): [number, number] => {
    const box = transformRect(node.transform, editor.geometry.localBounds(node));
    return [box.w, box.h];
  });
  return { moving, target: target.id, position: slot.position, sizes };
}

/** 每一帧：预览变了（换了画框、换了位置、Alt 换成了副本）就把碰过的画框按新的预览重新排，和拖动合成一步撤销 */
function updateLayoutPreview(editor: Editor, touched: Set<NodeId>, moving: ReadonlySet<NodeId>, key: string): void {
  const previous = editor.layoutDrag;
  const next = layoutPreview(editor, moving, previous);
  const sameMoving =
    previous !== null && previous.moving.size === moving.size && [...moving].every((id) => previous.moving.has(id));
  if (sameMoving && previous.target === next.target && previous.position === next.position) return;
  editor.layoutDrag = next;
  if (next.target) touched.add(next.target);
  editor.store.transact('move', (tx) => layoutFrames(editor, tx, touched), { mergeKey: key });
}

/** 缩放时吸附拖动的那条边：拖右边的控制柄只吸 x，拖角吸两个方向；按着 ⌘ 时不吸。返回吸过的点和哪个方向对上了 */
function snapResizePointer(
  editor: Editor,
  targets: SnapTargets | null,
  handle: Handle,
  e: PointerInfo,
): { point: Point; lines: GuideLine[]; x: boolean; y: boolean } {
  if (!targets || !editor.snapping || e.mod) {
    editor.setSnapFeedback(null);
    return { point: e.world, lines: [], x: false, y: false };
  }
  const axes = { x: handle.includes('e') || handle.includes('w'), y: handle.includes('n') || handle.includes('s') };
  const hit = snapPoint(targets, e.world, { threshold: editor.snapThreshold, axes, pixels: editor.view.snapPixels });
  editor.setSnapFeedback({ lines: hit.lines, spacing: [] });
  return {
    point: hit.point,
    lines: hit.lines,
    x: hit.lines.some((l) => l.axis === 'x'),
    y: hit.lines.some((l) => l.axis === 'y'),
  };
}

/**
 * 等尺寸吸附（Figma 的做法）：缩放到宽或高和附近某个对象差不多时吸成一样大，两个对象下面（右边）各标一段带数字的线。
 * pointer 是在 box 的坐标系里（多选时是世界坐标，单个对象时是它的本地坐标），worldBox 把按 pointer 缩放出来的框换到世界坐标。
 * 这个方向上边已经对上了别的东西、按着 Shift 等比、⌘ 暂停吸附时不吸
 */
function snapResizeSize(
  editor: Editor,
  targets: SnapTargets | null,
  handle: Handle,
  e: PointerInfo,
  pointer: Point,
  snapped: { lines: GuideLine[]; x: boolean; y: boolean },
  worldBox: (p: Point) => Rect,
): Point {
  if (!targets || !editor.snapping || e.mod || e.shift) return pointer;
  let out = pointer;
  const marks: SpacingMark[] = [];
  const offset = 12 / editor.camera.zoom;
  for (const axis of ['x', 'y'] as const) {
    const sign =
      axis === 'x'
        ? handle.includes('e')
          ? 1
          : handle.includes('w')
            ? -1
            : 0
        : handle.includes('s')
          ? 1
          : handle.includes('n')
            ? -1
            : 0;
    if (sign === 0 || snapped[axis]) continue;
    // 世界坐标里的大小随 pointer 怎么变：往外挪一个单位看看（本地坐标可能有缩放）
    const base = worldBox(out);
    const nudged = worldBox(axis === 'x' ? { x: out.x + sign, y: out.y } : { x: out.x, y: out.y + sign });
    const size = axis === 'x' ? base.w : base.h;
    const rate = (axis === 'x' ? nudged.w : nudged.h) - size;
    if (Math.abs(rate) < 1e-9) continue;
    const current = out;
    const hit = snapSize(
      targets,
      axis,
      size,
      editor.snapThreshold,
      (d) => {
        const step = (d / rate) * sign;
        return worldBox(axis === 'x' ? { x: current.x + step, y: current.y } : { x: current.x, y: current.y + step });
      },
      offset,
    );
    if (!hit) continue;
    const step = (hit.delta / rate) * sign;
    out = axis === 'x' ? { x: out.x + step, y: out.y } : { x: out.x, y: out.y + step };
    marks.push(...hit.marks);
  }
  if (marks.length > 0) editor.setSnapFeedback({ lines: snapped.lines, spacing: marks });
  return out;
}

/**
 * 转过角度的单个对象缩放：吸它转过之后的外接框正在动的那条边（世界坐标里的左右、上下）。pointer 是本地坐标；
 * 外接框的边随 pointer 怎么变是按往外挪一个单位量出来的，对上时按这个比例把 pointer 挪过去。按着 ⌘ 时不吸
 */
function snapRotatedResize(
  editor: Editor,
  targets: SnapTargets | null,
  handle: Handle,
  e: PointerInfo,
  pointer: Point,
  worldBox: (p: Point) => Rect,
): Point {
  if (!targets || !editor.snapping || e.mod) {
    editor.setSnapFeedback(null);
    return pointer;
  }
  const moves = { x: handle.includes('e') || handle.includes('w'), y: handle.includes('n') || handle.includes('s') };
  let out = pointer;
  const lines: GuideLine[] = [];
  for (const axis of ['x', 'y'] as const) {
    const box = worldBox(out);
    // 正在动的是外接框的哪条边：本地坐标往外挪一点，看哪条边跟着变
    const sides = (r: Rect): [number, number] => (axis === 'x' ? [r.x, r.x + r.w] : [r.y, r.y + r.h]);
    let best: { delta: number; line: GuideLine; local: 'x' | 'y'; rate: number } | null = null;
    for (const local of ['x', 'y'] as const) {
      if (!moves[local]) continue;
      const nudged = worldBox(local === 'x' ? { x: out.x + 1, y: out.y } : { x: out.x, y: out.y + 1 });
      const [a0, b0] = sides(box);
      const [a1, b1] = sides(nudged);
      for (const [value, rate] of [
        [a0, a1 - a0],
        [b0, b1 - b0],
      ] as const) {
        if (Math.abs(rate) < 1e-6) continue;
        const hit = snapValue(targets, axis, value, editor.snapThreshold, box);
        if (hit && (!best || Math.abs(hit.delta) < Math.abs(best.delta))) best = { ...hit, local, rate };
      }
    }
    if (!best) continue;
    const step = best.delta / best.rate;
    out = best.local === 'x' ? { x: out.x + step, y: out.y } : { x: out.x, y: out.y + step };
    lines.push(best.line);
  }
  editor.setSnapFeedback(lines.length > 0 ? { lines, spacing: [] } : null);
  return out;
}

/** 拖动副本用的"原件"：副本刚复制出来时和原件重合，按原件的变换算位移（复制出来的画板放在别处，也拉回来跟着走） */
function copyOriginals(
  originals: ReadonlyMap<NodeId, SceneNode>,
  copies: ReadonlyMap<NodeId, NodeId>,
): Map<NodeId, SceneNode> {
  const out = new Map<NodeId, SceneNode>();
  for (const [source, copy] of copies) {
    const original = originals.get(source);
    if (original) out.set(copy, { ...original, id: copy } as SceneNode);
  }
  return out;
}

/** 选中的东西都在同一个"进去了"的组（画框）里时，返回这个组 */
function enteredContainer(editor: Editor, ids: readonly NodeId[]): SceneNode | null {
  if (ids.length === 0) return null;
  const parents = new Set(ids.map((id) => editor.store.get(id)?.parent ?? null));
  if (parents.size !== 1) return null;
  const parent = editor.store.get([...parents][0] ?? '');
  return parent && isEnterable(parent) ? parent : null;
}

/** ⌘ 框选的候选：编组展开成里面的成员（一层层展开到不是编组为止），看不见、锁定的不算 */
function groupMembersOf(editor: Editor, nodes: readonly SceneNode[]): SceneNode[] {
  const out: SceneNode[] = [];
  const visit = (node: SceneNode): void => {
    if (!node.visible || node.locked) return;
    // 画框里有东西时也展开；空的画框自己算一个
    const kids = node.type === 'group' || node.type === 'frame' ? editor.store.children(node.id) : [];
    if (kids.length > 0) kids.forEach(visit);
    else out.push(node);
  };
  nodes.forEach(visit);
  return out;
}
