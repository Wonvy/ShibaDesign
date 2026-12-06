import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Minus,
  PanelTop,
  PictureInPicture2,
  Plus,
  X,
} from 'lucide-react';
import { createPortal } from 'react-dom';
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CanvasHost } from '../components/CanvasHost';
import { CanvasStatusBar } from '../components/CanvasStatusBar';
import { DocTabs } from '../components/DocTabs';
import { useFontList } from '../components/FontPicker';
import { useEditor, useEditorState, useSelectedNodes } from '../editor/context';
import { openPanelMenu } from '../menus/context';
import { displayName } from '../names';
import { setCenterColumn } from './center-column';
import { useStripLabel } from './strip-label';
import {
  NO_PEEK,
  clickPanel,
  hoverPanel,
  initialPeek,
  keepPanel,
  leavePanels,
  pointerOutside,
  shownPanel,
  type PeekState,
} from './strip-peek';
import { beginTabPointer, useTabDrag } from './drag';
import {
  activateTab,
  bringToFront,
  closeTab,
  setGroupWeights,
  setZoneCollapsed,
  setZoneSize,
  updateFloating,
  type DockLayout,
  type FloatingWindow,
  type TabGroup,
  type ZoneId,
} from './layout';
import { i18n } from '../i18n';
import { openPopupWindow } from '../present/popup';
import { toast } from '../ui/toast';
import { getDockPanel } from './registry';
import { SaveWorkspaceHost } from './SaveWorkspaceDialog';
import { STRIP_PINNED_KEY, clampToViewport, getLayout, setLayout, useDockLayout } from './store';

/** 浮动窗贴边的距离 */
const SNAP = 8;
/** 一组里超过这么多个选项卡时，没在看的只显示图标 */
const CROWDED_TABS = 4;
/** 收起的停靠区那条细边的宽度；显示大图标时宽一些 */
const STRIP = 28;
const STRIP_LARGE = 40;
/** 鼠标停在收起的停靠区的图标上多久弹出那个面板（很快划过去的不弹） */
const HOVER_OPEN_DELAY = 100;
/** 已经有面板打开时，鼠标停到别的图标上多久才切换（免得从图标移向面板、或拖动滑块时擦过别的图标误切） */
const HOVER_SWITCH_DELAY = 220;
/** 鼠标离开图标条和弹出的面板多久收回去：从图标挪到面板上要经过一点空隙，不能一离开就收 */
const HOVER_CLOSE_DELAY = 300;

