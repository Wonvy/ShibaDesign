import type { FontOrigin } from '@shiba/renderer';

/**
 * 字体搜索、拼音首字母与最近使用管理（纯 TypeScript，无框架/外部库依赖）：
 * - 基于浏览器原生 Intl.Collator('zh-Hans-CN-u-co-pinyin') 提取汉字（含繁体常用字）拼音首字母；
 * - 内置常用多音字补丁（如 "重/长/厦/朝/行/乐/调/传/单/校"），确保输入任一读音首字母都可命中；
 * - 支持英文词首、驼峰大写（如 nssc → Noto Sans SC、pfsc → PingFang SC）、去空格、多词 AND 及顺序模糊匹配；
 * - 返回精确命中的字符下标数组，供字体列表高亮匹配的汉字或字母。
 */

export const RECENT_FONTS_KEY = 'shiba.recentFonts';
export const MAX_RECENT_FONTS = 6;

const COLLATOR = new Intl.Collator('zh-Hans-CN-u-co-pinyin');

const PINYIN_BOUNDS: readonly (readonly [string, string])[] = [
  ['a', '阿'],
  ['b', '八'],
  ['c', '嚓'],
  ['d', '哒'],
  ['e', '妸'],
  ['f', '发'],
  ['g', '旮'],
  ['h', '哈'],
  ['j', '讥'],
  ['k', '咔'],
  ['l', '垃'],
  ['m', '妈'],
  ['n', '拿'],
  ['o', '噢'],
  ['p', '妑'],
  ['q', '七'],
  ['r', '呥'],
  ['s', '撒'],
  ['t', '它'],
  ['w', '哇'],
  ['x', '夕'],
  ['y', '丫'],
  ['z', '匝'],
];

/** 常见多音字补丁（字体名和设计词汇常出现的读音都保留） */
const POLYPHONES: Readonly<Record<string, readonly string[]>> = {
  重: ['c', 'z'],
  长: ['c', 'z'],
  長: ['c', 'z'],
  厦: ['x', 's'],
  廈: ['x', 's'],
  朝: ['c', 'z'],
  行: ['x', 'h'],
  乐: ['l', 'y'],
  樂: ['l', 'y'],
  单: ['d', 's'],
  單: ['d', 's'],
  藏: ['c', 'z'],
  调: ['d', 't'],
  調: ['d', 't'],
  传: ['c', 'z'],
  傳: ['c', 'z'],
  参: ['c', 's'],
  參: ['c', 's'],
  率: ['l', 's'],
  校: ['x', 'j'],
  解: ['j', 'x'],
  奇: ['q', 'j'],
  齐: ['q', 'j'],
  齊: ['q', 'j'],
  系: ['x', 'j'],
  係: ['x', 'j'],
};

const HAN_CHAR = /[\u3400-\u9fff]/;
const ASCII_ALNUM = /[A-Za-z0-9]/;
const ASCII_UPPER = /[A-Z]/;
const ASCII_LOWER = /[a-z]/;
const CHAR_PINYIN_CACHE = new Map<string, readonly string[]>();

/** 返回单个汉字的拼音首字母候选数组（非汉字返回空数组） */
export function charPinyinInitials(ch: string): readonly string[] {
  if (!ch || !HAN_CHAR.test(ch)) return [];
  const cached = CHAR_PINYIN_CACHE.get(ch);
  if (cached) return cached;

  const poly = POLYPHONES[ch];
  if (poly) {
    CHAR_PINYIN_CACHE.set(ch, poly);
    return poly;
  }

  let primary = '';
  for (let i = PINYIN_BOUNDS.length - 1; i >= 0; i--) {
    if (COLLATOR.compare(ch, PINYIN_BOUNDS[i]![1]) >= 0) {
      primary = PINYIN_BOUNDS[i]![0];
      break;
    }
  }
  const result = primary ? [primary] : [];
  CHAR_PINYIN_CACHE.set(ch, result);
  return result;
}

export interface InitialUnit {
  /** 该位置代表的首字母候选（全小写，如 ['c','z'] 或 ['y']） */
  initials: readonly string[];
  /** 在原始字符串中的字符下标 */
  charIndex: number;
}

/**
 * 提取文本中的“首字母单元”序列：
 * - 每个汉字作为 1 个单元（拼音首字母）；
 * - 英文/数字按词边界（空白、连字符等分隔）及驼峰/连续大写切分（如 `Noto Sans SC` → n,s,s,c；`YaHei` → y,h）。
 */
