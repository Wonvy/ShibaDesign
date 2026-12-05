import { toHex, type Color } from '@shiba/core';
import { EYEDROPPER_CURSOR, type Editor } from '@shiba/editor';

/**
 * 在画布上点一下取色：没有浏览器吸管（`EyeDropper`，只有 Chromium 内核有）的 Safari、Firefox 用它。
 * 取的是场景画出来的颜色（`editor.sampleColorAt`），叠加层的选区框、参考线不算。
 *
 * 开始以后画布上的指针变成吸管（和吸管工具一样，见 editor 的 cursors.ts），旁边一个小圆片跟着显示指针下面的颜色；在画布上按下就取这个颜色，
 * 按 Esc 或点画布外面（`keep` 里的元素除外，比如取色器自己）就取消。按下这一下不传给编辑器，不会改选区。
 * @returns 停止取色的函数（不回调）
 */
export function sampleFromCanvas(
  editor: Editor,
  done: (color: Color | null) => void,
  keep: () => HTMLElement | null,
): () => void {
  const host = editor.container;
  if (!host) {
    done(null);
    return () => undefined;
  }
  host.classList.add('is-sampling-color');
  // 光标在样式表里按这个变量取（画布和上面盖着的那几层都要改，所以走类名加变量）
  host.style.setProperty('--sampling-cursor', EYEDROPPER_CURSOR);
  const loupe = document.createElement('div');
  loupe.className = 'color-sample-loupe';
  loupe.hidden = true;
  document.body.appendChild(loupe);
  let frame = 0;
  let finished = false;

  const at = (e: PointerEvent): Color | null => {
    const box = host.getBoundingClientRect();
    const x = e.clientX - box.left;
    const y = e.clientY - box.top;
    if (x < 0 || y < 0 || x >= box.width || y >= box.height) return null;
    return editor.sampleColorAt(x, y);
  };
  const inside = (target: EventTarget | null): boolean => target instanceof Node && host.contains(target);

  const stop = (): void => {
    if (finished) return;
    finished = true;
    cancelAnimationFrame(frame);
    host.classList.remove('is-sampling-color');
    host.style.removeProperty('--sampling-cursor');
    loupe.remove();
    window.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('pointermove', onMove, true);
    window.removeEventListener('keydown', onKey, true);
  };
  const finish = (color: Color | null): void => {
    if (finished) return;
    stop();
    done(color);
  };

  const onDown = (e: PointerEvent): void => {
    if (inside(e.target)) {
      // 这一下是取色用的，不能让编辑器当成点选
      e.preventDefault();
      e.stopImmediatePropagation();
      finish(at(e));
      return;
    }
    const own = keep();
    if (own && e.target instanceof Node && own.contains(e.target)) return;
    finish(null);
  };
  const onMove = (e: PointerEvent): void => {
    cancelAnimationFrame(frame);
    if (!inside(e.target)) {
      loupe.hidden = true;
      return;
    }
    const { clientX, clientY } = e;
    frame = requestAnimationFrame(() => {
      const color = at(e);
      if (!color) {
        loupe.hidden = true;
        return;
      }
      loupe.hidden = false;
      loupe.style.left = `${clientX + 14}px`;
      loupe.style.top = `${clientY + 14}px`;
      loupe.style.background = toHex(color);
      loupe.title = toHex(color).toUpperCase();
    });
  };
  const onKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape') return;
    // 只取消取色，取色器还开着；编辑器也不要把它当成取消选择
    e.preventDefault();
    e.stopImmediatePropagation();
    finish(null);
  };

  window.addEventListener('pointerdown', onDown, true);
  window.addEventListener('pointermove', onMove, true);
  window.addEventListener('keydown', onKey, true);
  return stop;
}
