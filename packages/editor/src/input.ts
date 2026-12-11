import type { Editor } from './editor';
import { preciseCursor } from './tools/cursors';
import type { PointerInfo } from './types';

/** 触屏上按住多久算长按（弹右键菜单），毫秒 */
const LONG_PRESS_DELAY = 500;
/** 按住时手指挪出这么远（像素）就不算长按 */
const LONG_PRESS_SLOP = 8;
/** 长按弹过菜单以后这么久里浏览器补发的 contextmenu 不理 */
const LONG_PRESS_ECHO = 1000;

/**
 * 输入控制器：把 DOM 事件翻译成工具调用、相机操作和快捷键命令。
 * 空格拖动、鼠标中键拖动、滚轮缩放这些与具体工具无关的操作在这里处理。
 */
export class InputController {
  private readonly abort = new AbortController();
  private pointerDown = false;

  /** 鼠标是不是按着（拖动中）。叠加层据此在拖动时不画约束线这类静态的提示 */
  get isDown(): boolean {
    return this.pointerDown;
  }
  private panning: { x: number; y: number } | null = null;
  private spaceHeld = false;
  /** Caps Lock 开着：图形光标换成十字（精确模式，见 tools/cursors.ts） */
  private capsLock = false;
  private cursor = 'default';
  /** 最后一次指针事件的位置，按下或松开修饰键时用它把新的修饰键状态告诉工具 */
  private lastPointer: { clientX: number; clientY: number; button: number } | null = null;
  private pointerId: number | null = null;
  /** 这次按下是在标尺或辅助线上：拖动交给 editor.guides，不交给工具 */
  private guideDrag = false;
  /** 触屏、触控笔按住不动时弹右键菜单（平板上没有右键）：计时器和按下的位置 */
  private longPress: { timer: ReturnType<typeof setTimeout>; x: number; y: number } | null = null;
  /** 长按刚弹过菜单：浏览器随后补发的 contextmenu（安卓上有）不再弹一次 */
  private longPressShownAt = 0;

  constructor(
    private readonly element: HTMLCanvasElement,
    private readonly editor: Editor,
  ) {
    const options = { signal: this.abort.signal };
    element.addEventListener('pointerdown', this.onPointerDown, options);
    element.addEventListener('pointermove', this.onPointerMove, options);
    element.addEventListener('pointerup', this.onPointerUp, options);
    element.addEventListener('pointercancel', this.onPointerUp, options);
    element.addEventListener('pointerleave', () => this.editor.setHover(null), options);
    element.addEventListener('dblclick', this.onDoubleClick, options);
    element.addEventListener('mousedown', this.onMouseDown, options);
    element.addEventListener('wheel', this.onWheel, { ...options, passive: false });
    // Safari 的触控板捏合不发 Ctrl + 滚轮，发的是它自己的手势事件；不接的话捏合会把整个网页放大
    element.addEventListener('gesturestart', this.onGestureStart, options);
    element.addEventListener('gesturechange', this.onGestureChange, options);
    element.addEventListener('gestureend', this.onGestureEnd, options);
    element.addEventListener('contextmenu', this.onContextMenu, options);
    window.addEventListener('keydown', this.onKeyDown, options);
    window.addEventListener('keyup', this.onKeyUp, options);
    window.addEventListener(
      'blur',
      () => {
        this.spaceHeld = false;
        // 拖到一半切到别的程序：松手事件可能收不到，当成取消
        this.cancelDrag();
      },
      options,
    );
  }

  dispose(): void {
    this.clearLongPress();
    this.abort.abort();
  }

  setCursor(cursor: string): void {
    this.cursor = cursor;
    this.applyCursor();
  }

  private applyCursor(): void {
    const tool = preciseCursor(this.cursor, this.capsLock);
    this.element.style.cursor = this.panning ? 'grabbing' : this.spaceHeld ? 'grab' : tool;
  }

  /**
   * 键盘、鼠标事件上都读得到 Caps Lock 现在是开是关（没有单独的"按下了 Caps Lock"事件可听，
   * 按一下以后要等下一个事件才知道，所以每个事件都看一眼）。变了就换光标
   */
  private readCapsLock(event: KeyboardEvent | PointerEvent | MouseEvent): void {
    const on = event.getModifierState?.('CapsLock') ?? false;
    if (on === this.capsLock) return;
    this.capsLock = on;
    this.applyCursor();
  }