function readSavedStripPinned(zone: ZoneId): string | null | undefined {
  try {
    const raw = localStorage.getItem(STRIP_PINNED_KEY);
    if (!raw) return undefined;
    const map = JSON.parse(raw) as Record<string, unknown>;
    if (!(zone in map)) return undefined;
    const value = map[zone];
    return typeof value === 'string' || value === null ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeSavedStripPinned(zone: ZoneId, pinned: string | null): void {
  try {
    const raw = localStorage.getItem(STRIP_PINNED_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, string | null>) : {};
    map[zone] = pinned;
    localStorage.setItem(STRIP_PINNED_KEY, JSON.stringify(map));
  } catch {
    // 隐私模式等忽略
  }
}

/**
 * 工作区：左栏、画布（下面是下方停靠区）、右栏，以及浮在上面的浮动窗。
 * 每个停靠区里是几组选项卡，选项卡可以拖到别的组、拖出新组、拖到画布上变成浮动窗（见 drag.ts）
 */
export function DockHost(): ReactNode {
  const layout = useDockLayout();
  const viewMode = useEditorState((s) => s.viewMode);
  const centerRef = useRef<HTMLDivElement>(null);

  // 中间一栏的位置报给标题栏（"画布 / 幻灯片"切换放在它的正上方，见 center-column.ts）
  useEffect(() => {
    const element = centerRef.current;
    if (!element) return;
    const report = (): void => {
      const box = element.getBoundingClientRect();
      setCenterColumn({ left: box.left, width: box.width });
    };
    report();
    // 左右两栏拖宽拖窄、收起展开时中间一栏的宽度跟着变；窗口变大变小时位置也可能变
    const observer = new ResizeObserver(report);
    observer.observe(element);
    window.addEventListener('resize', report);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', report);
      setCenterColumn(null);
    };
  }, []);

  // 切到幻灯片视图时，幻灯片面板在某一组里但没在看的话切过去
  useEffect(() => {
    if (viewMode !== 'slides') return;
    const current = getLayout();
    for (const zone of ['left', 'right', 'bottom'] as const) {
      const group = current.zones[zone].groups.find((g) => g.tabs.includes('slides'));
      if (group && group.active !== 'slides') setLayout(activateTab(current, 'slides'));
    }
  }, [viewMode]);

  useEffect(() => {
    // 打开时窗口就很窄的话浮动窗也要折起来
    clampToViewport();
    window.addEventListener('resize', clampToViewport);
    return () => window.removeEventListener('resize', clampToViewport);
  }, []);

  const hideBottomNotesStrip =
    viewMode === 'canvas' &&
    layout.zones.bottom.collapsed &&
    layout.zones.bottom.groups.every((g) => g.tabs.every((tab) => tab === 'notes'));

  return (
    <div className="workspace dock-workspace">
      {!layout.hidden && !layout.sidebarsHidden && <DockZone zone="left" layout={layout} />}
      <div className="dock-center" ref={centerRef}>
        {/* 打开的几个项目的标签：跟着画布，在中间一栏的最上面；隐藏界面（⌘\）时和面板一起藏起来 */}
        {!layout.hidden && <DocTabs />}
        <CanvasHost />
        {!layout.hidden && !hideBottomNotesStrip && <DockZone zone="bottom" layout={layout} />}
        {/* 中间一栏最下面的状态栏（缩放这些看图的工具），和右栏的状态栏在同一行 */}
        {!layout.hidden && <CanvasStatusBar />}
      </div>
      {!layout.hidden && !layout.sidebarsHidden && <DockZone zone="right" layout={layout} />}
      {!layout.hidden && <FloatingLayer layout={layout} />}
      <DragOverlay />
      <SaveWorkspaceHost />
    </div>
  );
}

function DockZone({ zone, layout }: { zone: ZoneId; layout: DockLayout }): ReactNode {
  const { t } = useTranslation();
  const data = layout.zones[zone];
  const horizontal = zone === 'bottom';
  const ref = useRef<HTMLDivElement>(null);

  if (data.groups.length === 0) {
    // 空的停靠区不占地方，拖选项卡时边上有一条可以放的细边
    return <EmptyZone zone={zone} />;
  }

  if (data.collapsed) return <CollapsedZone zone={zone} layout={layout} />;

  const total = data.groups.reduce((sum, g) => sum + g.weight, 0) || 1;
  const style = horizontal ? { height: data.size } : { width: data.size };

  return (
    <div className={`dock-zone dock-zone-${zone}`} style={style}>
      <ZoneSplitter zone={zone} size={data.size} />
      <div className={`dock-groups${horizontal ? ' is-horizontal' : ''}`} data-dock-zone={zone} ref={ref}>
        {data.groups.map((group, index) => (
          <GroupWithSplitter
            key={group.id}
            zone={zone}
            group={group}
            index={index}
            flex={group.weight / total}
            container={ref}
          />
        ))}
      </div>
      {zone === 'right' && <RightDockStatusBar groups={data.groups} />}
    </div>
  );
}

/** 右侧停靠区共享底栏：属性、字体、检查共用同一个紧凑状态条 */
function RightDockStatusBar({ groups }: { groups: readonly TabGroup[] }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const nodes = useSelectedNodes();
  useEditorState((s) => s.docVersion);
  useEditorState((s) => s.activeArtboardId);
  useFontList(editor);

  const activeTab = groups.find((g) => g.active === 'text')?.active ?? groups[0]?.active ?? 'properties';
  const textNodes = nodes.filter((n) => n.type === 'text');
  const fontCount = editor.fonts.familyInfos().length;
  const bounds = editor.selectionBounds();
  const board = editor.activeArtboard;

  const left =
    activeTab === 'text'
      ? textNodes.length === 0
        ? t('dock.statusNoText')
        : textNodes.length === 1
          ? displayName(textNodes[0]!, t, editor.store)
          : t('dock.statusSelected', { count: textNodes.length })
      : nodes.length === 0
        ? t('dock.statusNoSelection')
        : nodes.length === 1
          ? displayName(nodes[0]!, t, editor.store)
          : t('dock.statusSelected', { count: nodes.length });

  const right =
    activeTab === 'text'
      ? t('dock.statusFontCount', { count: fontCount })
      : bounds
        ? `${Math.round(bounds.w)} × ${Math.round(bounds.h)}`
        : board
          ? displayName(board, t, editor.store)
          : '';

  return (
    <div className="dock-status-bar" role="status" aria-live="polite">
      <span className="dock-status-left" title={left}>
        {left}
      </span>
      {right && <span className="dock-status-right">{right}</span>}
    </div>
  );
}

/**
 * 收起的停靠区：一条图标（Photoshop 的做法，下方停靠区图标后面带名字），旁边临时展开的面板盖在画布上、不挤占画布，
 * 面板上有"固定展开"，把整个停靠区展开。两种打开方式（见 strip-peek.ts）：
 * - 鼠标停在图标上就弹出那个面板（不用点），离开图标条和面板一会儿就收回去；
 * - 点一下图标：这个图标高亮，面板固定显示，鼠标挪开、在画布上点别处都不收，
 *   再点一下这个图标（或者按 Esc、点面板上的 ×）才收。固定着的时候停到别的图标上临时换成它，
 *   鼠标挪开又回到固定的那个；在临时看的面板里点过（打字、拖滑块）就把它固定下来。
 * 触屏和键盘是点一下开、再点一下关。
 * 在细边上右键可以换成只显示面板的名字（左右两边竖着写，见 strip-label.ts），点到某个面板时还能把它展开
 */
function CollapsedZone({ zone, layout }: { zone: ZoneId; layout: DockLayout }): ReactNode {
  const { t } = useTranslation();
  const editor = useEditor();
  const labelMode = useStripLabel();
  const strip = labelMode === 'large' ? STRIP_LARGE : STRIP;
  const data = layout.zones[zone];
  const horizontal = zone === 'bottom';
  const tabs = data.groups.flatMap((g) => g.tabs);
  /** 固定着的、临时看着的分别是哪个面板，见 strip-peek.ts（首次启动右栏默认点开"属性"） */
  const [peek, setPeek] = useState<PeekState>(() => initialPeek(zone, tabs, readSavedStripPinned(zone)));
  const stripRef = useRef<HTMLDivElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const shown = shownPanel(peek, tabs);

  const firstRender = useRef(true);
  useEffect(() => {
    // 首次挂载不把默认态写死，用户真的点过/关过之后再记住
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    writeSavedStripPinned(zone, peek.pinned);
  }, [zone, peek.pinned]);

  const cancelOpen = (): void => {
    if (openTimer.current) clearTimeout(openTimer.current);
    openTimer.current = null;
  };

  const clearTimers = (): void => {
    cancelOpen();
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };
  useEffect(() => clearTimers, []);

  const close = (): void => {
    clearTimers();
    setPeek(NO_PEEK);
  };

  /**
   * 鼠标停到一个图标上：
   * - 正按着鼠标键（比如拖滑块、拉滚动条时滑出面板）不动，绝不误切；
   * - 已经在看的就是这个图标时只取消收回计时；
   * - 切到别的图标或从收起状态弹出都要等一会儿，离开这个图标或进入面板时立刻取消，免得划过去时误切。
   */
  const hoverOpen = (tab: string, buttons: number): void => {
    if (buttons !== 0) return;
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
    cancelOpen();
    if (tab === shown) return;
    const delay = shown ? HOVER_SWITCH_DELAY : HOVER_OPEN_DELAY;
    openTimer.current = setTimeout(() => {
      openTimer.current = null;
      setPeek((current) => hoverPanel(current, tab));
    }, delay);
  };

  /**
   * 鼠标离开图标条或面板：过一会儿收起来；固定着一个面板时只是回到它（临时看的那个收回去）。
   * 正按着键的时候（比如拖着滑块拖出了面板）不动
   */
  const hoverLeave = (event: ReactPointerEvent): void => {
    if (event.pointerType !== 'mouse') return;
    cancelOpen();
    if (event.buttons !== 0) return;
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = setTimeout(() => setPeek(leavePanels), HOVER_CLOSE_DELAY);
  };

  const hoverBack = (): void => {
    if (closeTimer.current) clearTimeout(closeTimer.current);
    closeTimer.current = null;
  };

  useEffect(() => {
    if (!shown) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target && (flyoutRef.current?.contains(target) || stripRef.current?.contains(target))) return;
      // 菜单、对话框这类浮在上面的东西里点不算外面
      if (target instanceof Element && target.closest('.menu-list, .dialog-backdrop')) return;
      // 固定着的面板在画布上点别处也不收（只把临时看的那个收回去）
      clearTimers();
      setPeek(pointerOutside);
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
  }, [shown]);

  const title = (tab: string): string => t(getDockPanel(tab)?.titleKey ?? tab);
  return (
    <>
      <div
        ref={stripRef}
        className={`dock-strip dock-strip-${zone}`}
        data-dock-strip={zone}
        style={horizontal ? { height: strip } : { width: strip }}
        onPointerEnter={hoverBack}
        onPointerLeave={hoverLeave}
        onContextMenu={(event) => {
          // 点到的是哪个面板（点在空白处时没有）
          const tab = (event.target as Element).closest<HTMLElement>('[data-dock-tab]')?.dataset.dockTab;
          openPanelMenu(event, editor, 'dock.strip', tab);
        }}
      >
        {data.groups.flatMap((group) =>
          group.tabs.map((tab) => {
            const Icon = getDockPanel(tab)?.icon ?? PanelTop;
            return (
              <button
                key={tab}
                type="button"
                className={`dock-strip-tab${shown === tab ? ' is-active' : ''}${
                  peek.pinned === tab ? ' is-pinned' : ''
                }${labelMode === 'icon' ? '' : ` is-${labelMode}`}`}
                data-dock-tab={tab}
                data-dock-group-id={group.id}
                aria-label={title(tab)}
                aria-pressed={peek.pinned === tab}
                onPointerEnter={(event) => {
                  if (event.pointerType === 'mouse') hoverOpen(tab, event.buttons);
                }}
                onPointerLeave={(event) => {
                  // 鼠标只是划过这个图标就离开：立刻取消待触发的切换
                  if (event.pointerType === 'mouse') cancelOpen();
                }}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  beginTabPointer(tab, event, {
                    onStart: clearTimers,
                    onClick: () => {
                      // 点一下固定住；已经固定着的再点一下收回去
                      clearTimers();
                      setPeek((current) => clickPanel(current, tab));
                    },
                  });
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    clearTimers();
                    setPeek((current) => clickPanel(current, tab));
                  }
                }}
              >
                {labelMode !== 'text' && <Icon size={labelMode === 'large' ? 22 : 16} />}
                {(horizontal || labelMode === 'text') && <span>{title(tab)}</span>}
              </button>
            );
          }),
        )}
      </div>
      {shown && (
        <div
          ref={flyoutRef}
          className={`dock-flyout dock-flyout-${zone}`}
          style={horizontal ? { height: data.size, bottom: strip } : { width: data.size, [zone]: strip }}
          role="dialog"
          aria-label={title(shown)}
          onPointerEnter={() => {
            // 鼠标从图标条划进面板：同时取消待触发的悬停切换和收回计时
            cancelOpen();
            hoverBack();
          }}
          onPointerLeave={hoverLeave}
          onWheel={cancelOpen}
          // 在面板里点过（打字、开下拉菜单、拖滑块）就把它固定下来，鼠标挪出去也不收
          onPointerDownCapture={() => {
            cancelOpen();
            setPeek((current) => keepPanel(current, tabs));
          }}
        >
          <div className="dock-tabs">
            <span className="dock-tab is-active">{title(shown)}</span>
            <div className="dock-tabs-fill" />
            <div className="dock-actions">
              <button
                type="button"
                className="dock-action"
                title={t('dock.expandZone')}
                aria-label={t('dock.expandZone')}
                onClick={() => {
                  close();
                  setLayout(activateTab(getLayout(), shown));
                }}
              >
                <PanelTop size={14} />
              </button>
              <button
                type="button"
                className="dock-action"
                title={t('dock.closePeek')}
                aria-label={t('dock.closePeek')}
                onClick={close}
              >
                <X size={14} />
              </button>
            </div>
          </div>
          <PanelBody id={shown} />
        </div>
      )}
    </>
  );
}