export function extractInitialUnits(text: string): InitialUnit[] {
  const units: InitialUnit[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (HAN_CHAR.test(ch)) {
      const initials = charPinyinInitials(ch);
      if (initials.length > 0) units.push({ initials, charIndex: i });
      continue;
    }
    if (!ASCII_ALNUM.test(ch)) continue;
    const prev = i > 0 ? text[i - 1]! : '';
    const isWordStart = i === 0 || (!ASCII_ALNUM.test(prev) && !HAN_CHAR.test(prev)) || HAN_CHAR.test(prev);
    const isCamelBoundary = ASCII_UPPER.test(ch) && (ASCII_LOWER.test(prev) || ASCII_UPPER.test(prev));
    if (isWordStart || isCamelBoundary) {
      units.push({ initials: [ch.toLowerCase()], charIndex: i });
    }
  }
  return units;
}

export interface FontSearchCandidate {
  name: string;
  /** 主展示名（例如中文界面下为中文友好别名，否则为家族名） */
  primary: string;
  /** 副展示名（例如原家族英文名） */
  secondary?: string;
  /** 额外参与搜索与匹配的别名集合 */
  aliases: readonly string[];
  origin: FontOrigin | 'missing';
  /** 该家族实际拥有的字重列表（从细到粗），用于支持 "微软雅黑 Light"、"思源黑体 粗" 等联合搜索 */
  weights?: readonly number[];
  /** 每个字重对应的真实样式名（如 { 300: 'Light', 400: 'Regular', 700: 'Bold' }） */
  weightStyles?: Readonly<Record<number, string>>;
  /** 可变字体的粗细轴范围，范围内的字重均可匹配 */
  weightRange?: readonly [number, number] | null;
}

export interface FontSearchHit {
  candidate: FontSearchCandidate;
  score: number;
  /** 当命中来自 extra aliases 且主副名均未命中时，用于副行展示命中的别名 */
  matchedAlias?: string;
  /** 当搜索词带字重/样式名（如 "微软雅黑 light"）时命中的具体字重与样式名 */
  matchedWeight?: number;
  matchedWeightLabel?: string;
  /** primary 中需要高亮的字符下标（升序去重） */
  primaryHighlights: number[];
  /** secondary 中需要高亮的字符下标（升序去重） */
  secondaryHighlights: number[];
}

interface TextMatch {
  score: number;
  highlights: number[];
}

function uniqueSorted(nums: readonly number[]): number[] {
  return [...new Set(nums)].sort((a, b) => a - b);
}

function rangeIndices(start: number, length: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < length; i++) out.push(start + i);
  return out;
}

function matchInitialsAt(units: readonly InitialUnit[], term: string, startUnit: number): number[] | null {
  if (startUnit + term.length > units.length) return null;
  const indices: number[] = [];
  for (let j = 0; j < term.length; j++) {
    if (!units[startUnit + j]!.initials.includes(term[j]!)) return null;
    indices.push(units[startUnit + j]!.charIndex);
  }
  return indices;
}