  private info(event: PointerEvent | MouseEvent): PointerInfo {
    this.readCapsLock(event);
    this.lastPointer = { clientX: event.clientX, clientY: event.clientY, button: event.button };
    return this.infoAt(event.clientX, event.clientY, event, event.button);
  }

  private infoAt(
    clientX: number,
    clientY: number,
    keys: { shiftKey: boolean; altKey: boolean; metaKey: boolean; ctrlKey: boolean },
    button: number,
  ): PointerInfo {
    const rect = this.element.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    return {
      x,
      y,
      world: this.editor.screenToWorld(x, y),
      shift: keys.shiftKey,
      alt: keys.altKey,
      mod: keys.metaKey || keys.ctrlKey,
      button,
      down: this.pointerDown,
      space: this.spaceHeld,
    };
  }

  /**
   * 拖动中按下或松开了修饰键：鼠标没动也要让工具按新的状态重算一次，
   * 比如拖到一半按下 Shift 立刻锁定方向，按下 Alt 立刻变成复制
   */
  private refreshModifiers(event: KeyboardEvent): void {
    const last = this.lastPointer;
    if (!last) return;
    const info = this.infoAt(last.clientX, last.clientY, event, last.button);
    if (this.guideDrag) this.editor.guides.move(info);
    else this.editor.tool.onPointerMove?.(info, this.editor);
    this.editor.requestRender();
  }

  private isCanvasFocus(target: EventTarget | null): boolean {
    return target === this.element || target === document.body || target === document.documentElement || !target;
  }

  /** 取消正在进行的拖动：工具撤回这次拖动的改动，之后的松手不再交给工具 */
  private cancelDrag(): boolean {
    if (!this.pointerDown) return false;
    this.pointerDown = false;
    if (this.pointerId !== null && this.element.hasPointerCapture(this.pointerId)) {
      this.element.releasePointerCapture(this.pointerId);
    }
    this.pointerId = null;
    if (this.guideDrag) {
      this.guideDrag = false;
      this.editor.guides.cancel();
      return true;
    }
    this.editor.tool.onCancel?.(this.editor);
    this.editor.requestRender();
    return true;
  }

  private onMouseDown = (event: MouseEvent): void => {
    // 文本编辑时键盘焦点在隐藏的输入框上。浏览器默认会在按下鼠标时把焦点移到画布，
    // 那样输入法就断开了，所以这里拦住默认行为
    if (this.editor.keyboardTarget) event.preventDefault();
  };

  /** 右键（Mac 上也是 Ctrl+单击、触控板双指轻点）：浏览器自己的菜单不要，换成界面层的菜单 */
  private onContextMenu = (event: MouseEvent): void => {
    event.preventDefault();
    if (performance.now() - this.longPressShownAt < LONG_PRESS_ECHO) return;
    if (this.pointerDown || this.panning) return;
    this.openContextMenu(event.clientX, event.clientY);
  };

  private openContextMenu(clientX: number, clientY: number): void {
    const handler = this.editor.contextMenuHandler;
    if (!handler) return;
    const rect = this.element.getBoundingClientRect();
    const info = this.editor.contextAt(clientX - rect.left, clientY - rect.top);
    this.editor.requestRender();
    handler({ ...info, clientX, clientY });
  }

  private clearLongPress(): void {
    if (!this.longPress) return;
    clearTimeout(this.longPress.timer);
    this.longPress = null;
  }

  /**
   * 触屏、触控笔按住 0.5 秒不动：先把这次按下交给工具的部分撤回（没挪动，等于什么都没做），再在按住的地方弹右键菜单，
   * 和右键点在那里一样（点在对象上先选中它）
   */
  private startLongPress(event: PointerEvent): void {
    this.clearLongPress();
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') return;
    const { clientX: x, clientY: y } = event;
    const timer = setTimeout(() => {
      this.longPress = null;
      if (!this.pointerDown) return;
      this.cancelDrag();
      this.longPressShownAt = performance.now();
      this.openContextMenu(x, y);
    }, LONG_PRESS_DELAY);
    this.longPress = { timer, x, y };
  }