function EmptyZone({ zone }: { zone: ZoneId }): ReactNode {
  const drag = useTabDrag();
  if (!drag) return null;
  return <div className={`dock-strip dock-strip-${zone} is-drop`} data-dock-strip={zone} />;
}

function CollapseButton({ zone }: { zone: ZoneId }): ReactNode {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className="dock-action"
      title={t('dock.collapse')}
      aria-label={t('dock.collapse')}
      onClick={() => setLayout(setZoneCollapsed(getLayout(), zone, true))}
    >
      {zone === 'left' ? (
        <ChevronLeft size={14} />
      ) : zone === 'right' ? (
        <ChevronRight size={14} />
      ) : (
        <ChevronDown size={14} />
      )}
    </button>
  );
}

function GroupWithSplitter(props: {
  zone: ZoneId;
  group: TabGroup;
  index: number;
  flex: number;
  container: React.RefObject<HTMLDivElement | null>;
}): ReactNode {
  const { zone, group, index } = props;
  return (
    <>
      {index > 0 && <GroupSplitter zone={zone} index={index} container={props.container} />}
      <div className="dock-group" data-dock-group={group.id} style={{ flex: `${props.flex} 1 0` }}>
        <TabBar
          groupId={group.id}
          tabs={group.tabs}
          active={group.active}
          actions={index === 0 ? <CollapseButton zone={zone} /> : undefined}
        />
        <PanelBody id={group.active} />
      </div>
    </>
  );
}