function matchTermOnText(text: string, rawTerm: string): TextMatch | null {
  const lowerText = text.toLowerCase();
  const term = rawTerm.toLowerCase();
  if (!term) return null;

  // 1. 精确相等
  if (lowerText === term) {
    return { score: 1000, highlights: rangeIndices(0, text.length) };
  }
  // 2. 文本前缀
  if (lowerText.startsWith(term)) {
    return { score: 850, highlights: rangeIndices(0, term.length) };
  }

  // 3. 拼音首字母 / 英文词首匹配（仅纯字母数字短词尝试）
  const isAlnumTerm = /^[a-z0-9]+$/.test(term);
  let units: InitialUnit[] | null = null;
  if (isAlnumTerm) {
    units = extractInitialUnits(text);
    const prefixMatch = matchInitialsAt(units, term, 0);
    if (prefixMatch) {
      // 全词首覆盖额外加分，保证 `st` 让 `宋体` 排在 `思源宋体` 之前
      const bonus = term.length === units.length ? 40 : 0;
      return { score: 760 + bonus, highlights: prefixMatch };
    }
  }

  // 4. 连续子串
  const subIdx = lowerText.indexOf(term);
  if (subIdx >= 0) {
    return { score: 640, highlights: rangeIndices(subIdx, term.length) };
  }

  // 5. 拼音首字母 / 英文词首任意起点连续匹配（如输入 yh 匹配 微软雅黑）
  if (units && units.length >= term.length) {
    for (let u = 1; u <= units.length - term.length; u++) {
      const midMatch = matchInitialsAt(units, term, u);
      if (midMatch) return { score: 540, highlights: midMatch };
    }
  }

  // 6. 去空格/连字符连续子串匹配（如 notosans 命中 Noto Sans SC）
  const strippedChars: number[] = [];
  let stripped = '';
  for (let i = 0; i < lowerText.length; i++) {
    const ch = lowerText[i]!;
    if (ch !== ' ' && ch !== '-' && ch !== '_') {
      stripped += ch;
      strippedChars.push(i);
    }
  }
  const cleanTerm = term.replace(/[\s\-_]+/g, '');
  if (cleanTerm) {
    const strippedAt = stripped.indexOf(cleanTerm);
    if (strippedAt >= 0) {
      return { score: 460, highlights: strippedChars.slice(strippedAt, strippedAt + cleanTerm.length) };
    }
  }

  // 7. 顺序模糊子序列匹配（关键词至少 2 个字符）
  if (term.length >= 2) {
    const fuzzy: number[] = [];
    let ti = 0;
    for (let i = 0; i < lowerText.length && ti < term.length; i++) {
      if (lowerText[i] === term[ti]) {
        fuzzy.push(i);
        ti++;
      }
    }
    if (ti === term.length) {
      return { score: 300, highlights: fuzzy };
    }
  }

  return null;
}

const ORIGIN_WEIGHT: Record<FontOrigin | 'missing', number> = {
  missing: 4,
  document: 3,
  bundled: 2,
  local: 1,
};

/** 字重关键词表（支持中英文与整百字重数字），用于 "微软雅黑 Light" / "思源黑体 粗" 联合检索 */
const WEIGHT_QUERY_MAP: Readonly<Record<string, number>> = {
  hairline: 100,
  thin: 100,
  极细: 100,
  纤细: 100,
  extralight: 200,
  ultralight: 200,
  特细: 200,
  超细: 200,
  light: 300,
  semilight: 350,
  demilight: 350,
  细: 300,
  细体: 300,
  轻: 300,
  轻体: 300,
  regular: 400,
  normal: 400,
  book: 400,
  roman: 400,
  常规: 400,
  标准: 400,
  正常: 400,
  medium: 500,
  中: 500,
  中等: 500,
  中黑: 500,
  中粗: 500,
  semibold: 600,
  demibold: 600,
  demi: 600,
  半粗: 600,
  准粗: 600,
  bold: 700,
  粗: 700,
  粗体: 700,
  加粗: 700,
  extrabold: 800,
  ultrabold: 800,
  特粗: 800,
  超粗: 800,
  black: 900,
  heavy: 900,
  特黑: 900,
  极粗: 900,
  重: 900,
  特重: 900,
};

const WEIGHT_SUFFIX_TOKENS = Object.keys(WEIGHT_QUERY_MAP)
  .filter((k) => k.length >= 2 || /[\u3400-\u9fff]/.test(k))
  .sort((a, b) => b.length - a.length);

/** 解析单个字重搜索词（如 "light"、"细"、"300"），不认则返回 null */
export function parseWeightQueryToken(raw: string): number | null {
  const token = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, '');
  if (!token) return null;
  if (WEIGHT_QUERY_MAP[token] !== undefined) return WEIGHT_QUERY_MAP[token]!;
  if (/^[1-9]00$/.test(token)) return Number(token);
  return null;
}