  private onDoubleClick = (event: MouseEvent): void => {
    if (event.button !== 0) return;
    const rect = this.element.getBoundingClientRect();
    const guide = this.editor.guides.hit(event.clientX - rect.left, event.clientY - rect.top);
    if (guide?.kind === 'guide') {
      // 双击辅助线：输入精确的位置
      this.editor.guideEditHandler?.({ container: guide.container, id: guide.id });
      return;
    }
    this.editor.tool.onDoubleClick?.(this.info(event), this.editor);
    this.editor.requestRender();
  };

  private onPointerDown = (event: PointerEvent): void => {
    (this.editor.keyboardTarget ?? this.element).focus({ preventScroll: true });
    this.element.setPointerCapture(event.pointerId);
    if (event.button === 1 || (event.button === 0 && this.spaceHeld)) {
      this.panning = { x: event.clientX, y: event.clientY };
      this.applyCursor();
      event.preventDefault();
      return;
    }
    if (event.button !== 0) return;
    // Mac 上 Ctrl+单击是右键：接着会来 contextmenu 事件，这里不交给工具
    if (event.ctrlKey && !event.metaKey && IS_MAC) return;
    this.pointerDown = true;
    this.pointerId = event.pointerId;
    const info = this.info(event);
    // 标尺上随时能拖出辅助线；已有的辅助线用选择工具拖（选区的控制柄优先）
    const guide = this.editor.guides.hit(info.x, info.y);
    const usable =
      guide?.kind === 'ruler' ||
      (guide?.kind === 'guide' &&
        this.editor.tool.id === 'select' &&
        !this.editor.overlayLayer?.hitHandle(info.x, info.y));
    if (guide && usable) {
      this.guideDrag = true;
      this.editor.guides.begin(guide, info);
      return;
    }
    this.editor.guides.clearSelection();
    this.editor.tool.onPointerDown?.(info, this.editor);
    this.editor.requestRender();
    this.startLongPress(event);
  };