/** 一排选项卡：点击切换，按住拖动，右键弹出选项卡的菜单 */
function TabBar(props: {
  groupId: string;
  tabs: readonly string[];
  active: string;
  actions?: ReactNode;
  onTitlePointerDown?: (event: ReactPointerEvent) => void;
}): ReactNode {
  const { t } = useTranslation();
  const editor = useEditor();
  // 一组里选项卡多（右栏默认有六个）时：没在看的只显示图标（名字在提示里），在看的显示图标和名字、占得宽一些
  const crowded = props.tabs.length > CROWDED_TABS;
  return (
    <div
      className={`dock-tabs${crowded ? ' is-crowded' : ''}`}
      data-dock-tabs={props.groupId}
      role="tablist"
      onPointerDown={props.onTitlePointerDown}
    >
      {props.tabs.map((tab) => {
        const def = getDockPanel(tab);
        const title = t(def?.titleKey ?? tab);
        const Icon = def?.icon ?? PanelTop;
        const active = tab === props.active;
        return (
          <button
            key={tab}
            type="button"
            role="tab"
            data-dock-tab={tab}
            aria-selected={active}
            aria-label={title}
            title={crowded && !active ? title : undefined}
            className={`dock-tab${active ? ' is-active' : ''}`}
            onPointerDown={(event) => {
              event.stopPropagation();
              beginTabPointer(tab, event);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') setLayout(activateTab(getLayout(), tab));
            }}
            onContextMenu={(event) => openPanelMenu(event, editor, 'dock.tab', tab)}
          >
            {crowded && <Icon size={14} />}
            {(!crowded || active) && <span className="dock-tab-label">{title}</span>}
          </button>
        );
      })}
      <div className="dock-tabs-fill" />
      {props.actions && (
        <div className="dock-actions" onPointerDown={(event) => event.stopPropagation()}>
          {props.actions}
        </div>
      )}
    </div>
  );
}