/** 从搜索词里拆分出「家族关键词 + 目标字重」，支持 "微软雅黑 light"、"微软雅黑light"、"noto extra light" */
function splitFamilyAndWeight(
  terms: readonly string[],
): { familyTerms: string[]; weight: number; token: string } | null {
  if (terms.length >= 3) {
    const lastTwo = `${terms[terms.length - 2]}${terms[terms.length - 1]}`;
    const w2 = parseWeightQueryToken(lastTwo);
    if (w2 !== null) {
      return {
        familyTerms: terms.slice(0, -2),
        weight: w2,
        token: `${terms[terms.length - 2]} ${terms[terms.length - 1]}`,
      };
    }
  }
  if (terms.length >= 2) {
    const last = terms[terms.length - 1]!;
    const w = parseWeightQueryToken(last);
    if (w !== null) {
      return { familyTerms: terms.slice(0, -1), weight: w, token: last };
    }
  }
  // 单词黏连写法（如 "微软雅黑light"、"微软雅黑细"、"yaheilight"）
  if (terms.length === 1) {
    const single = terms[0]!;
    for (const suffix of WEIGHT_SUFFIX_TOKENS) {
      if (single.length > suffix.length && single.endsWith(suffix)) {
        const prefix = single.slice(0, -suffix.length).replace(/[\s_-]+$/, '');
        // 英文后缀至少留 2 个字符前缀，避免 "light" 拆出无意义单字母
        if (!prefix || (/^[a-z]+$/.test(suffix) && prefix.length < 2)) continue;
        return { familyTerms: [prefix], weight: WEIGHT_QUERY_MAP[suffix]!, token: suffix };
      }
    }
  }
  return null;
}

/** 检查候选字体是否原生支持请求的字重（或真实样式名命中），返回实际匹配的字重与样式名 */
function matchCandidateWeight(
  candidate: FontSearchCandidate,
  wantedWeight: number,
  token: string,
): { weight: number; label?: string } | null {
  const styles = candidate.weightStyles;
  if (styles) {
    const cleanToken = token.toLowerCase().replace(/[\s_-]+/g, '');
    for (const [wStr, styleName] of Object.entries(styles)) {
      if (styleName.toLowerCase().replace(/[\s_-]+/g, '') === cleanToken) {
        return { weight: Number(wStr), label: styleName };
      }
    }
  }
  const weights = candidate.weights;
  if (weights && weights.length > 0) {
    let best: number | null = null;
    let bestDiff = Infinity;
    for (const w of weights) {
      const diff = Math.abs(w - wantedWeight);
      if (diff <= 50 && diff < bestDiff) {
        best = w;
        bestDiff = diff;
      }
    }
    if (best !== null) {
      return { weight: best, ...(styles?.[best] ? { label: styles[best] } : {}) };
    }
  }
  const range = candidate.weightRange;
  if (range && wantedWeight >= range[0] && wantedWeight <= range[1]) {
    return { weight: wantedWeight, ...(styles?.[wantedWeight] ? { label: styles[wantedWeight] } : {}) };
  }
  return null;
}

function scoreCandidate(
  candidate: FontSearchCandidate,
  terms: readonly string[],
  slot?: 'latin' | 'cjk',
): Omit<FontSearchHit, 'matchedWeight' | 'matchedWeightLabel'> | null {
  let totalScore = 0;
  const primaryHl: number[] = [];
  const secondaryHl: number[] = [];
  let matchedAlias: string | undefined;

  for (const term of terms) {
    const mPrimary = matchTermOnText(candidate.primary, term);
    const mSecondary = candidate.secondary ? matchTermOnText(candidate.secondary, term) : null;
    let mAlias: { text: string; res: TextMatch } | null = null;
    for (const alias of candidate.aliases) {
      if (alias === candidate.primary || alias === candidate.secondary) continue;
      const r = matchTermOnText(alias, term);
      if (r && (!mAlias || r.score > mAlias.res.score)) mAlias = { text: alias, res: r };
    }

    // 主名与副名稍优于额外隐藏别名；同一词在主副名双向命中时显著加权（如 yh 同时命中 微软雅黑 与 Microsoft YaHei）
    const pScore = mPrimary ? mPrimary.score + 20 : -1;
    const sScore = mSecondary ? mSecondary.score + 10 : -1;
    const aScore = mAlias ? mAlias.res.score : -1;
    const dualBonus = mPrimary && mSecondary ? 30 : 0;
    const best = Math.max(pScore, sScore, aScore) + (Math.max(pScore, sScore, aScore) >= 0 ? dualBonus : 0);
    if (best < 0) return null;

    if (mPrimary) primaryHl.push(...mPrimary.highlights);
    if (mSecondary) secondaryHl.push(...mSecondary.highlights);
    if (pScore < 0 && sScore < 0 && mAlias) matchedAlias ??= mAlias.text;
    totalScore += best;
  }

  if (slot === 'cjk' && HAN_CHAR.test(candidate.primary)) {
    totalScore += 15;
  }

  return {
    candidate,
    score: totalScore,
    ...(matchedAlias ? { matchedAlias } : {}),
    primaryHighlights: uniqueSorted(primaryHl),
    secondaryHighlights: uniqueSorted(secondaryHl),
  };
}

