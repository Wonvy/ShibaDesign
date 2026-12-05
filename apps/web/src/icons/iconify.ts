/**
 * 在线的开源图标库：走 Iconify 的公开接口（https://api.iconify.design），一百多套开源图标、二十多万个，
 * 不用申请密钥。随应用带的 lucide 照旧在本机，断网时还能用；这里的要联网。
 *
 * - 列出来的每一套都写着许可（见 ICON_SETS）：多数是 MIT、Apache 2.0、ISC 这类随便用的，
 *   CC BY 那几套要署名（界面上标着"要署名"），品牌图标那几套商标归人家，界面上也写着。
 * - 接口返回的图标是一段 SVG，按不可信输入处理：先洗一遍（svg-sanitize.ts），再显示、再交给 SVG 导入。
 * - 搜索词会发给 Iconify，界面上写着。
 */

import { sanitizeSvgBody, svgDocument } from './svg-sanitize';

export const ICONIFY_ORIGIN = 'https://api.iconify.design';
/** 一次搜多少个 */
export const ICONIFY_LIMIT = 96;
/** 一次取多少个图标的数据（接口对地址长度有限制，分批取） */
const BATCH = 32;

export interface IconSet {
  /** Iconify 里的前缀，比如 mdi */
  prefix: string;
  /** 这套图标的名字，不翻译 */
  name: string;
  /** 许可，照写不翻译 */
  license: string;
  /** 按这套的许可要不要署名（CC BY 那几套要） */
  attribution?: boolean;
  /** 品牌、标志那几套：图形是商标，用之前自己看清楚 */
  brand?: boolean;
}

/**
 * 列出来的图标套。不是 Iconify 的全部（一百多套），是挑的常用、许可清楚的几十套；
 * "全部"那一项在所有套里搜（搜到的那一套的许可照样显示）
 */
export const ICON_SETS: readonly IconSet[] = [
  { prefix: 'lucide', name: 'Lucide', license: 'ISC' },
  { prefix: 'tabler', name: 'Tabler Icons', license: 'MIT' },
  { prefix: 'mdi', name: 'Material Design Icons', license: 'Apache 2.0' },
  { prefix: 'material-symbols', name: 'Material Symbols', license: 'Apache 2.0' },
  { prefix: 'ic', name: 'Google Material Icons', license: 'Apache 2.0' },
  { prefix: 'ph', name: 'Phosphor', license: 'MIT' },
  { prefix: 'bi', name: 'Bootstrap Icons', license: 'MIT' },
  { prefix: 'heroicons', name: 'Heroicons', license: 'MIT' },
  { prefix: 'feather', name: 'Feather', license: 'MIT' },
  { prefix: 'ri', name: 'Remix Icon', license: 'Apache 2.0' },
  { prefix: 'carbon', name: 'Carbon', license: 'Apache 2.0' },
  { prefix: 'fluent', name: 'Fluent UI System Icons', license: 'MIT' },
  { prefix: 'ant-design', name: 'Ant Design Icons', license: 'MIT' },
  { prefix: 'bx', name: 'BoxIcons', license: 'MIT' },
  { prefix: 'iconoir', name: 'Iconoir', license: 'MIT' },
  { prefix: 'mingcute', name: 'MingCute', license: 'Apache 2.0' },
  { prefix: 'solar', name: 'Solar', license: 'CC BY 4.0', attribution: true },
  { prefix: 'hugeicons', name: 'Huge Icons', license: 'MIT' },
  { prefix: 'akar-icons', name: 'Akar Icons', license: 'MIT' },
  { prefix: 'majesticons', name: 'Majesticons', license: 'MIT' },
  { prefix: 'teenyicons', name: 'Teenyicons', license: 'MIT' },
  { prefix: 'gravity-ui', name: 'Gravity UI', license: 'MIT' },
  { prefix: 'octicon', name: 'Octicons', license: 'MIT' },
  { prefix: 'codicon', name: 'VS Code Icons', license: 'CC BY 4.0', attribution: true },
  { prefix: 'pixelarticons', name: 'Pixelarticons', license: 'MIT' },
  { prefix: 'game-icons', name: 'Game Icons', license: 'CC BY 3.0', attribution: true },
  { prefix: 'fa6-solid', name: 'Font Awesome 6 Solid', license: 'CC BY 4.0', attribution: true },
  { prefix: 'fa6-regular', name: 'Font Awesome 6 Regular', license: 'CC BY 4.0', attribution: true },
  { prefix: 'simple-icons', name: 'Simple Icons（品牌）', license: 'CC0 1.0', brand: true },
  { prefix: 'logos', name: 'SVG Logos（品牌）', license: 'CC0 1.0', brand: true },
  { prefix: 'devicon', name: 'Devicon（开发工具）', license: 'MIT', brand: true },
  { prefix: 'twemoji', name: 'Twemoji（表情）', license: 'CC BY 4.0', attribution: true },
  { prefix: 'noto', name: 'Noto Emoji（表情）', license: 'Apache 2.0' },
  { prefix: 'openmoji', name: 'OpenMoji（表情）', license: 'CC BY-SA 4.0', attribution: true },
  { prefix: 'circle-flags', name: 'Circle Flags（旗帜）', license: 'MIT' },
] as const;

