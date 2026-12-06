import { AlertTriangle, Check, Copy, Languages, Search, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { fontsInUse, rangeStyle, type CharacterStyle, type TextNode } from '@shiba/core';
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
import { copyFontName, displayFontNames, renderHighlighted, useFontList } from './FontPicker';
import { fontSourcesOf } from '../font-sources';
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

/** 选中的文本当前在编辑或整体使用的字体组合 */
function activeFontFamily(
  texts: readonly TextNode[],
  editing: { nodeId: string; start: number; end: number; typing: CharacterStyle | null } | null,
): { latin: string; cjk: string } {
  const first = texts[0];
  if (!first) return { latin: 'Inter', cjk: 'Noto Sans SC' };
  const target = editing?.nodeId === first.id ? editing : null;
  const caret = target !== null && target.start === target.end && first.text.length > 0;
  if (target?.typing && caret) return target.typing.fontFamily;
  if (target) return rangeStyle(first, target.start, target.end).style.fontFamily;
  return rangeStyle(first, 0, first.text.length).style.fontFamily;
}

/**
 * 独立“字体”选项卡（极简三层布局）：
 * 1. 单行顶栏：直接展示当前字体 + 一键复制（无选中或复合模式时显示标题/双槽位） + 右侧 3 枚轻量图标（复合字体 / 文档字体 / 导入字体）；
 * 2. 搜索框 + 扁平筛选标签栏；
 * 3. 通栏无框虚拟滚动字体列表，撑满剩余全部高度。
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
  const currentFamily = textNodes.length > 0 ? activeFontFamily(textNodes, editing) : null;

  const [composite, setComposite] = useState(false);
  const [slot, setSlot] = useState<'latin' | 'cjk'>(() => (zhUi ? 'cjk' : 'latin'));
  const [filter, setFilter] = useState<FontFilterKind>('document');
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [scroll, setScroll] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_LIST_HEIGHT);
  const [recentNames, setRecentNames] = useState<string[]>(() => loadRecentFonts());
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const card = useFontInfoCard();

  useEffect(() => {
    if (!zhUi && filter === 'cjk') setFilter('document');
  }, [zhUi, filter]);

  const primarySlot: 'latin' | 'cjk' = zhUi ? 'cjk' : 'latin';
  const activeSlot: 'latin' | 'cjk' = composite ? slot : primarySlot;
  const selectedFont = currentFamily ? currentFamily[activeSlot] : null;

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
    const infos = editor.fonts.familyInfos();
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
    for (const info of infos) {
      const disp = displayFontNames(info.name, editor.fonts.label(info.name), zhUi, info.aliases);
      list.push({
        name: info.name,
        primary: disp.primary,
        ...(disp.secondary ? { secondary: disp.secondary } : {}),
        aliases: disp.aliases,
        origin: info.origin,
      });
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, selectedFont, epoch, zhUi]);

  const recentSet = useMemo(() => new Set(recentNames), [recentNames]);
  const usedInDoc = useMemo(() => {
    const used = new Set<string>();
    for (const u of fontsInUse(editor.store)) {
      used.add(editor.fonts.canonical(u.family) ?? u.family);
    }
    return used;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, docVersion, epoch]);

  const filterTabs: FontFilterKind[] = useMemo(
    () => (zhUi ? ['document', 'recent', 'all', 'cjk'] : ['document', 'recent', 'all']),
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
        out.push({
          kind: 'font',
          key: `s:${c.origin}:${c.name}`,
          name: c.name,
          primary: c.primary,
          secondary: c.secondary ?? hit.matchedAlias,
          origin: c.origin,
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

    const recentItems = recentNames
      .map((name) => byName.get(name))
      .filter((c): c is FontSearchCandidate => c !== undefined);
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
        });
      }
    }
    return out;
  }, [candidates, filteredCandidates, isSearching, trimmedQuery, activeSlot, filter, recentNames, t]);

  const fontRows = useMemo(() => rows.filter((r): r is BrowserRowFont => r.kind === 'font'), [rows]);

  useEffect(() => {
    setActive(0);
    setScroll(0);
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [filter, trimmedQuery, activeSlot]);

  const applyFont = (name: string): void => {
    setRecentNames(recordRecentFont(name));
    if (!currentFamily) return;
    // 默认单字体模式下同步应用到中/西文；打开“复合字体”后才只修改当前槽位
    const nextFamily = composite ? { ...currentFamily, [slot]: name } : { latin: name, cjk: name };
    editor.commands.run('text.style', {
      patch: { fontFamily: nextFamily },
      refocus: true,
    });
  };

  const toggleComposite = (): void => {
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
    const index = rows.indexOf(fontRows[next]!);
    const list = listRef.current;
    if (!list || index < 0) return;
    const visibleHeight = Math.max(160, list.clientHeight || viewportHeight);
    if (index * ROW < list.scrollTop) list.scrollTop = index * ROW;
    else if ((index + 1) * ROW > list.scrollTop + visibleHeight) list.scrollTop = (index + 1) * ROW - visibleHeight;
  };

  const slotInfo = (s: 'latin' | 'cjk'): { raw: string; primary: string; secondary?: string; missing: boolean } => {
    const raw = currentFamily ? currentFamily[s] : s === 'cjk' ? 'Noto Sans SC' : 'Inter';
    const isMissing = editor.fonts.isMissing(raw);
    const info = editor.fonts.familyInfos().find((f) => f.name === raw || f.name === editor.fonts.canonical(raw));
    const disp = displayFontNames(raw, editor.fonts.label(raw), zhUi, info?.aliases);
    return { raw, primary: disp.primary, secondary: disp.secondary, missing: isMissing };
  };

  const firstVisible = Math.max(0, Math.floor(scroll / ROW) - 3);
  const lastVisible = Math.min(rows.length, Math.ceil((scroll + viewportHeight) / ROW) + 3);

  const latinSlot = slotInfo('latin');
  const cjkSlot = slotInfo('cjk');
  const localState = sources?.local.state ?? 'unsupported';

  return (
    <div className="text-dock">
      <div className="font-dock-controls">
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
                applyFont(fontRows[active].name);
              } else if (event.key === 'Escape' && query) {
                event.stopPropagation();
                setQuery('');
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
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button
                type="button"
                className="font-list-clear"
                title={t('fonts.clearSearch')}
                aria-label={t('fonts.clearSearch')}
                onClick={() => {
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
              onClick={() => setFilter(kind)}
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
            const selected = selectedFont === row.name;
            const isActiveRow = fontRows[active] === row;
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
                  applyFont(row.name);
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
                  <span
                    className="font-row-main"
                    style={
                      row.origin !== 'missing'
                        ? { fontFamily: `"${row.name.replace(/"/g, '')}", sans-serif` }
                        : undefined
                    }
                  >
                    {renderHighlighted(row.primary, row.primaryHighlights)}
                  </span>
                  {row.secondary && (
                    <span className="font-row-sub">{renderHighlighted(row.secondary, row.secondaryHighlights)}</span>
                  )}
                </span>
                {(isSearching || filter !== 'all') && (
                  <span className={`font-origin-badge is-${row.origin}`}>{t(`fonts.badge.${row.origin}`)}</span>
                )}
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
      {localState === 'prompt' && (
        <div className="text-font-local-prompt">
          <button type="button" className="text-btn text-btn-small" onClick={() => void sources?.local.request()}>
            {t('fonts.allowLocal')}
          </button>
        </div>
      )}
    </div>
  );
}
