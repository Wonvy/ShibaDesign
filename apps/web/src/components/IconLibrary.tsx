import { DynamicIcon, dynamicIconImports, iconNames, type IconName } from 'lucide-react/dynamic';
import { LoaderCircle } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Point } from '@shiba/core';
import type { Editor, IconNode } from '@shiba/editor';
import { useEditor } from '../editor/context';
import {
  ICON_CATEGORIES,
  ICON_SIZES,
  ICON_STROKES,
  iconCategory,
  iconSettings,
  pushRecentIcon,
  recentIcons,
  saveIconSettings,
  searchIcons,
  type IconCategory,
  type IconSettings,
} from '../icons/catalog';
import {
  ICON_SETS,
  batches,
  collectionUrl,
  iconLabel,
  iconSet,
  iconSvg,
  ICON_PREFIXES,
  iconsUrl,
  parseCollection,
  parseIcons,
  parseSearch,
  searchUrl,
  type IconBody,
  type OnlineIcon,
} from '../icons/iconify';
import { insertSvg } from '../files';
import { toast } from '../ui/toast';
import { ICON_DRAG_TYPE } from './AssetsPanel';

/** 一次最多列出多少个图标（本机的有两千多个，搜索后再缩小范围） */
const MAX_SHOWN = 120;
/** 在线图标：打字停下来多久才去搜 */
const SEARCH_DELAY = 350;
/** 在线的图标前面加这个，和本机的 lucide 分开（拖到画布上时也靠它认） */
const ONLINE_PREFIX = 'iconify:';
/** 上次用的是哪一套 */
const LAST_SET = 'shiba.iconSet';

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
 * 按名字取一个图标放到画布上（点图标放在中间，拖到画布上放在松手处）。
 * 本机的 lucide 变成一条描边的钢笔路径（大小和粗细用图标库里选好的）；
 * 在线的（名字是 "iconify:套:名字"）取它的 SVG，按打开 SVG 那一套拆成可以编辑的对象
 */
export async function insertIconByName(editor: Editor, name: string, at?: Point): Promise<void> {
  const { size, stroke } = iconSettings();
  if (name.startsWith(ONLINE_PREFIX)) {
    const [prefix, iconName] = name.slice(ONLINE_PREFIX.length).split(':');
    if (!prefix || !iconName) return;
    const icon = await fetchIcon({ prefix, name: iconName });
    if (!icon) return;
    // 点一下放在画布中间（和本机图标一样）；拖进来的放在松手的地方
    await insertSvg(
      editor,
      iconSvg(icon, size),
      iconLabel({ prefix, name: iconName }),
      at ?? editor.defaultInsertPoint(),
    );
    pushRecentIcon(name);
    return;
  }
  if (!(name in dynamicIconImports)) return;
  const module = (await dynamicIconImports[name as IconName]()) as { __iconData?: { node: IconNode } };
  const node = module.__iconData?.node;
  if (!node) return;
  editor.commands.run('icon.insert', { name, node, size, strokeWidth: stroke, ...(at ? { at } : {}) });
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

/**
 * 右栏的"图标"选项卡：上面挑哪一套——"本机自带"是随应用带的 lucide（断网也能用，放上去是一条描边的路径），
 * 下面是三十几套开源图标（走 Iconify 的接口，见 icons/iconify.ts，放上去是拆开的可编辑对象）。
 * 搜索框按英文名或中文搜；点一下放到画布中间，拖到画布上放在松手的地方
 */
export default function IconLibrary(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const [source, setSource] = useState<Source>(lastSource);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<IconCategory | 'all'>('all');
  const [settings, setSettings] = useState<IconSettings>(iconSettings);
  // 放过图标以后刷新一下"最近用过"
  const [recentVersion, setRecentVersion] = useState(0);
  const local = source === 'local';

  const matches = useMemo(
    () => (local ? searchIcons(category === 'all' ? iconNames : categoryIcons(category), query) : []),
    [query, category, local],
  );
  const recent = useMemo(
    () => recentIcons().filter((name) => name in dynamicIconImports),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [recentVersion],
  );
  const shown = matches.slice(0, MAX_SHOWN);

  const change = (patch: Partial<IconSettings>): void => {
    const next = { ...settings, ...patch };
    setSettings(next);
    saveIconSettings(next);
  };
  const pickSource = (next: Source): void => {
    setSource(next);
    try {
      localStorage.setItem(LAST_SET, next);
    } catch {
      // 记不住就算了
    }
  };
  const place = (name: string): void => {
    void insertIconByName(editor, name)
      .then(() => setRecentVersion((v) => v + 1))
      .catch(() => toast(t('icons.insertFailed'), 'error'));
  };

  const cell = (name: string): ReactNode => (
    <button
      key={name}
      type="button"
      className="icon-cell"
      title={name}
      aria-label={name}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.setData(ICON_DRAG_TYPE, name);
        event.dataTransfer.effectAllowed = 'copy';
      }}
      onDragEnd={() => setRecentVersion((v) => v + 1)}
      onClick={() => place(name)}
    >
      <DynamicIcon name={name as IconName} size={18} strokeWidth={settings.stroke} />
    </button>
  );

  return (
    <div className="icon-library">
      <select
        className="select icon-set"
        aria-label={t('icons.set')}
        title={t('icons.set')}
        value={source}
        onChange={(event) => pickSource(event.target.value)}
      >
        <option value="local">{t('icons.localSet')}</option>
        <option value="online">{t('icons.allOnline')}</option>
        {ICON_SETS.map((set) => (
          <option key={set.prefix} value={set.prefix}>
            {set.name} · {set.license}
          </option>
        ))}
      </select>
      <input
        className="field-input icon-search"
        type="search"
        placeholder={t(local ? 'icons.search' : 'icons.searchOnline')}
        aria-label={t('icons.search')}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => event.stopPropagation()}
      />
      <div className="icon-options">
        {local && (
          <select
            className="select"
            aria-label={t('icons.category')}
            value={category}
            onChange={(event) => setCategory(event.target.value as IconCategory | 'all')}
          >
            <option value="all">{t('icons.all')}</option>
            {ICON_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {t(`icons.categories.${c}`)}
              </option>
            ))}
          </select>
        )}
        <select
          className="select"
          aria-label={t('icons.size')}
          title={t('icons.size')}
          value={settings.size}
          onChange={(event) => change({ size: Number(event.target.value) })}
        >
          {ICON_SIZES.map((size) => (
            <option key={size} value={size}>
              {t('icons.sizeValue', { value: size })}
            </option>
          ))}
        </select>
        {local && (
          <select
            className="select"
            aria-label={t('icons.stroke')}
            title={t('icons.stroke')}
            value={settings.stroke}
            onChange={(event) => change({ stroke: Number(event.target.value) })}
          >
            {ICON_STROKES.map((stroke) => (
              <option key={stroke} value={stroke}>
                {t('icons.strokeValue', { value: stroke })}
              </option>
            ))}
          </select>
        )}
      </div>

      {local ? (
        <>
          {recent.length > 0 && !query && category === 'all' && (
            <>
              <span className="palette-title">{t('icons.recent')}</span>
              <div className="icon-grid">{recent.map(cell)}</div>
              <span className="palette-title">{t('icons.all')}</span>
            </>
          )}
          <div className="icon-grid">{shown.map(cell)}</div>
          {matches.length === 0 && <p className="empty-note">{t('icons.none')}</p>}
          {matches.length > MAX_SHOWN && (
            <p className="panel-hint">{t('icons.more', { shown: MAX_SHOWN, count: matches.length })}</p>
          )}
        </>
      ) : (
        <OnlineIcons
          source={source}
          query={query}
          size={settings.size}
          onPlaced={() => setRecentVersion((v) => v + 1)}
        />
      )}
    </div>
  );
}