/** 列出来的这些套的前缀：在"全部"里搜时只搜这些，搜回来的每个图标的许可都写得出来 */
export const ICON_PREFIXES: readonly string[] = ICON_SETS.map((set) => set.prefix);

export function iconSet(prefix: string): IconSet | null {
  return ICON_SETS.find((set) => set.prefix === prefix) ?? null;
}

/** 一个在线图标：哪一套、叫什么 */
export interface OnlineIcon {
  prefix: string;
  name: string;
}

/** 图标的样子：洗过的一段 SVG 和它的画布大小 */
export interface IconBody {
  body: string;
  width: number;
  height: number;
}

const NAME = /^[a-z0-9][a-z0-9-]*$/;
const PREFIX = /^[a-z0-9][a-z0-9-]*$/;

/** 搜索的地址；prefixes 为空是在全部套里搜，start 是从第几个开始（翻页） */
export function searchUrl(query: string, prefixes: readonly string[] = [], limit = ICONIFY_LIMIT, start = 0): string {
  const params = new URLSearchParams({
    query: query.trim().slice(0, 100),
    limit: String(Math.max(32, Math.min(999, Math.floor(limit)))),
  });
  const from = Math.max(0, Math.floor(start));
  if (from > 0) params.set('start', String(from));
  const valid = prefixes.filter((p) => PREFIX.test(p));
  if (valid.length > 0) params.set('prefixes', valid.join(','));
  return `${ICONIFY_ORIGIN}/search?${params.toString()}`;
}

/** 列一套里的图标（没搜索时浏览用）：取这一套的目录 */
export function collectionUrl(prefix: string): string {
  if (!PREFIX.test(prefix)) throw new Error('bad prefix');
  return `${ICONIFY_ORIGIN}/collection?prefix=${encodeURIComponent(prefix)}`;
}

/** 取一批图标的数据（同一套里的，一次最多 BATCH 个） */
export function iconsUrl(prefix: string, names: readonly string[]): string {
  if (!PREFIX.test(prefix)) throw new Error('bad prefix');
  const valid = names.filter((name) => NAME.test(name)).slice(0, BATCH);
  if (valid.length === 0) throw new Error('no icons');
  return `${ICONIFY_ORIGIN}/${prefix}.json?icons=${valid.join(',')}`;
}

