import type { Editor } from '../editor';
import type { ContextTarget, PointerInfo } from '../types';

/**
 * 正在拖的是什么，界面按它在画布底部显示这一类拖动的修饰键提示（视图菜单里可以关）：
 * 挪对象、缩放、旋转、框选、拖圆角、画形状、画直线、钢笔拖控制柄
 */
export type DragHint =
  | 'move'
  | 'resize'
  | 'rotate'
  | 'marquee'
  | 'corner'
  | 'draw'
  | 'line'
  | 'pen'
  | 'anchor'
  | 'magic-wand'
  | 'quick-select'
  | 'clone-stamp'
  | 'patch'
  | 'spot-healing'
  | 'mosaic-brush';

/**
 * 工具接口。每个工具是一个独立对象，内部自己维护拖动状态。
 * 新增工具：实现这个接口，调用 editor.tools.register(tool)。
 */
export interface Tool {
  id: string;
  /** 默认鼠标指针（CSS cursor） */
  cursor: string;
  onActivate?(editor: Editor): void;
  onDeactivate?(editor: Editor): void;
  onPointerDown?(event: PointerInfo, editor: Editor): void;
  /** 拖动和悬停都会调用；用 event.down 区分 */
  onPointerMove?(event: PointerInfo, editor: Editor): void;
  onPointerUp?(event: PointerInfo, editor: Editor): void;
  onDoubleClick?(event: PointerInfo, editor: Editor): void;
  /**
   * 拖动到一半被取消（按了 Esc、窗口失去焦点）：把这次拖动的改动撤回，像没拖过一样。
   * 之后不会再收到这次拖动的 onPointerUp
   */
  onCancel?(editor: Editor): void;
  /** 返回 true 表示已处理，编辑器不再查快捷键表 */
  onKeyDown?(event: KeyboardEvent, editor: Editor): boolean;
  /** 正在拖的是什么（见 DragHint）；没在拖、或者这种拖动没有修饰键可说时返回 null */
  dragHint?(editor: Editor): DragHint | null;
  /** 在覆盖层上画工具自己的辅助图形；ctx 的单位是 CSS 像素 */
  drawOverlay?(ctx: CanvasRenderingContext2D, editor: Editor): void;
  /**
   * 右键点在 (x, y)（画布的 CSS 像素）：工具自己有菜单要弹时返回目标（比如直接选择工具点在锚点上），
   * 否则返回 null，按画布上的对象弹菜单
   */
  contextTarget?(x: number, y: number, editor: Editor): ContextTarget | null;
}
