import { GripHorizontal, GripVertical, ImagePlus, Redo2, Undo2 } from 'lucide-react';
import { Fragment, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditor, useEditorState } from '../editor/context';
import { pickAndPlaceImages } from '../files';
import { toolbarGroups } from '../toolbar';
import { IconButton } from '../ui/controls';
import { formatShortcut } from '../ui/shortcut';
import { MoreTools } from './MoreTools';
import { ToolGroup } from './ToolGroup';
import {
  DEFAULT_PLACEMENT,
  TOOLBAR_MARGIN,
  TOOLBAR_MARGIN_RULERS,
  clampToArea,
  isVertical,
  parsePlacement,
  placementForKey,
  placementSide,
  sizeOnEdge,
  snapPlacement,
  type Point,
  type Size,
  type ToolbarPlacement,
} from './toolbar-placement';

/** 工具栏贴在哪，记在浏览器里 */
const STORAGE_KEY = 'shiba.toolbar';
/** 指针挪动超过这么多像素才算拖动（不然双击手柄会被当成两次很短的拖动） */
const DRAG_THRESHOLD = 3;

function loadPlacement(): ToolbarPlacement {
  try {
    return parsePlacement(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'));
  } catch {
    return DEFAULT_PLACEMENT;
  }
}

/** 记下拖到的位置；null 是放回默认的位置：不记，以后默认的位置变了也跟着变 */
function savePlacement(placement: ToolbarPlacement | null): void {
  try {
    if (placement) localStorage.setItem(STORAGE_KEY, JSON.stringify(placement));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // 存不了就只在这次打开里记着
  }
}

/** 位置交给 CSS 的变量：贴边时是沿边的比例，停在中间时是左上角的比例（见 styles.css） */
function placementVars(placement: ToolbarPlacement): Record<string, number> {
  return placement.edge === 'free'
    ? { '--toolbar-x': placement.x, '--toolbar-y': placement.y }
    : { '--toolbar-offset': placement.offset };
}

interface Drag {
  pointerId: number;
  /** 按下时指针的位置（屏幕坐标），挪够 DRAG_THRESHOLD 才开始拖 */
  start: Point;
  /** 指针离工具栏左上角多远：拖的时候手柄一直在指针下面 */
  grab: Point;
  /** 画布左上角（屏幕坐标）和大小 */
  host: Point;
  area: Size;
  /** 工具栏现在的大小，和横着排时的大小（松手时按贴到的边换成竖着的） */
  size: Size;
  horizontal: Size;
  margin: number;
}

/** 拖动中：工具栏跟着指针（画布坐标的左上角），虚线框是松手时会贴到的地方 */
interface DragView {
  origin: Point;
  target: ToolbarPlacement;
}

/**
 * 画布上的悬浮胶囊工具栏：绘图工具、撤销重做，最后是"更多"（MoreTools.tsx）；双击绘图工具锁住，可以连续画。
 * 默认在画布上边正中。按住最前面的手柄可以拖到画布里任何地方：松手时离某条边很近就吸到那条边上（贴左右两边时竖着排，
 * 虚线框是吸过去以后的位置），沿着边放在松手的地方，离正中近时放正中；不近就停在松手的地方（横着排）；位置记在浏览器里，双击手柄放回上边正中，
 * 手柄有焦点时按方向键贴到那一边的正中。工具组的弹出菜单朝画布里面展开。显示标尺时离边远一些，不盖住标尺
 */
export function FloatingToolbar(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const canUndo = useEditorState((s) => s.canUndo);
  const canRedo = useEditorState((s) => s.canRedo);
  const rulers = useEditorState((s) => s.view.rulers);
  const [placement, setPlacementState] = useState(loadPlacement);
  const [dragView, setDragView] = useState<DragView | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const margin = rulers ? TOOLBAR_MARGIN_RULERS : TOOLBAR_MARGIN;

  const withShortcut = (label: string, command: string, args?: unknown): string => {
    const key = editor.keymap.keyFor(command, args);
    return key ? `${label} (${formatShortcut(key)})` : label;
  };

  const place = (next: ToolbarPlacement): void => {
    setPlacementState(next);
    savePlacement(next);
  };
  const reset = (): void => {
    setPlacementState(DEFAULT_PLACEMENT);
    savePlacement(null);
  };

  const onGripDown = (event: PointerEvent<HTMLButtonElement>): void => {
    const root = rootRef.current;
    const host = root?.offsetParent;
    if (event.button !== 0 || !root || !host) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const box = root.getBoundingClientRect();
    const area = host.getBoundingClientRect();
    const size = { w: box.width, h: box.height };
    drag.current = {
      pointerId: event.pointerId,
      start: { x: event.clientX, y: event.clientY },
      grab: { x: event.clientX - box.left, y: event.clientY - box.top },
      host: { x: area.left, y: area.top },
      area: { w: area.width, h: area.height },
      size,
      horizontal: isVertical(placement.edge) ? { w: size.h, h: size.w } : size,
      margin,
    };
  };

  const onGripMove = (event: PointerEvent<HTMLButtonElement>): void => {
    const d = drag.current;
    if (!d || d.pointerId !== event.pointerId) return;
    if (!dragView && Math.hypot(event.clientX - d.start.x, event.clientY - d.start.y) < DRAG_THRESHOLD) return;
    const origin = clampToArea(
      { x: event.clientX - d.host.x - d.grab.x, y: event.clientY - d.host.y - d.grab.y },
      d.size,
      d.area,
    );
    const handle = { x: event.clientX - d.host.x, y: event.clientY - d.host.y };
    setDragView({ origin, target: snapPlacement(origin, d.size, handle, d.area, d.horizontal, d.margin) });
  };

  const onGripUp = (event: PointerEvent<HTMLButtonElement>): void => {
    const d = drag.current;
    if (!d || d.pointerId !== event.pointerId) return;
    drag.current = null;
    if (dragView) place(dragView.target);
    setDragView(null);
  };

  const onGripCancel = (): void => {
    drag.current = null;
    setDragView(null);
  };

  const vertical = isVertical(placement.edge);
  const side = placementSide(placement);
  const className = [
    'floating-toolbar',
    `is-${placement.edge}`,
    vertical ? 'is-vertical' : '',
    side.far ? 'is-far' : '',
    side.lower ? 'is-lower' : '',
    dragView ? 'is-dragging' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const position = { ...placementVars(placement), '--toolbar-margin': `${margin}px` } as CSSProperties;
  const style: CSSProperties = dragView
    ? { ...position, left: dragView.origin.x, top: dragView.origin.y, right: 'auto', bottom: 'auto', transform: 'none' }
    : position;
  // 虚线框：松手后要贴到边上，或者要换方向（从左右两边拖到中间变成横着）时才画；停在中间、方向不变时就是现在的位置
  const target = dragView?.target;
  const ghost =
    target && drag.current && (target.edge !== 'free' || vertical)
      ? sizeOnEdge(drag.current.horizontal, target.edge)
      : null;
  const Grip = vertical ? GripHorizontal : GripVertical;

  return (
    <>
      {target && ghost && (
        <div
          className={`floating-toolbar-ghost is-${target.edge}`}
          aria-hidden="true"
          style={
            {
              ...placementVars(target),
              '--toolbar-margin': `${margin}px`,
              width: ghost.w,
              height: ghost.h,
            } as CSSProperties
          }
        />
      )}
      <div
        ref={rootRef}
        className={className}
        style={style}
        role="toolbar"
        aria-label={t('toolbar.label')}
        aria-orientation={vertical ? 'vertical' : 'horizontal'}
        onPointerDown={(event) => event.stopPropagation()}
        onWheel={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className="floating-toolbar-grip"
          title={t('toolbar.move')}
          aria-label={t('toolbar.move')}
          onPointerDown={onGripDown}
          onPointerMove={onGripMove}
          onPointerUp={onGripUp}
          onPointerCancel={onGripCancel}
          onLostPointerCapture={onGripCancel}
          onDoubleClick={reset}
          onKeyDown={(event) => {
            const next = placementForKey(event.key);
            if (!next) return;
            event.preventDefault();
            event.stopPropagation();
            place(next);
          }}
        >
          <Grip size={12} />
        </button>

        <div className="floating-toolbar-group">
          {toolbarGroups.map((group) => (
            <Fragment key={group.id}>
              <ToolGroup group={group} />
              {/* 放图片紧跟在文本后面（插入内容的几样放在一起），不是放在抓手、缩放这些看图的工具后面 */}
              {group.id === 'text' && (
                <IconButton
                  title={withShortcut(t('image.place'), 'image.pick')}
                  onClick={() => void pickAndPlaceImages(editor)}
                >
                  <ImagePlus size={16} />
                </IconButton>
              )}
            </Fragment>
          ))}
        </div>

        <span className="floating-toolbar-sep" aria-hidden="true" />

        <div className="floating-toolbar-group">
          <IconButton title={t('action.undo')} disabled={!canUndo} onClick={() => editor.commands.run('edit.undo')}>
            <Undo2 size={16} />
          </IconButton>
          <IconButton title={t('action.redo')} disabled={!canRedo} onClick={() => editor.commands.run('edit.redo')}>
            <Redo2 size={16} />
          </IconButton>
        </div>

        <span className="floating-toolbar-sep" aria-hidden="true" />

        {/* 更多：鼠标停上去弹出全部工具、对象操作、对齐分布的大面板 */}
        <MoreTools />
      </div>
    </>
  );
}
