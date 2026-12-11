import { ChevronDown, ChevronRight, Copy, EyeOff, Plus, Shuffle, Sparkles, Trash2 } from 'lucide-react';
import {
  Fragment,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { slideSections, slides, type ArtboardNode, type NodeId, type SlideSection } from '@shiba/core';
import { useEditor, useEditorState } from '../editor/context';
import { openPanelMenu } from '../menus/context';
import { displayName } from '../names';
import { putBitmap, queueThumbnail, subtreeStamp, thumbnailPixels, useNearViewport } from '../ui/thumbnails';
import { LayoutMenu } from './LayoutMenu';

/** 缩略图最大画多大；平时按显示出来的宽度乘屏幕像素比画（thumbnailPixels），窄的幻灯片条画得小、快得多 */
const THUMB_SIZE = 360;
/** 改了以后等多久再重画（连续拖动时停下来才画） */
const THUMB_DELAY = 150;
/** 拖动挪出多远才算开始拖 */
const DRAG_START = 5;

/** 幻灯片条里多选的那几页（右键菜单要对它们一起操作） */
let multiSelection: readonly NodeId[] = [];

/** 右键点在某一页上时要操作的那几页：点在多选里就是整个多选，否则只是它 */
export function slidesForMenu(clicked: NodeId): readonly NodeId[] {
  return multiSelection.includes(clicked) ? multiSelection : [clicked];
}

// ───────────── 节 ─────────────

/** 折起来的节（按节开头那一页的 id 记，默认节记 DEFAULT_SECTION）：只在这次打开里有效 */
const DEFAULT_SECTION = '';
let collapsedSections: ReadonlySet<string> = new Set();
let renamingSection: NodeId | null = null;
const sectionListeners = new Set<() => void>();

function emitSections(): void {
  for (const listener of [...sectionListeners]) listener();
}

/** 折起或展开一节；all 为 true 时是全部（右键菜单的"全部折叠""全部展开"） */
export function setSectionCollapsed(key: string | null, collapsed: boolean, all: readonly string[] = []): void {
  const next = new Set(collapsedSections);
  for (const k of key === null ? all : [key]) {
    if (collapsed) next.add(k);
    else next.delete(k);
  }
  collapsedSections = next;
  emitSections();
}

/** 让某一节的名字进入改名状态（右键菜单的"重命名节"） */
export function requestSectionRename(slideId: NodeId): void {
  renamingSection = slideId;
  emitSections();
}

function useSectionState(): { collapsed: ReadonlySet<string>; renaming: NodeId | null } {
  const [, force] = useState(0);
  useEffect(() => {
    const listener = (): void => force((n) => n + 1);
    sectionListeners.add(listener);
    return () => {
      sectionListeners.delete(listener);
    };
  }, []);
  return { collapsed: collapsedSections, renaming: renamingSection };
}

/** 一节的标题：三角折叠展开，名字（双击改名），这一节有几页 */
function SectionHeader(props: { section: SlideSection; collapsed: boolean; renaming: boolean }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { section } = props;
  const key = section.name === null ? DEFAULT_SECTION : section.start;
  const label = section.name ?? t('slide.defaultSection');
  const finish = (value: string | null): void => {
    renamingSection = null;
    emitSections();
    if (value !== null && value.trim() && value.trim() !== section.name) {
      editor.commands.run('slide.setSection', { slideId: section.start, name: value });
    }
  };
  return (
    <div
      className="slide-section"
      onContextMenu={(event) => {
        event.stopPropagation();
        openPanelMenu(event, editor, 'slide.section', section.name === null ? DEFAULT_SECTION : section.start);
      }}
    >
      <button
        type="button"
        className="slide-section-toggle"
        aria-expanded={!props.collapsed}
        aria-label={props.collapsed ? t('slide.expandSection') : t('slide.collapseSection')}
        onClick={() => setSectionCollapsed(key, !props.collapsed)}
      >
        {props.collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
      </button>
      {props.renaming && section.name !== null ? (
        <input
          className="field-input slide-section-input"
          defaultValue={section.name}
          autoFocus
          maxLength={100}
          aria-label={t('slide.renameSection')}
          onFocus={(e) => e.target.select()}
          onBlur={(e) => finish(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') finish(null);
          }}
        />
      ) : (
        <span
          className="slide-section-name"
          title={section.name !== null ? t('slide.renameSectionHint') : undefined}
          onDoubleClick={() => section.name !== null && requestSectionRename(section.start)}
        >
          {label}
        </span>
      )}
      <span className="slide-section-count">{section.slides.length}</span>
    </div>
  );
}

/** 幻灯片条里每一页的操作：幻灯片条给一份一直不变的（不然每次重画都是新函数，每一页都跟着重画） */
interface SlideActions {
  pointerDown(event: React.PointerEvent, slide: ArtboardNode): void;
  click(event: React.MouseEvent, slide: ArtboardNode, index: number): void;
  insertAfter(slide: ArtboardNode): void;
}

/**
 * 幻灯片条里的一页。用 memo 包着：别的页改了、幻灯片条重画时，这一页的东西（stamp、位置、选中）没变就不重画。
 * 以前每一页都订阅文档的版本号，30 页的演示稿改一个形状，30 页全部重画（开发版里每次 50 毫秒上下）
 */
const SlideThumb = memo(function SlideThumb(props: {
  slide: ArtboardNode;
  index: number;
  active: boolean;
  picked: boolean;
  dropBefore: boolean;
  dropAfter: boolean;
  /** 这一页内容的版本（subtreeStamp）：只有这一页里的东西改了才变 */
  stamp: string;
  actions: SlideActions;
  /** 幻灯片条滚动的那个容器：滚到附近才画缩略图 */
  listRef: RefObject<HTMLDivElement | null>;
}): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const resourceEpoch = useEditorState((s) => s.resourceEpoch);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const thumbRef = useRef<HTMLButtonElement>(null);
  const near = useNearViewport(thumbRef, props.listRef);
  const [width, setWidth] = useState(0);
  /** 现在画着的是哪个版本（子树的版本、资源、大小）；一样就不重画 */
  const drawn = useRef<string | null>(null);
  const { slide } = props;

  const { stamp } = props;
  const px = thumbnailPixels(width, typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1, THUMB_SIZE);

  // 幻灯片条拖宽拖窄时按新的宽度画
  useEffect(() => {
    const element = thumbRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!near) return;
    const key = `${stamp}|${resourceEpoch}|${px}`;
    if (drawn.current === key) return;
    // 第一次马上排上；后来的修改（比如拖动）停下来再画
    return queueThumbnail(
      `slide:${slide.id}`,
      () => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        putBitmap(canvas, editor.renderThumbnail(slide.id, px, px));
        drawn.current = key;
      },
      { delay: drawn.current === null ? 0 : THUMB_DELAY, visible: () => near },
    );
  }, [editor, slide.id, stamp, resourceEpoch, px, near]);

  const name = displayName(slide, t);
  const deck = slide.deck!;
  const animations = deck.animations?.length ?? 0;
  const hasTransition = !!deck.transition && deck.transition.effect !== 'none';
  return (
    <div
      className={`slide${props.active ? ' is-active' : ''}${props.picked ? ' is-picked' : ''}${deck.skip ? ' is-skipped' : ''}${props.dropBefore ? ' is-drop-before' : ''}${props.dropAfter ? ' is-drop-after' : ''}`}
      data-slide={slide.id}
      onContextMenu={(event) => {
        editor.setActiveArtboard(slide.id);
        openPanelMenu(event, editor, 'slide.thumb', slide.id);
      }}
    >
      <span className="slide-number">
        {props.index + 1}
        <span className="slide-badges">
          {hasTransition && <Shuffle size={10} aria-label={t('slide.hasTransition')} />}
          {animations > 0 && <Sparkles size={10} aria-label={t('slide.hasAnimation')} />}
          {deck.skip && <EyeOff size={10} aria-label={t('slide.hidden')} />}
        </span>
      </span>
      <button
        ref={thumbRef}
        type="button"
        className="slide-thumb"
        aria-label={name}
        aria-current={props.active}
        tabIndex={-1}
        style={{ aspectRatio: `${slide.size[0]} / ${slide.size[1]}` }}
        onPointerDown={(event) => props.actions.pointerDown(event, slide)}
        onClick={(event) => props.actions.click(event, slide, props.index)}
      >
        <canvas ref={canvasRef} />
      </button>
      <div className="slide-actions">
        <button
          type="button"
          title={t('slide.duplicate')}
          aria-label={`${t('slide.duplicate')}: ${name}`}
          onClick={() => editor.commands.run('artboard.duplicate', slide.id)}
        >
          <Copy size={13} />
        </button>
        <button
          type="button"
          title={t('slide.delete')}
          aria-label={`${t('slide.delete')}: ${name}`}
          onClick={() => editor.commands.run('artboard.delete', slide.id)}
        >
          <Trash2 size={13} />
        </button>
      </div>
      <button
        type="button"
        className="slide-insert"
        title={t('slide.insertAfter')}
        aria-label={`${t('slide.insertAfter')}: ${name}`}
        tabIndex={-1}
        onClick={() => props.actions.insertAfter(slide)}
      >
        <Plus size={12} />
      </button>
    </div>
  );
});