/** 在线图标的格子：搜（或者浏览一整套），取到的 SVG 直接画在格子里 */
function OnlineIcons(props: { source: Source; query: string; size: number; onPlaced: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const { source, query } = props;
  const [icons, setIcons] = useState<OnlineIcon[]>([]);
  const [bodies, setBodies] = useState<Map<string, IconBody>>(new Map());
  const [status, setStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
  const request = useRef(0);
  const all = source === 'online';

  useEffect(() => {
    const trimmed = query.trim();
    // 在所有套里搜必须给个词（二十多万个列不完）；选定一套时没词就浏览这一套
    if (all && !trimmed) {
      setIcons([]);
      setStatus('idle');
      return;
    }
    const id = ++request.current;
    setStatus('loading');
    const timer = setTimeout(
      () => {
        void (async () => {
          try {
            // "全部"也只搜列出来的那些套：搜回来的每个图标的许可都写得出来
            const url = trimmed ? searchUrl(trimmed, all ? ICON_PREFIXES : [source]) : collectionUrl(source);
            const response = await fetch(url, { credentials: 'omit' });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const json: unknown = await response.json();
            if (id !== request.current) return;
            const found = trimmed ? parseSearch(json) : parseCollection(json, source, MAX_SHOWN);
            const list = found.slice(0, MAX_SHOWN);
            setIcons(list);
            setStatus('done');
            const loaded = await fetchIcons(list);
            if (id === request.current) setBodies(new Map(loaded));
          } catch {
            if (id === request.current) setStatus('error');
          }
        })();
      },
      trimmed ? SEARCH_DELAY : 0,
    );
    return () => clearTimeout(timer);
  }, [source, query, all]);

  const place = (icon: OnlineIcon): void => {
    void insertIconByName(editor, `${ONLINE_PREFIX}${icon.prefix}:${icon.name}`)
      .then(props.onPlaced)
      .catch(() => toast(t('icons.insertFailed'), 'error'));
  };

  const current = all ? null : iconSet(source);
  return (
    <>
      {status === 'loading' && (
        <p className="panel-hint photo-loading">
          <LoaderCircle size={14} className="spin" aria-hidden="true" />
          {t('icons.onlineLoading')}
        </p>
      )}
      {status === 'error' && <p className="panel-hint photo-error">{t('icons.onlineError')}</p>}
      {status === 'idle' && all && <p className="empty-note">{t('icons.searchAllHint')}</p>}
      {status === 'done' && icons.length === 0 && <p className="empty-note">{t('icons.none')}</p>}
      <div className="icon-grid">
        {icons.map((icon) => {
          const body = bodies.get(`${icon.prefix}:${icon.name}`);
          const set = iconSet(icon.prefix);
          const label = `${icon.name} · ${set?.name ?? icon.prefix}${set ? ` · ${set.license}` : ''}`;
          return (
            <button
              key={`${icon.prefix}:${icon.name}`}
              type="button"
              className="icon-cell"
              title={label}
              aria-label={label}
              draggable={Boolean(body)}
              onDragStart={(event) => {
                event.dataTransfer.setData(ICON_DRAG_TYPE, `${ONLINE_PREFIX}${icon.prefix}:${icon.name}`);
                event.dataTransfer.effectAllowed = 'copy';
              }}
              onClick={() => place(icon)}
            >
              {body ? (
                <svg
                  viewBox={`0 0 ${body.width} ${body.height}`}
                  width={18}
                  height={18}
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
      <p className="panel-hint icon-credit">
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
