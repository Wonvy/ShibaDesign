/**
 * 在线的免费商用图片：几个图片网站合在一起，用户在设置里填自己的 API 密钥（要密钥的那几个）。
 *
 * 每个源一张"说明书"（PhotoProvider）：搜索请求怎么发、返回的 JSON 怎么读、允许从哪些主机取图片、
 * 许可是怎么回事。界面（components/PhotoLibrary.tsx）只认这张说明书，加一个源就是往这里加一条。
 *
 * 几条规矩：
 * - 只放可以免费商用的：Openverse 只搜 CC0 和公有领域，Flickr 只搜 CC0 / 公有领域 / 无已知版权，
 *   Wikimedia 只留公有领域和 CC0 的，芝加哥艺术博物馆只搜公有领域的，Pixabay、Pexels、Unsplash
 *   本身的许可就是免费商用（Unsplash 按它的条款要署名，插入时记进图片名字，界面上也写着）。
 * - 返回的 JSON 是外面来的，每一项都检查一遍；图片地址只认 https，而且主机必须在这个源的白名单里
 *   （hosts），不然拿来的地址能把页面指到别处去。
 * - 密钥存在浏览器里（shiba.photoKeys），只发给这个源自己的接口，不发给别人，也不写进文档。
 * - 搜索词会发给选中的那个源，界面上写着这一句。
 */

/** 一页多少张 */
export const PAGE_SIZE = 20;
/** 搜索词最长多少字 */
const MAX_QUERY = 200;

export interface Photo {
  /** 哪个源，见 PHOTO_PROVIDERS */
  provider: string;
  id: string;
  title: string;
  creator: string;
  /** 显示用的许可（CC0、公有领域、Pixabay 许可……），语言包的 photos.license 下 */
  license: string;
  /** 这张图按它的许可要不要署名（Unsplash 要） */
  attribution?: boolean;
  width: number;
  height: number;
  /** 缩略图地址 */
  thumb: string;
  /** 原图地址 */
  full: string;
  /** 原图的介绍页，给人看的 */
  landing: string;
  /** 下载统计的地址（Unsplash 的接口条款要求插入时点一下）；没有时省略 */
  track?: string;
}

export interface PhotoPage {
  photos: Photo[];
  /** 一共多少张（源说的，不准也没关系，只用来显示） */
  total: number;
  /** 还有没有下一页 */
  more: boolean;
}

export interface PhotoRequest {
  url: string;
  headers?: Record<string, string>;
}

export interface PhotoProvider {
  id: string;
  /** 网站名，不翻译 */
  name: string;
  /** 要不要密钥 */
  needsKey: boolean;
  /** 去哪里申请密钥（要密钥的才有） */
  keyUrl?: string;
  /** 许可说明在语言包里的键（photos.source.<id>） */
  noteKey: string;
  /** 允许连的主机（接口和图片）：按整段比，或者是它的子域 */
  hosts: readonly string[];
  /** 搜索请求：页码从 1 开始 */
  request(query: string, page: number, key: string): PhotoRequest;
  parse(json: unknown, page: number): PhotoPage;
}

const EMPTY: PhotoPage = { photos: [], total: 0, more: false };

function text(value: unknown, max = 200): string {
  return typeof value === 'string' ? value.slice(0, max) : '';
}

