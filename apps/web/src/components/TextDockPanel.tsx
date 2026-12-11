import { AlertTriangle, Check, Copy, Languages, Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  fontsInUse,
  rangeStyle,
  sameStyleValue,
  CHARACTER_STYLE_KEYS,
  type CharacterStyle,
  type TextNode,
} from '@shiba/core';
import type { FontOrigin } from '@shiba/renderer';
import { useEditor, useEditorState, useSelectedNodes } from '../editor/context';
import {
  filterFontCandidates,
  loadRecentFonts,
  recordRecentFont,
  searchFonts,
  type FontFilterKind,
  type FontSearchCandidate,
} from '../font-search';
import {
  collectWeightOptions,
  createFontPreviewSession,
  cssPreviewFont,
  describeActiveFont,
  formatWeightLabel,
  type FontPreviewSession,
} from '../font-ui';
import { fontSourcesOf } from '../font-sources';
import { copyFontName, displayFontNames, FontSourceFooter, renderHighlighted, useFontList } from './FontPicker';
import { useFontInfoCard } from './FontInfoCard';

const ROW = 32;
const DEFAULT_LIST_HEIGHT = 420;
const ORIGINS: readonly FontOrigin[] = ['document', 'bundled', 'local'];

interface BrowserRowFont {
  kind: 'font';
  key: string;
  name: string;
  primary: string;
  secondary?: string;
  origin: FontOrigin | 'missing';
  weightCount?: number;
  matchedWeight?: number;
  matchedWeightText?: string;
  primaryHighlights?: number[];
  secondaryHighlights?: number[];
}

type BrowserRow = { kind: 'header'; key: string; label: string; count?: number } | BrowserRowFont;

const ORIGIN_LABELS: Record<FontOrigin | 'missing', string> = {
  document: 'fonts.originDocument',
  bundled: 'fonts.originBundled',
  local: 'fonts.originLocal',
  missing: 'fonts.originMissing',
};

/** 选中的文本当前在编辑或整体使用的字符样式（包含字体与字重及混合标记） */
function activeTextCharStyle(
  texts: readonly TextNode[],
  editing: { nodeId: string; start: number; end: number; typing: CharacterStyle | null } | null,
): { style: CharacterStyle; mixed: Set<keyof CharacterStyle> } | null {
  const first = texts[0];
  if (!first) return null;
  const target = editing?.nodeId === first.id ? editing : null;
  const caret = target !== null && target.start === target.end && first.text.length > 0;
  if (target?.typing && caret) return { style: target.typing, mixed: new Set() };
  if (target) return rangeStyle(first, target.start, target.end);
  const base = rangeStyle(first, 0, first.text.length);
  for (const node of texts.slice(1)) {
    const other = rangeStyle(node, 0, node.text.length);
    for (const key of CHARACTER_STYLE_KEYS) {
      if (other.mixed.has(key) || !sameStyleValue(key, other.style[key], base.style[key])) base.mixed.add(key);
    }
  }
  return base;
}

/**
 * 独立“字体”选项卡：
 * 1. 顶栏当前字体摘要 + 快捷字重药丸条（选中微软雅黑/思源黑体时无需切回属性栏即可一键点选 Light / Regular / Bold）；
 * 2. 搜索框（支持拼音首字母与「字体名 + 字重」联合搜索、方向键画布实时预览）+ 复合字体切换 + 扁平筛选标签；
 * 3. 通栏虚拟滚动字体列表 + 底部本机字体/添加文件快捷操作。
 */