  private onPointerMove = (event: PointerEvent): void => {
    // 按住时手指挪远了：是在拖，不是长按
    const press = this.longPress;
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > LONG_PRESS_SLOP) this.clearLongPress();
    if (this.panning) {
      this.editor.panBy(event.clientX - this.panning.x, event.clientY - this.panning.y);
      this.panning = { x: event.clientX, y: event.clientY };
      return;
    }
    const info = this.info(event);
    if (this.guideDrag) {
      this.editor.guides.move(info);
      return;
    }
    if (!this.pointerDown) {
      // 停在标尺或辅助线上：指针变成双箭头，不再交给工具（也就不画悬停高亮）
      const cursor = this.editor.guides.cursorAt(info.x, info.y);
      if (cursor && (this.editor.tool.id === 'select' || this.editor.guides.hit(info.x, info.y)?.kind === 'ruler')) {
        this.element.style.cursor = cursor;
        this.editor.setHover(null);
        return;
      }
      this.applyCursor();
    }
    this.editor.tool.onPointerMove?.(info, this.editor);
    if (this.pointerDown) this.editor.requestRender();
  };

  private onPointerUp = (event: PointerEvent): void => {
    this.clearLongPress();
    if (this.element.hasPointerCapture(event.pointerId)) this.element.releasePointerCapture(event.pointerId);
    if (this.panning) {
      this.panning = null;
      this.applyCursor();
      return;
    }
    if (!this.pointerDown) return;
    this.pointerDown = false;
    this.pointerId = null;
    if (this.guideDrag) {
      this.guideDrag = false;
      this.editor.guides.end(this.info(event));
      return;
    }
    this.editor.tool.onPointerUp?.(this.info(event), this.editor);
    this.editor.requestRender();
  };

  private onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const rect = this.element.getBoundingClientRect();
    if (event.ctrlKey || event.metaKey) {
      // 手势事件已经在缩放了（个别 Safari 版本两种事件都发），不再按滚轮缩放一遍
      if (this.gestureScale !== null) return;
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const zoom = wheelZoom(event);
      if (zoom.smooth) this.editor.smoothZoomAt(x, y, zoom.factor);
      else this.editor.zoomAt(x, y, zoom.factor, true);
    } else {
      const unit = event.deltaMode === 1 ? 16 : 1;
      this.editor.panBy(-event.deltaX * unit, -event.deltaY * unit);
    }
  };

  /** Safari 的捏合手势进行中时，上一个事件的累计比例；没在捏合时是 null */
  private gestureScale: number | null = null;

  private onGestureStart = (event: Event): void => {
    event.preventDefault();
    this.gestureScale = 1;
  };

  private onGestureChange = (event: Event): void => {
    event.preventDefault();
    const gesture = event as Event & Partial<SafariGesture>;
    const factor = gestureZoom(this.gestureScale ?? 1, gesture.scale);
    this.gestureScale = gesture.scale !== undefined && gesture.scale > 0 ? gesture.scale : this.gestureScale;
    if (factor === 1) return;
    const rect = this.element.getBoundingClientRect();
    // 手势的中心（两个手指中间）；个别情况没有坐标时按画布中心
    const x = (gesture.clientX ?? rect.left + rect.width / 2) - rect.left;
    const y = (gesture.clientY ?? rect.top + rect.height / 2) - rect.top;
    this.editor.zoomAt(x, y, factor, true);
  };

  private onGestureEnd = (event: Event): void => {
    event.preventDefault();
    this.gestureScale = null;
  };

  private onKeyDown = (event: KeyboardEvent): void => {
    this.readCapsLock(event);
    // 图片上存在临时像素选区时，Ctrl/Cmd+D 按修图习惯优先取消选区（而不是原地复制整张图片图层或触发浏览器书签）；
    // 即使焦点刚停留在容差滑块或复选框上也放行，只有真正在文本输入框里打字时才不拦截
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.code === 'KeyD' &&
      this.editor.pixelSelection.current !== null &&
      !isTextInput(event.target)
    ) {
      this.editor.commands.run('image.selection.clear');
      event.preventDefault();
      return;
    }
    if (isEditable(event.target) || (event.isComposing && !event.ctrlKey && !event.metaKey)) return;
    const target = this.editor.keyboardTarget;
    if (target) {
      // 正在编辑文字，但焦点跑到了别处（比如刚点过属性面板里的按钮）。
      // 这时按键应该继续进到文字里，而不是触发"按 V 切换工具"这类快捷键。
      // 先把焦点还给输入框；浏览器会把这次按键产生的字符送到新的焦点上。
      if (!isModifier(event.key)) target.focus({ preventScroll: true });
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        (event.code === 'KeyV' || event.key.toLowerCase() === 'v')
      ) {
        // 本次 keydown 没派发到 textarea 上，主动通知文字工具准备按纯文字粘贴
        this.editor.commands.run('text.pastePlain', { waitNative: true });
      }
      return;
    }
    if (this.pointerDown) {
      if (event.key === 'Escape') {
        this.cancelDrag();
        event.preventDefault();
        return;
      }
      if (isModifier(event.key)) {
        this.refreshModifiers(event);
        return;
      }
    } else if (isModifier(event.key)) {
      // 没在拖动时按下 Alt：悬停的工具要知道（按住 Alt 测距）
      this.refreshModifiers(event);
    }
    if ((event.key === 'Delete' || event.key === 'Backspace') && this.editor.guides.removeSelected()) {
      event.preventDefault();
      return;
    }
    if (event.key === ' ') {
      if (!this.spaceHeld) {
        this.spaceHeld = true;
        // 拖动中按下空格：让工具挪动正在画的东西；没在拖动时是抓手
        if (this.pointerDown) this.refreshModifiers(event);
        else this.applyCursor();
      }
      event.preventDefault();
      return;
    }
    // 回车只在焦点在画布上（或者没有焦点）时当快捷键：焦点在面板按钮上时回车是按下按钮；
    // Tab 绑定到快速显示/隐藏侧栏时，只要不在输入框或对话框/弹出菜单里就可以直接触发
    const plain = !event.metaKey && !event.ctrlKey;
    if (event.key === 'Enter' && plain && !this.isCanvasFocus(event.target)) return;
    if (event.key === 'Tab' && plain) {
      const targetEl = event.target instanceof Element ? event.target : null;
      const inModal = Boolean(targetEl?.closest('.dialog, .dialog-backdrop, .menu-list, .color-picker, .font-list'));
      if (inModal) return;
      const tabBinding = this.editor.keymap.match(event);
      if (tabBinding?.command !== 'dock.toggleSidebars' && !this.isCanvasFocus(event.target)) return;
    }
    if (this.editor.tool.onKeyDown?.(event, this.editor)) {
      event.preventDefault();
      this.editor.requestRender();
      return;
    }
    const binding = this.editor.keymap.match(event);
    if (binding) {
      const ran = this.editor.commands.run(binding.command, binding.args);
      // 拷贝/粘贴图层样式（Ctrl+Shift+C / Ctrl+Shift+V）与浏览器检查元素、纯文本粘贴同键：
      // 即使当前不可用（比如还没拷贝样式）也要拦下默认行为，避免误触发系统粘贴或开发者工具
      if (ran || binding.command === 'edit.copyProperties' || binding.command === 'edit.pasteProperties') {
        event.preventDefault();
      }
    }
  };

  private onKeyUp = (event: KeyboardEvent): void => {
    this.readCapsLock(event);
    if (isModifier(event.key)) this.refreshModifiers(event);
    if (event.key === ' ') {
      this.spaceHeld = false;
      if (this.pointerDown) this.refreshModifiers(event);
      this.applyCursor();
    }
  };
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