function PanelBody({ id }: { id: string }): ReactNode {
  const def = getDockPanel(id);
  if (!def) return null;
  const Component = def.component;
  return (
    <div className="dock-body" role="tabpanel">
      <Component />
    </div>
  );
}

/** 停靠区内侧的边：拖动改宽度（下方停靠区改高度），双击恢复默认 */
function ZoneSplitter({ zone, size }: { zone: ZoneId; size: number }): ReactNode {
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const start = zone === 'bottom' ? event.clientY : event.clientX;
    const element = event.currentTarget;
    element.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent): void => {
      const now = zone === 'bottom' ? e.clientY : e.clientX;
      const delta = zone === 'left' ? now - start : start - now;
      setLayout(setZoneSize(getLayout(), zone, size + delta));
    };
    const up = (): void => {
      element.removeEventListener('pointermove', move);
      element.removeEventListener('pointerup', up);
    };
    element.addEventListener('pointermove', move);
    element.addEventListener('pointerup', up);
  };
  return (
    <div
      className={`dock-splitter dock-splitter-${zone}`}
      role="separator"
      onPointerDown={onPointerDown}
      onDoubleClick={() =>
        setLayout(setZoneSize(getLayout(), zone, zone === 'bottom' ? 160 : zone === 'left' ? 236 : 284))
      }
    />
  );
}