export function TextDockPanel(): ReactNode {
  const editor = useEditor();
  const { t, i18n } = useTranslation();
  const nodes = useSelectedNodes();
  const editing = useEditorState((s) => s.textEditing);
  const docVersion = useEditorState((s) => s.docVersion);
  const epoch = useFontList(editor);
  const sources = fontSourcesOf(editor);
  const zhUi = i18n.language.startsWith('zh');

  const textNodes = nodes.filter((n): n is TextNode => n.type === 'text');
  const charState = activeTextCharStyle(textNodes, editing);
  const currentFamily = charState?.style.fontFamily ?? null;
  const fontMixed = charState?.mixed.has('fontFamily') ?? false;
  const weightMixed = charState?.mixed.has('fontWeight') ?? false;

  const [composite, setComposite] = useState(false);
  const [slot, setSlot] = useState<'latin' | 'cjk'>(() => (zhUi ? 'cjk' : 'latin'));
  const [filter, setFilter] = useState<FontFilterKind>('all');
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [scroll, setScroll] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_LIST_HEIGHT);
  const [recentNames, setRecentNames] = useState<string[]>(() => loadRecentFonts());
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<FontPreviewSession | null>(null);
  const card = useFontInfoCard();

  useEffect(() => {
    if (!zhUi && filter === 'cjk') setFilter('all');
  }, [zhUi, filter]);

  // 面板打开时若未处于画布文字输入态，自动聚焦搜索框，打开即搜
  useEffect(() => {
    if (!editor.getState().textEditing) {
      searchRef.current?.focus({ preventScroll: true });
    }
    return () => {
      previewRef.current?.cancel();
      previewRef.current = null;
    };
  }, [editor]);

  const infos = editor.fonts.familyInfos();
  const fontSummary = currentFamily && !fontMixed ? describeActiveFont(editor, currentFamily, zhUi, infos) : null;
  const primarySlot: 'latin' | 'cjk' = zhUi ? 'cjk' : 'latin';
  const activeSlot: 'latin' | 'cjk' = composite ? slot : primarySlot;
  // 非复合模式仅当字体完全统一（不含 PDF 内嵌子集）时标为已选中，避免误给未完全生效的备用字体打勾
  const selectedFont =
    !currentFamily || fontMixed ? null : composite ? currentFamily[slot] : (fontSummary?.unifiedName ?? null);

  // 监听列表视口高度变化，保证全高虚拟滚动准确渲染可视行
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const updateHeight = (): void => {
      const h = Math.max(160, el.clientHeight);
      setViewportHeight((prev) => (Math.abs(prev - h) >= 2 ? h : prev));
    };
    updateHeight();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const candidates = useMemo(() => {
    const familyInfos = editor.fonts.familyInfos();
    const list: FontSearchCandidate[] = [];
    if (selectedFont !== null && editor.fonts.isMissing(selectedFont)) {
      const disp = displayFontNames(selectedFont, editor.fonts.label(selectedFont), zhUi);
      list.push({
        name: selectedFont,
        primary: disp.primary,
        ...(disp.secondary ? { secondary: disp.secondary } : {}),
        aliases: disp.aliases,
        origin: 'missing',
      });
    }
    for (const info of familyInfos) {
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, selectedFont, epoch, zhUi]);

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
      const rank = (c: FontSearchCandidate): number => {
        if (c.origin === 'missing') return 0;
        if (usedInDoc.has(c.name)) return 1;
        return 2;
      };
      return candidates
        .filter((c) => c.origin === 'missing' || c.origin === 'document' || usedInDoc.has(c.name))
        .sort((a, b) => rank(a) - rank(b));
    }
    return filterFontCandidates(candidates, filter, recentSet);
  }, [candidates, filter, recentSet, usedInDoc]);

  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;

  const rows = useMemo((): BrowserRow[] => {
    const out: BrowserRow[] = [];
    if (isSearching) {
      const searchPool = filter === 'cjk' ? filteredCandidates : candidates;
      const hits = searchFonts(searchPool, trimmedQuery, { slot: activeSlot });
      if (hits.length > 0) {
        out.push({ kind: 'header', key: 'search-sum', label: t('fonts.searchCount', { count: hits.length }) });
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

    const byName = new Map<string, FontSearchCandidate>();
    for (const c of filteredCandidates) {
      if (c.origin !== 'missing' && !byName.has(c.name)) byName.set(c.name, c);
    }

    const missingItems = filteredCandidates.filter((c) => c.origin === 'missing');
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
      const group = filteredCandidates.filter((c) => c.origin === origin);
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
  }, [candidates, filteredCandidates, isSearching, trimmedQuery, activeSlot, filter, recentNames, usedInDoc, t, zhUi]);

  const fontRows = useMemo(() => rows.filter((r): r is BrowserRowFont => r.kind === 'font'), [rows]);

  useEffect(() => {
    setActive(0);
    setScroll(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [filter, trimmedQuery, activeSlot]);

  const buildFontPatch = (name: string, weight?: number): Partial<CharacterStyle> => {
    const nextFamily = composite && currentFamily ? { ...currentFamily, [slot]: name } : { latin: name, cjk: name };
    return {
      fontFamily: nextFamily,
      ...(weight !== undefined ? { fontWeight: weight } : {}),
    };
  };

  const cancelPreview = (): void => {
    previewRef.current?.cancel();
    previewRef.current = null;
  };

  const previewRow = (row: BrowserRowFont | undefined): void => {
    if (!row || row.origin === 'missing' || !currentFamily) return;
    previewRef.current ??= createFontPreviewSession(editor);
    previewRef.current.preview(buildFontPatch(row.name, row.matchedWeight));
  };

  const applyFont = (name: string, weight?: number): void => {
    setRecentNames(recordRecentFont(name));
    if (!currentFamily) return;
    const patch = buildFontPatch(name, weight);
    if (previewRef.current) {
      previewRef.current.commit(patch, true);
      previewRef.current = null;
    } else {
      editor.commands.run('text.style', { patch, refocus: true });
    }
  };

  const applyWeight = (weight: number): void => {
    cancelPreview();
    editor.commands.run('text.style', { patch: { fontWeight: weight }, refocus: true });
  };

  const toggleComposite = (): void => {
    cancelPreview();
    if (composite && currentFamily && currentFamily.latin !== currentFamily.cjk) {
      const unified = currentFamily[primarySlot];
      editor.commands.run('text.style', {
        patch: { fontFamily: { latin: unified, cjk: unified } },
        refocus: true,
      });
    }
    setComposite((v) => !v);
  };

  const moveActive = (delta: number): void => {
    if (fontRows.length === 0) return;
    const next = Math.max(0, Math.min(fontRows.length - 1, active + delta));
    setActive(next);
    const row = fontRows[next];
    previewRow(row);
    const index = row ? rows.indexOf(row) : -1;
    const list = listRef.current;
    if (!list || index < 0) return;
    const visibleHeight = Math.max(160, list.clientHeight || viewportHeight);
    if (index * ROW < list.scrollTop) list.scrollTop = index * ROW;
    else if ((index + 1) * ROW > list.scrollTop + visibleHeight) list.scrollTop = (index + 1) * ROW - visibleHeight;
  };

  const slotInfo = (s: 'latin' | 'cjk'): { raw: string; primary: string; secondary?: string; missing: boolean } => {
    const raw = currentFamily ? currentFamily[s] : s === 'cjk' ? 'Noto Sans SC' : 'Inter';
    const isMissing = editor.fonts.isMissing(raw);
    const info = infos.find((f) => f.name === raw || f.name === editor.fonts.canonical(raw));
    const disp = displayFontNames(raw, editor.fonts.label(raw), zhUi, info?.aliases);
    return { raw, primary: disp.primary, secondary: disp.secondary, missing: isMissing };
  };

  const { options: weightOptions } = collectWeightOptions(
    editor,
    !fontMixed ? currentFamily : null,
    charState && !weightMixed ? charState.style.fontWeight : null,
    t,
    zhUi,
  );
  // 只在选中文本且当前字体有至少 2 种字重时显示快捷字重条
  const nativeWeightOptions = weightOptions.filter((o) => o.native);
  const shownWeightPills = nativeWeightOptions.length >= 2 ? nativeWeightOptions : weightOptions;

  const firstVisible = Math.max(0, Math.floor(scroll / ROW) - 3);
  const lastVisible = Math.min(rows.length, Math.ceil((scroll + viewportHeight) / ROW) + 3);

  const latinSlot = slotInfo('latin');
  const cjkSlot = slotInfo('cjk');

  return (
    <div className="text-dock">
      <div className="font-dock-controls">
        {currentFamily && !composite && (
          <div className="font-dock-current">
            <div className="font-dock-current-row">
              <div className="font-dock-current-info" title={fontSummary?.primaryLabel ?? t('text.mixed')}>
                {fontSummary?.missing && <AlertTriangle size={12} className="font-missing-icon" aria-hidden />}
                <span className="font-dock-current-name">
                  {fontMixed ? t('text.mixed') : (fontSummary?.primaryLabel ?? '—')}
                </span>
                {fontSummary?.embedded ? (
                  <span className="text-font-bar-tag">{t('fonts.embeddedSubsetBadge')}</span>
                ) : (
                  fontSummary?.secondaryLabel && (
                    <span className="font-dock-current-sub">{fontSummary.secondaryLabel}</span>
                  )
                )}
              </div>
              {fontSummary && (
                <button
                  type="button"
                  className="font-copy-btn"
                  title={t('fonts.copyName')}
                  aria-label={t('fonts.copyName')}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => void copyFontName(fontSummary.primaryLabel)}
                >
                  <Copy size={12} />
                </button>
              )}
            </div>

            {fontSummary?.embedded && (
              <div className="text-font-warning">
                <span>{t('fonts.embeddedSubsetHint')}</span>
                <button
                  type="button"
                  className="text-btn text-chip-btn"
                  onClick={() => applyFont(fontSummary.secondaryRaw ?? 'Noto Sans SC')}
                >
                  {t('fonts.unifyWith', { name: fontSummary.secondaryLabel ?? t('fonts.defaultCjk') })}
                </button>
              </div>
            )}

            {fontSummary && !fontSummary.embedded && fontSummary.latinOverridesCjk && (
              <div className="text-font-warning">
                <span>
                  {t('fonts.latinOverridesCjkHint', { latin: fontSummary.secondaryLabel ?? currentFamily.latin })}
                </span>
                <button type="button" className="text-btn text-chip-btn" onClick={() => applyFont(currentFamily.cjk)}>
                  {t('fonts.unifyFont')}
                </button>
              </div>
            )}

            {!fontMixed && shownWeightPills.length > 0 && (
              <div className="font-weight-pills" role="group" aria-label={t('text.weight')}>
                {shownWeightPills.map((opt) => {
                  const isCurrent = !weightMixed && charState?.style.fontWeight === opt.weight;
                  return (
                    <button
                      key={opt.weight}
                      type="button"
                      className={`font-weight-pill${isCurrent ? ' is-active' : ''}`}
                      title={opt.fullLabel}
                      aria-pressed={isCurrent}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => applyWeight(opt.weight)}
                    >
                      {opt.shortLabel}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {composite && (
          <div className="font-slot-tabs" role="tablist" aria-label={t('fonts.slotLabel')}>
            {(['cjk', 'latin'] as const).map((s) => {
              const info = s === 'cjk' ? cjkSlot : latinSlot;
              return (
                <div
                  key={s}
                  role="tab"
                  tabIndex={0}
                  aria-selected={slot === s}
                  className={`font-slot-tab${slot === s ? ' is-active' : ''}`}
                  onClick={() => setSlot(s)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setSlot(s);
                    }
                  }}
                >
                  <div className="font-slot-head">
                    <span className="font-slot-kind">{t(s === 'cjk' ? 'text.fontCjk' : 'text.fontLatin')}</span>
                    <button
                      type="button"
                      className="font-copy-btn"
                      title={t('fonts.copyName')}
                      aria-label={t('fonts.copyName')}
                      onClick={(event) => {
                        event.stopPropagation();
                        void copyFontName(info.primary);
                      }}
                    >
                      <Copy size={11} />
                    </button>
                  </div>
                  <div className="font-slot-value" title={info.primary}>
                    {info.missing && <AlertTriangle size={11} className="font-missing-icon" aria-hidden />}
                    <span>{info.primary}</span>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div className="font-search-row">
          <div
            className="font-list-search-box"
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault();
                moveActive(1);
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                moveActive(-1);
              } else if (event.key === 'Enter' && fontRows[active]) {
                event.preventDefault();
                applyFont(fontRows[active].name, fontRows[active].matchedWeight);
              } else if (event.key === 'Escape') {
                if (previewRef.current) {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelPreview();
                } else if (query) {
                  event.stopPropagation();
                  setQuery('');
                }
              }
            }}
          >
            <Search size={14} className="font-list-search-icon" aria-hidden />
            <input
              ref={searchRef}
              className="field-input font-list-search"
              placeholder={t('fonts.search')}
              aria-label={t('fonts.search')}
              value={query}
              onBlur={cancelPreview}
              onChange={(e) => {
                cancelPreview();
                setQuery(e.target.value);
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
                  cancelPreview();
                  setQuery('');
                  searchRef.current?.focus();
                }}
              >
                <X size={13} />
              </button>
            )}
          </div>
          <button
            type="button"
            className={`inspector-header-btn font-composite-btn${composite ? ' is-active' : ''}`}
            title={t('fonts.compositeHint')}
            aria-label={t('fonts.composite')}
            aria-pressed={composite}
            onClick={toggleComposite}
          >
            <Languages size={15} />
          </button>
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
                cancelPreview();
                setFilter(kind);
              }}
            >
              {t(`fonts.filter.${kind}`)}
            </button>
          ))}
        </div>
      </div>

      <div
        ref={listRef}
        className="font-list-rows text-font-list"
        role="listbox"
        aria-label={t('fonts.libraryTitle')}
        onScroll={(e) => {
          setScroll(e.currentTarget.scrollTop);
          card.hide();
        }}
        onMouseLeave={card.hide}
      >
        <div style={{ height: rows.length * ROW, position: 'relative' }}>
          {rows.slice(firstVisible, lastVisible).map((row, i) => {
            const index = firstVisible + i;
            const style = { top: index * ROW, height: ROW };
            if (row.kind === 'header') {
              return (
                <div key={row.key} className="font-list-header" style={style}>
                  <span>{row.label}</span>
                  {row.count !== undefined && <span className="font-list-count">{row.count}</span>}
                </div>
              );
            }
            const selected = selectedFont === row.name && row.matchedWeight === undefined;
            const isActiveRow = fontRows[active] === row;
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
                  const idx = fontRows.indexOf(row);
                  if (idx >= 0) setActive(idx);
                  card.show(row.name, row.origin, event.currentTarget);
                }}
                onClick={() => {
                  card.hide();
                  applyFont(row.name, row.matchedWeight);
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
                ) : isSearching || filter !== 'all' ? (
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
        {fontRows.length === 0 && (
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
      <div className="text-font-dock-footer">
        <FontSourceFooter editor={editor} sources={sources} />
      </div>
    </div>
  );
}
