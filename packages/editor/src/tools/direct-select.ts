import {
  align,
  applyToPoint,
  hasShapeStyle,
  invert,
  rectFromPoints,
  unionRects,
  worldTransform,
  type AlignMode,
  type NodeId,
  type Point,
  type SceneNode,
  type Subpath,
} from '@shiba/core';
import { pathGeometry } from '@shiba/renderer';
import type { Editor } from '../editor';
import type { Command } from '../commands/command';
import {
  anchorKey,
  breakAt,
  canBreakAt,
  canJoin,
  closeSubpaths,
  constrain45,
  deleteAnchors,
  hasHandle,
  isSmooth,
  isStraightSegment,
  joinEndpoints,
  moveAnchors,
  moveHandle,
  normalizePath,
  parseKey,
  reshapeSegment,
  segmentAt,
  setSmooth,
  toggleSmooth,
} from '../path-edit';
import { snapPoint, snapToPoints } from '../snap';
import { PATH_RESHAPE_CURSOR } from './cursors';
import {
  anchorCornerTarget,
  anchorsRadiusPatch,
  drawCornerWidgets,
  hitTargetWidget,
  radiusFromDrag,
  toNodeLocal,
  type CornerTarget,
  type CornerWidget,
} from '../corner-handles';
import type { Tool } from './tool';

/** 点中锚点、控制柄的范围，屏幕像素 */
const HIT = 6;
const ANCHOR_SIZE = 7;
const DRAG_THRESHOLD = 3;

type Drag =
  | { kind: 'pending'; x: number; y: number; start: Point }
  | { kind: 'anchors'; start: Point; original: readonly Subpath[]; key: string }
  | { kind: 'handle'; anchor: string; which: 'in' | 'out'; original: readonly Subpath[]; key: string }
  | {
      kind: 'segment';
      sub: number;
      index: number;
      t: number;
      startLocal: Point;
      original: readonly Subpath[];
      key: string;
      breakSmooth: boolean;
    }
  | { kind: 'marquee'; start: Point; current: Point; base: ReadonlySet<string> }
  // 拖选中锚点上的圆角控件：选中的几个能圆的锚点一起变
  | { kind: 'radius'; target: CornerTarget; widget: CornerWidget; startLocal: Point; key: string };

type HandleHit =
  | { kind: 'anchor'; key: string }
  | { kind: 'handle'; key: string; which: 'in' | 'out' }
  | { kind: 'segment'; sub: number; index: number; t: number; straight: boolean };

/** 能改锚点的对象：钢笔路径；矩形、椭圆这类形状拖锚点时先转成路径；沿路径排列的文字改的是它沿着的路径 */
function editable(node: SceneNode | undefined): node is SceneNode {
  if (!node || node.locked) return false;
  if (node.type === 'text' && node.onPath) return true;
  return hasShapeStyle(node) && node.type !== 'boolean';
}

/**
 * 直接选择工具（A）：改钢笔路径的锚点。单击锚点选中（Shift 加选），框选；拖锚点挪动（选中的几个一起），
 * 拖控制柄改曲线（平滑锚点的另一根跟着转，按住 Alt 只动这一根）；双击锚点在尖角和平滑之间切换；
 * ⌫ 删除选中的锚点；方向键微移；Esc、回车回到选择工具。矩形、椭圆拖锚点时先转成路径（id 不变）。
 * 在锚点上右键弹锚点菜单（删除、转尖角 / 平滑、断开、连接两个端点、闭合），这几项也是命令（anchor.*），
 * 由这里一起注册，和工具共用选中的锚点
 */
export function registerDirectSelectTool(editor: Editor): void {
  const { tool, commands } = createDirectSelectTool();
  editor.tools.register(tool);
  for (const command of commands) editor.commands.register(command);
}

