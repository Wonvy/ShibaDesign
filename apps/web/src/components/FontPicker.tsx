import { AlertTriangle, Check, ChevronDown, Copy, Search, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Editor } from '@shiba/editor';
import type { FontOrigin } from '@shiba/renderer';
import { useEditor } from '../editor/context';
import { aliasesForFamily, preferredChineseAlias } from '../font-names';
import { loadRecentFonts, recordRecentFont, searchFonts, type FontSearchCandidate } from '../font-search';
import { addFontFiles, FONT_FILE_ACCEPT, fontSourcesOf, type FontSources } from '../font-sources';
import { i18n } from '../i18n';
import { openOverlay } from '../menus/overlays';
import { toast } from '../ui/toast';

/** 行高与列表可视高度（本机字体可能上千种，保持虚拟滚动） */
const ROW = 32;
const LIST_HEIGHT = 340;
const ORIGINS: readonly FontOrigin[] = ['document', 'bundled', 'local'];

interface FontRowItem {
  kind: 'font';
  key: string;
  name: string;
  primary: string;
  secondary?: string;
  origin: FontOrigin | 'missing';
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

/** 按当前界面语言决定主/副显示名称 */
export function displayFontNames(
  name: string,
  label: string,
  zhUi: boolean,
  extraAliases?: readonly string[],
): { primary: string; secondary?: string; aliases: string[] } {
  const aliases = aliasesForFamily(name, extraAliases);
  if (zhUi) {
    const zhAlias = preferredChineseAlias(name, extraAliases);
    if (zhAlias) {
      return {
        primary: zhAlias,
        secondary: label,
        aliases,
      };
    }
  }
  return {
    primary: label,
    aliases,
  };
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
 * 点开是一个支持中文别名、英文词首及拼音首字母的搜索列表，并带最近使用与命中高亮；右侧支持一键复制字体名称。
 */
export function FontPicker(props: {
  /** 现在的字体；选中的几段字不一样时是 null */
  value: string | null;
  slot: 'latin' | 'cjk';
  label: string;
  onPick: (name: string) => void;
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
          value={value}
          slot={slot}
          onPick={(name) => {
            setOpen(false);
            props.onPick(name);
          }}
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

/** 弹出来的字体列表。也给"文档里的字体"对话框的"替换为"用 */
export function FontList(props: {
  anchor: DOMRect;
  value: string | null;
  slot?: 'latin' | 'cjk';
  onPick: (name: string) => void;
  onClose: () => void;
  onEscape?: () => void;
  /** 底下的本机字体状态和按钮；"文档里的字体"对话框自己有，不要 */
  footer?: boolean;
}): ReactNode {
  const editor = useEditor();
  const { t, i18n: i18nInst } = useTranslation();
  const epoch = useFontList(editor);
  const sources = fontSourcesOf(editor);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [scroll, setScroll] = useState(0);
  const [recentNames] = useState<string[]>(() => loadRecentFonts());
  const ref = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const { onClose, onEscape } = props;
  const zhUi = i18nInst.language.startsWith('zh');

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
      });
    }
    return list;
    // epoch：字体清单变了要重新构建搜索候选
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, props.value, epoch, zhUi]);

  const trimmedQuery = query.trim();
  const isSearching = trimmedQuery.length > 0;

  const rows = useMemo((): Row[] => {
    const out: Row[] = [];
    if (isSearching) {
      const hits = searchFonts(candidates, trimmedQuery, { slot: props.slot });
      if (hits.length > 0) {
        out.push({
          kind: 'header',
          key: 'search-summary',
          label: t('fonts.searchCount', { count: hits.length }),
        });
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

    // 浏览态：缺失 -> 最近使用 -> 文档 -> 内置 -> 本机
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
        });
      }
    }
    return out;
  }, [candidates, isSearching, trimmedQuery, props.slot, recentNames, t]);

  const fonts = useMemo(() => rows.filter((r): r is FontRowItem => r.kind === 'font'), [rows]);

  // 打开时定位到当前选中字体（避开“最近使用”重复项，优先定位所在源分组中的位置或第一项）
  useEffect(() => {
    const rowIdx = rows.findIndex((r) => r.kind === 'font' && r.name === props.value && !r.key.startsWith('r:'));
    const fallbackIdx = rowIdx >= 0 ? rowIdx : rows.findIndex((r) => r.kind === 'font' && r.name === props.value);
    if (fallbackIdx > 0 && listRef.current) {
      listRef.current.scrollTop = Math.max(0, fallbackIdx * ROW - LIST_HEIGHT / 2);
    }
    const fontIdx = fonts.findIndex((r) => r.name === props.value && !r.key.startsWith('r:'));
    setActive(Math.max(0, fontIdx >= 0 ? fontIdx : fonts.findIndex((r) => r.name === props.value)));
    // 只在打开时滚动一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent): void => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [onClose]);

  const pickFont = (name: string): void => {
    recordRecentFont(name);
    props.onPick(name);
  };

  const moveActive = (delta: number): void => {
    if (fonts.length === 0) return;
    const next = Math.max(0, Math.min(fonts.length - 1, active + delta));
    setActive(next);
    const index = rows.indexOf(fonts[next]!);
    const list = listRef.current;
    if (!list || index < 0) return;
    if (index * ROW < list.scrollTop) list.scrollTop = index * ROW;
    else if ((index + 1) * ROW > list.scrollTop + LIST_HEIGHT) list.scrollTop = (index + 1) * ROW - LIST_HEIGHT;
  };

  const first = Math.max(0, Math.floor(scroll / ROW) - 4);
  const last = Math.min(rows.length, Math.ceil((scroll + LIST_HEIGHT) / ROW) + 4);
  const width = 316;
  const left = Math.max(8, Math.min(props.anchor.left, window.innerWidth - width - 8));
  const below = props.anchor.bottom + 4;
  // 搜出来的少时列表跟着变矮
  const listHeight = Math.min(LIST_HEIGHT, Math.max(2, rows.length) * ROW);
  const height = listHeight + (props.footer === false ? 56 : 156);
  const top = below + height > window.innerHeight - 8 ? Math.max(8, props.anchor.top - height - 4) : below;

  return (
    <div
      ref={ref}
      className="font-list"
      style={{ left, top, width }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Escape') {
          event.preventDefault();
          if (onEscape) onEscape();
          else onClose();
        } else if (event.key === 'ArrowDown') {
          event.preventDefault();
          moveActive(1);
        } else if (event.key === 'ArrowUp') {
          event.preventDefault();
          moveActive(-1);
        } else if (event.key === 'Enter' && fonts[active]) {
          event.preventDefault();
          pickFont(fonts[active].name);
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

      <div
        ref={listRef}
        className="font-list-rows"
        role="listbox"
        style={{ height: listHeight }}
        onScroll={(e) => setScroll(e.currentTarget.scrollTop)}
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
            const selected = row.name === props.value;
            const isActiveRow = fonts[active] === row;
            return (
              <button
                key={row.key}
                type="button"
                role="option"
                aria-selected={selected}
                className={`font-list-row${isActiveRow ? ' is-active' : ''}${selected ? ' is-selected' : ''}`}
                style={style}
                onMouseEnter={() => {
                  const idx = fonts.indexOf(row);
                  if (idx >= 0) setActive(idx);
                }}
                onClick={() => pickFont(row.name)}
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
                {isSearching && (
                  <span className={`font-origin-badge is-${row.origin}`}>{t(`fonts.badge.${row.origin}`)}</span>
                )}
              </button>
            );
          })}
        </div>
        {fonts.length === 0 && <p className="menu-hint font-list-empty">{t('fonts.noMatch')}</p>}
      </div>
      {props.footer !== false && <FontSourceFooter editor={editor} sources={sources} onDone={onClose} />}
    </div>
  );
}

/** 本机字体的状态（还没允许时一个按钮），加字体文件、打开"文档里的字体" */
export function FontSourceFooter(props: {
  editor: Editor;
  sources: FontSources | null;
  onDone?: () => void;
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
