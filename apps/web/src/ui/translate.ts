/**
 * 浏览器原生端侧翻译（Chrome 138+ / Edge 的 Translator API，兼顾旧版 ai.translator）：
 * - 输入中文或英文时，自动给出对应方向的候选翻译词（zh ↔ en）；
 * - 模型已就绪（available）时自动翻译；
 * - 模型尚未下载（downloadable）时返回 needsDownload，由用户点击或回车手势触发下载（Chrome 要求用户手势）；
 * - 不支持的浏览器返回 unsupported，不影响原有搜索。
 */

export type TranslatorAvailability = 'available' | 'downloadable' | 'downloading' | 'unavailable';
export type TranslateLang = 'zh' | 'en';

export type TranslateResult =
  | { kind: 'ok'; text: string; from: TranslateLang; to: TranslateLang }
  | { kind: 'needsDownload'; from: TranslateLang; to: TranslateLang }
  | { kind: 'downloading'; from: TranslateLang; to: TranslateLang }
  | { kind: 'unavailable' };

export interface BrowserTranslatorInstance {
  translate(input: string): Promise<string>;
  destroy?(): void;
}

export interface BrowserTranslatorStatic {
  availability(options: { sourceLanguage: string; targetLanguage: string }): Promise<TranslatorAvailability>;
  create(options: {
    sourceLanguage: string;
    targetLanguage: string;
    monitor?: (monitor: EventTarget) => void;
  }): Promise<BrowserTranslatorInstance>;
}

/** 兼容 Chrome 131–137 的旧版 window.ai.translator */
interface LegacyAiTranslatorStatic {
  capabilities(): Promise<{ languagePairAvailable(from: string, to: string): string }>;
  create(options: { sourceLanguage: string; targetLanguage: string }): Promise<BrowserTranslatorInstance>;
}

const CJK_RE = /[\u3400-\u9fff]/;
const LATIN_RE = /[A-Za-z]/;
/** 内嵌 WebView / Electron 环境里 Chromium 的 Translator.availability() 可能永久挂起，超时即判定不可用 */
const AVAILABILITY_TIMEOUT_MS = 1200;

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/** 文本里是否包含中文字符 */
export function hasChinese(text: string): boolean {
  return CJK_RE.test(text);
}

/** 文本里是否包含英文字母 */
export function hasLatin(text: string): boolean {
  return LATIN_RE.test(text);
}