/** 按套分批：每套一组，每组最多 BATCH 个 */
export function batches(icons: readonly OnlineIcon[]): { prefix: string; names: string[] }[] {
  const byPrefix = new Map<string, string[]>();
  for (const icon of icons) {
    if (!PREFIX.test(icon.prefix) || !NAME.test(icon.name)) continue;
    const list = byPrefix.get(icon.prefix) ?? [];
    list.push(icon.name);
    byPrefix.set(icon.prefix, list);
  }
  const out: { prefix: string; names: string[] }[] = [];
  for (const [prefix, names] of byPrefix) {
    for (let i = 0; i < names.length; i += BATCH) out.push({ prefix, names: names.slice(i, i + BATCH) });
  }
  return out;
}

/** 搜索一共找到多少个（Iconify 说的，用来算有几页）；读不出来时 0 */
export function parseSearchTotal(json: unknown): number {
  if (typeof json !== 'object' || json === null) return 0;
  const total = (json as Record<string, unknown>).total;
  return typeof total === 'number' && Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
}

/** 读搜索结果（"mdi:home" 这样的字符串）；认不出的跳过 */
export function parseSearch(json: unknown): OnlineIcon[] {
  if (typeof json !== 'object' || json === null) return [];
  const list = (json as Record<string, unknown>).icons;
  if (!Array.isArray(list)) return [];
  const out: OnlineIcon[] = [];
  for (const item of list.slice(0, 999)) {
    if (typeof item !== 'string') continue;
    const [prefix, name] = item.split(':');
    if (!prefix || !name || !PREFIX.test(prefix) || !NAME.test(name)) continue;
    out.push({ prefix, name });
  }
  return out;
}

/** 读一套的目录（浏览用）：取里面的图标名 */
export function parseCollection(json: unknown, prefix: string, limit = 20000): OnlineIcon[] {
  if (typeof json !== 'object' || json === null) return [];
  const data = json as Record<string, unknown>;
  const names = new Set<string>();
  const take = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const name of value) if (typeof name === 'string' && NAME.test(name)) names.add(name);
    }
  };
  take(data.uncategorized);
  const categories = data.categories;
  if (typeof categories === 'object' && categories !== null) {
    for (const value of Object.values(categories as Record<string, unknown>)) take(value);
  }
  return [...names].slice(0, limit).map((name) => ({ prefix, name }));
}

/**
 * 读一批图标的数据：每个图标的 SVG 先洗一遍。接口里整套的宽高（width、height）当每个图标的默认值，
 * 图标自己写了的用自己的；都没有时按 16（Iconify 的默认）
 */
export function parseIcons(json: unknown): Map<string, IconBody> {
  const out = new Map<string, IconBody>();
  if (typeof json !== 'object' || json === null) return out;
  const data = json as Record<string, unknown>;
  const icons = data.icons;
  if (typeof icons !== 'object' || icons === null) return out;
  const size = (value: unknown, fallback: number): number => {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) && n > 0 && n <= 4096 ? Math.round(n) : fallback;
  };
  const setWidth = size(data.width, 16);
  const setHeight = size(data.height, 16);
  for (const [name, value] of Object.entries(icons as Record<string, unknown>).slice(0, 999)) {
    if (!NAME.test(name) || typeof value !== 'object' || value === null) continue;
    const icon = value as Record<string, unknown>;
    const body = sanitizeSvgBody(typeof icon.body === 'string' ? icon.body : '');
    if (!body) continue;
    out.set(name, { body, width: size(icon.width, setWidth), height: size(icon.height, setHeight) });
  }
  return out;
}

/** 一个在线图标的完整 SVG（放进文档时交给 SVG 导入）；size 是放多大 */
export function iconSvg(icon: IconBody, size?: number): string {
  return svgDocument(icon.body, icon.width, icon.height, size);
}

/** 放进文档时的名字：图标名加这一套的名字，以后看得出是哪来的 */
export function iconLabel(icon: OnlineIcon): string {
  const set = iconSet(icon.prefix);
  return `${icon.name}${set ? ` (${set.name})` : ''}`.slice(0, 120);
}
