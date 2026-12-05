import { solid } from '@shiba/core';
import { applyPropertiesFrom } from '../commands/properties';
import { EYEDROPPER_CURSOR } from './cursors';
import type { Tool } from './tool';

/**
 * 吸管（I）：取色。点画布上任何地方，把指针底下画出来的那个颜色填给选中的对象——
 * 点在图片、渐变上取到的也是那一点的颜色，不会把图片或者渐变整个搬过来（形状还是形状）。
 *
 * 按住 Alt 点一个对象是另一件事：把它的整个外观（填充、描边、不透明度、混合模式、圆角、文字样式）
 * 套到选中的对象上，这时候图片填充会照搬。没有选中的对象时两种都不做
 */
export function createEyedropperTool(): Tool {
  return {
    id: 'eyedropper',
    // 光标是吸管的样子（见 cursors.ts），一眼看得出现在是在取色
    cursor: EYEDROPPER_CURSOR,

    onPointerDown(e, editor) {
      if (editor.selection.length === 0) return;
      if (e.alt) {
        const source = editor.pickDeep(e.world);
        if (!source || editor.selection.includes(source.id)) return;
        applyPropertiesFrom(editor, source, false);
        return;
      }
      // 取的是画出来的颜色（和在画布上取色是同一套，editor.sampleColorAt），不是对象身上记着的填充
      const color = editor.sampleColorAt(e.x, e.y);
      if (!color) return;
      editor.updateSelection('eyedropper', (node) => ('fill' in node ? { fill: solid(color) } : null));
      editor.store.sealHistory();
    },
  };
}