/** 清理翻译结果：去掉首尾引号、末尾标点和多余空白，适合作为搜索关键词 */
export function cleanTranslatedQuery(text: string): string {
  return text
    .trim()
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .replace(/[.。!！?？,，;；]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function defaultApi(): BrowserTranslatorStatic | null {
  const g = globalThis as unknown as {
    Translator?: BrowserTranslatorStatic;
    ai?: { translator?: LegacyAiTranslatorStatic };
  };
  if (g.Translator && typeof g.Translator.availability === 'function' && typeof g.Translator.create === 'function') {
    return g.Translator;
  }
  const legacy = g.ai?.translator;
  if (legacy && typeof legacy.capabilities === 'function' && typeof legacy.create === 'function') {
    return {
      async availability({ sourceLanguage, targetLanguage }) {
        const caps = await legacy.capabilities();
        const state = caps.languagePairAvailable(sourceLanguage, targetLanguage);
        if (state === 'readily') return 'available';
        if (state === 'after-download') return 'downloadable';
        return 'unavailable';
      },
      create: (options) => legacy.create(options),
    };
  }
  return null;
}

/** 检测当前浏览器原生 Translator API 的支持状态（带超时保护，防止 WebView 挂起） */
export async function probeTranslator(
  from: TranslateLang = 'zh',
  to: TranslateLang = 'en',
  api: BrowserTranslatorStatic | null = defaultApi(),
  timeoutMs = AVAILABILITY_TIMEOUT_MS,
): Promise<TranslatorAvailability | 'unsupported'> {
  if (!api) return 'unsupported';
  return withTimeout(api.availability({ sourceLanguage: from, targetLanguage: to }), timeoutMs, 'unavailable' as const);
}

/** 按 API 实例和翻译方向缓存已创建的翻译器与翻译结果 */
const instances = new WeakMap<BrowserTranslatorStatic, Map<string, Promise<BrowserTranslatorInstance | null>>>();
const cache = new Map<string, string>();
const MAX_CACHE = 200;

function getOrCreateTranslator(
  api: BrowserTranslatorStatic,
  from: TranslateLang,
  to: TranslateLang,
): Promise<BrowserTranslatorInstance | null> {
  let byPair = instances.get(api);
  if (!byPair) {
    byPair = new Map();
    instances.set(api, byPair);
  }
  const pairKey = `${from}->${to}`;
  const existing = byPair.get(pairKey);
  if (existing) return existing;
  const pending = (async (): Promise<BrowserTranslatorInstance | null> => {
    try {
      return await api.create({ sourceLanguage: from, targetLanguage: to });
    } catch {
      byPair.delete(pairKey);
      return null;
    }
  })();
  byPair.set(pairKey, pending);
  return pending;
}

async function translatePair(
  trimmed: string,
  from: TranslateLang,
  to: TranslateLang,
  api: BrowserTranslatorStatic,
  allowDownload: boolean,
): Promise<TranslateResult> {
  const cacheKey = `${from}->${to}:${trimmed}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return { kind: 'ok', text: cached, from, to };

  const status = await withTimeout(
    api.availability({ sourceLanguage: from, targetLanguage: to }),
    AVAILABILITY_TIMEOUT_MS,
    'unavailable' as const,
  );
  if (status === 'unavailable') return { kind: 'unavailable' };
  if (status === 'downloadable' && !allowDownload) return { kind: 'needsDownload', from, to };
  if (status === 'downloading' && !allowDownload) return { kind: 'downloading', from, to };

  const translator = await getOrCreateTranslator(api, from, to);
  if (!translator) return status === 'downloadable' ? { kind: 'needsDownload', from, to } : { kind: 'unavailable' };
  try {
    const cleaned = cleanTranslatedQuery(await translator.translate(trimmed));
    if (!cleaned || cleaned.toLowerCase() === trimmed.toLowerCase()) return { kind: 'unavailable' };
    if (cache.size >= MAX_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(cacheKey, cleaned);
    return { kind: 'ok', text: cleaned, from, to };
  } catch {
    return { kind: 'unavailable' };
  }
}

/**
 * 双向翻译搜索词，用于搜索框下方的候选翻译词：
 * - allowDownload = false（防抖自动触发时）：仅模型已就绪时自动翻译，需下载时返回 needsDownload；
 * - allowDownload = true（用户点击或按回车手势时）：直接创建翻译器（必要时触发浏览器下载语言包）。
 */
export async function translateSearchTerm(
  text: string,
  options: { allowDownload?: boolean; api?: BrowserTranslatorStatic | null } = {},
): Promise<TranslateResult> {
  const api = options.api !== undefined ? options.api : defaultApi();
  const trimmed = text.trim();
  if (!trimmed || !api) return { kind: 'unavailable' };
  const from: TranslateLang | null = hasChinese(trimmed) ? 'zh' : hasLatin(trimmed) ? 'en' : null;
  if (!from) return { kind: 'unavailable' };
  const to: TranslateLang = from === 'zh' ? 'en' : 'zh';
  return translatePair(trimmed, from, to, api, Boolean(options.allowDownload));
}

/** 仅把中文搜索词翻成英文（用于提交中文搜索词时直接查英文图库/图标库，允许在用户手势里下载模型） */
export async function translateToEnglish(
  text: string,
  api: BrowserTranslatorStatic | null = defaultApi(),
): Promise<string | null> {
  const trimmed = text.trim();
  if (!trimmed || !hasChinese(trimmed) || !api) return null;
  const result = await translatePair(trimmed, 'zh', 'en', api, true);
  return result.kind === 'ok' ? result.text : null;
}

/** 仅供单元测试清空翻译缓存 */
export function clearTranslateCache(): void {
  cache.clear();
}
