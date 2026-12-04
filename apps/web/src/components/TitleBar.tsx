import { Play } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ViewMode } from '@shiba/editor';
import appIconUrl from '../assets/app-icon.png';
import { switchCenter, useCenterColumn } from '../dock/center-column';
import { useEditor, useEditorState } from '../editor/context';
import { MenuBar } from '../menus/MenuBar';
import { IconButton } from '../ui/controls';
import { formatShortcut } from '../ui/shortcut';
import { ExportMenu } from './ExportMenu';
import { WindowControls } from './WindowControls';

const VIEW_MODES: ViewMode[] = ['canvas', 'slides'];
/** 鼠标离开标题栏左边以后多久把菜单各栏收回去 */
const MENU_HIDE_DELAY = 400;

/**
 * 窗口最顶上的标题栏（42px 高）：
 * 左侧是应用图标（不写名字，窗口标题里有）和"新建"按钮。鼠标移到标题栏左边那一块（图标、新建按钮和各栏展开以后占的地方，
 * 各栏没展开时透明地占着那里，见 styles.css 的 .menubar-full），或者用 Tab 键移进来、在触屏上点一下时，菜单各栏在新建按钮右边展开，
 * 离开一会儿、菜单都关了以后收回去（见 menus/MenuBar.tsx）；中间是窗口拖动空白区（打开的项目的标签条在画布上面，见 DocTabs.tsx）；
 * "画布 / 幻灯片"切换放在中间一栏（画布那一栏）的正上方，左右两栏变宽变窄时跟着挪，不压到菜单和右边的按钮；
 * 右侧是演示、导出（鼠标停上去弹出导出菜单，见 ExportMenu.tsx），以及 Windows 窗口控制按钮（主题和语言在"设置"里，见 menus/SettingsDialog.tsx；缩放在画布底下的状态栏里，见 CanvasStatusBar.tsx）；
 * macOS 上左边给系统红绿灯让出位置（styles.css 按 html[data-desktop='darwin'] 设 padding-left）。
 */
export function TitleBar(props: { onPlay: () => void }): ReactNode {
  const { t } = useTranslation();
  const editor = useEditor();
  const viewMode = useEditorState((s) => s.viewMode);
  const column = useCenterColumn();
  const barRef = useRef<HTMLDivElement>(null);
  const switchRef = useRef<HTMLDivElement>(null);
  /** 切换按钮的中心（标题栏里的横坐标）；还没量好时是 null，先不显示 */
  const [switchX, setSwitchX] = useState<number | null>(null);
  /** 鼠标在标题栏左边（或者焦点在里面）：菜单各栏展开 */
  const [hovering, setHovering] = useState(false);
  /** 开着某一栏的菜单：鼠标挪到菜单里、子菜单里也不收 */
  const [menuOpen, setMenuOpen] = useState(false);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reveal = (): void => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = null;
    setHovering(true);
  };
  const conceal = (): void => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => setHovering(false), MENU_HIDE_DELAY);
  };
  const startRef = useRef<HTMLDivElement>(null);
  // 点到外面就收：触屏上手指抬起来就算"离开"了，不能靠离开来收，只能靠点外面
  useEffect(() => {
    if (!hovering) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (target instanceof Node && startRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest('.menu-list')) return;
      if (hideTimer.current) clearTimeout(hideTimer.current);
      setHovering(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [hovering]);
  useEffect(
    () => () => {
      if (hideTimer.current) clearTimeout(hideTimer.current);
    },
    [],
  );
  const onMenuOpenChange = useCallback((open: boolean) => setMenuOpen(open), []);

  useLayoutEffect(() => {
    const bar = barRef.current;
    const toggle = switchRef.current;
    if (!bar || !toggle) return;
    const place = (): void => {
      if (!column) return setSwitchX(null);
      const box = bar.getBoundingClientRect();
      // 左边到菜单栏展开以后的右端为止（展开的各栏浮在标题栏上，平时藏着也量得到），右边到演示按钮为止，各留 12 像素
      const menus = bar.querySelector('.menubar')?.getBoundingClientRect();
      const full = bar.querySelector('.menubar-full')?.getBoundingClientRect();
      const controls = bar.querySelector('.titlebar-controls')?.getBoundingClientRect();
      const minLeft = Math.max(menus ? menus.right : box.left, full ? full.right : box.left) + 12;
      const maxRight = (controls ? controls.left : box.right) - 12;
      setSwitchX(switchCenter(column, toggle.offsetWidth, minLeft, maxRight) - box.left);
    };
    place();
    // 菜单换语言、窗口变宽变窄时菜单和右边按钮的位置也会变；
    const observer = new ResizeObserver(place);
    observer.observe(bar);
    for (const part of bar.querySelectorAll('.menubar, .menubar-full, .titlebar-controls')) observer.observe(part);
    return () => observer.disconnect();
  }, [column]);

  return (
    <div className="titlebar" ref={barRef}>
      <div
        ref={startRef}
        className="titlebar-start"
        onPointerEnter={reveal}
        onPointerLeave={(event) => {
          if (event.pointerType === 'mouse') conceal();
        }}
        onFocus={reveal}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) conceal();
        }}
      >
        <div className="brand" title="ShibaDesign">
          <img className="brand-mark" src={appIconUrl} alt="" aria-hidden="true" draggable={false} />
        </div>
        <MenuBar expanded={hovering || menuOpen} onOpenChange={onMenuOpenChange} />
      </div>

      <div className="titlebar-drag" />

      <div
        ref={switchRef}
        className="segmented segmented-small titlebar-view-switch"
        role="tablist"
        aria-label={t('view.label')}
        style={switchX === null ? { visibility: 'hidden' } : { left: switchX }}
      >
        {VIEW_MODES.map((mode) => (
          <button
            key={mode}
            type="button"
            role="tab"
            aria-selected={viewMode === mode}
            className={viewMode === mode ? 'is-active' : ''}
            onClick={() => editor.commands.run('view.setMode', mode)}
          >
            {t(`view.${mode}`)}
          </button>
        ))}
      </div>

      <div className="titlebar-controls">
        <IconButton title={`${t('present.play')} (${formatShortcut('mod+enter')})`} onClick={props.onPlay}>
          <Play size={15} />
        </IconButton>
        <ExportMenu />
      </div>

      <WindowControls />
    </div>
  );
}