/**
 * 按多策略相关度检索字体：多个空白分隔的词全部命中才算匹配（AND）；
 * 支持「字体名 + 字重/样式」（如 `微软雅黑 light`、`思源黑体 粗`、`yahei 300`），命中有该字重的家族并附带 matchedWeight；
 * 可传入 slot（'latin' | 'cjk'）对中文字体槽位提升中文字体的同分优先级。
 */
export function searchFonts(
  candidates: readonly FontSearchCandidate[],
  query: string,
  options?: { slot?: 'latin' | 'cjk' },
): FontSearchHit[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return [];

  const hits: FontSearchHit[] = [];
  const exactMatched = new Set<string>();
  for (const candidate of candidates) {
    const scored = scoreCandidate(candidate, terms, options?.slot);
    if (!scored) continue;
    exactMatched.add(candidate.name);
    hits.push(scored);
  }

  const split = splitFamilyAndWeight(terms);
  if (split) {
    for (const candidate of candidates) {
      if (exactMatched.has(candidate.name)) continue;
      const matched = matchCandidateWeight(candidate, split.weight, split.token);
      if (!matched) continue;
      const scored = scoreCandidate(candidate, split.familyTerms, options?.slot);
      if (!scored) continue;
      hits.push({
        ...scored,
        // 家族名 + 字重精准联合命中给高分，确保 "微软雅黑 Light" 排在最前面
        score: scored.score + 500,
        matchedWeight: matched.weight,
        ...(matched.label ? { matchedWeightLabel: matched.label } : {}),
      });
    }
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ow = ORIGIN_WEIGHT[b.candidate.origin] - ORIGIN_WEIGHT[a.candidate.origin];
    if (ow !== 0) return ow;
    if (a.candidate.primary.length !== b.candidate.primary.length) {
      return a.candidate.primary.length - b.candidate.primary.length;
    }
    return COLLATOR.compare(a.candidate.primary, b.candidate.primary);
  });

  return hits;
}

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadRecentFonts(storage: Pick<Storage, 'getItem'> | null = defaultStorage()): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(RECENT_FONTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, MAX_RECENT_FONTS);
  } catch {
    return [];
  }
}

export function recordRecentFont(
  name: string,
  storage: Pick<Storage, 'getItem' | 'setItem'> | null = defaultStorage(),
): string[] {
  const next = [name, ...loadRecentFonts(storage).filter((x) => x !== name)].slice(0, MAX_RECENT_FONTS);
  if (storage) {
    try {
      storage.setItem(RECENT_FONTS_KEY, JSON.stringify(next));
    } catch {
      // 隐私模式下忽略写入失败
    }
  }
  return next;
}

export type FontFilterKind = 'all' | 'recent' | 'cjk' | 'document' | 'bundled' | 'local';

const CJK_NAME_HINT =
  /\b(SC|TC|HK|JP|KR|CJK)\b|Han|Song|Hei|Kai|Fang|Ming|Yuan|YaHei|PingFang|DengXian|YouYuan|LiSu|WenKai|MiSans|PuHuiTi|Sarasa|SimSun|SimHei|NSimSun|KaiTi|FangSong/i;

/** 判断字体是否属于或带有中文/CJK 字体特征 */
export function isCjkFontCandidate(candidate: FontSearchCandidate): boolean {
  if (HAN_CHAR.test(candidate.primary)) return true;
  if (candidate.secondary && HAN_CHAR.test(candidate.secondary)) return true;
  for (const alias of candidate.aliases) {
    if (HAN_CHAR.test(alias)) return true;
  }
  if (CJK_NAME_HINT.test(candidate.name)) return true;
  if (candidate.secondary && CJK_NAME_HINT.test(candidate.secondary)) return true;
  return false;
}

/** 按筛选标签过滤字体候选列表，可与 searchFonts 叠加 */
export function filterFontCandidates(
  candidates: readonly FontSearchCandidate[],
  filter: FontFilterKind,
  recentNames: ReadonlySet<string>,
): FontSearchCandidate[] {
  switch (filter) {
    case 'all':
      return [...candidates];
    case 'recent':
      return candidates.filter((c) => recentNames.has(c.name));
    case 'cjk':
      return candidates.filter(isCjkFontCandidate);
    case 'document':
    case 'bundled':
    case 'local':
      return candidates.filter((c) => c.origin === filter);
  }
}
