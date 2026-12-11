import { AlertTriangle, Check, ChevronDown, Copy, PanelRightOpen, Search, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { fontsInUse } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import type { FontOrigin } from '@shiba/renderer';
import { useEditor, useEditorState } from '../editor/context';
import { displayFontNames } from '../font-names';
import {
  filterFontCandidates,
  loadRecentFonts,
  recordRecentFont,
  searchFonts,
  type FontFilterKind,
  type FontSearchCandidate,
} from '../font-search';
import { addFontFiles, FONT_FILE_ACCEPT, fontSourcesOf, type FontSources } from '../font-sources';
import { cssPreviewFont, formatWeightLabel } from '../font-ui';
import { i18n } from '../i18n';
import { openOverlay } from '../menus/overlays';
import { toast } from '../ui/toast';
import { useFontInfoCard } from './FontInfoCard';

export { displayFontNames };

/** 行高与列表可视高度（本机字体可能上千种，保持虚拟滚动） */
const ROW = 32;
const LIST_HEIGHT = 340;
/** 鼠标停在列表行上多久后触发画布实时预览（毫秒），避开快速扫过时的频繁重排 */
const HOVER_PREVIEW_DELAY = 140;
const ORIGINS: readonly FontOrigin[] = ['document', 'bundled', 'local'];

interface FontRowItem {
  kind: 'font';
  key: string;
  name: string;
  primary: string;
  secondary?: string;
  origin: FontOrigin | 'missing';
  /** 该家族拥有的字重数量（>1 时展示轻量角标，提示可切换字重） */
  weightCount?: number;
  /** 搜索词包含字重关键词（如 "微软雅黑 light"）时命中的目标字重 */
  matchedWeight?: number;
  matchedWeightText?: string;
  primaryHighlights?: number[];
  secondaryHighlights?: number[];
}

type Row = { kind: 'header'; key: string; label: string; count?: number } | FontRowItem;

/** 字体清单变了（本机字体读到了、文档里的字体增删了）时重画 */
export function useFontList(editor: Editor): number {
  const subscribe = useCallback(
    (listener: () => void): (() => void) => {
      const sources = fontSourcesOf(editor);
      const offs = [sources?.subscribe(listener), sources?.local.subscribe(listener), editor.fonts.onChange(listener)];
      return () => offs.forEach((off) => off?.());
    },
    [editor],
  );
  return useSyncExternalStore(subscribe, () => editor.fonts.epoch * 100000 + editor.fonts.revision);
}

/** 把命中字符下标数组渲染成带高亮标记的片段 */
export function renderHighlighted(text: string, indices?: readonly number[]): ReactNode {
  if (!indices || indices.length === 0) return text;
  const set = new Set(indices);
  const parts: ReactNode[] = [];
  let i = 0;
  while (i < text.length) {
    const hit = set.has(i);
    let j = i + 1;
    while (j < text.length && set.has(j) === hit) j++;
    const slice = text.slice(i, j);
    parts.push(
      hit ? (
        <mark key={i} className="font-match">
          {slice}
        </mark>
      ) : (
        slice
      ),
    );
    i = j;
  }
  return parts;
}

/** 复制字体名称到剪贴板并轻提示 */
export async function copyFontName(name: string): Promise<void> {
  if (!name) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(name);
    } else {
      const el = document.createElement('textarea');
      el.value = name;
      el.style.position = 'fixed';
      el.style.opacity = '0';
      document.body.appendChild(el);
      el.select();
      document.execCommand('copy');
      el.remove();
    }
    toast(i18n.t('fonts.copied', { name }));
  } catch (error) {
    console.error(error);
  }
}

/**
 * 文字面板的字体选择：按钮上是现在的字体（中文界面优先显示中文常用名，缺的字体带警告图标），
 * 点开是一个支持中文别名、英文词首、拼音首字母及字重联合检索的搜索列表，并带最近使用、分类筛选与实时预览；右侧支持一键复制字体名称。
 */
