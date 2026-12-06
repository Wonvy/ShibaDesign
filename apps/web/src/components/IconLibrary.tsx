import { DynamicIcon, dynamicIconImports, iconNames, type IconName } from 'lucide-react/dynamic';
import { Languages, LoaderCircle, Search, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { NodeId, Point } from '@shiba/core';
import { selectedIconTargets, type Editor, type IconNode } from '@shiba/editor';
import { useEditor } from '../editor/context';
import {
  ICON_CATEGORIES,
  iconCategory,
  pushRecentIcon,
  recentIcons,
  searchIcons,
  type IconCategory,
} from '../icons/catalog';
import {
  ICONIFY_LIMIT,
  ICON_PREFIXES,
  ICON_SETS,
  batches,
  collectionUrl,
  iconLabel,
  iconSet,
  iconSvg,
  iconsUrl,
  parseCollection,
  parseIcons,
  parseSearch,
  parseSearchTotal,
  searchUrl,
  type IconBody,
  type OnlineIcon,
} from '../icons/iconify';
import { insertSvg, replaceSvg } from '../files';
import { BrowseBar } from '../ui/BrowseBar';
import { Select, type SelectOption } from '../ui/Select';
import { ICON_CELL, ICON_PER_PAGE, pageCount, pageSlice, usePanelSize, type PanelSize } from '../ui/panel-view';
import { toast } from '../ui/toast';
import { hasChinese, translateSearchTerm, type TranslateResult } from '../ui/translate';
import { ICON_DRAG_TYPE } from './AssetsPanel';

/** 在线图标：打字停下来多久才去搜 */
const SEARCH_DELAY = 350;
/** 选中图形时单击等待多久确认不是双击（双击直接替换选中的图形，不额外插入一个） */
const DOUBLE_CLICK_DELAY = 240;
/** 在线的图标前面加这个，和本机的 lucide 分开（拖到画布上时也靠它认） */
const ONLINE_PREFIX = 'iconify:';
/** 上次用的是哪一套 */
const LAST_SET = 'shiba.iconSet';
/** 默认插入尺寸与描边粗细（按 24 画布计） */
const DEFAULT_ICON_SIZE = 48;
const DEFAULT_ICON_STROKE = 2;

/** "本机自带"或者某一套在线图标的前缀 */
type Source = 'local' | 'online' | string;

function lastSource(): Source {
  try {
    const saved = localStorage.getItem(LAST_SET);
    if (saved === 'local' || saved === 'online' || (saved && iconSet(saved))) return saved;
  } catch {
    // 读不了就用本机的
  }
  return 'local';
}

/**
 * 按名字取一个图标放到画布上（点图标放在中间，拖到画布上放在松手处；拖到目标图形/原图标上或选中图形时双击
 * 直接替换它，等比调整成原尺寸并自动继承原轮廓和颜色）。
 * 本机的 lucide 变成一条描边的钢笔路径（大小和粗细用图标库里选好的）；
 * 在线的（名字是 "iconify:套:名字"）取它的 SVG，按打开 SVG 那一套拆成可以编辑的对象
 */
export async function insertIconByName(
  editor: Editor,
  name: string,
  at?: Point,
  targetIds?: NodeId | readonly NodeId[],
): Promise<void> {
  const size = DEFAULT_ICON_SIZE;
  const stroke = DEFAULT_ICON_STROKE;
  const ids = targetIds
    ? (typeof targetIds === 'string' ? [targetIds] : targetIds).filter((id) => editor.store.has(id))
    : [];
  if (name.startsWith(ONLINE_PREFIX)) {
    const [prefix, iconName] = name.slice(ONLINE_PREFIX.length).split(':');
    if (!prefix || !iconName) return;
    const icon = await fetchIcon({ prefix, name: iconName });
    if (!icon) return;
    // 点一下放在画布中间（和本机图标一样）；拖到目标图形上或双击选中图形时直接替换；拖到空白处放在松手的地方
    const label = iconLabel({ prefix, name: iconName });
    const svg = iconSvg(icon, size);
    if (ids.length > 0) {
      await replaceSvg(editor, svg, label, ids, at ?? editor.defaultInsertPoint());
    } else {
      await insertSvg(editor, svg, label, at ?? editor.defaultInsertPoint());
    }
    pushRecentIcon(name);
    return;
  }
  if (!(name in dynamicIconImports)) return;
  const module = (await dynamicIconImports[name as IconName]()) as { __iconData?: { node: IconNode } };
  const node = module.__iconData?.node;
  if (!node) return;
  if (ids.length > 0) {
    editor.commands.run('icon.replace', { targetIds: ids, name, node, strokeWidth: stroke });
  } else {
    editor.commands.run('icon.insert', { name, node, size, strokeWidth: stroke, ...(at ? { at } : {}) });
  }
  pushRecentIcon(name);
}

/** 取过的在线图标记一下，不重复取 */
const bodyCache = new Map<string, IconBody>();
const cacheKey = (icon: OnlineIcon): string => `${icon.prefix}:${icon.name}`;

async function fetchIcon(icon: OnlineIcon): Promise<IconBody | null> {
  const cached = bodyCache.get(cacheKey(icon));
  if (cached) return cached;
  const found = await fetchIcons([icon]);
  return found.get(cacheKey(icon)) ?? null;
}

/** 取一批在线图标的样子（按套分批，取过的不再取） */
async function fetchIcons(icons: readonly OnlineIcon[]): Promise<Map<string, IconBody>> {
  const out = new Map<string, IconBody>();
  const missing: OnlineIcon[] = [];
  for (const icon of icons) {
    const cached = bodyCache.get(cacheKey(icon));
    if (cached) out.set(cacheKey(icon), cached);
    else missing.push(icon);
  }
  for (const { prefix, names } of batches(missing)) {
    try {
      const response = await fetch(iconsUrl(prefix, names), { credentials: 'omit' });
      if (!response.ok) continue;
      for (const [name, body] of parseIcons(await response.json())) {
        const key = `${prefix}:${name}`;
        bodyCache.set(key, body);
        out.set(key, body);
      }
    } catch {
      // 连不上：这一批没有，界面上是空格子
    }
  }
  return out;
}

/** 每个类别的图标（按名字排），算一次 */
let byCategory: Map<IconCategory, string[]> | null = null;
function categoryIcons(category: IconCategory): string[] {
  if (!byCategory) {
    byCategory = new Map(ICON_CATEGORIES.map((c) => [c, [] as string[]]));
    for (const name of iconNames) byCategory.get(iconCategory(name))!.push(name);
  }
  return byCategory.get(category)!;
}

/** 格子多大（样式表按这个变量排格子） */
function gridStyle(size: PanelSize): Record<string, string> {
  return { '--icon-cell': `${ICON_CELL[size]}px` };
}

/**
 * 右栏的"图标"选项卡。最上面一行（滚动时一直在）是挑哪一套和搜索框："本机自带"是随应用带的 lucide
 * （断网也能用，放上去是一条描边的路径），下面是 35 套开源图标（走 Iconify 的接口，见 icons/iconify.ts，
 * 放上去是拆开的可编辑对象）。中间是格子，一页一页翻；底下的状态栏里是找到多少、格子多大和翻页。
 * 点一下放到画布中间，拖到画布上放在松手的地方
 */
export default function IconLibrary(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const [source, setSource] = useState<Source>(lastSource);
  const [query, setQuery] = useState('');
  /** 浏览器原生双向翻译结果（zh → en 时兼作自动搜索词与下方候选词；en → zh 时作为下方候选词） */
  const [translated, setTranslated] = useState<{ forQuery: string; result: TranslateResult } | null>(null);
  const [skipTranslate, setSkipTranslate] = useState<string | null>(null);
  const [category, setCategory] = useState<IconCategory | 'all'>('all');
  const [size, setSize] = usePanelSize('icons');
  const [page, setPage] = useState(1);
  /** 在线那边找到多少、有几页（由 OnlineIcons 报上来） */
  const [online, setOnline] = useState({ total: 0, pages: 1 });
  // 放过图标以后刷新一下"最近用过"
  const [recentVersion, setRecentVersion] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  const translateSeq = useRef(0);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelClick = (): void => {
    if (clickTimer.current) clearTimeout(clickTimer.current);
    clickTimer.current = null;
  };
  useEffect(() => cancelClick, []);
  const local = source === 'local';
  const perPage = ICON_PER_PAGE[size];

  // 输入中文或英文停顿 280ms 后，用浏览器原生 Translator API 给出候选翻译词
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setTranslated(null);
      return;
    }
    const seq = ++translateSeq.current;
    const timer = setTimeout(() => {
      void translateSearchTerm(trimmed, { allowDownload: false }).then((result) => {
        if (seq !== translateSeq.current) return;
        setTranslated({ forQuery: trimmed, result });
      });
    }, 280);
    return () => clearTimeout(timer);
  }, [query]);

  /** 按回车或点击"启用翻译"时在用户手势里立即触发翻译（首次下载 Chrome 端侧翻译模型需要用户手势） */
  const triggerTranslateNow = (): void => {
    const trimmed = query.trim();
    if (!trimmed) return;
    const seq = ++translateSeq.current;
    setTranslated({
      forQuery: trimmed,
      result: { kind: 'downloading', from: hasChinese(trimmed) ? 'zh' : 'en', to: hasChinese(trimmed) ? 'en' : 'zh' },
    });
    void translateSearchTerm(trimmed, { allowDownload: true }).then((result) => {
      if (seq !== translateSeq.current) return;
      setTranslated({ forQuery: trimmed, result });
    });
  };

  const trimmedQuery = query.trim();
  const matchedResult = translated && translated.forQuery === trimmedQuery ? translated.result : null;
  /** 搜索框下方展示的候选翻译词（中译英 / 英译中都显示） */
  const candidate = matchedResult?.kind === 'ok' ? matchedResult.text : null;
  /** 中文输入时自动用英文译文去搜（用户点"改用原文"时跳过） */
  const activeTranslated =
    matchedResult?.kind === 'ok' &&
    matchedResult.to === 'en' &&
    hasChinese(trimmedQuery) &&
    skipTranslate !== trimmedQuery
      ? matchedResult.text
      : null;
  const effectiveQuery = activeTranslated ?? query;

  const matches = useMemo(
    () => (local ? searchIcons(category === 'all' ? iconNames : categoryIcons(category), effectiveQuery) : []),
    [effectiveQuery, category, local],
  );
  const recent = useMemo(
    () => recentIcons().filter((name) => name in dynamicIconImports),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [recentVersion],
  );
  // 换了筛选、换了格子大小：回到第一页
  useEffect(() => setPage(1), [effectiveQuery, category, source, size]);
  const pages = local ? pageCount(matches.length, perPage) : online.pages;
  const shown = local ? pageSlice(matches, page, perPage) : [];
  const onState = useCallback((next: { total: number; pages: number }) => setOnline(next), []);

  const pickSource = (next: Source): void => {
    setSource(next);
    setOnline({ total: 0, pages: 1 });
    try {
      localStorage.setItem(LAST_SET, next);
    } catch {
      // 记不住就算了
    }
  };
  const place = (name: string, targetIds?: readonly NodeId[]): void => {
    void insertIconByName(editor, name, undefined, targetIds)
      .then(() => setRecentVersion((v) => v + 1))
      .catch(() => toast(t('icons.insertFailed'), 'error'));
  };
  const turnTo = (next: number): void => {
    setPage(next);
    if (scroll.current) scroll.current.scrollTop = 0;
  };

  const cell = (name: string): ReactNode => (
    <button
      key={name}
      type="button"
      className="icon-cell"
      title={`${name}\n${t('icons.tileHint')}`}
      aria-label={name}
      draggable
      onDragStart={(event) => {
        cancelClick();
        event.dataTransfer.setData(ICON_DRAG_TYPE, name);
        event.dataTransfer.effectAllowed = 'copyLink';
      }}
      onDragEnd={() => setRecentVersion((v) => v + 1)}
      onClick={(event) => {
        if (event.detail > 1) {
          cancelClick();
          return;
        }
        if (selectedIconTargets(editor).length === 0) {
          place(name);
          return;
        }
        cancelClick();
        clickTimer.current = setTimeout(() => {
          clickTimer.current = null;
          place(name);
        }, DOUBLE_CLICK_DELAY);
      }}
      onDoubleClick={() => {
        cancelClick();
        const targets = selectedIconTargets(editor);
        if (targets.length > 0)
          place(
            name,
            targets.map((n) => n.id),
          );
      }}
    >
      <DynamicIcon
        name={name as IconName}
        size={Math.round(ICON_CELL[size] * 0.55)}
        strokeWidth={DEFAULT_ICON_STROKE}
      />
    </button>
  );

  const sourceOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'local', label: t('icons.localSet') },
      { value: 'online', label: t('icons.allOnline') },
      ...ICON_SETS.map((set) => ({ value: set.prefix, label: set.name, meta: set.license })),
    ],
    [t],
  );
  const categoryOptions = useMemo<SelectOption[]>(
    () => [
      { value: 'all', label: t('icons.all') },
      ...ICON_CATEGORIES.map((c) => ({ value: c, label: t(`icons.categories.${c}`) })),
    ],
    [t],
  );

  const count = local ? matches.length : online.total;
  return (
    <div className="panel-body browse-panel icon-library">
      <div className="browse-top">
        <div className="browse-search">
          <Search size={14} className="browse-search-icon" aria-hidden="true" />
          <input
            className="browse-search-input"
            type="text"
            placeholder={t(local ? 'icons.search' : 'icons.searchOnline')}
            aria-label={t('icons.search')}
            value={query}
            onChange={(event) => {
              setSkipTranslate(null);
              setQuery(event.target.value);
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === 'Enter') triggerTranslateNow();
            }}
          />
          {query && (
            <button
              type="button"
              className="browse-search-clear"
              title={t('panel.clearSearch')}
              aria-label={t('panel.clearSearch')}
              onClick={() => {
                setSkipTranslate(null);
                setTranslated(null);
                setQuery('');
              }}
            >
              <X size={13} />
            </button>
          )}
        </div>

        {matchedResult && matchedResult.kind !== 'unavailable' && (
          <div className="browse-translate-bar">
            <Languages size={12} className="browse-translate-icon" aria-hidden="true" />
            {candidate ? (
              <button
                type="button"
                className="browse-translate-chip"
                title={t('panel.useTranslated', { term: candidate })}
                onClick={() => {
                  setSkipTranslate(null);
                  setQuery(candidate);
                }}
              >
                {candidate}
              </button>
            ) : matchedResult.kind === 'needsDownload' ? (
              <button type="button" className="browse-translate-chip" onClick={triggerTranslateNow}>
                {t('panel.enableTranslate')}
              </button>
            ) : (
              <span className="browse-translate-status">{t('panel.downloadingTranslate')}</span>
            )}
          </div>
        )}

        <div className="browse-row">
          <Select
            className="browse-source"
            ariaLabel={t('icons.set')}
            title={t('icons.set')}
            value={source}
            options={sourceOptions}
            onChange={pickSource}
          />
          {local && (
            <Select
              className="browse-category"
              ariaLabel={t('icons.category')}
              title={t('icons.category')}
              value={category}
              options={categoryOptions}
              onChange={(next) => setCategory(next as IconCategory | 'all')}
            />
          )}
        </div>
      </div>

      <div className="browse-scroll" ref={scroll}>
        {activeTranslated && (
          <div className="browse-translated">
            <span>{t('panel.translatedSearch', { term: activeTranslated })}</span>
            <button
              type="button"
              className="browse-translated-btn"
              onClick={() => {
                setSkipTranslate(trimmedQuery);
                setTranslated(null);
              }}
            >
              {t('panel.useOriginal')}
            </button>
          </div>
        )}
        {local ? (
          <>
            {recent.length > 0 && !effectiveQuery && category === 'all' && page === 1 && (
              <div className="browse-section">
                <div className="browse-section-title">{t('icons.recent')}</div>
                <div className="icon-grid" style={gridStyle(size)}>
                  {recent.map(cell)}
                </div>
              </div>
            )}
            <div className="browse-section">
              {recent.length > 0 && !effectiveQuery && category === 'all' && page === 1 && (
                <div className="browse-section-title">{t('icons.all')}</div>
              )}
              <div className="icon-grid" style={gridStyle(size)}>
                {shown.map(cell)}
              </div>
            </div>
            {matches.length === 0 && <p className="browse-empty-text">{t('icons.none')}</p>}
          </>
        ) : (
          <OnlineIcons
            source={source}
            query={effectiveQuery}
            size={size}
            page={page}
            perPage={perPage}
            onState={onState}
            onPlaced={() => setRecentVersion((v) => v + 1)}
          />
        )}
      </div>

      <BrowseBar
        info={count > 0 ? t('icons.found', { count }) : t('icons.set')}
        size={size}
        onSize={setSize}
        page={page}
        pages={pages}
        onPage={turnTo}
      />
    </div>
  );
}