function positive(value: unknown): number {
  const n = typeof value === 'string' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function clean(query: string): string {
  return query.trim().slice(0, MAX_QUERY);
}

function pageNumber(page: number): number {
  return Math.max(1, Math.min(1000, Math.floor(page) || 1));
}

/** 地址是不是 https，而且主机在白名单里（整段相同或者是它的子域） */
export function allowedUrl(url: string, hosts: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  return hosts.some((host) => parsed.hostname === host || parsed.hostname.endsWith(`.${host}`));
}

/** 介绍页：指到别人的网站也行（点开是用户自己的浏览器），只认 https */
function safeLanding(value: unknown): string {
  const url = text(value, 1000);
  try {
    return url && new URL(url).protocol === 'https:' ? url : '';
  } catch {
    return '';
  }
}

/** 地址合格就返回它，不合格返回空字符串 */
function safeUrl(value: unknown, hosts: readonly string[]): string {
  const url = text(value, 1000);
  return url && allowedUrl(url, hosts) ? url : '';
}

/** 去掉一段 HTML 里的标签（Wikimedia 的作者字段是一小段 HTML） */
function stripTags(value: unknown): string {
  return text(value, 400)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** 没有标题时用什么（编号），省得格子里一片空 */
function titleOr(value: unknown, fallback: string): string {
  return text(value) || fallback;
}

// ───────────── Openverse ─────────────

const OPENVERSE_HOSTS = ['api.openverse.org'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Openverse 的图片地址按编号自己拼（返回里给的原图地址指向别人的网站，多半不许跨源读） */
export function openverseThumb(id: string): string {
  if (!UUID.test(id)) throw new Error('bad photo id');
  return `https://api.openverse.org/v1/images/${id}/thumb/`;
}

const openverse: PhotoProvider = {
  id: 'openverse',
  name: 'Openverse',
  needsKey: false,
  noteKey: 'photos.source.openverse',
  hosts: OPENVERSE_HOSTS,
  request(query, page) {
    const params = new URLSearchParams({
      q: clean(query),
      license: 'cc0,pdm',
      mature: 'false',
      page: String(pageNumber(page)),
      page_size: String(PAGE_SIZE),
    });
    return { url: `https://api.openverse.org/v1/images/?${params.toString()}` };
  },
  parse(json, page) {
    if (typeof json !== 'object' || json === null) return EMPTY;
    const { results, page_count: pageCount, result_count: total } = json as Record<string, unknown>;
    if (!Array.isArray(results)) return EMPTY;
    const photos: Photo[] = [];
    for (const item of results.slice(0, PAGE_SIZE * 2)) {
      if (typeof item !== 'object' || item === null) continue;
      const r = item as Record<string, unknown>;
      const id = text(r.id, 64);
      const license = text(r.license, 16).toLowerCase();
      // 只要 CC0 和公有领域：服务器那边已经筛过，这里再确认一遍
      if (!UUID.test(id) || (license !== 'cc0' && license !== 'pdm')) continue;
      photos.push({
        provider: 'openverse',
        id,
        title: titleOr(r.title, id),
        creator: text(r.creator),
        license: license === 'cc0' ? 'cc0' : 'pdm',
        width: positive(r.width),
        height: positive(r.height),
        thumb: openverseThumb(id),
        full: `${openverseThumb(id)}?full_size=true`,
        // 介绍页在别人的网站上（Flickr、Wikimedia……），只要是 https 就行
        landing: safeLanding(r.foreign_landing_url),
      });
    }
    return { photos, total: positive(total), more: pageNumber(page) < positive(pageCount) };
  },
};

// ───────────── Pixabay ─────────────

const PIXABAY_HOSTS = ['pixabay.com', 'cdn.pixabay.com'];

const pixabay: PhotoProvider = {
  id: 'pixabay',
  name: 'Pixabay',
  needsKey: true,
  keyUrl: 'https://pixabay.com/api/docs/',
  noteKey: 'photos.source.pixabay',
  hosts: PIXABAY_HOSTS,
  request(query, page, key) {
    const params = new URLSearchParams({
      key,
      q: clean(query),
      image_type: 'photo',
      safesearch: 'true',
      page: String(pageNumber(page)),
      per_page: String(PAGE_SIZE),
    });
    return { url: `https://pixabay.com/api/?${params.toString()}` };
  },
  parse(json, page) {
    if (typeof json !== 'object' || json === null) return EMPTY;
    const { hits, totalHits } = json as Record<string, unknown>;
    if (!Array.isArray(hits)) return EMPTY;
    const photos: Photo[] = [];
    for (const item of hits.slice(0, PAGE_SIZE * 2)) {
      if (typeof item !== 'object' || item === null) continue;
      const r = item as Record<string, unknown>;
      const id = String(positive(r.id) || '');
      const thumb = safeUrl(r.webformatURL, PIXABAY_HOSTS) || safeUrl(r.previewURL, PIXABAY_HOSTS);
      if (!id || !thumb) continue;
      photos.push({
        provider: 'pixabay',
        id,
        title: titleOr(text(r.tags, 120), id),
        creator: text(r.user, 80),
        license: 'pixabay',
        width: positive(r.imageWidth),
        height: positive(r.imageHeight),
        thumb,
        full: safeUrl(r.largeImageURL, PIXABAY_HOSTS) || thumb,
        landing: safeUrl(r.pageURL, PIXABAY_HOSTS),
      });
    }
    const total = positive(totalHits);
    return { photos, total, more: pageNumber(page) * PAGE_SIZE < total };
  },
};

// ───────────── Pexels ─────────────

const PEXELS_HOSTS = ['pexels.com', 'images.pexels.com'];

const pexels: PhotoProvider = {
  id: 'pexels',
  name: 'Pexels',
  needsKey: true,
  keyUrl: 'https://www.pexels.com/api/',
  noteKey: 'photos.source.pexels',
  hosts: ['api.pexels.com', ...PEXELS_HOSTS],
  request(query, page, key) {
    const params = new URLSearchParams({
      query: clean(query),
      page: String(pageNumber(page)),
      per_page: String(PAGE_SIZE),
    });
    // 密钥走请求头，不写进地址（地址会进浏览器的历史、日志）
    return { url: `https://api.pexels.com/v1/search?${params.toString()}`, headers: { Authorization: key } };
  },
  parse(json, page) {
    if (typeof json !== 'object' || json === null) return EMPTY;
    const { photos: list, total_results: total, next_page: next } = json as Record<string, unknown>;
    if (!Array.isArray(list)) return EMPTY;
    const photos: Photo[] = [];
    for (const item of list.slice(0, PAGE_SIZE * 2)) {
      if (typeof item !== 'object' || item === null) continue;
      const r = item as Record<string, unknown>;
      const src = (typeof r.src === 'object' && r.src !== null ? r.src : {}) as Record<string, unknown>;
      const id = String(positive(r.id) || '');
      const thumb = safeUrl(src.medium, PEXELS_HOSTS) || safeUrl(src.small, PEXELS_HOSTS);
      if (!id || !thumb) continue;
      photos.push({
        provider: 'pexels',
        id,
        title: titleOr(text(r.alt, 120), id),
        creator: text(r.photographer, 80),
        license: 'pexels',
        width: positive(r.width),
        height: positive(r.height),
        thumb,
        full: safeUrl(src.large2x, PEXELS_HOSTS) || safeUrl(src.original, PEXELS_HOSTS) || thumb,
        landing: safeUrl(r.url, PEXELS_HOSTS),
      });
    }
    return { photos, total: positive(total), more: typeof next === 'string' && next.length > 0 };
  },
};

// ───────────── Unsplash ─────────────

const UNSPLASH_HOSTS = ['unsplash.com', 'images.unsplash.com'];

const unsplash: PhotoProvider = {
  id: 'unsplash',
  name: 'Unsplash',
  needsKey: true,
  keyUrl: 'https://unsplash.com/developers',
  noteKey: 'photos.source.unsplash',
  hosts: ['api.unsplash.com', ...UNSPLASH_HOSTS],
  request(query, page, key) {
    const params = new URLSearchParams({
      query: clean(query),
      page: String(pageNumber(page)),
      per_page: String(PAGE_SIZE),
      content_filter: 'high',
    });
    return {
      url: `https://api.unsplash.com/search/photos?${params.toString()}`,
      headers: { Authorization: `Client-ID ${key}`, 'Accept-Version': 'v1' },
    };
  },
  parse(json, page) {
    if (typeof json !== 'object' || json === null) return EMPTY;
    const { results, total, total_pages: pages } = json as Record<string, unknown>;
    if (!Array.isArray(results)) return EMPTY;
    const photos: Photo[] = [];
    for (const item of results.slice(0, PAGE_SIZE * 2)) {
      if (typeof item !== 'object' || item === null) continue;
      const r = item as Record<string, unknown>;
      const urls = (typeof r.urls === 'object' && r.urls !== null ? r.urls : {}) as Record<string, unknown>;
      const links = (typeof r.links === 'object' && r.links !== null ? r.links : {}) as Record<string, unknown>;
      const user = (typeof r.user === 'object' && r.user !== null ? r.user : {}) as Record<string, unknown>;
      const id = text(r.id, 64);
      const thumb = safeUrl(urls.small, UNSPLASH_HOSTS);
      if (!id || !thumb) continue;
      const track = safeUrl(links.download_location, ['api.unsplash.com']);
      photos.push({
        provider: 'unsplash',
        id,
        title: titleOr(text(r.description ?? r.alt_description, 120), id),
        creator: text(user.name, 80),
        license: 'unsplash',
        attribution: true,
        width: positive(r.width),
        height: positive(r.height),
        thumb,
        full: safeUrl(urls.regular, UNSPLASH_HOSTS) || thumb,
        landing: safeUrl(links.html, UNSPLASH_HOSTS),
        ...(track ? { track } : {}),
      });
    }
    return { photos, total: positive(total), more: pageNumber(page) < positive(pages) };
  },
};

// ───────────── Flickr ─────────────

const FLICKR_HOSTS = ['flickr.com', 'staticflickr.com', 'live.staticflickr.com'];
/** 只搜这几种许可：9 是 CC0，10 是公有领域标记，7 是"无已知版权限制" */
const FLICKR_LICENSES = '9,10,7';

const flickr: PhotoProvider = {
  id: 'flickr',
  name: 'Flickr',
  needsKey: true,
  keyUrl: 'https://www.flickr.com/services/apps/create/apply/',
  noteKey: 'photos.source.flickr',
  hosts: ['api.flickr.com', ...FLICKR_HOSTS],
  request(query, page, key) {
    const params = new URLSearchParams({
      method: 'flickr.photos.search',
      api_key: key,
      text: clean(query),
      license: FLICKR_LICENSES,
      content_types: '0',
      safe_search: '1',
      sort: 'relevance',
      per_page: String(PAGE_SIZE),
      page: String(pageNumber(page)),
      extras: 'url_m,url_l,owner_name,license,o_dims',
      format: 'json',
      nojsoncallback: '1',
    });
    return { url: `https://api.flickr.com/services/rest/?${params.toString()}` };
  },
  parse(json, page) {
    if (typeof json !== 'object' || json === null) return EMPTY;
    const container = (json as Record<string, unknown>).photos;
    if (typeof container !== 'object' || container === null) return EMPTY;
    const { photo: list, total, pages } = container as Record<string, unknown>;
    if (!Array.isArray(list)) return EMPTY;
    const photos: Photo[] = [];
    for (const item of list.slice(0, PAGE_SIZE * 2)) {
      if (typeof item !== 'object' || item === null) continue;
      const r = item as Record<string, unknown>;
      const id = text(r.id, 64).replace(/[^0-9]/g, '');
      const thumb = safeUrl(r.url_m, FLICKR_HOSTS);
      // 服务器那边按许可筛过了，这里再确认一遍
      const license = text(r.license, 4);
      if (!id || !thumb || !FLICKR_LICENSES.split(',').includes(license)) continue;
      photos.push({
        provider: 'flickr',
        id,
        title: titleOr(r.title, id),
        creator: text(r.ownername, 80),
        license: license === '9' ? 'cc0' : 'pdm',
        width: positive(r.width_o),
        height: positive(r.height_o),
        thumb,
        full: safeUrl(r.url_l, FLICKR_HOSTS) || thumb,
        landing: `https://www.flickr.com/photos/${text(r.owner, 64).replace(/[^\w@-]/g, '')}/${id}`,
      });
    }
    return { photos, total: positive(total), more: pageNumber(page) < positive(pages) };
  },
};

// ───────────── Wikimedia Commons ─────────────

// 缩略图在 thumb.wikimedia.org 上，原图在 upload.wikimedia.org 上，不是同一个主机
const WIKIMEDIA_HOSTS = ['commons.wikimedia.org', 'upload.wikimedia.org', 'thumb.wikimedia.org'];
/** 许可里有这些词的才算可以免费商用、不用署名 */
const FREE_LICENSE = /^(cc0|public domain|pd-|no restrictions)/i;

const wikimedia: PhotoProvider = {
  id: 'wikimedia',
  name: 'Wikimedia Commons',
  needsKey: false,
  noteKey: 'photos.source.wikimedia',
  hosts: WIKIMEDIA_HOSTS,
  request(query, page) {
    const params = new URLSearchParams({
      action: 'query',
      format: 'json',
      // 匿名跨源读要这个
      origin: '*',
      generator: 'search',
      gsrnamespace: '6',
      // haswbstatement 是 Commons 的结构化数据：版权状态是公有领域（P6216=Q19652）或者许可是 CC0（P275=Q6938433）。
      // 不这么筛的话搜回来的大半是 CC BY、CC BY-SA，筛完一页剩不下几张
      gsrsearch: `${clean(query)} filetype:bitmap haswbstatement:P6216=Q19652|P275=Q6938433`,
      gsrlimit: String(PAGE_SIZE),
      gsroffset: String((pageNumber(page) - 1) * PAGE_SIZE),
      prop: 'imageinfo',
      iiprop: 'url|size|extmetadata',
      iiurlwidth: '600',
    });
    return { url: `https://commons.wikimedia.org/w/api.php?${params.toString()}` };
  },
  parse(json, page) {
    if (typeof json !== 'object' || json === null) return EMPTY;
    const query = (json as Record<string, unknown>).query;
    const pages = typeof query === 'object' && query !== null ? (query as Record<string, unknown>).pages : null;
    if (typeof pages !== 'object' || pages === null) return EMPTY;
    const photos: Photo[] = [];
    for (const value of Object.values(pages as Record<string, unknown>).slice(0, PAGE_SIZE * 2)) {
      if (typeof value !== 'object' || value === null) continue;
      const r = value as Record<string, unknown>;
      const info = Array.isArray(r.imageinfo) ? r.imageinfo[0] : null;
      if (typeof info !== 'object' || info === null) continue;
      const i = info as Record<string, unknown>;
      const meta = (typeof i.extmetadata === 'object' && i.extmetadata !== null ? i.extmetadata : {}) as Record<
        string,
        unknown
      >;
      const field = (name: string): string => {
        const entry = meta[name];
        return typeof entry === 'object' && entry !== null ? stripTags((entry as Record<string, unknown>).value) : '';
      };
      const license = field('LicenseShortName');
      // 只留公有领域和 CC0 的：别的（CC BY、BY-SA）要署名、要同样许可，不在这里放
      if (!FREE_LICENSE.test(license)) continue;
      const thumb = safeUrl(i.thumburl, WIKIMEDIA_HOSTS);
      const full = safeUrl(i.url, WIKIMEDIA_HOSTS);
      const id = text(r.title, 200);
      if (!thumb || !full || !id) continue;
      photos.push({
        provider: 'wikimedia',
        id,
        title: id.replace(/^File:/, ''),
        creator: field('Artist'),
        license: /^cc0/i.test(license) ? 'cc0' : 'pdm',
        width: positive(i.width),
        height: positive(i.height),
        thumb,
        full,
        landing: safeUrl(i.descriptionurl, WIKIMEDIA_HOSTS),
      });
    }
    const cont = (json as Record<string, unknown>).continue;
    return { photos, total: 0, more: typeof cont === 'object' && cont !== null };
  },
};

// ───────────── 史密森尼学会 ─────────────

const SI_HOSTS = ['si.edu'];

const smithsonian = {
  id: 'smithsonian',
  name: 'Smithsonian Open Access',
  needsKey: true,
  // 去 api.data.gov 申请一个免费的密钥（先拿 DEMO_KEY 试也行，有频率限制）
  keyUrl: 'https://api.data.gov/signup/',
  noteKey: 'photos.source.smithsonian',
  hosts: SI_HOSTS,
  request(query: string, page: number, key: string): PhotoRequest {
    const params = new URLSearchParams({
      api_key: key,
      // 只要有图片、而且放成 CC0 的
      q: `${clean(query)} AND online_media_type:"Images" AND media_usage:"CC0"`,
      rows: String(PAGE_SIZE),
      start: String((pageNumber(page) - 1) * PAGE_SIZE),
    });
    return { url: `https://api.si.edu/openaccess/api/v1.0/search?${params.toString()}` };
  },
  parse(json: unknown, page: number): PhotoPage {
    if (typeof json !== 'object' || json === null) return EMPTY;
    const response = (json as Record<string, unknown>).response;
    if (typeof response !== 'object' || response === null) return EMPTY;
    const { rows, rowCount } = response as Record<string, unknown>;
    if (!Array.isArray(rows)) return EMPTY;
    const photos: Photo[] = [];
    for (const item of rows.slice(0, PAGE_SIZE * 2)) {
      if (typeof item !== 'object' || item === null) continue;
      const r = item as Record<string, unknown>;
      const content = (typeof r.content === 'object' && r.content !== null ? r.content : {}) as Record<string, unknown>;
      const desc = (
        typeof content.descriptiveNonRepeating === 'object' && content.descriptiveNonRepeating !== null
          ? content.descriptiveNonRepeating
          : {}
      ) as Record<string, unknown>;
      const online = (
        typeof desc.online_media === 'object' && desc.online_media !== null ? desc.online_media : {}
      ) as Record<string, unknown>;
      const list = Array.isArray(online.media) ? online.media : [];
      const media = list.find((m) => {
        if (typeof m !== 'object' || m === null) return false;
        const entry = m as Record<string, unknown>;
        const usage = (typeof entry.usage === 'object' && entry.usage !== null ? entry.usage : {}) as Record<
          string,
          unknown
        >;
        // 只要标着 CC0 的图片（服务器那边筛过了，这里再确认一遍）
        return entry.type === 'Images' && text(usage.access, 16).toUpperCase() === 'CC0';
      }) as Record<string, unknown> | undefined;
      const id = text(r.id, 200);
      const full = safeUrl(media?.content, SI_HOSTS);
      if (!id || !full) continue;
      // 作者在 freetext 里，没有就不写
      const freetext = (
        typeof content.freetext === 'object' && content.freetext !== null ? content.freetext : {}
      ) as Record<string, unknown>;
      const names = Array.isArray(freetext.name) ? freetext.name : [];
      const first = names.find((n) => typeof n === 'object' && n !== null) as Record<string, unknown> | undefined;
      photos.push({
        provider: 'smithsonian',
        id,
        title: titleOr(r.title, id),
        creator: text(first?.content, 80),
        license: 'cc0',
        width: 0,
        height: 0,
        thumb: safeUrl(media?.thumbnail, SI_HOSTS) || `${full}&max=400`,
        full,
        landing: safeUrl(desc.record_link, SI_HOSTS),
      });
    }
    const total = positive(rowCount);
    return { photos, total, more: pageNumber(page) * PAGE_SIZE < total };
  },
} satisfies PhotoProvider;

/** 全部图片源，界面按这个顺序列 */
export const PHOTO_PROVIDERS: readonly PhotoProvider[] = [
  openverse,
  pixabay,
  pexels,
  unsplash,
  flickr,
  wikimedia,
  smithsonian,
];

export function photoProvider(id: string): PhotoProvider | null {
  return PHOTO_PROVIDERS.find((p) => p.id === id) ?? null;
}

/** 全部源允许连的主机，桌面版的内容安全策略按它放行（见 apps/desktop/src/assets.ts） */
export function photoHosts(): string[] {
  return [...new Set(PHOTO_PROVIDERS.flatMap((p) => p.hosts))].sort();
}

/**
 * 拖进来、存过的一张图片：每个字段都按规矩检查一遍（可能是别的程序拖来的，也可能是存坏了的），
 * 图片地址只认这个源允许的主机
 */
export function parsePhoto(value: unknown): Photo | null {
  if (typeof value !== 'object' || value === null) return null;
  const r = value as Record<string, unknown>;
  const provider = photoProvider(typeof r.provider === 'string' ? r.provider : '');
  if (!provider) return null;
  const str = (key: string, max = 300): string => (typeof r[key] === 'string' ? (r[key] as string).slice(0, max) : '');
  const num = (key: string): number => (typeof r[key] === 'number' && Number.isFinite(r[key]) ? Math.round(r[key]) : 0);
  const thumb = str('thumb', 1000);
  const full = str('full', 1000);
  const id = str('id', 200);
  if (!id || !allowedUrl(thumb, provider.hosts) || !allowedUrl(full, provider.hosts)) return null;
  const track = str('track', 1000);
  return {
    provider: provider.id,
    id,
    title: str('title'),
    creator: str('creator'),
    license: str('license', 32),
    ...(r.attribution === true ? { attribution: true } : {}),
    width: num('width'),
    height: num('height'),
    thumb,
    full,
    landing: /^https:\/\//.test(str('landing', 1000)) ? str('landing', 1000) : '',
    ...(track && allowedUrl(track, provider.hosts) ? { track } : {}),
  };
}

/**
 * 放进文档时图片的名字：标题、作者、许可和是从哪个源来的，以后看得出来历（资源名字最长 255 字）。
 * Unsplash 这种按条款要署名的，署名就在这个名字里
 */
export function photoAssetName(photo: Photo): string {
  const provider = photoProvider(photo.provider);
  const by = photo.creator ? ` — ${photo.creator}` : '';
  const from = provider ? `, ${provider.name}` : '';
  return `${photo.title || photo.id}${by} (${photo.license.toUpperCase()}${from})`.slice(0, 255);
}

/** 提示里写的：标题、作者、许可、来源 */
export function photoCaption(photo: Photo, licenseLabel: string): string {
  const provider = photoProvider(photo.provider);
  const parts = [photo.title || photo.id];
  if (photo.creator) parts.push(photo.creator);
  parts.push(licenseLabel);
  if (provider) parts.push(provider.name);
  return parts.join(' · ');
}

// ───────────── 密钥 ─────────────

const KEYS_STORAGE = 'shiba.photoKeys';
/** 密钥最长多少字（各家都是几十位的字符串） */
const MAX_KEY = 200;

/** 存在浏览器里的密钥：源的编号 → 密钥。只发给这个源自己的接口 */
export function photoKeys(): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEYS_STORAGE) ?? 'null');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const provider of PHOTO_PROVIDERS) {
      const value = (raw as Record<string, unknown>)[provider.id];
      if (typeof value === 'string' && value.trim()) out[provider.id] = value.trim().slice(0, MAX_KEY);
    }
    return out;
  } catch {
    return {};
  }
}

export function photoKey(id: string): string {
  return photoKeys()[id] ?? '';
}

/** 改一个源的密钥（空字符串是删掉） */
export function savePhotoKey(id: string, key: string): void {
  const next = photoKeys();
  const trimmed = key.trim().slice(0, MAX_KEY);
  if (trimmed) next[id] = trimmed;
  else delete next[id];
  try {
    localStorage.setItem(KEYS_STORAGE, JSON.stringify(next));
  } catch {
    // 存不了（隐私模式）：这次打开里还能用
  }
}

/** 这个源现在能不能用（不要密钥的总是能用） */
export function providerReady(provider: PhotoProvider): boolean {
  return !provider.needsKey || photoKey(provider.id).length > 0;
}