export function FontPicker(props: {
  /** 现在的字体；选中的几段字不一样时是 null */
  value: string | null;
  slot: 'latin' | 'cjk';
  label: string;
  onPick: (name: string, weight?: number) => void;
  onPreview?: (name: string, weight?: number) => void;
  onCancel?: () => void;
}): ReactNode {
  const editor = useEditor();
  const { t, i18n: i18nInst } = useTranslation();
  useFontList(editor);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { value, slot } = props;
  const missing = value !== null && editor.fonts.isMissing(value);
  const substitute = missing ? editor.fonts.substituteOf(value, slot) : null;
  const zhUi = i18nInst.language.startsWith('zh');

  let shown = '—';
  let titleText = '';
  if (value !== null) {
    const rawLabel = editor.fonts.label(value);
    const info = editor.fonts.familyInfos().find((f) => f.name === value || f.name === editor.fonts.canonical(value));
    const disp = displayFontNames(value, rawLabel, zhUi, info?.aliases);
    shown = disp.primary;
    titleText = disp.secondary ? `${disp.primary} (${disp.secondary})` : disp.primary;
  }

  return (
    <div className="font-picker-wrap">
      <button
        ref={trigger}
        type="button"
        className={`select font-picker-trigger${missing ? ' is-missing' : ''}`}
        aria-label={props.label}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={missing ? t('fonts.missingHint', { name: shown, substitute: substitute ?? '' }) : titleText}
        onClick={() => setOpen((v) => !v)}
      >
        {missing && <AlertTriangle size={13} className="font-missing-icon" aria-hidden />}
        <span className="font-picker-name">{shown}</span>
        <ChevronDown size={13} aria-hidden />
      </button>
      {value !== null && (
        <button
          type="button"
          className="font-copy-btn"
          title={t('fonts.copyName')}
          aria-label={t('fonts.copyName')}
          onClick={(event) => {
            event.stopPropagation();
            void copyFontName(shown);
          }}
        >
          <Copy size={12} />
        </button>
      )}
      {open && trigger.current && (
        <FontList
          anchor={trigger.current.getBoundingClientRect()}
          triggerRef={trigger}
          value={value}
          slot={slot}
          onPick={(name, weight) => {
            setOpen(false);
            props.onPick(name, weight);
          }}
          onPreview={props.onPreview}
          onCancel={props.onCancel}
          onClose={() => setOpen(false)}
          onEscape={() => {
            setOpen(false);
            trigger.current?.focus();
          }}
        />
      )}
    </div>
  );
}

const ORIGIN_LABELS: Record<FontOrigin | 'missing', string> = {
  document: 'fonts.originDocument',
  bundled: 'fonts.originBundled',
  local: 'fonts.originLocal',
  missing: 'fonts.originMissing',
};