/** 在线图标的格子：搜（或者浏览一整套），取到的 SVG 直接画在格子里 */
function OnlineIcons(props: {
  source: Source;
  query: string;
  size: PanelSize;
  page: number;
  perPage: number;
  onState: (state: { total: number; pages: number }) => void;
  onPlaced: () => void;
}): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { source, query, page, perPage, onState } = props;
  const [icons, setIcons] = useState<OnlineIcon[]>([]);
  const [bodies, setBodies] = useState<Map<string, IconBody>>(new Map());
  const [status, setStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const request = useRef(0);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelClick = (): void => {
    if (clickTimer.current) clearTimeout(clickTimer.current);
    clickTimer.current = null;
  };
  useEffect(() => cancelClick, []);
  /** 浏览一整套时整套的名字（翻页在本地切，不用再问服务器） */
  const whole = useRef<{ prefix: string; names: OnlineIcon[] }>({ prefix: '', names: [] });
  const all = source === 'online';

  useEffect(() => {
    const trimmed = query.trim();
    // 在所有套里搜必须给个词（二十多万个列不完）；选定一套时没词就浏览这一套
    if (all && !trimmed) {
      setIcons([]);
      onState({ total: 0, pages: 1 });
      setStatus('idle');
      return;
    }
    const id = ++request.current;
    setStatus('loading');
    const timer = setTimeout(
      () => {
        void (async () => {
          try {
            let found: OnlineIcon[];
            if (trimmed) {
              // 搜：一页一页跟服务器要（Iconify 的 start）
              const limit = Math.max(ICONIFY_LIMIT, perPage);
              const url = searchUrl(trimmed, all ? ICON_PREFIXES : [source], limit, (page - 1) * perPage);
              const response = await fetch(url, { credentials: 'omit' });
              if (!response.ok) throw new Error(`HTTP ${response.status}`);
              const json: unknown = await response.json();
              if (id !== request.current) return;
              found = parseSearch(json).slice(0, perPage);
              const total = parseSearchTotal(json);
              onState({
                total,
                // 服务器没说总数时：这一页满了就当后面还有
                pages: total > 0 ? Math.max(1, Math.ceil(total / perPage)) : found.length < perPage ? page : page + 1,
              });
            } else {
              // 浏览一整套：整套的名字取一次，之后翻页在本地切
              if (whole.current.prefix !== source) {
                const response = await fetch(collectionUrl(source), { credentials: 'omit' });
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                const names = parseCollection(await response.json(), source);
                if (id !== request.current) return;
                whole.current = { prefix: source, names };
              }
              const names = whole.current.names;
              onState({ total: names.length, pages: Math.max(1, Math.ceil(names.length / perPage)) });
              found = names.slice((page - 1) * perPage, page * perPage);
            }
            setIcons(found);
            setStatus('done');
            const loaded = await fetchIcons(found);
            if (id === request.current) setBodies(new Map(loaded));
          } catch {
            if (id === request.current) setStatus('error');
          }
        })();
      },
      trimmed ? SEARCH_DELAY : 0,
    );
    return () => clearTimeout(timer);
  }, [source, query, all, page, perPage, onState]);

  const place = (icon: OnlineIcon, targetIds?: readonly NodeId[]): void => {
    void insertIconByName(editor, `${ONLINE_PREFIX}${icon.prefix}:${icon.name}`, undefined, targetIds)
      .then(props.onPlaced)
      .catch(() => toast(t('icons.insertFailed'), 'error'));
  };

  const current = all ? null : iconSet(source);
  const glyph = Math.round(ICON_CELL[props.size] * 0.55);
  return (
    <>
      {status === 'loading' && (
        <p className="panel-hint photo-loading">
          <LoaderCircle size={14} className="spin" aria-hidden="true" />
          {t('icons.onlineLoading')}
        </p>
      )}
      {status === 'error' && <p className="panel-hint photo-error">{t('icons.onlineError')}</p>}
      {status === 'idle' && all && <p className="browse-empty-text">{t('icons.searchAllHint')}</p>}
      {status === 'done' && icons.length === 0 && <p className="browse-empty-text">{t('icons.none')}</p>}
      {icons.length > 0 && (
        <div className="icon-grid" style={gridStyle(props.size)}>
          {icons.map((icon) => {
            const body = bodies.get(`${icon.prefix}:${icon.name}`);
            const set = iconSet(icon.prefix);
            const label = `${icon.name} · ${set?.name ?? icon.prefix}${set ? ` · ${set.license}` : ''}`;
            return (
              <button
                key={`${icon.prefix}:${icon.name}`}
                type="button"
                className="icon-cell"
                title={`${label}\n${t('icons.tileHint')}`}
                aria-label={label}
                draggable={Boolean(body)}
                onDragStart={(event) => {
                  cancelClick();
                  event.dataTransfer.setData(ICON_DRAG_TYPE, `${ONLINE_PREFIX}${icon.prefix}:${icon.name}`);
                  event.dataTransfer.effectAllowed = 'copyLink';
                }}
                onClick={(event) => {
                  if (event.detail > 1) {
                    cancelClick();
                    return;
                  }
                  if (selectedIconTargets(editor).length === 0) {
                    place(icon);
                    return;
                  }
                  cancelClick();
                  clickTimer.current = setTimeout(() => {
                    clickTimer.current = null;
                    place(icon);
                  }, DOUBLE_CLICK_DELAY);
                }}
                onDoubleClick={() => {
                  cancelClick();
                  const targets = selectedIconTargets(editor);
                  if (targets.length > 0)
                    place(
                      icon,
                      targets.map((n) => n.id),
                    );
                }}
              >
                {body ? (
                  <svg
                    viewBox={`0 0 ${body.width} ${body.height}`}
                    width={glyph}
                    height={glyph}
                    aria-hidden="true"
                    // 内容已经洗过一遍（icons/svg-sanitize.ts）：只剩画图的标签和属性
                    dangerouslySetInnerHTML={{ __html: body.body }}
                  />
                ) : (
                  <span className="icon-placeholder" />
                )}
              </button>
            );
          })}
        </div>
      )}
      <p className="browse-credit">
        {current
          ? t('icons.setNote', {
              name: current.name,
              license: current.license,
              extra: [current.attribution ? t('icons.needsAttribution') : '', current.brand ? t('icons.brandNote') : '']
                .filter(Boolean)
                .join(' '),
            })
          : t('icons.onlineNote')}
      </p>
    </>
  );
}