/** 两组之间的分隔条：拖动改两组的比例 */
function GroupSplitter(props: {
  zone: ZoneId;
  index: number;
  container: React.RefObject<HTMLDivElement | null>;
}): ReactNode {
  const horizontal = props.zone === 'bottom';
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const container = props.container.current;
    if (!container) return;
    const groups = [...container.querySelectorAll<HTMLElement>(':scope > [data-dock-group]')];
    const sizes = groups.map((g) => (horizontal ? g.getBoundingClientRect().width : g.getBoundingClientRect().height));
    const total = sizes.reduce((a, b) => a + b, 0) || 1;
    const start = horizontal ? event.clientX : event.clientY;
    const element = event.currentTarget;
    element.setPointerCapture(event.pointerId);
    const before = props.index - 1;
    const move = (e: PointerEvent): void => {
      const delta = (horizontal ? e.clientX : e.clientY) - start;
      const next = [...sizes];
      const min = 60;
      const a = Math.max(min, sizes[before]! + delta);
      const b = Math.max(min, sizes[before]! + sizes[props.index]! - a);
      next[before] = a;
      next[props.index] = b;
      setLayout(
        setGroupWeights(
          getLayout(),
          props.zone,
          next.map((s) => s / total),
        ),
      );
    };
    const up = (): void => {
      element.removeEventListener('pointermove', move);
      element.removeEventListener('pointerup', up);
    };
    element.addEventListener('pointermove', move);
    element.addEventListener('pointerup', up);
  };
  return (
    <div
      className={`dock-group-splitter${horizontal ? ' is-horizontal' : ''}`}
      role="separator"
      onPointerDown={onPointerDown}
    />
  );
}

function FloatingLayer({ layout }: { layout: DockLayout }): ReactNode {
  return (
    <div className="dock-floating-layer">
      {layout.floating.map((window, index) =>
        window.detached ? (
          <DetachedPanel key={window.id} window={window} />
        ) : (
          <FloatingPanel key={window.id} window={window} z={index} />
        ),
      )}
    </div>
  );
}