/** 弹出来的完整字体列表。供属性栏、浮动工具栏及"文档里的字体"对话框共用 */
export function FontList(props: {
  anchor: DOMRect;
  /** 触发按钮的 ref：再次点它由触发按钮自己切关，外部点击检测跳过它免得闪关重开 */
  triggerRef?: RefObject<HTMLElement | null>;
  /** 当前统一应用的字体规范名；混合或内嵌子集字体时传 null */
  value: string | null;
  slot?: 'latin' | 'cjk';
  onPick: (name: string, weight?: number) => void;
  /** 方向键浏览或悬停停留时触发画布实时预览 */
  onPreview?: (name: string, weight?: number) => void;
  /** 取消（Esc / 点外部）时还原实时预览 */
  onCancel?: () => void;
  onClose: () => void;
  onEscape?: () => void;
  /** 快捷跳转到右侧常驻“字体”面板 */
  onOpenDock?: () => void;
  /** 底下的本机字体状态和按钮；"文档里的字体"对话框自己有，不要 */
  footer?: boolean;
}): ReactNode {
  const editor = useEditor();
  const { t, i18n: i18nInst } = useTranslation();
  const epoch = useFontList(editor);
  const docVersion = useEditorState((s) => s.docVersion);
  const sources = fontSourcesOf(editor);
  const [filter, setFilter] = useState<FontFilterKind>('all');
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [scroll, setScroll] = useState(0);
  const [recentNames] = useState<string[]>(() => loadRecentFonts());
  const ref = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const committedRef = useRef(false);
  const previewedRef = useRef(false);
  const latestCallbacks = useRef({ onCancel: props.onCancel, onClose: props.onClose, onPreview: props.onPreview });
  latestCallbacks.current = { onCancel: props.onCancel, onClose: props.onClose, onPreview: props.onPreview };
  const card = useFontInfoCard();
  const { onEscape } = props;
  const zhUi = i18nInst.language.startsWith('zh');

  const clearHoverTimer = useCallback((): void => {
    if (hoverTimerRef.current !== null) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
  }, []);

  const triggerPreview = useCallback((row: FontRowItem | undefined): void => {
    if (!row || row.origin === 'missing' || !latestCallbacks.current.onPreview) return;
    previewedRef.current = true;
    latestCallbacks.current.onPreview(row.name, row.matchedWeight);
  }, []);

  const cancelPreviewOnly = useCallback((): void => {
    if (!previewedRef.current) return;
    previewedRef.current = false;
    latestCallbacks.current.onCancel?.();
  }, []);

  const cancelAndClose = useCallback((): void => {
    clearHoverTimer();
    if (!committedRef.current) cancelPreviewOnly();
    latestCallbacks.current.onClose();
  }, [cancelPreviewOnly, clearHoverTimer]);

  // 组件卸载时若曾经触发过预览且未确认提交，确保无痕撤销预览（避免 StrictMode 初始挂卸误清外层 session）
  useEffect(() => {
    return () => {
      clearHoverTimer();
      if (!committedRef.current) cancelPreviewOnly();
    };
  }, [cancelPreviewOnly, clearHoverTimer]);

  useEffect(() => {
    if (!zhUi && filter === 'cjk') setFilter('all');
  }, [zhUi, filter]);

  const candidates = useMemo(() => {
    const infos = editor.fonts.familyInfos();
    const list: FontSearchCandidate[] = [];
    if (props.value !== null && editor.fonts.isMissing(props.value)) {
      const disp = displayFontNames(props.value, editor.fonts.label(props.value), zhUi);
      list.push({
        name: props.value,
        primary: disp.primary,
        ...(disp.secondary ? { secondary: disp.secondary } : {}),
        aliases: disp.aliases,
        origin: 'missing',
      });
    }
    for (const info of infos) {
      const disp = displayFontNames(info.name, editor.fonts.label(info.name), zhUi, info.aliases);
      list.push({
        name: info.name,
        primary: disp.primary,
        ...(disp.secondary ? { secondary: disp.secondary } : {}),
        aliases: disp.aliases,
        origin: info.origin,
        weights: info.weights,
        weightStyles: info.weightStyles,
        weightRange: editor.fonts.weightRangeOf(info.name),
      });
    }
    return list;
    // epoch：字体清单变了要重新构建搜索候选
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, props.value, epoch, zhUi]);

  const recentSet = useMemo(() => new Set(recentNames), [recentNames]);
  const usedInDoc = useMemo(() => {
    const used = new Set<string>();
    for (const u of fontsInUse(editor.store)) {
      const canon = editor.fonts.canonical(u.family);
      if (canon) used.add(canon);
    }
    return used;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, docVersion, epoch]);

  const filterTabs: FontFilterKind[] = useMemo(
    () => (zhUi ? ['all', 'cjk', 'document', 'recent'] : ['all', 'document', 'recent']),
    [zhUi],
  );

  const filteredCandidates = useMemo(() => {
    if (filter === 'document') {
      const rank = (c: FontSearchCandidate): number => (c.origin === 'missing' ? 0 : usedInDoc.has(c.name) ? 1 : 2);
      return candidates
        .filter((c) => c.origin === 'missing' || c.origin === 'document' || usedInDoc.has(c.name))
        .sort((a, b) => rank(a) - rank(b));
    }
    return filterFontCandidates(candidates, filter, recentSet);
  }, [candidates, filter, recentSet, usedInDoc]);

  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;

  const rows = useMemo((): Row[] => {
    const out: Row[] = [];
    if (isSearching) {
      const searchPool = filter === 'cjk' ? filteredCandidates : candidates;
      const hits = searchFonts(searchPool, trimmedQuery, { slot: props.slot });
      if (hits.length > 0) {
        out.push({
          kind: 'header',
          key: 'search-summary',
          label: t('fonts.searchCount', { count: hits.length }),
        });
      }
      for (const hit of hits) {
        const c = hit.candidate;
        const matchedWeightText =
          hit.matchedWeight !== undefined
            ? formatWeightLabel(hit.matchedWeight, hit.matchedWeightLabel, t, zhUi).shortLabel
            : undefined;
        out.push({
          kind: 'font',
          key: `s:${c.origin}:${c.name}:${hit.matchedWeight ?? ''}`,
          name: c.name,
          primary: c.primary,
          secondary: c.secondary ?? hit.matchedAlias,
          origin: c.origin,
          weightCount: c.weights?.length,
          ...(hit.matchedWeight !== undefined ? { matchedWeight: hit.matchedWeight, matchedWeightText } : {}),
          primaryHighlights: hit.primaryHighlights,
          secondaryHighlights: hit.secondaryHighlights,
        });
      }
      return out;
    }

    if (filter !== 'all') {
      const list =
        filter === 'recent'
          ? recentNames
              .map((n) => filteredCandidates.find((c) => c.name === n && c.origin !== 'missing'))
              .filter((c): c is FontSearchCandidate => c !== undefined)
          : filteredCandidates;
      for (const c of list) {
        out.push({
          kind: 'font',
          key: `f:${filter}:${c.origin}:${c.name}`,
          name: c.name,
          primary: c.primary,
          secondary: c.secondary,
          origin: c.origin,
          weightCount: c.weights?.length,
        });
      }
      return out;
    }

    // 浏览态（全部）：缺失 -> 当前文档 -> 最近使用 -> 文档内嵌 -> 内置 -> 本机
    const byName = new Map<string, FontSearchCandidate>();
    for (const c of candidates) {
      if (c.origin !== 'missing' && !byName.has(c.name)) byName.set(c.name, c);
    }

    const missingItems = candidates.filter((c) => c.origin === 'missing');
    if (missingItems.length > 0) {
      out.push({ kind: 'header', key: 'h:missing', label: t(ORIGIN_LABELS.missing), count: missingItems.length });
      for (const c of missingItems) {
        out.push({
          kind: 'font',
          key: `m:${c.name}`,
          name: c.name,
          primary: c.primary,
          secondary: c.secondary,
          origin: 'missing',
        });
      }
    }

    const docUsedItems = [...usedInDoc]
      .map((name) => byName.get(name))
      .filter((c): c is FontSearchCandidate => c !== undefined);
    if (docUsedItems.length > 0) {
      out.push({ kind: 'header', key: 'h:used', label: t('fonts.quickDocument'), count: docUsedItems.length });
      for (const c of docUsedItems) {
        out.push({
          kind: 'font',
          key: `u:${c.name}`,
          name: c.name,
          primary: c.primary,
          secondary: c.secondary,
          origin: c.origin,
          weightCount: c.weights?.length,
        });
      }
    }

    const recentItems = recentNames
      .map((name) => byName.get(name))
      .filter((c): c is FontSearchCandidate => c !== undefined && !usedInDoc.has(c.name));
    if (recentItems.length > 0) {
      out.push({ kind: 'header', key: 'h:recent', label: t('fonts.originRecent'), count: recentItems.length });
      for (const c of recentItems) {
        out.push({
          kind: 'font',
          key: `r:${c.name}`,
          name: c.name,
          primary: c.primary,
          secondary: c.secondary,
          origin: c.origin,
          weightCount: c.weights?.length,
        });
      }
    }

    for (const origin of ORIGINS) {
      const group = candidates.filter((c) => c.origin === origin);
      if (group.length === 0) continue;
      out.push({ kind: 'header', key: `h:${origin}`, label: t(ORIGIN_LABELS[origin]), count: group.length });
      for (const c of group) {
        out.push({
          kind: 'font',
          key: `o:${origin}:${c.name}`,
          name: c.name,
          primary: c.primary,
          secondary: c.secondary,
          origin,
          weightCount: c.weights?.length,
        });
      }
    }
    return out;
  }, [candidates, filteredCandidates, isSearching, trimmedQuery, props.slot, filter, recentNames, usedInDoc, t, zhUi]);

  const fonts = useMemo(() => rows.filter((r): r is FontRowItem => r.kind === 'font'), [rows]);

  // 打开时定位到当前选中字体（避开顶部“文档/最近”重复项，优先定位所在源分组中的位置）
  useEffect(() => {
    if (!props.value) return;
    const isSource = (r: Row): boolean =>
      r.kind === 'font' && r.name === props.value && !r.key.startsWith('r:') && !r.key.startsWith('u:');
    const rowIdx = rows.findIndex(isSource);
    const fallbackIdx = rowIdx >= 0 ? rowIdx : rows.findIndex((r) => r.kind === 'font' && r.name === props.value);
    if (fallbackIdx > 0 && listRef.current) {
      listRef.current.scrollTop = Math.max(0, fallbackIdx * ROW - LIST_HEIGHT / 2);
    }
    const fontIdx = fonts.findIndex(
      (r) => r.name === props.value && !r.key.startsWith('r:') && !r.key.startsWith('u:'),
    );
    setActive(Math.max(0, fontIdx >= 0 ? fontIdx : fonts.findIndex((r) => r.name === props.value)));
    // 只在打开时滚动一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node;
      if (ref.current?.contains(target) || props.triggerRef?.current?.contains(target)) return;
      cancelAndClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [cancelAndClose, props.triggerRef]);

  const pickFont = (name: string, weight?: number): void => {
    clearHoverTimer();
    committedRef.current = true;
    recordRecentFont(name);
    props.onPick(name, weight);
  };

  const moveActive = (delta: number): void => {
    if (fonts.length === 0) return;
    clearHoverTimer();
    const next = Math.max(0, Math.min(fonts.length - 1, active + delta));
    setActive(next);
    const row = fonts[next];
    triggerPreview(row);
    const index = row ? rows.indexOf(row) : -1;
    const list = listRef.current;
    if (!list || index < 0) return;
    if (index * ROW < list.scrollTop) list.scrollTop = index * ROW;
    else if ((index + 1) * ROW > list.scrollTop + LIST_HEIGHT) list.scrollTop = (index + 1) * ROW - LIST_HEIGHT;
  };

  const first = Math.max(0, Math.floor(scroll / ROW) - 4);
  const last = Math.min(rows.length, Math.ceil((scroll + LIST_HEIGHT) / ROW) + 4);
  const width = 328;
  const left = Math.max(8, Math.min(props.anchor.left, window.innerWidth - width - 8));
  const below = props.anchor.bottom + 4;
  // 搜出来的少时列表跟着变矮
  const listHeight = Math.min(LIST_HEIGHT, Math.max(3, rows.length) * ROW);
  const height = listHeight + (props.footer === false ? 88 : 186);
  const top = below + height > window.innerHeight - 8 ? Math.max(8, props.anchor.top - height - 4) : below;

  const content = (
    <div
      ref={ref}
      className="font-list"
      style={{ left, top, width }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          clearHoverTimer();
          if (!committedRef.current) cancelPreviewOnly();
          if (onEscape) onEscape();
          else latestCallbacks.current.onClose();
        } else if (event.key === 'ArrowDown') {
          event.preventDefault();
          moveActive(1);
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          moveActive(-1);
        } else if (event.key === 'Enter' && fonts[active]) {
          event.preventDefault();
          pickFont(fonts[active].name, fonts[active].matchedWeight);
        }
      }}
    >
      <div className="font-list-search-box">
        <Search size={14} className="font-list-search-icon" aria-hidden />
        <input
          ref={searchInputRef}
          className="field-input font-list-search"
          autoFocus
          placeholder={t('fonts.search')}
          aria-label={t('fonts.search')}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
            if (listRef.current) listRef.current.scrollTop = 0;
          }}
        />
        {query && (
          <button
            type="button"
            className="font-list-clear"
            title={t('fonts.clearSearch')}
            aria-label={t('fonts.clearSearch')}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setQuery('');
              setActive(0);
              if (listRef.current) listRef.current.scrollTop = 0;
              searchInputRef.current?.focus();
            }}
          >
            <X size={13} />
          </button>
        )}
      </div>

      <div className="font-filter-tabs" role="tablist" aria-label={t('fonts.filterLabel')}>
        {filterTabs.map((kind) => (
          <button
            key={kind}
            type="button"
            role="tab"
            aria-selected={filter === kind}
            className={`font-filter-tab${filter === kind ? ' is-active' : ''}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setFilter(kind);
              setActive(0);
              setScroll(0);
              if (listRef.current) listRef.current.scrollTop = 0;
            }}
          >
            {t(`fonts.filter.${kind}`)}
          </button>
        ))}
      </div>

      <div
        ref={listRef}
        className="font-list-rows"
        role="listbox"
        style={{ height: listHeight }}
        onScroll={(e) => {
          setScroll(e.currentTarget.scrollTop);
          clearHoverTimer();
          card.hide();
        }}
        onMouseLeave={() => {
          clearHoverTimer();
          card.hide();
        }}
      >
        <div style={{ height: rows.length * ROW, position: 'relative' }}>
          {rows.slice(first, last).map((row, i) => {
            const index = first + i;
            const style = { top: index * ROW, height: ROW };
            if (row.kind === 'header') {
              return (
                <div key={row.key} className="font-list-header" style={style}>
                  <span>{row.label}</span>
                  {row.count !== undefined && <span className="font-list-count">{row.count}</span>}
                </div>
              );
            }
            const selected = row.name === props.value && row.matchedWeight === undefined;
            const isActiveRow = fonts[active] === row;
            const previewCss = cssPreviewFont(row.name, row.primary, row.origin);
            return (
              <button
                key={row.key}
                type="button"
                role="option"
                aria-selected={selected}
                className={`font-list-row${isActiveRow ? ' is-active' : ''}${selected ? ' is-selected' : ''}`}
                style={style}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={(event) => {
                  const idx = fonts.indexOf(row);
                  if (idx >= 0) setActive(idx);
                  card.show(row.name, row.origin, event.currentTarget);
                  clearHoverTimer();
                  if (props.onPreview && row.origin !== 'missing') {
                    hoverTimerRef.current = setTimeout(() => {
                      hoverTimerRef.current = null;
                      triggerPreview(row);
                    }, HOVER_PREVIEW_DELAY);
                  }
                }}
                onClick={() => {
                  card.hide();
                  pickFont(row.name, row.matchedWeight);
                }}
              >
                <span className="font-row-check" aria-hidden>
                  {row.origin === 'missing' ? (
                    <AlertTriangle size={13} className="font-missing-icon" />
                  ) : selected ? (
                    <Check size={14} />
                  ) : null}
                </span>
                <span className="font-row-text">
                  <span className="font-row-main" style={previewCss ? { fontFamily: previewCss } : undefined}>
                    {renderHighlighted(row.primary, row.primaryHighlights)}
                  </span>
                  {row.secondary && (
                    <span className="font-row-sub">{renderHighlighted(row.secondary, row.secondaryHighlights)}</span>
                  )}
                </span>
                {row.matchedWeightText ? (
                  <span className="font-weight-badge">{row.matchedWeightText}</span>
                ) : isSearching ? (
                  <span className={`font-origin-badge is-${row.origin}`}>{t(`fonts.badge.${row.origin}`)}</span>
                ) : row.weightCount && row.weightCount > 1 ? (
                  <span className="font-weight-count" title={t('fonts.styleCountHint', { count: row.weightCount })}>
                    {row.weightCount}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
        {fonts.length === 0 && (
          <p className="menu-hint font-list-empty">
            {t(
              isSearching
                ? 'fonts.noMatch'
                : filter === 'document'
                  ? 'fonts.noDocFonts'
                  : filter === 'recent'
                    ? 'fonts.noRecentFonts'
                    : 'fonts.noMatch',
            )}
          </p>
        )}
      </div>
      {card.card}
      {props.footer !== false && (
        <FontSourceFooter editor={editor} sources={sources} onDone={cancelAndClose} onOpenDock={props.onOpenDock} />
      )}
    </div>
  );

  return typeof document === 'undefined' ? content : createPortal(content, document.body);
}

/** 本机字体的状态（还没允许时一个按钮），加字体文件、打开"文档里的字体"、展开独立字体面板 */
export function FontSourceFooter(props: {
  editor: Editor;
  sources: FontSources | null;
  onDone?: () => void;
  onOpenDock?: () => void;
  /** 在"文档里的字体"对话框里：不要再放打开它自己的按钮 */
  inDialog?: boolean;
}): ReactNode {
  const { t } = useTranslation();
  const { editor, sources } = props;
  const state = sources?.local.state ?? 'unsupported';
  const file = useRef<HTMLInputElement>(null);
  return (
    <div className="font-list-footer">
      {state === 'prompt' ? (
        <button type="button" className="text-btn" onClick={() => void sources?.local.request()}>
          {t('fonts.allowLocal')}
        </button>
      ) : (
        <p className="menu-hint">{t(`fonts.local.${state}`, { count: sources?.local.families.length ?? 0 })}</p>
      )}
      <div className="font-list-actions">
        <button type="button" className="text-btn" onClick={() => file.current?.click()}>
          {t('fonts.addFiles')}
        </button>
        {!props.inDialog && (
          <button
            type="button"
            className="text-btn"
            onClick={() => {
              props.onDone?.();
              openOverlay('fonts');
            }}
          >
            {t('fonts.documentFonts')}
          </button>
        )}
        {props.onOpenDock && (
          <button
            type="button"
            className="text-btn font-open-dock-btn"
            onClick={() => {
              props.onDone?.();
              props.onOpenDock?.();
            }}
          >
            <PanelRightOpen size={12} aria-hidden />
            <span>{t('fonts.openPanel')}</span>
          </button>
        )}
      </div>
      <input
        ref={file}
        type="file"
        hidden
        multiple
        accept={FONT_FILE_ACCEPT}
        onChange={(event) => {
          const files = [...(event.target.files ?? [])];
          event.target.value = '';
          if (files.length > 0) void addFontsWithReport(editor, files);
        }}
      />
    </div>
  );
}

/** 加字体文件，加完说一句加了哪些、哪些读不了 */
export async function addFontsWithReport(editor: Editor, files: readonly File[]): Promise<void> {
  try {
    const result = await addFontFiles(editor, files);
    if (result.families.length > 0) {
      toast(
        i18n.t('fonts.added', { count: result.families.length, names: result.families.join(i18n.t('pdf.separator')) }),
      );
    }
    for (const failure of result.failed) {
      toast(
        i18n.t('fonts.addFailed', { name: failure.file, reason: i18n.t(`fonts.reason.${failure.reason}`) }),
        'error',
      );
    }
  } catch (error) {
    console.error(error);
    toast(i18n.t('fonts.addFailed', { name: files.map((f) => f.name).join(', '), reason: '' }), 'error');
  }
}
