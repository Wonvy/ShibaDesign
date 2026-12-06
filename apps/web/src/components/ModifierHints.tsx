import { useEffect, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { DragHint, Editor } from '@shiba/editor';
import { formatShortcut } from '../ui/shortcut';

/** 每一种拖动能按的修饰键和它的作用（语言包 hint.*），最后都加上 Esc 取消 */
const HINTS: Record<DragHint, readonly [key: string, label: string][]> = {
  move: [
    ['shift', 'hint.lockDirection'],
    ['alt', 'hint.duplicate'],
    ['mod', 'hint.noSnap'],
  ],
  resize: [
    ['shift', 'hint.proportional'],
    ['alt', 'hint.fromCenter'],
    ['mod', 'hint.noSnapFixed'],
  ],
  rotate: [['shift', 'hint.rotateStep']],
  marquee: [
    ['shift', 'hint.addToSelection'],
    ['alt', 'hint.removeFromSelection'],
    ['mod', 'hint.deepSelect'],
    [' ', 'hint.moveMarquee'],
  ],
  corner: [['alt', 'hint.singleCorner']],
  draw: [
    ['shift', 'hint.square'],
    ['alt', 'hint.fromCenter'],
    [' ', 'hint.moveShape'],
  ],
  line: [
    ['shift', 'hint.angle45'],
    ['alt', 'hint.fromCenter'],
  ],
  pen: [
    ['shift', 'hint.angle45'],
    ['alt', 'hint.breakHandles'],
    [' ', 'hint.moveAnchor'],
  ],
  anchor: [
    ['shift', 'hint.angle45'],
    ['alt', 'hint.breakHandles'],
    [' ', 'hint.moveAnchor'],
  ],
  'magic-wand': [
    ['shift', 'hint.addToSelection'],
    ['alt', 'hint.removeFromSelection'],
  ],
  'quick-select': [
    ['alt', 'hint.removeFromSelection'],
    ['[', 'hint.brushSmaller'],
    [']', 'hint.brushBigger'],
  ],
  'clone-stamp': [
    ['alt', 'hint.cloneSample'],
    ['[', 'hint.brushSmaller'],
    [']', 'hint.brushBigger'],
  ],
  patch: [
    ['shift', 'hint.addToSelection'],
    ['alt', 'hint.removeFromSelection'],
  ],
  'spot-healing': [
    ['[', 'hint.brushSmaller'],
    [']', 'hint.brushBigger'],
  ],
  'mosaic-brush': [
    ['[', 'hint.brushSmaller'],
    [']', 'hint.brushBigger'],
  ],
};

/** 拖动中隔多久问一次在拖什么，毫秒 */
const POLL_MS = 60;

/** 只有修饰键时 formatShortcut 认不出（它把最后一段当主键），单独换成符号 */
function keyName(key: string): string {
  if (key === 'shift' || key === 'alt' || key === 'mod') return formatShortcut(`${key}+x`).replace(/\+?X$/, '');
  return formatShortcut(key);
}

/**
 * 拖动时画布底部的一行修饰键提示（"⇧ 锁定方向 · ⌥ 复制 · ⌘ 不吸附 · Esc 取消"），第一次用的人不用查文档。
 * 按下鼠标以后隔一小会儿问一次编辑器在拖什么（editor.dragHint），松手就收起；视图菜单里可以关
 */
export function ModifierHints(props: { editor: Editor; host: RefObject<HTMLElement | null> }): ReactNode {
  const { editor, host: hostRef } = props;
  const { t } = useTranslation();
  const [hint, setHint] = useState<DragHint | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let down = false;
    const tick = (): void => {
      const next = editor.view.modifierHints ? editor.dragHint : null;
      setHint((current) => (current === next ? current : next));
      timer = down || next ? setTimeout(tick, POLL_MS) : null;
    };
    const onDown = (): void => {
      down = true;
      if (!timer) timer = setTimeout(tick, POLL_MS);
    };
    const onUp = (): void => {
      down = false;
    };
    host.addEventListener('pointerdown', onDown, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onUp, true);
    return () => {
      if (timer) clearTimeout(timer);
      host.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onUp, true);
    };
  }, [editor, hostRef]);

  if (!hint) return null;
  const items = [...HINTS[hint], ['escape', 'hint.cancel'] as const];
  return (
    <div className="modifier-hints" role="status">
      {items.map(([key, label]) => (
        <span key={label} className="modifier-hint">
          <kbd>{keyName(key)}</kbd>
          {t(label)}
        </span>
      ))}
    </div>
  );
}
