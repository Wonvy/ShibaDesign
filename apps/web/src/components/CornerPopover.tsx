import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditor, useSelectedNodes } from '../editor/context';
import { CornerFields, roundable } from '../panels/CornerFields';

/**
 * 双击画布上的圆角控件弹出的小面板：半径、四个角分开、样式、平滑度，和属性面板里那几项是同一个组件，
 * 改的是选中的对象。贴着双击的地方出来，点外面、按 Esc、选区变了时收起
 */
export function CornerPopover(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const nodes = useSelectedNodes();
  const [at, setAt] = useState<{ x: number; y: number; selection: string } | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    editor.cornerEditHandler = (point) => {
      const rect = editor.container?.getBoundingClientRect();
      setAt({ x: (rect?.left ?? 0) + point.x, y: (rect?.top ?? 0) + point.y, selection: editor.selection.join(',') });
    };
    return () => {
      editor.cornerEditHandler = null;
    };
  }, [editor]);

  useEffect(() => {
    if (!at) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (ref.current?.contains(event.target as Node)) return;
      setAt(null);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setAt(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [at]);

  const corners = roundable(nodes);
  if (!at || !corners || editor.selection.join(',') !== at.selection) return null;
  // 别伸出窗口：右边、下边放不下时往左、往上挪
  const left = Math.min(at.x + 12, window.innerWidth - 260);
  const top = Math.min(at.y + 12, window.innerHeight - 220);
  return (
    <div
      ref={ref}
      className="corner-popover"
      style={{ left: Math.max(8, left), top: Math.max(8, top) }}
      role="dialog"
      aria-label={t('prop.radius')}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <CornerFields editor={editor} nodes={corners} />
    </div>
  );
}
