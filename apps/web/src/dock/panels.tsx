import {
  Boxes,
  Clapperboard,
  Code,
  Download,
  Grid3x3,
  History,
  Image,
  Images,
  Layers,
  LayoutGrid,
  Link2,
  MousePointerClick,
  Move3d,
  Palette,
  PanelTop,
  Pin,
  PinOff,
  Presentation,
  Scissors,
  Shapes,
  SlidersHorizontal,
  Smile,
  Sparkles,
  Spline,
  StickyNote,
  Type,
  Wand2,
} from 'lucide-react';
import { Suspense, lazy, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ImageFill, NodeId, SceneNode } from '@shiba/core';
import { AssetsPanel } from '../components/AssetsPanel';
import { HistoryPanel } from '../components/HistoryPanel';
import { InspectPanel } from '../components/InspectPanel';
import { Inspector } from '../components/Inspector';
import { LayersPanel } from '../components/LayersPanel';
import { LinksPanel } from '../components/LinksPanel';
import { PhotoLibrary } from '../components/PhotoLibrary';
import { SlideStrip } from '../components/SlideStrip';
import { TextDockPanel } from '../components/TextDockPanel';
import { TimelinePanel } from '../components/TimelinePanel';
import { useEditor, useEditorState, useSelectedNodes } from '../editor/context';
import { listPanels } from '../panels';
import { SlideNotes } from '../panels/AnimationPanel';
import { ImagePanel } from '../panels/ImagePanel';
import { registerDockPanel, registerDockPanelFactory } from './registry';

/** 图标库用到时才加载（两千多个图标的索引不放进主包） */
const IconLibrary = lazy(() => import('../components/IconLibrary'));

/** 右栏的"图标"选项卡：以前是资源面板最下面的一节 */
function IconsPanel(): ReactNode {
  const { t } = useTranslation();
  return (
    <div className="panel-body icons-panel">
      <Suspense fallback={<p className="empty-note">{t('icons.loading')}</p>}>
        <IconLibrary />
      </Suspense>
    </div>
  );
}

/** 属性栏的分区单独成选项卡、浮动窗时用的图标；没写的用通用的面板图标 */
const SECTION_ICONS: Record<string, ComponentType<{ size?: number }>> = {
  align: LayoutGrid,
  transform: Move3d,
  appearance: Palette,
  image: Image,
  effects: Wand2,
  export: Download,
  component: Boxes,
  path: Spline,
  mask: Scissors,
  layoutGrids: Grid3x3,
  animation: Sparkles,
  prototype: MousePointerClick,
};

/** 注册内置的面板：幻灯片、图层、资源、属性、动画、字体、图标、图片、链接、检查、备注、时间轴、图片调整，以及属性栏里弹出来的各个分区 */
export function registerBuiltinDockPanels(): void {
  registerDockPanel({
    id: 'slides',
    titleKey: 'panel.slides',
    component: SlideStrip,
    defaultPlace: { zone: 'left' },
    icon: Presentation,
  });
  registerDockPanel({
    id: 'layers',
    titleKey: 'panel.layers',
    component: LayersPanel,
    defaultPlace: { zone: 'left' },
    icon: Layers,
  });
  registerDockPanel({
    id: 'assets',
    titleKey: 'panel.assets',
    component: AssetsPanel,
    defaultPlace: { zone: 'left' },
    icon: Shapes,
  });
  registerDockPanel({
    id: 'properties',
    titleKey: 'panel.properties',
    component: Inspector,
    defaultPlace: { zone: 'right' },
    icon: SlidersHorizontal,
  });
  registerDockPanel({
    id: 'text',
    titleKey: 'panel.fonts',
    component: TextDockPanel,
    defaultPlace: { zone: 'right' },
    icon: Type,
  });
  registerDockPanel({
    id: 'icons',
    titleKey: 'panel.icons',
    component: IconsPanel,
    defaultPlace: { zone: 'right' },
    icon: Smile,
  });
  registerDockPanel({
    id: 'photos',
    titleKey: 'panel.photos',
    component: PhotoLibrary,
    defaultPlace: { zone: 'right' },
    icon: Images,
  });
  // 链接的图片（像 Illustrator 的链接面板）：默认不在布局里，窗口菜单、提示里的"查看"打开
  registerDockPanel({
    id: 'links',
    titleKey: 'panel.links',
    component: LinksPanel,
    defaultPlace: { zone: 'right' },
    icon: Link2,
  });
  registerDockPanel({
    id: 'inspect',
    titleKey: 'panel.inspect',
    component: InspectPanel,
    defaultPlace: { zone: 'right' },
    icon: Code,
  });
  registerDockPanel({
    id: 'notes',
    titleKey: 'panel.notes',
    component: NotesPanel,
    defaultPlace: { zone: 'bottom' },
    icon: StickyNote,
  });
  registerDockPanel({
    id: 'timeline',
    titleKey: 'panel.timeline',
    component: TimelinePanel,
    defaultPlace: { zone: 'bottom' },
    icon: Clapperboard,
  });
  registerDockPanel({
    id: 'history',
    titleKey: 'panel.history',
    component: HistoryPanel,
    defaultPlace: 'float',
    floatSize: { w: 240, h: 360 },
    icon: History,
  });
  // 图片调整：窗口菜单里打开是右栏的一个选项卡，属性栏里点"弹出"是那个浮动窗（更宽，带图钉和"看原图"）
  registerDockPanel({
    id: 'image',
    titleKey: 'panel.image',
    component: ImageDockPanel,
    defaultPlace: { zone: 'right' },
    floatSize: { w: 320, h: 560 },
    icon: Image,
  });
  registerDockPanelFactory('inspector:', (panelId) => {
    const def = listPanels().find((p) => p.id === panelId);
    if (!def) return null;
    return {
      id: `inspector:${panelId}`,
      titleKey: def.titleKey,
      component: () => <InspectorSection panelId={panelId} />,
      // 窗口菜单里打开是右栏的一个选项卡；属性栏里点"弹出"另外说明要浮动窗（showPanel 的 'float'）
      defaultPlace: { zone: 'right' },
      floatSize: { w: 300, h: 380 },
      icon: SECTION_ICONS[panelId] ?? PanelTop,
    };
  });
}