function isModifier(key: string): boolean {
  return key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta';
}

/** 焦点在输入框里时，快捷键不应该生效 */
function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

/** 只有真正在输入文字的控件（排除 range / checkbox / radio / button）才算文本输入 */
function isTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.tagName === 'TEXTAREA') return true;
  if (target.tagName !== 'INPUT') return false;
  const type = (target as HTMLInputElement).type.toLowerCase();
  return !['range', 'checkbox', 'radio', 'button', 'submit', 'reset', 'color'].includes(type);
}

/** 鼠标滚轮一格放大多少倍（Figma、Illustrator 差不多是这个量） */
/** Safari 的手势事件（GestureEvent，只有 Safari 有，TypeScript 的 DOM 类型里没有） */
interface SafariGesture {
  /** 从手势开始到现在两个手指距离的比例，开始时是 1 */
  scale: number;
  clientX: number;
  clientY: number;
}

/**
 * Safari 捏合时这一下缩放多少：事件给的是从手势开始累计的比例，这一下是它和上一个事件的比。
 * 比例不正常（不是正数、不是有限数）时不缩放；一下最多 4 倍，防止个别事件跳得太远
 */
export function gestureZoom(previous: number, scale: number | undefined): number {
  if (scale === undefined || !Number.isFinite(scale) || scale <= 0 || !(previous > 0)) return 1;
  return Math.min(4, Math.max(1 / 4, scale / previous));
}

export const WHEEL_ZOOM_STEP = 1.2;
/** 按像素算的滚动量超过这么多就当成鼠标滚轮的一格（触控板捏合每个事件只有零点几到十来个像素） */
const WHEEL_NOTCH_THRESHOLD = 40;

/**
 * 按住 ⌘ / Ctrl 滚动时缩放多少、要不要平滑过渡：
 * - 触控板双指捏合在浏览器里也是 Ctrl + 滚轮，每个事件的量小而密：按量直接缩放，跟手（以前就是这样）；
 * - 鼠标滚轮一格的量大（按像素是几十到一百多，按行是三行左右）：以前按量算，一格就放大 2.7 倍、一下跳过去。
 *   现在按格数算，每格 1.2 倍，一次最多算 4 格（快速甩滚轮时不至于一下飞出去），交给编辑器平滑过渡
 */
export function wheelZoom(event: Pick<WheelEvent, 'deltaY' | 'deltaMode'>): { factor: number; smooth: boolean } {
  const { deltaY, deltaMode } = event;
  if (deltaY === 0) return { factor: 1, smooth: false };
  if (deltaMode === 0 && Math.abs(deltaY) < WHEEL_NOTCH_THRESHOLD) {
    return { factor: Math.exp(-deltaY * 0.01), smooth: false };
  }
  // 按行（Firefox 一格三行）、按页（一格一页），或者按像素（一格大约 100）
  const notches = deltaMode === 1 ? Math.abs(deltaY) / 3 : deltaMode === 2 ? Math.abs(deltaY) : Math.abs(deltaY) / 100;
  const count = Math.min(4, Math.max(0.5, notches));
  return { factor: Math.pow(WHEEL_ZOOM_STEP, -Math.sign(deltaY) * count), smooth: true };
}