/**
 * 幻灯片条：按播放顺序列出所有画板的缩略图。
 * 拖动调整顺序（多选后一起拖，按住 Alt 是复制）；⌘ 单击、⇧ 单击多选；两页之间的"+"在那里新建一页；
 * 有焦点时 ↑↓ 换页、回车在后面新建一页、⌘D 复制、⌫ 删除；面板拖宽了排成网格
 */
export function SlideStrip(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const version = useEditorState((s) => s.docVersion);
  const activeId = useEditorState((s) => s.activeArtboardId);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const deck = useMemo(() => slides(editor.store), [editor, version]);
  const [picked, setPicked] = useState<readonly NodeId[]>([]);
  const [drop, setDrop] = useState<number | null>(null);
  const sectionState = useSectionState();
  const sections = useMemo(() => slideSections(deck), [deck]);
  /** 折起来的节里的页不画；拖动的插入位置、键盘换页都按画出来的这些算 */
  const shown = useMemo(() => {
    if (sections.length === 0) return deck;
    return sections.flatMap((section) => {
      const key = section.name === null ? DEFAULT_SECTION : section.start;
      return sectionState.collapsed.has(key) ? [] : section.slides;
    });
  }, [deck, sections, sectionState.collapsed]);
  const anchor = useRef<NodeId | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // 每一页内容的版本：只有这一页里的东西（或者根页面上的样式、变量）改了才变，别的页改了那一页不重画
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stamps = useMemo(() => new Map(deck.map((s) => [s.id, subtreeStamp(editor.store, s.id)])), [editor, version]);

  // 多选里的页被删掉了就去掉；记到模块里给右键菜单用
  const live = picked.filter((id) => deck.some((s) => s.id === id));
  multiSelection = live;

  const goTo = (id: NodeId): void => {
    editor.setActiveArtboard(id);
    // 画布视图里：把视口挪到这个画板
    const board = editor.store.get(id);
    if (editor.viewMode === 'canvas' && board) editor.zoomToFit(editor.geometry.worldBounds(board));
  };

  const click = (event: React.MouseEvent, slide: ArtboardNode, index: number): void => {
    if (event.shiftKey && anchor.current) {
      const from = deck.findIndex((s) => s.id === anchor.current);
      if (from >= 0) {
        const [a, b] = from < index ? [from, index] : [index, from];
        setPicked(deck.slice(a, b + 1).map((s) => s.id));
        return;
      }
    }
    if (event.metaKey || event.ctrlKey) {
      const base = live.length > 0 ? live : activeId ? [activeId] : [];
      setPicked(base.includes(slide.id) ? base.filter((id) => id !== slide.id) : [...base, slide.id]);
      anchor.current = slide.id;
      return;
    }
    setPicked([]);
    anchor.current = slide.id;
    goTo(slide.id);
  };

  /** 拖到哪两页之间：返回插入的位置（第几页之前，按全部的顺序数） */
  const slotAt = (x: number, y: number): number | null => {
    const list = listRef.current;
    if (!list) return null;
    const items = [...list.querySelectorAll<HTMLElement>('[data-slide]')];
    if (items.length === 0) return null;
    const grid = list.classList.contains('is-grid') || getComputedStyle(list).display === 'grid';
    for (let i = 0; i < items.length; i++) {
      const r = items[i]!.getBoundingClientRect();
      const inside = grid ? y >= r.top && y <= r.bottom && x >= r.left && x <= r.right : y >= r.top && y <= r.bottom;
      if (!inside) continue;
      const before = grid ? x < r.left + r.width / 2 : y < r.top + r.height / 2;
      return toDeckIndex(before ? i : i + 1);
    }
    const last = items.at(-1)!.getBoundingClientRect();
    return y > last.bottom ? toDeckIndex(items.length) : null;
  };

  /** 画出来的第几个位置 → 全部幻灯片里的第几个位置（折起来的节里的页没画） */
  const toDeckIndex = (slot: number): number => {
    const at = shown[slot];
    if (at) return deck.indexOf(at);
    const last = shown.at(-1);
    return last ? deck.indexOf(last) + 1 : deck.length;
  };

  const startDrag = (event: React.PointerEvent, slide: ArtboardNode): void => {
    if (event.button !== 0) return;
    const startX = event.clientX;
    const startY = event.clientY;
    let dragging = false;
    let slot: number | null = null;
    const ids = live.includes(slide.id) ? live : [slide.id];
    const move = (e: PointerEvent): void => {
      if (!dragging && Math.hypot(e.clientX - startX, e.clientY - startY) < DRAG_START) return;
      dragging = true;
      slot = slotAt(e.clientX, e.clientY);
      setDrop(slot);
      const list = listRef.current;
      if (list) {
        const r = list.getBoundingClientRect();
        if (e.clientY < r.top + 24) list.scrollTop -= 14;
        else if (e.clientY > r.bottom - 24) list.scrollTop += 14;
      }
    };
    const up = (e: PointerEvent): void => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      setDrop(null);
      if (!dragging || slot === null) return;
      // 命令的位置按去掉这几页之后的顺序数（复制时按全部的）
      const index = e.altKey ? slot : slot - deck.slice(0, slot).filter((s) => ids.includes(s.id)).length;
      editor.commands.run('artboard.reorder', { ids, index, copy: e.altKey });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const insertAfter = (slide: ArtboardNode): void => {
    setPicked([]);
    editor.commands.run('artboard.add', { after: slide.id });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // 换页只在画出来的页之间换（折起来的节跳过）
    const current = shown.findIndex((s) => s.id === activeId);
    const targets = live.length > 0 ? live : activeId ? [activeId] : [];
    const mod = event.metaKey || event.ctrlKey;
    let handled = true;
    if (
      event.key === 'ArrowDown' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowRight' ||
      event.key === 'ArrowLeft'
    ) {
      const step = event.key === 'ArrowDown' || event.key === 'ArrowRight' ? 1 : -1;
      const next = shown[Math.max(0, Math.min(shown.length - 1, current + step))];
      if (next) {
        setPicked([]);
        goTo(next.id);
      }
    } else if (event.key === 'Enter' && !mod) {
      const lastPicked = live.length > 0 ? deck.filter((s) => live.includes(s.id)).at(-1) : undefined;
      setPicked([]);
      editor.commands.run('artboard.add', lastPicked ? { after: lastPicked.id } : undefined);
    } else if (mod && event.code === 'KeyD') {
      targets.forEach((id) => editor.commands.run('artboard.duplicate', id));
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      targets.forEach((id) => editor.commands.run('artboard.delete', id));
      setPicked([]);
    } else if (mod && (event.code === 'KeyC' || event.code === 'KeyX')) {
      // 复制整页：让剪贴板复制的是这几页（浏览器接着会发 copy / cut 事件）
      editor.select([...targets]);
      handled = false;
    } else if (mod && event.code === 'KeyV') {
      editor.select([]);
      handled = false;
    } else {
      handled = false;
    }
    if (handled) {
      // 不让画布的快捷键再处理一遍
      event.preventDefault();
      event.stopPropagation();
    }
  };

  // 给每一页的操作：一直是同一个对象（memo 的页才不会因为它重画），调的时候用最新的那几个函数
  const latest = useRef({ startDrag, click, insertAfter });
  latest.current = { startDrag, click, insertAfter };
  const actions = useMemo<SlideActions>(
    () => ({
      pointerDown: (event, slide) => latest.current.startDrag(event, slide),
      click: (event, slide, index) => latest.current.click(event, slide, index),
      insertAfter: (slide) => latest.current.insertAfter(slide),
    }),
    [],
  );

  return (
    <div className="panel slide-strip">
      <div className="panel-toolbar">
        <span className="panel-count">
          {live.length > 1 ? t('slide.picked', { count: live.length }) : t('slide.count', { count: deck.length })}
        </span>
        <LayoutMenu />
      </div>
      <div
        className="panel-body slide-list"
        ref={listRef}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onContextMenu={(event) => openPanelMenu(event, editor, 'slide.empty')}
      >
        {deck.length === 0 && <p className="empty-note">{t('slide.empty')}</p>}
        {(sections.length > 0 ? sections : [null]).map((section) => {
          const list = section ? section.slides : deck;
          const key = section ? (section.name === null ? DEFAULT_SECTION : section.start) : 'all';
          const collapsed = section !== null && sectionState.collapsed.has(key);
          return (
            <Fragment key={key}>
              {section && (
                <SectionHeader
                  section={section}
                  collapsed={collapsed}
                  renaming={sectionState.renaming === section.start}
                />
              )}
              {!collapsed &&
                list.map((slide) => {
                  const index = deck.indexOf(slide);
                  return (
                    <SlideThumb
                      key={slide.id}
                      listRef={listRef}
                      slide={slide}
                      index={index}
                      active={slide.id === activeId}
                      picked={live.includes(slide.id)}
                      dropBefore={drop === index}
                      dropAfter={drop === index + 1 && shown.at(-1) === slide}
                      stamp={stamps.get(slide.id) ?? ''}
                      actions={actions}
                    />
                  );
                })}
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}