/**
 * 属性栏里的分区当面板用时的 id 和名字（窗口菜单的"属性分区"子菜单按它列）。
 * 图片调整有专门的面板（ImageDockPanel），不是临时生成的那种
 */
export function sectionPanels(): { id: string; titleKey: string }[] {
  return listPanels().map((panel) => ({
    id: panel.id === 'image' ? 'image' : `inspector:${panel.id}`,
    titleKey: panel.titleKey,
  }));
}

/** 演讲者备注：当前这一页的备注，选中对象时也能写 */
function NotesPanel(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  useEditorState((s) => s.activeArtboardId);
  useEditorState((s) => s.docVersion);
  const slide = editor.activeArtboard;
  if (!slide?.deck) return <p className="empty-note dock-empty">{t('dock.notesEmpty')}</p>;
  return (
    <div className="dock-notes">
      <SlideNotes key={slide.id} editor={editor} slide={slide} />
    </div>
  );
}

function imageFillOf(node: SceneNode | undefined): ImageFill | null {
  return node && 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
}

/**
 * 图片调整的浮动面板（像 Photoshop 的属性面板）：跟着选区走，选中的不是图片时显示提示，不自动关掉。
 * 图钉按下后固定在这张图片上，选别的东西也不变。按住"原图"时画布上这张图片暂时不带任何调整
 */
function ImageDockPanel(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const selected = useSelectedNodes();
  useEditorState((s) => s.docVersion);
  const [pinned, setPinned] = useState<NodeId | null>(null);
  const preview = useRef<string | null>(null);

  const pinnedNode = pinned ? editor.store.get(pinned) : undefined;
  const nodes = pinnedNode && imageFillOf(pinnedNode) ? [pinnedNode] : selected.filter((n) => imageFillOf(n));

  /** 按住"原图"：用一个合并键临时去掉调整，松开时整个放弃（不进撤销历史） */
  const showOriginal = (): void => {
    if (preview.current) return;
    const key = editor.newMergeKey('original');
    preview.current = key;
    editor.store.transact(
      'preview original',
      (tx) => {
        for (const node of nodes) {
          const fill = imageFillOf(tx.get(node.id));
          if (!fill) continue;
          const { adjust: _a, curves: _c, filter: _f, ...plain } = fill;
          tx.update(node.id, { fill: plain });
        }
      },
      { mergeKey: key },
    );
  };
  const hideOriginal = (): void => {
    const key = preview.current;
    preview.current = null;
    if (key) editor.store.abandon(key);
  };

  // 按住 \ 键也是看原图（Photoshop 的习惯）；输入框里打字时不管，⌘\ 是隐藏界面
  const showRef = useRef(showOriginal);
  const hideRef = useRef(hideOriginal);
  showRef.current = showOriginal;
  hideRef.current = hideOriginal;
  useEffect(() => {
    const typing = (target: EventTarget | null) =>
      target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    const down = (event: KeyboardEvent): void => {
      if (event.code !== 'Backslash' || event.metaKey || event.ctrlKey || event.altKey || typing(event.target)) return;
      event.preventDefault();
      showRef.current();
    };
    const up = (event: KeyboardEvent): void => {
      if (event.code === 'Backslash') hideRef.current();
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
    };
  }, []);

  if (nodes.length === 0) {
    return <p className="empty-note dock-empty">{t('dock.imageEmpty')}</p>;
  }

  return (
    <div className="image-dock">
      <div className="image-dock-bar">
        <button
          type="button"
          className={`icon-btn${pinned ? ' is-active' : ''}`}
          title={t(pinned ? 'dock.unpin' : 'dock.pin')}
          aria-label={t(pinned ? 'dock.unpin' : 'dock.pin')}
          onClick={() => setPinned(pinned ? null : (nodes[0]?.id ?? null))}
        >
          {pinned ? <PinOff size={14} /> : <Pin size={14} />}
        </button>
        <button
          type="button"
          className="text-btn image-dock-original"
          onPointerDown={showOriginal}
          onPointerUp={hideOriginal}
          onPointerLeave={hideOriginal}
          onBlur={hideOriginal}
        >
          {t('dock.original')}
        </button>
      </div>
      <ImagePanel editor={editor} nodes={nodes} />
    </div>
  );
}

/** 属性栏里弹出来的一个分区：跟着选区走，对选区没意义时显示提示 */
function InspectorSection({ panelId }: { panelId: string }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const nodes = useSelectedNodes();
  useEditorState((s) => s.docVersion);
  const def = listPanels().find((p) => p.id === panelId);
  if (!def) return null;
  const props = { editor, nodes };
  if (nodes.length === 0 || !(def.when?.(props) ?? true)) {
    return <p className="empty-note dock-empty">{t('dock.sectionEmpty')}</p>;
  }
  const Component = def.component;
  return (
    <div className="inspector-section-dock">
      <Component {...props} />
    </div>
  );
}