/** 拿出浏览器的浮动窗：浮动窗的 id → 它的单独窗口（模块里记着，组件重画时找回同一个） */
const popups = new Map<string, { win: Window; container: HTMLElement }>();

/**
 * 把浮动窗拿出浏览器，变成单独的窗口（可以拖到第二块屏幕上）：和演讲者视图一样，同源的弹出窗口，
 * 样式表和主题搬过去，面板用 React 的 portal 渲染进去，和主窗口共用状态。要在用户点按钮的那一下里调用
 */
function detachFloating(win: FloatingWindow, title: string): void {
  const opened = openPopupWindow(
    `shiba-panel-${win.id}`,
    title,
    { width: win.w, height: win.h, left: window.screenX + win.x, top: window.screenY + win.y + 60 },
    'dock-popup',
  );
  if (!opened) {
    toast(i18n.t('dock.popupBlocked'), 'error');
    return;
  }
  popups.set(win.id, opened);
  setLayout(updateFloating(getLayout(), win.id, { detached: true, collapsed: false }));
}

/** 放回主窗口：关掉单独的窗口，照旧浮在画布上 */
function attachFloating(id: string): void {
  const popup = popups.get(id);
  popups.delete(id);
  if (popup && !popup.win.closed) popup.win.close();
  setLayout(updateFloating(getLayout(), id, { detached: false }));
}

/** 单独窗口里的面板：选项卡和面板内容。用户关掉那个窗口时放回主窗口 */
function DetachedPanel({ window: win }: { window: FloatingWindow }): ReactNode {
  const { t } = useTranslation();
  const popup = popups.get(win.id);
  useEffect(() => {
    if (!popup) {
      // 布局里记着拿出去了、但窗口已经没有了（比如热更新以后）：放回来
      setLayout(updateFloating(getLayout(), win.id, { detached: false }));
      return;
    }
    const onClose = (): void => {
      if (popups.get(win.id) === popup) attachFloating(win.id);
    };
    popup.win.addEventListener('pagehide', onClose);
    // 有的浏览器关窗口时不发 pagehide：隔一会儿看一眼
    const timer = setInterval(() => popup.win.closed && onClose(), 500);
    return () => {
      popup.win.removeEventListener('pagehide', onClose);
      clearInterval(timer);
    };
  }, [popup, win.id]);
  useEffect(() => {
    if (popup) popup.win.document.title = t(getDockPanel(win.active)?.titleKey ?? win.active);
  }, [popup, win.active, t]);
  if (!popup) return null;
  return createPortal(
    <div className="dock-popup">
      <TabBar
        groupId={win.id}
        tabs={win.tabs}
        active={win.active}
        actions={
          <button
            type="button"
            className="dock-action"
            title={t('dock.attach')}
            aria-label={t('dock.attach')}
            onClick={() => attachFloating(win.id)}
          >
            <PictureInPicture2 size={13} />
          </button>
        }
      />
      <PanelBody id={win.active} />
    </div>,
    popup.container,
  );
}

/**
 * 浮动窗：拖标题栏空白处移动（贴近窗口边缘、别的浮动窗时贴上去），拖右下角改大小，
 * 双击标题栏折叠，点一下放到最上层
 */
