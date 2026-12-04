import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type RefObject } from 'react';

/** 鼠标离开按钮和弹出的东西以后多久收回去：从按钮挪到弹出的菜单上要经过一点空隙 */
export const HOVER_HIDE_DELAY = 300;

export interface HoverPopup {
  open: boolean;
  /** 打开时是不是用键盘点的（菜单要把焦点放到第一项上） */
  viaKeyboard: boolean;
  show(viaKeyboard?: boolean): void;
  close(): void;
  /** 放在把按钮和弹出的东西都包住的那个元素上：鼠标进来就开，离开一会儿就收（触屏不算，触屏靠点） */
  hoverProps: {
    onPointerEnter(event: PointerEvent): void;
    onPointerLeave(event: PointerEvent): void;
  };
  /** 按钮的点击：鼠标点时开着就留着（停上去时已经开了），键盘（detail 是 0）时开关 */
  onTriggerClick(event: MouseEvent): void;
}

/**
 * 鼠标停上去就弹出来的按钮（标题栏的导出、工具栏的"更多"）：停上去开，离开一会儿收；
 * 点一下也能开（触屏、键盘），点外面、按 Esc 关掉。root 是包住按钮和弹出的东西的那个元素
 */
export function useHoverPopup(root: RefObject<HTMLElement | null>): HoverPopup {
  const [open, setOpen] = useState(false);
  const [viaKeyboard, setViaKeyboard] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancel = (): void => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const close = (): void => {
    cancel();
    setOpen(false);
  };
  const show = (keyboard = false): void => {
    cancel();
    setViaKeyboard(keyboard);
    setOpen(true);
  };

  useEffect(() => cancel, []);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: globalThis.PointerEvent): void => {
      if (event.target instanceof Node && root.current?.contains(event.target)) return;
      // 弹出来的菜单的子菜单不一定在 root 里面
      if (event.target instanceof Element && event.target.closest('.menu-list')) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return {
    open,
    viaKeyboard,
    show,
    close,
    hoverProps: {
      onPointerEnter(event) {
        if (event.pointerType === 'mouse') show();
      },
      onPointerLeave(event) {
        if (event.pointerType !== 'mouse') return;
        cancel();
        timer.current = setTimeout(() => setOpen(false), HOVER_HIDE_DELAY);
      },
    },
    onTriggerClick(event) {
      if (event.detail === 0 && open) close();
      else show(event.detail === 0);
    },
  };
}
