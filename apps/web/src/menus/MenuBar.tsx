import { FilePlus2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { openFileDialog } from '../components/FileMenu';
import { useEditor } from '../editor/context';
import { selectionContext } from './context';
import { MENU_BAR } from './definitions';
import { buildMenu, type MenuContext } from './model';
import { MenuList } from './MenuList';

/**
 * 顶部菜单栏：文件、编辑、对象、文字、视图、窗口、帮助。平时只显示一个"新建"按钮，各栏藏着；
 * 鼠标移到标题栏左边那一块（应用图标、新建按钮和各栏展开以后占的地方，见 TitleBar.tsx）时各栏在新建按钮右边展开（expanded），
 * 浮在标题栏上、不挤动别的东西。触屏上点一下那一块也会展开。
 * 打开一栏以后，鼠标移到别的栏上直接切过去（和系统菜单栏一样）；开着菜单时 onOpenChange 告诉标题栏别把各栏收回去
 */
export function MenuBar(props: { expanded: boolean; onOpenChange: (open: boolean) => void }): ReactNode {
  const { expanded, onOpenChange } = props;
  const editor = useEditor();
  const { t } = useTranslation();
  const [open, setOpen] = useState<string | null>(null);
  const [ctx, setCtx] = useState<MenuContext | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const keyboard = useRef(false);

  const show = (id: string | null, viaKeyboard = false): void => {
    keyboard.current = viaKeyboard;
    setOpen(id);
    setCtx(id ? selectionContext(editor) : null);
  };

  useEffect(() => onOpenChange(open !== null), [open, onOpenChange]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      if (event.target instanceof Element && event.target.closest('.menu-list')) return;
      setOpen(null);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('blur', () => setOpen(null), { once: true });
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [open]);

  return (
    <div className="menubar" ref={rootRef} role="menubar">
      {/* 以前这里是 ☰（点开是一个菜单，每一栏是子菜单）；各栏改成鼠标移过来就展开以后，这个位置放"新建" */}
      <button
        type="button"
        className="menu-trigger menubar-new"
        title={t('file.new')}
        aria-label={t('file.new')}
        onClick={() => openFileDialog('new')}
      >
        <FilePlus2 size={16} />
      </button>
      <div className={`menubar-full${expanded ? ' is-revealed' : ''}`}>
        {MENU_BAR.map((bar, index) => (
          <div key={bar.id} className="menubar-item">
            <button
              type="button"
              role="menuitem"
              className={`menubar-button${open === bar.id ? ' is-active' : ''}`}
              aria-haspopup="menu"
              aria-expanded={open === bar.id}
              onClick={() => show(open === bar.id ? null : bar.id)}
              onMouseEnter={() => {
                if (open && open !== bar.id) show(bar.id);
              }}
              onKeyDown={(event) => {
                if (event.key === 'ArrowDown') {
                  event.preventDefault();
                  show(bar.id, true);
                } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
                  const next =
                    MENU_BAR[(index + (event.key === 'ArrowRight' ? 1 : -1) + MENU_BAR.length) % MENU_BAR.length]!;
                  event.preventDefault();
                  (
                    event.currentTarget.parentElement?.parentElement?.children[MENU_BAR.indexOf(next)]
                      ?.firstElementChild as HTMLElement | null
                  )?.focus();
                  if (open) show(next.id, true);
                }
              }}
            >
              {t(bar.labelKey)}
            </button>
            {open === bar.id && ctx && (
              <MenuList
                entries={buildMenu(bar.id, ctx)}
                ctx={ctx}
                onDone={() => setOpen(null)}
                autoFocus={keyboard.current}
                className="menubar-popover"
              />
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