function FloatingPanel({ window: win, z }: { window: FloatingWindow; z: number }): ReactNode {
  const { t } = useTranslation();

  const onTitlePointerDown = (event: ReactPointerEvent): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startX = event.clientX;
    const startY = event.clientY;
    const origin = { x: win.x, y: win.y };
    const target = event.currentTarget as HTMLElement;
    target.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent): void => {
      const raw = { x: origin.x + e.clientX - startX, y: origin.y + e.clientY - startY };
      const snapped = snapWindow(win, raw);
      setLayout(updateFloating(getLayout(), win.id, snapped));
    };
    const up = (): void => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
  };

  const onResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX;
    const startY = event.clientY;
    const origin = { w: win.w, h: win.h };
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent): void => {
      setLayout(
        updateFloating(getLayout(), win.id, { w: origin.w + e.clientX - startX, h: origin.h + e.clientY - startY }),
      );
    };
    const up = (): void => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
  };

  return (
    <div
      className={`dock-float${win.collapsed ? ' is-collapsed' : ''}`}
      style={{ left: win.x, top: win.y, width: win.w, height: win.collapsed ? undefined : win.h, zIndex: 30 + z }}
      onPointerDownCapture={() => setLayout(bringToFront(getLayout(), win.id))}
      role="dialog"
      aria-label={t(getDockPanel(win.active)?.titleKey ?? win.active)}
    >
      <div
        className="dock-float-title"
        onDoubleClick={() => setLayout(updateFloating(getLayout(), win.id, { collapsed: !win.collapsed }))}
      >
        <TabBar
          groupId={win.id}
          tabs={win.tabs}
          active={win.active}
          onTitlePointerDown={onTitlePointerDown}
          actions={
            <>
              <button
                type="button"
                className="dock-action"
                title={t('dock.detach')}
                aria-label={t('dock.detach')}
                onClick={() => detachFloating(win, t(getDockPanel(win.active)?.titleKey ?? win.active))}
              >
                <ExternalLink size={13} />
              </button>
              <button
                type="button"
                className="dock-action"
                title={t(win.collapsed ? 'dock.expand' : 'dock.collapse')}
                aria-label={t(win.collapsed ? 'dock.expand' : 'dock.collapse')}
                onClick={() => setLayout(updateFloating(getLayout(), win.id, { collapsed: !win.collapsed }))}
              >
                {win.collapsed ? <Plus size={13} /> : <Minus size={13} />}
              </button>
              <button
                type="button"
                className="dock-action"
                title={t('dock.close')}
                aria-label={t('dock.close')}
                onClick={() => setLayout(win.tabs.reduce((l, tab) => closeTab(l, tab), getLayout()))}
              >
                <X size={13} />
              </button>
            </>
          }
        />
      </div>
      {!win.collapsed && (
        <>
          <PanelBody id={win.active} />
          <div className="dock-float-resize" onPointerDown={onResizePointerDown} />
        </>
      )}
    </div>
  );
}

/** 移动浮动窗时贴近窗口边缘、别的浮动窗的边时贴上去 */
function snapWindow(win: FloatingWindow, raw: { x: number; y: number }): { x: number; y: number } {
  const xs = [0, window.innerWidth];
  const ys = [44, window.innerHeight];
  for (const other of getLayout().floating) {
    if (other.id === win.id) continue;
    xs.push(other.x, other.x + other.w);
    ys.push(other.y, other.y + (other.collapsed ? 32 : other.h));
  }
  const pick = (value: number, size: number, edges: number[]): number => {
    for (const edge of edges) {
      if (Math.abs(value - edge) <= SNAP) return edge;
      if (Math.abs(value + size - edge) <= SNAP) return edge - size;
    }
    return value;
  };
  return {
    x: pick(raw.x, win.w, xs),
    y: Math.max(0, pick(raw.y, win.collapsed ? 32 : win.h, ys)),
  };
}

/** 拖选项卡时：跟着指针的名字，以及放下的位置的提示 */
function DragOverlay(): ReactNode {
  const drag = useTabDrag();
  const { t } = useTranslation();
  if (!drag) return null;
  const indicator = drag.indicator;
  const isArea = drag.target?.kind === 'float' || (indicator && indicator.width > 4 && indicator.height > 4);
  return (
    <>
      {indicator && (
        <div
          className={`dock-drop${isArea ? ' is-area' : ''}`}
          style={{ left: indicator.left, top: indicator.top, width: indicator.width, height: indicator.height }}
        />
      )}
      <div className="dock-ghost" style={{ left: drag.x + 12, top: drag.y + 8 }}>
        {t(getDockPanel(drag.tab)?.titleKey ?? drag.tab)}
      </div>
    </>
  );
}