function createDirectSelectTool(): { tool: Tool; commands: Command<unknown>[] } {
  let target: NodeId | null = null;
  let picked = new Set<string>();
  let drag: Drag | null = null;

  const node = (editor: Editor): SceneNode | undefined => (target ? editor.store.get(target) : undefined);

  /** 选中的锚点上的圆角控件（只在钢笔路径上、选中了能圆的锚点时有） */
  const cornerTarget = (editor: Editor): CornerTarget | null => {
    const n = editor.getState().tool === 'direct' ? node(editor) : undefined;
    if (n?.type !== 'path' || !editor.view.cornerHandles || !editor.selection.includes(n.id)) return null;
    return anchorCornerTarget(editor, n, picked);
  };

  /** 这个对象的锚点（本地坐标）：钢笔路径就是它的；沿路径排列的文字是它沿着的路径；别的形状按轮廓换算一份预览 */
  const anchorsOf = (editor: Editor, n: SceneNode): readonly Subpath[] => {
    if (n.type === 'path') return n.subpaths;
    if (n.type === 'text' && n.onPath) return n.onPath.subpaths;
    const geometry = pathGeometry(editor.ck, editor.geometry.outlineOf(n));
    if (!geometry) return [];
    const { box } = geometry;
    return geometry.subpaths.map((s) => ({
      closed: s.closed,
      anchors: s.anchors.map((a) => ({
        x: a.x + box.x,
        y: a.y + box.y,
        inX: a.inX + box.x,
        inY: a.inY + box.y,
        outX: a.outX + box.x,
        outY: a.outY + box.y,
      })),
    }));
  };

  const toScreen = (editor: Editor, n: SceneNode) => {
    const m = worldTransform(editor.store, n.id);
    return (x: number, y: number): Point => {
      const [wx, wy] = applyToPoint(m, x, y);
      return editor.worldToScreen(wx, wy);
    };
  };

  const toLocal = (editor: Editor, n: SceneNode, world: Point): Point | null => {
    const inverse = invert(worldTransform(editor.store, n.id));
    if (!inverse) return null;
    const [x, y] = applyToPoint(inverse, world.x, world.y);
    return { x, y };
  };

  /**
   * 选中的锚点应该显示哪些非零控制柄（Illustrator 做法）：
   * 选中锚点自己的 in/out 控制柄，加上相邻两段朝向它的那根控制柄（前一点的 out、后一点的 in）
   */
  const visibleHandles = (subpaths: readonly Subpath[]): { key: string; which: 'in' | 'out' }[] => {
    const seen = new Set<string>();
    const out: { key: string; which: 'in' | 'out' }[] = [];
    const add = (s: number, i: number, which: 'in' | 'out') => {
      const a = subpaths[s]?.anchors[i];
      if (!a || !hasHandle(a, which)) return;
      const key = anchorKey(s, i);
      const id = `${key}:${which}`;
      if (seen.has(id)) return;
      seen.add(id);
      out.push({ key, which });
    };
    for (const key of picked) {
      const [s, i] = parseKey(key);
      const sub = subpaths[s];
      if (!sub) continue;
      const n = sub.anchors.length;
      add(s, i, 'out');
      add(s, i, 'in');
      if (i > 0) add(s, i - 1, 'out');
      else if (sub.closed && n >= 2) add(s, n - 1, 'out');
      if (i + 1 < n) add(s, i + 1, 'in');
      else if (sub.closed && n >= 2) add(s, 0, 'in');
    }
    return out;
  };

  const hitAt = (editor: Editor, x: number, y: number, includeSegment = false): HandleHit | null => {
    const n = node(editor);
    if (!editable(n)) return null;
    const screen = toScreen(editor, n);
    const subpaths = anchorsOf(editor, n);
    // 可见的非零控制柄优先（常常和别的锚点挨得很近）
    for (const { key, which } of visibleHandles(subpaths)) {
      const [s, i] = parseKey(key);
      const a = subpaths[s]?.anchors[i];
      if (!a) continue;
      const p = which === 'in' ? screen(a.inX, a.inY) : screen(a.outX, a.outY);
      if (Math.hypot(p.x - x, p.y - y) <= HIT) return { kind: 'handle', key, which };
    }
    for (let s = 0; s < subpaths.length; s++) {
      const anchors = subpaths[s]!.anchors;
      for (let i = 0; i < anchors.length; i++) {
        const p = screen(anchors[i]!.x, anchors[i]!.y);
        if (Math.hypot(p.x - x, p.y - y) <= HIT) return { kind: 'anchor', key: anchorKey(s, i) };
      }
    }
    if (includeSegment) {
      const world = editor.screenToWorld(x, y);
      const local = toLocal(editor, n, world);
      if (local) {
        const m = worldTransform(editor.store, n.id);
        const scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) * editor.camera.zoom;
        if (scale > 1e-6) {
          const seg = segmentAt(subpaths, local, HIT / scale);
          if (seg) {
            const sub = subpaths[seg.sub]!;
            const a = sub.anchors[seg.index]!;
            const b = sub.anchors[(seg.index + 1) % sub.anchors.length]!;
            return { kind: 'segment', ...seg, straight: isStraightSegment(a, b) };
          }
        }
      }
    }
    return null;
  };

  /** 矩形、椭圆拖锚点前先拼合成路径（id 不变）；返回转好的路径 */
  /** 这一次改锚点之前把矩形、椭圆转成了路径：转换和改锚点合成一步撤销（store 的一组），改完时结束这一组 */
  let grouped: string | null = null;

  const ensurePath = (editor: Editor): { node: SceneNode; subpaths: readonly Subpath[] } | null => {
    const n = node(editor);
    if (!n) return null;
    if (n.type === 'path') return { node: n, subpaths: n.subpaths };
    // 沿路径排列的文字：直接改它沿着的路径，文字跟着重排
    if (n.type === 'text' && n.onPath) return { node: n, subpaths: n.onPath.subpaths };
    editor.select([n.id]);
    grouped = editor.store.beginGroup();
    editor.commands.run('path.flatten');
    const converted = editor.store.get(n.id);
    // 画布底部提示一下：矩形、椭圆已经变成了路径（不再有矩形的圆角、尺寸这些属性）
    if (converted?.type === 'path') editor.notice('convertedToPath');
    return converted?.type === 'path' ? { node: converted, subpaths: converted.subpaths } : null;
  };

  /** 结束"转成路径 + 改锚点"这一组 */
  const endGroup = (editor: Editor): void => {
    if (!grouped) return;
    grouped = null;
    editor.store.endGroup();
    editor.store.sealHistory();
  };

  const write = (editor: Editor, subpaths: readonly Subpath[], key: string): void => {
    const n = node(editor);
    if (!n) return;
    editor.store.transact(
      'edit anchors',
      (tx) => {
        if (n.type === 'text' && n.onPath) tx.update(n.id, { onPath: { ...n.onPath, subpaths } });
        else tx.update(n.id, { subpaths });
      },
      { mergeKey: key },
    );
  };

  /** 松手时把节点的外框重新对齐到路径的范围（同一步撤销） */
  const finish = (editor: Editor, key: string): void => {
    const n = node(editor);
    if (n?.type !== 'path') {
      // 文字沿着的路径不用对齐外框（文本框由排好的字和路径算出来）
      editor.store.sealHistory();
      return;
    }
    const normalized = normalizePath(editor, n, n.subpaths);
    editor.store.transact('edit anchors', (tx) => tx.update(n.id, normalized), { mergeKey: key });
    editor.store.sealHistory();
  };

  const adopt = (editor: Editor): void => {
    const selected = editor.selectedNodes();
    target = selected.length === 1 && editable(selected[0]) ? selected[0]!.id : null;
    picked = new Set();
  };

  /** 选中锚点的这几项操作只在直接选择工具里、有要改的对象时能用 */
  const active = (editor: Editor): SceneNode | null => {
    if (editor.tool.id !== 'direct' || !target || !editor.selection.includes(target)) return null;
    const n = node(editor);
    return editable(n) ? n : null;
  };

  /** 改一次锚点（结构可能变）：先转成路径，按 change 算新的子路径，写进去、对齐外框，再换选中的锚点 */
  const apply = (
    editor: Editor,
    change: (subpaths: readonly Subpath[]) => { subpaths: Subpath[]; picked?: Iterable<string> },
  ): void => {
    const path = ensurePath(editor);
    if (!path) return;
    const result = change(path.subpaths);
    // 文字沿着的路径不能删光（要取消沿路径排列用文本面板里的按钮）
    if (result.subpaths.length === 0 && path.node.type === 'text') return;
    picked = new Set(result.picked ?? []);
    if (result.subpaths.length === 0) {
      editor.commands.run('edit.delete');
      target = null;
      return;
    }
    const key = editor.newMergeKey('anchors');
    write(editor, result.subpaths, key);
    finish(editor, key);
    endGroup(editor);
    editor.requestRender();
  };

  const currentSubpaths = (editor: Editor): readonly Subpath[] => {
    const n = active(editor);
    return n ? anchorsOf(editor, n) : [];
  };
  const pickedAnchors = (editor: Editor) =>
    [...picked].map((key) => {
      const [s, i] = parseKey(key);
      return currentSubpaths(editor)[s]?.anchors[i];
    });

  const commands: Command<unknown>[] = [
    {
      id: 'anchor.delete',
      enabled: (editor) => active(editor) !== null && picked.size > 0,
      run(editor) {
        apply(editor, (subpaths) => ({ subpaths: deleteAnchors(subpaths, picked) }));
      },
    },
    {
      id: 'anchor.corner',
      enabled: (editor) => active(editor) !== null && pickedAnchors(editor).some((a) => a && isSmooth(a)),
      run(editor) {
        apply(editor, (subpaths) => ({ subpaths: setSmooth(subpaths, picked, false), picked }));
      },
    },
    {
      id: 'anchor.smooth',
      enabled: (editor) => active(editor) !== null && pickedAnchors(editor).some((a) => a && !isSmooth(a)),
      run(editor) {
        apply(editor, (subpaths) => ({ subpaths: setSmooth(subpaths, picked, true), picked }));
      },
    },
    {
      id: 'anchor.break',
      enabled: (editor) =>
        active(editor) !== null && picked.size === 1 && canBreakAt(currentSubpaths(editor), [...picked][0]!),
      run(editor) {
        const key = [...picked][0]!;
        apply(editor, (subpaths) => {
          const result = breakAt(subpaths, key);
          return { subpaths: result.subpaths, picked: result.ends };
        });
      },
    },
    {
      id: 'anchor.join',
      enabled: (editor) => {
        if (active(editor) === null || picked.size !== 2) return false;
        const [a, b] = [...picked];
        return canJoin(currentSubpaths(editor), a!, b!);
      },
      run(editor) {
        const [a, b] = [...picked];
        apply(editor, (subpaths) => ({ subpaths: joinEndpoints(subpaths, a!, b!) }));
      },
    },
    {
      // 对齐选中的锚点（Illustrator 的做法）：按世界坐标对齐到这几个锚点的范围，控制柄跟着锚点一起挪。
      // 对齐面板的按钮和 ⌥A 这类快捷键在直接选择工具里选中了两个以上的锚点时走这里（见 commands/arrange.ts）
      id: 'anchor.align',
      enabled: (editor) => active(editor) !== null && picked.size >= 2,
      run(editor, mode) {
        const id = target;
        if (!id) return;
        apply(editor, (subpaths) => {
          const m = worldTransform(editor.store, id);
          const inverse = invert(m);
          if (!inverse) return { subpaths: [...subpaths], picked };
          const boxes = [...picked].flatMap((key) => {
            const [s, i] = parseKey(key);
            const a = subpaths[s]?.anchors[i];
            if (!a) return [];
            const [x, y] = applyToPoint(m, a.x, a.y);
            return [{ id: key, x, y, w: 0, h: 0 }];
          });
          const reference = unionRects(boxes);
          if (!reference) return { subpaths: [...subpaths], picked };
          // 世界坐标里的位移换回路径自己的坐标（路径可能转过角度、缩放过）
          const [ox, oy] = applyToPoint(inverse, 0, 0);
          let out: Subpath[] = [...subpaths];
          for (const d of align(boxes, mode as AlignMode, reference)) {
            if (d.dx === 0 && d.dy === 0) continue;
            const [lx, ly] = applyToPoint(inverse, d.dx, d.dy);
            out = moveAnchors(out, new Set([d.id]), lx - ox, ly - oy);
          }
          return { subpaths: out, picked };
        });
      },
    },
    {
      // 选中的锚点设圆角半径（右键菜单的"圆角…"）：0 去掉圆角。只对两边都是直线的尖角起作用（见 corners.ts），
      // 平滑的锚点、曲线上的角也记着，换成尖角时就有了
      id: 'anchor.radius',
      enabled: (editor, radius) =>
        active(editor) !== null &&
        picked.size > 0 &&
        typeof radius === 'number' &&
        Number.isFinite(radius) &&
        radius >= 0,
      run(editor, radius) {
        const r = Math.max(0, radius as number);
        apply(editor, (subpaths) => ({
          subpaths: subpaths.map((sub, s) => ({
            ...sub,
            anchors: sub.anchors.map((a, i) => {
              if (!picked.has(anchorKey(s, i))) return a;
              const { radius: _old, ...rest } = a;
              return r > 0 ? { ...rest, radius: r } : rest;
            }),
          })),
          picked,
        }));
      },
    },
    {
      id: 'anchor.close',
      enabled: (editor) => {
        if (active(editor) === null) return false;
        const subpaths = currentSubpaths(editor);
        const which = picked.size > 0 ? [...picked].map((key) => parseKey(key)[0]) : subpaths.map((_, s) => s);
        return which.some((s) => subpaths[s] && !subpaths[s]!.closed && subpaths[s]!.anchors.length >= 2);
      },
      run(editor) {
        apply(editor, (subpaths) => ({ subpaths: closeSubpaths(subpaths, picked), picked }));
      },
    },
  ];

  const tool: Tool = {
    id: 'direct',
    cursor: 'default',

    onActivate(editor) {
      adopt(editor);
      editor.requestRender();
    },

    onDeactivate(editor) {
      target = null;
      picked = new Set();
      drag = null;
      editor.notePickedAnchors(0);
    },

    onPointerDown(e, editor) {
      if (target && !editor.selection.includes(target)) adopt(editor);
      // 选中的锚点上的圆角控件在形状里面，离锚点有一段距离，先看它
      const corners = cornerTarget(editor);
      const widget = corners ? hitTargetWidget(editor, corners, e.x, e.y) : null;
      if (corners && widget) {
        const local = toNodeLocal(corners, e.world);
        if (local) {
          drag = { kind: 'radius', target: corners, widget, startLocal: local, key: editor.newMergeKey('corner') };
          return;
        }
      }
      const hit = hitAt(editor, e.x, e.y, true);
      if (hit?.kind === 'handle') {
        const path = ensurePath(editor);
        if (!path) return;
        drag = {
          kind: 'handle',
          anchor: hit.key,
          which: hit.which,
          original: path.subpaths,
          key: editor.newMergeKey('handle'),
        };
        return;
      }
      if (hit?.kind === 'anchor') {
        if (e.shift) {
          const next = new Set(picked);
          if (next.has(hit.key)) next.delete(hit.key);
          else next.add(hit.key);
          picked = next;
        } else if (!picked.has(hit.key)) {
          picked = new Set([hit.key]);
        }
        drag = { kind: 'pending', x: e.x, y: e.y, start: e.world };
        editor.requestRender();
        return;
      }
      if (hit?.kind === 'segment') {
        const curNode = node(editor);
        if (curNode) {
          const sub = anchorsOf(editor, curNode)[hit.sub];
          if (sub && sub.anchors.length >= 2) {
            const k1 = anchorKey(hit.sub, hit.index);
            const k2 = anchorKey(hit.sub, (hit.index + 1) % sub.anchors.length);
            picked = new Set([k1, k2]);
            // Illustrator 逻辑：直接选择工具拖曲线段（或按住 Alt 拖直线段）重塑曲线；拖直线段平移两端点
            if (!hit.straight || e.alt) {
              const path = ensurePath(editor);
              if (!path) return;
              const startLocal = toLocal(editor, path.node, e.world);
              if (!startLocal) return;
              drag = {
                kind: 'segment',
                sub: hit.sub,
                index: hit.index,
                t: hit.t,
                startLocal,
                original: path.subpaths,
                key: editor.newMergeKey('segment'),
                breakSmooth: e.alt,
              };
            } else {
              drag = { kind: 'pending', x: e.x, y: e.y, start: e.world };
            }
            editor.requestRender();
            return;
          }
        }
      }
      // 没点中锚点：换一个要改的对象（深选），或者在当前对象上框选锚点
      const deep = editor.pickDeep(e.world);
      if (deep && deep.id !== target && editable(deep)) {
        editor.select([deep.id]);
        target = deep.id;
        picked = new Set();
        editor.requestRender();
        return;
      }
      if (!deep && !target) {
        editor.clearSelection();
        return;
      }
      drag = { kind: 'marquee', start: e.world, current: e.world, base: e.shift ? new Set(picked) : new Set() };
      if (!e.shift) picked = new Set();
    },

    onPointerMove(e, editor) {
      if (!e.down || !drag) {
        const hit = hitAt(editor, e.x, e.y, true);
        if (hit?.kind === 'segment') {
          editor.setCursor(!hit.straight || e.alt ? PATH_RESHAPE_CURSOR : 'move');
        } else {
          editor.setCursor(hit ? 'pointer' : 'default');
        }
        return;
      }
      const n = node(editor);
      if (drag.kind === 'pending') {
        if (Math.hypot(e.x - drag.x, e.y - drag.y) < DRAG_THRESHOLD) return;
        const path = ensurePath(editor);
        if (!path) {
          drag = null;
          return;
        }
        const start = toLocal(editor, path.node, drag.start);
        if (!start) return;
        drag = { kind: 'anchors', start, original: path.subpaths, key: editor.newMergeKey('anchors') };
      }
      if (drag.kind === 'anchors' && n) {
        let world = e.world;
        // 吸附：拿第一个选中的锚点去吸（按着 ⌘ 时不吸）
        const first = [...picked][0];
        if (editor.snapping && !e.mod && first) {
          const [s, i] = parseKey(first);
          const a = drag.original[s]?.anchors[i];
          const local = toLocal(editor, n, e.world);
          if (a && local) {
            const m = worldTransform(editor.store, n.id);
            const [ax, ay] = applyToPoint(m, a.x + local.x - drag.start.x, a.y + local.y - drag.start.y);
            // 先吸别的路径的锚点、线段中点、线上的点（点吸附），没有再按边和中线吸
            const onPoint = snapToPoints(editor.pointTargets([n.id]), { x: ax, y: ay }, editor.snapThreshold);
            if (onPoint) {
              world = { x: e.world.x + onPoint.point.x - ax, y: e.world.y + onPoint.point.y - ay };
              editor.setSnapFeedback({ lines: [], spacing: [], points: [onPoint.point] });
            } else {
              const hit = snapPoint(editor.snapTargets([n.id]), { x: ax, y: ay }, { threshold: editor.snapThreshold });
              world = { x: e.world.x + hit.point.x - ax, y: e.world.y + hit.point.y - ay };
              editor.setSnapFeedback({ lines: hit.lines, spacing: [] });
            }
          }
        }
        const local = toLocal(editor, n, world);
        if (!local) return;
        let dx = local.x - drag.start.x;
        let dy = local.y - drag.start.y;
        if (e.shift) {
          if (Math.abs(dx) > Math.abs(dy)) dy = 0;
          else dx = 0;
        }
        write(editor, moveAnchors(drag.original, picked, dx, dy), drag.key);
        return;
      }
      if (drag.kind === 'radius' && n?.type === 'path') {
        const local = toNodeLocal(drag.target, e.world);
        if (!local) return;
        const radius = radiusFromDrag(drag.widget, drag.widget.radius, drag.startLocal, local);
        editor.store.transact('corner radius', (tx) => tx.update(n.id, anchorsRadiusPatch(n, picked, radius)), {
          mergeKey: drag.key,
        });
        return;
      }
      if (drag.kind === 'handle' && n) {
        const local = toLocal(editor, n, e.world);
        if (!local) return;
        const [s, i] = parseKey(drag.anchor);
        const a = drag.original[s]?.anchors[i];
        const target = a && e.shift ? constrain45(a, local) : local;
        write(editor, moveHandle(drag.original, drag.anchor, drag.which, target, e.alt), drag.key);
        return;
      }
      if (drag.kind === 'segment' && n) {
        const local = toLocal(editor, n, e.world);
        if (!local) return;
        const delta = { x: local.x - drag.startLocal.x, y: local.y - drag.startLocal.y };
        write(
          editor,
          reshapeSegment(drag.original, drag.sub, drag.index, drag.t, delta, {
            symmetric: e.shift,
            mouse: local,
            keepSmooth: !(drag.breakSmooth || e.alt),
          }),
          drag.key,
        );
        return;
      }
      if (drag.kind === 'marquee' && n) {
        drag.current = e.world;
        const a = editor.worldToScreen(drag.start.x, drag.start.y);
        const b = editor.worldToScreen(e.world.x, e.world.y);
        const rect = rectFromPoints(a.x, a.y, b.x, b.y);
        const screen = toScreen(editor, n);
        const next = new Set(drag.base);
        anchorsOf(editor, n).forEach((s, si) =>
          s.anchors.forEach((anchor, i) => {
            const p = screen(anchor.x, anchor.y);
            if (p.x >= rect.x && p.x <= rect.x + rect.w && p.y >= rect.y && p.y <= rect.y + rect.h) {
              next.add(anchorKey(si, i));
            }
          }),
        );
        picked = next;
      }
    },

    onPointerUp(_e, editor) {
      const finished = drag;
      drag = null;
      editor.setSnapFeedback(null);
      if (finished?.kind === 'anchors' || finished?.kind === 'handle' || finished?.kind === 'segment') {
        finish(editor, finished.key);
      }
      endGroup(editor);
      if (finished?.kind === 'radius') editor.store.sealHistory();
      editor.requestRender();
    },

    onCancel(editor) {
      const cancelled = drag;
      drag = null;
      editor.setSnapFeedback(null);
      if (grouped) {
        // 拖之前转成了路径：整组放弃，回到原来的矩形、椭圆（不留重做）
        editor.store.abandon(grouped);
        endGroup(editor);
        return;
      }
      if (
        cancelled?.kind === 'anchors' ||
        cancelled?.kind === 'handle' ||
        cancelled?.kind === 'segment' ||
        cancelled?.kind === 'radius'
      ) {
        editor.store.abandon(cancelled.key);
      }
    },

    onDoubleClick(e, editor) {
      const hit = hitAt(editor, e.x, e.y);
      if (hit?.kind === 'anchor') {
        const path = ensurePath(editor);
        if (!path) return;
        const key = editor.newMergeKey('smooth');
        write(editor, toggleSmooth(path.subpaths, hit.key), key);
        finish(editor, key);
        return;
      }
      // 双击空白处：回到选择工具
      if (!editor.pickDeep(e.world)) editor.setTool('select');
    },

    contextTarget(x, y, editor) {
      if (target && !editor.selection.includes(target)) adopt(editor);
      const hit = hitAt(editor, x, y);
      if (hit?.kind !== 'anchor' || !target) return null;
      // 右键点在没选中的锚点上：先只选它（和右键点对象一样）
      if (!picked.has(hit.key)) picked = new Set([hit.key]);
      editor.requestRender();
      return { kind: 'anchor', id: target, keys: [...picked] };
    },

    onKeyDown(event, editor) {
      const n = node(editor);
      if ((event.key === 'Delete' || event.key === 'Backspace') && picked.size > 0 && n) {
        editor.commands.run('anchor.delete');
        return true;
      }
      if (event.key.startsWith('Arrow') && picked.size > 0 && n) {
        const path = ensurePath(editor);
        if (!path) return true;
        const step = event.shiftKey ? 10 : 1;
        const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
        const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
        const key = `nudge-anchors:${target}`;
        write(editor, moveAnchors(path.subpaths, picked, dx, dy), key);
        return true;
      }
      if (event.key === 'Escape') {
        if (picked.size > 0) picked = new Set();
        else editor.setTool('select');
        return true;
      }
      if (event.key === 'Enter') {
        editor.setTool('select');
        return true;
      }
      return false;
    },

    drawOverlay(ctx, editor) {
      // 选中了几个锚点告诉界面（对齐面板据此显示"对齐锚点"）；选中的锚点一变就会重画，在这里同步正好
      editor.notePickedAnchors(active(editor) ? picked.size : 0);
      const n = node(editor);
      if (!editable(n)) return;
      const screen = toScreen(editor, n);
      const subpaths = anchorsOf(editor, n);
      ctx.save();
      ctx.strokeStyle = editor.theme.accent;
      ctx.lineWidth = 1;
      // 路径本身
      ctx.beginPath();
      for (const s of subpaths) {
        const first = s.anchors[0];
        if (!first) continue;
        const p0 = screen(first.x, first.y);
        ctx.moveTo(p0.x, p0.y);
        const count = s.closed ? s.anchors.length : s.anchors.length - 1;
        for (let i = 0; i < count; i++) {
          const a = s.anchors[i]!;
          const b = s.anchors[(i + 1) % s.anchors.length]!;
          const c1 = screen(a.outX, a.outY);
          const c2 = screen(b.inX, b.inY);
          const p = screen(b.x, b.y);
          ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, p.x, p.y);
        }
        if (s.closed) ctx.closePath();
      }
      ctx.stroke();
      // 选中的锚点及相邻段朝向它的非零控制柄（和 Illustrator 一致）
      for (const { key, which } of visibleHandles(subpaths)) {
        const [si, i] = parseKey(key);
        const a = subpaths[si]?.anchors[i];
        if (!a) continue;
        const p = screen(a.x, a.y);
        const h = which === 'in' ? screen(a.inX, a.inY) : screen(a.outX, a.outY);
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(h.x, h.y);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(h.x, h.y, 3.5, 0, Math.PI * 2);
        ctx.fillStyle = editor.theme.handleFill;
        ctx.fill();
        ctx.stroke();
      }
      // 锚点：选中的实心
      subpaths.forEach((s, si) =>
        s.anchors.forEach((a, i) => {
          const p = screen(a.x, a.y);
          const on = picked.has(anchorKey(si, i));
          ctx.fillStyle = on ? editor.theme.accent : editor.theme.handleFill;
          ctx.fillRect(p.x - ANCHOR_SIZE / 2, p.y - ANCHOR_SIZE / 2, ANCHOR_SIZE, ANCHOR_SIZE);
          ctx.strokeRect(p.x - ANCHOR_SIZE / 2 + 0.5, p.y - ANCHOR_SIZE / 2 + 0.5, ANCHOR_SIZE - 1, ANCHOR_SIZE - 1);
        }),
      );
      // 选中的锚点上的圆角控件（只有钢笔路径有；矩形、椭圆拖锚点时才转成路径）
      const corners = cornerTarget(editor);
      if (corners) {
        ctx.restore();
        ctx.save();
        const active = drag?.kind === 'radius' ? { id: corners.node.id, key: drag.widget.key } : null;
        drawCornerWidgets(ctx, editor, active, [corners]);
        ctx.restore();
        ctx.save();
        ctx.strokeStyle = editor.theme.accent;
        ctx.lineWidth = 1;
      }
      // 框选
      if (drag?.kind === 'marquee') {
        const a = editor.worldToScreen(drag.start.x, drag.start.y);
        const b = editor.worldToScreen(drag.current.x, drag.current.y);
        const rect = rectFromPoints(a.x, a.y, b.x, b.y);
        ctx.globalAlpha = 0.1;
        ctx.fillStyle = editor.theme.accent;
        ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
        ctx.globalAlpha = 1;
        ctx.strokeRect(Math.round(rect.x) + 0.5, Math.round(rect.y) + 0.5, Math.round(rect.w), Math.round(rect.h));
      }
      ctx.restore();
    },
  };
  return { tool, commands };
}
