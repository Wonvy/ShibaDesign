import type { CanvasKit, TypefaceFontProvider } from 'canvaskit-wasm';
import {
  instanceCoordinates,
  isWoff2,
  parseSfnt,
  readCmap,
  variationInfo,
  weightRange,
  withWeightClass,
} from '@shiba/io';
import type { ColorEmojiSource } from './emoji';

/**
 * 字体管理：登记可用的字体，按需加载，告诉排版引擎一段文字该用哪些字体文件。
 *
 * 中文字体很大，所以一个字体家族可以切成很多"分片"，每个分片是一个只含部分字符的字体文件。
 * 排版某段文字时只加载它用到的那几个分片。西文字体通常只有一两个分片。
 *
 * 这个类不关心字体文件从哪来：浏览器里用 fetch，Node 里读磁盘，都由 load() 决定。
 */

export interface FontFaceSource {
  /** 分片名。整个字体只有一个文件时随便起一个，比如 'all' */
  chunk: string;
  /** 字重，400 是常规，700 是粗体 */
  weight: number;
  /** 字体文件或系统给出的样式名（如 "Light"、"SemiLight"、"Medium"、"Bold"），用于字重菜单展示与搜索 */
  style?: string;
  /** 斜体。省略表示正体 */
  italic?: boolean;
  /**
   * 可变字体：粗细轴（wght）的范围。登记时按 100 一档展开成几个字重（用到哪档才加载哪档，都是这一个文件），
   * 排版时按要的字重设粗细轴。省略表示不知道（本机字体系统已经把命名的样子分开列了；加载后看文件里有没有粗细轴）
   */
  weightRange?: readonly [number, number];
  /**
   * 系统把可变字体的每个命名样子（"Bold"、"Condensed Light"）当一个字体列出来、给的是同一个文件：
   * 这个字体是哪个样子。加载后按它对上文件里的命名实例，用它的全部轴值画（宽窄轴这些也对）
   */
  instance?: { postscriptName?: string; style?: string };
  /** 这个文件覆盖的码点区间（闭区间）。省略表示不清楚覆盖范围，任何文字都会加载它 */
  ranges?: readonly (readonly [number, number])[];
  load(): Promise<ArrayBuffer>;
  /**
   * 同一个字体文件的另一种封装，用于嵌进导出的 PDF。字形编号必须和 load() 的完全一样。
   * 一般不用给：导出时 load() 拿到的 WOFF2 会先解开（见 text/embed.ts）
   */
  loadEmbeddable?(): Promise<ArrayBuffer>;
}

/** 一个已经加载的字体文件。导出 PDF 时用它找到排版实际用了哪个文件 */
export interface LoadedFace {
  /** 在所有字体文件里唯一，比如 "Inter#latin@400" 或 "Inter#latin@700i" */
  key: string;
  family: string;
  weight: number;
  italic: boolean;
  /** 加载时拿到的字节，交给排版引擎的就是它 */
  bytes: ArrayBuffer;
  /** 可以嵌进 PDF 的字节，见 FontFaceSource.loadEmbeddable */
  embeddable(): Promise<ArrayBuffer>;
  /**
   * 可变字体在排版时设的轴（{ wght: 650 }）：嵌进 PDF、SVG、转轮廓之前要按它实例化（io 的 instanceVariableFont）。
   * 普通字体没有
   */
  variation?: Readonly<Record<string, number>>;
}

/**
 * 字体从哪来：随应用带的、本机装的（系统的字体）、文档里带的（用户加进文档的字体文件）。
 * 字体菜单按它分组；按名字找字体时同名的先登记的优先（宿主先登记随应用带的）
 */
export type FontOrigin = 'bundled' | 'local' | 'document';

export interface FontFamilySource {
  /** 家族名，文本样式里引用的就是它 */
  name: string;
  faces: readonly FontFaceSource[];
  /** 省略是随应用带的 */
  origin?: FontOrigin;
  /** 家族名的别的写法（中文名"微软雅黑"这种），文档里写的是它们时也认这个家族 */
  aliases?: readonly string[];
}

/** 字体菜单里的一项 */
export interface FontFamilyInfo {
  name: string;
  origin: FontOrigin;
  /** 有哪些字重（正体、斜体合起来），从细到粗 */
  weights: number[];
  /** 每个字重对应的字体真实样式名（如 { 300: 'Light', 400: 'Regular', 700: 'Bold' }） */
  weightStyles?: Readonly<Record<number, string>>;
  italic: boolean;
  /** 字体文件自带或登记时的别名 */
  aliases?: readonly string[];
}

/**
 * 文档里写的字体这里没有时换成哪个来显示：slot 是它在文本样式里的位置（西文字体、中文字体），
 * 返回替代的家族名（必须是登记过的），null 表示不替代（这些字交给后面的字体和后备字体）
 */
export type FontSubstitute = (name: string, slot: 'latin' | 'cjk') => string | null;

interface Face {
  source: FontFaceSource;
  status: 'idle' | 'loading' | 'loaded' | 'failed';
  promise: Promise<void> | null;
  bytes: ArrayBuffer | null;
  /** 校准字重前的原始字节，供导出嵌入使用 */
  rawBytes: ArrayBuffer | null;
  embeddable: Promise<ArrayBuffer> | null;
  /** 加载后看到的变化（可变字体）；普通字体是 null，见 FaceVariation */
  variation: FaceVariation | null;
}

/**
 * 可变字体的一个字体怎么设轴：
 * - instance：系统列出的命名样子，用它的全部轴值（固定的）
 * - weight：标准刻度的粗细轴，按排版要的字重设（超出范围的取边上）
 */
type FaceVariation =
  | { kind: 'instance'; coordinates: Readonly<Record<string, number>> }
  | { kind: 'weight'; range: readonly [number, number] };

/** 按要的字重算出这个字体排版时设的轴；不是可变字体时 null */
function axesFor(variation: FaceVariation | null, weight: number): Record<string, number> | null {
  if (!variation) return null;
  if (variation.kind === 'instance') return { ...variation.coordinates };
  return { wght: Math.max(variation.range[0], Math.min(variation.range[1], weight)) };
}

interface Chunk {
  /** 注册到 Skia 时用的内部家族名：同一分片的不同字重、正斜体共用一个名字，Skia 按样式挑选 */
  skFamily: string;
  ranges: readonly (readonly [number, number])[] | null;
  /** 键见 faceKey */
  faces: Map<string, Face>;
  /**
   * 没声明区间的分片（本机字体、文档里带的字体）加载后从字符映射表读出的覆盖范围；还没加载、读不出时 null
   */
  covered: ReadonlySet<number> | null;
  /** 是否为给内置家族补充的额外字重分片（例如本机安装的 Noto Sans SC Medium） */
  supplement?: boolean;
}

function faceKey(weight: number, italic: boolean): string {
  return `${weight}${italic ? 'i' : ''}`;
}

interface Family {
  name: string;
  origin: FontOrigin;
  aliases: readonly string[];
  /** 交给排版引擎的内部家族名 → 分片 */
  bySkFamily: Map<string, Chunk>;
  chunks: Chunk[];
  /** 给已有家族（如内置思源黑体）补充的本机/文档额外字重分片 */
  supplemental: Chunk[];
  /** 补充字重换过几次，保证内部 skFamily 不和旧注册撞名 */
  supplementGen: number;
  /** 基础分片原本具备的样式键（如 "400"、"700"），用于判断是否需要补充及重新聚合元信息 */
  baseFaces: readonly FontFaceSource[];
  /** 按起点排序且互不重叠的区间表，用来二分查找某个码点在哪个分片 */
  starts: number[];
  ends: number[];
  owners: Chunk[];
  /** 没有声明区间的分片，任何文字都会用到 */
  catchAll: Chunk[];
  weights: number[];
  weightStyles: Record<number, string>;
  /** 可变字体的粗细轴范围（几个文件的合起来）；不是可变字体时 null */
  weightRange: readonly [number, number] | null;
  /** 有斜体文件 */
  italic: boolean;
}

export interface FontResolution {
  /** 交给排版引擎的家族名，按回退顺序排列 */
  names: string[];
  /** 还有需要的字体文件没加载完；加载完会触发 onChange */
  pending: boolean;
}

export class FontManager {
  readonly provider: TypefaceFontProvider;
  private families = new Map<string, Family>();
  /** 内部家族名 → 对外的家族名 */
  private chunkFamilies = new Map<string, string>();
  private listeners = new Set<() => void>();
  private notifyQueued = false;
  private _epoch = 0;

  private fallbacks: string[] = [];
  /** 最后兜底的家族（中文的替代字体），见 setLastResort */
  private lastResort: string[] = [];
  /** 同一个名字登记过几次：去掉再登记时交给排版引擎的内部名字要换一个，引擎里登记过的字体去不掉 */
  private generations = new Map<string, number>();
  /** 小写的家族名和别名 → 家族名；增删家族后重建 */
  private nameIndex: Map<string, string> | null = null;
  /** 宿主给的别名表（小写）：文档里写的名字 → 可能对应的家族名，见 setAliases */
  private aliasTable = new Map<string, readonly string[]>();
  private substitute: FontSubstitute | null = null;
  private _revision = 0;
  /** 排版用过的名字当时排成了哪个家族；refresh 时比一比，换了着落才通知重排 */
  private used = new Map<string, { slot: 'latin' | 'cjk'; actual: string | null }>();
  /** 文档里自带的字体：按名字现找（见 setResolver），找到过的和它显示的名字 */
  private resolver: ((name: string) => (FontFamilySource & { label?: string }) | null) | null = null;
  private readonly resolved = new Map<string, string | null>();
  private emojiSource: ColorEmojiSource | null = null;
  /** 问过的彩色表情（画不出的是 null） */
  private emojiPngs = new Map<string, Uint8Array | null>();

  constructor(private readonly ck: CanvasKit) {
    this.provider = ck.TypefaceFontProvider.Make();
  }

  /** 每加载完一个字体文件加一。排版结果的缓存用它判断是否过期 */
  get epoch(): number {
    return this._epoch;
  }

  /** 登记一个字体家族。同名的已经有了就替换掉（本机字体重新读了、文档换了字体文件） */
  addFamily(source: FontFamilySource): void {
    this.register(source);
    this._revision += 1;
  }

  private register(source: FontFamilySource): void {
    if (this.families.has(source.name)) this.removeFamily(source.name);
    const generation = this.generations.get(source.name) ?? 0;
    this.generations.set(source.name, generation + 1);
    // 第一次登记的内部名字是 "Inter#latin"；再登记的加上次数，免得和引擎里登记过的旧文件混在一起
    const prefix = generation === 0 ? source.name : `${source.name}~${generation}`;
    const chunks = new Map<string, Chunk>();
    const faces = expandVariable(source.faces);
    for (const face of faces) {
      let chunk = chunks.get(face.chunk);
      if (!chunk) {
        chunk = { skFamily: `${prefix}#${face.chunk}`, ranges: face.ranges ?? null, faces: new Map(), covered: null };
        chunks.set(face.chunk, chunk);
      }
      chunk.faces.set(faceKey(face.weight, !!face.italic), {
        source: face,
        status: 'idle',
        promise: null,
        bytes: null,
        rawBytes: null,
        embeddable: null,
        variation: null,
      });
    }

    const spans: { start: number; end: number; owner: Chunk }[] = [];
    const catchAll: Chunk[] = [];
    for (const chunk of chunks.values()) {
      if (!chunk.ranges) catchAll.push(chunk);
      else for (const [start, end] of chunk.ranges) spans.push({ start, end, owner: chunk });
    }
    // 区间可能重叠（如 @fontsource 的 latin 0x00-0xFF 与单字符分片 0x0D 重叠），
    // 按起点升序、终点降序后裁成互不重叠的区间，防止二分查找漏查被大区间覆盖的码点
    spans.sort((a, b) => a.start - b.start || b.end - a.end);
    const flat: { start: number; end: number; owner: Chunk }[] = [];
    let coveredEnd = -1;
    for (const span of spans) {
      if (span.end <= coveredEnd) continue;
      const start = Math.max(span.start, coveredEnd + 1);
      flat.push({ start, end: span.end, owner: span.owner });
      coveredEnd = span.end;
    }

    const bySkFamily = new Map([...chunks.values()].map((chunk) => [chunk.skFamily, chunk]));
    for (const skFamily of bySkFamily.keys()) this.chunkFamilies.set(skFamily, source.name);
    this.families.set(source.name, {
      name: source.name,
      origin: source.origin ?? 'bundled',
      aliases: source.aliases ?? [],
      bySkFamily,
      chunks: [...chunks.values()],
      supplemental: [],
      supplementGen: 0,
      baseFaces: faces,
      starts: flat.map((s) => s.start),
      ends: flat.map((s) => s.end),
      owners: flat.map((s) => s.owner),
      catchAll,
      weights: [...new Set(faces.map((f) => f.weight))].sort((a, b) => a - b),
      weightStyles: collectWeightStyles(faces),
      weightRange: unionRange(faces),
      italic: faces.some((f) => f.italic),
    });
    this.nameIndex = null;
  }

  /**
   * 给已有家族（主要是随应用带的内置字体，如 Noto Sans SC 仅带 400/700）补充它缺少的额外字重
   * （来自本机安装、文档内嵌或外部字体管理器），不替换原有内置字重，也不改变家族来源。
   */
  setSupplementalFaces(name: string, extraFaces: readonly FontFaceSource[]): boolean {
    const family = this.families.get(name);
    if (!family) return false;
    const baseKeys = new Set(family.baseFaces.map((f) => faceKey(f.weight, !!f.italic)));
    const expanded = expandVariable(extraFaces).filter((f) => !baseKeys.has(faceKey(f.weight, !!f.italic)));
    // 去重：同一字重+正斜体保留最后传入的（外部/文档优先于本机）
    const dedup = new Map<string, FontFaceSource>();
    for (const face of expanded) dedup.set(faceKey(face.weight, !!face.italic), face);
    const nextFaces = [...dedup.values()];

    // 清理旧的补充分片
    for (const old of family.supplemental) {
      family.bySkFamily.delete(old.skFamily);
      this.chunkFamilies.delete(old.skFamily);
    }
    family.supplemental = [];

    if (nextFaces.length > 0) {
      family.supplementGen += 1;
      const gen = this.generations.get(name) ?? 1;
      const prefix = gen === 1 ? name : `${name}~${gen - 1}`;
      for (const face of nextFaces) {
        const key = faceKey(face.weight, !!face.italic);
        const skFamily = `${prefix}~sup${family.supplementGen}#${key}`;
        const chunk: Chunk = {
          skFamily,
          ranges: face.ranges ?? null,
          faces: new Map([
            [
              key,
              {
                source: face,
                status: 'idle',
                promise: null,
                bytes: null,
                rawBytes: null,
                embeddable: null,
                variation: null,
              },
            ],
          ]),
          covered: null,
          supplement: true,
        };
        family.supplemental.push(chunk);
        family.bySkFamily.set(skFamily, chunk);
        this.chunkFamilies.set(skFamily, name);
      }
    }

    const allFaces = [...family.baseFaces, ...nextFaces];
    family.weights = [...new Set(allFaces.map((f) => f.weight))].sort((a, b) => a - b);
    family.weightStyles = collectWeightStyles(allFaces);
    family.weightRange = unionRange(allFaces);
    family.italic = allFaces.some((f) => f.italic);
    this._revision += 1;
    this._epoch += 1;
    this.notify();
    return true;
  }

  /**
   * 去掉一个家族（本机字体重新读、文档里带的字体换了）。已经交给排版引擎的字体文件去不掉，
   * 只是以后不再用；再登记同名的家族时换一个内部名字
   */
  removeFamily(name: string): void {
    const family = this.families.get(name);
    if (!family) return;
    this.families.delete(name);
    for (const skFamily of family.bySkFamily.keys()) this.chunkFamilies.delete(skFamily);
    this.nameIndex = null;
    this._revision += 1;
  }

  /**
   * 换一个家族的别名（本机字体读到了中文名）：不重新登记，已经加载的字体文件照用。
   * 别名一样时什么都不做，返回 false；换了返回 true，之后要 refresh() 让按别名写的字体名重新找
   */
  setFamilyAliases(name: string, aliases: readonly string[]): boolean {
    const family = this.families.get(name);
    if (!family) return false;
    if (family.aliases.length === aliases.length && family.aliases.every((a, i) => a === aliases[i])) return false;
    family.aliases = [...aliases];
    this.nameIndex = null;
    this._revision += 1;
    return true;
  }

  /** 登记过这个家族（不算别名、不问 resolver） */
  has(name: string): boolean {
    return this.families.has(name);
  }

  /** 字体菜单里列的家族名（不含后备字体和文档里按名字现找的字体），按登记的先后 */
  familyNames(): string[] {
    return this.families_().map((f) => f.name);
  }

  /** 字体菜单里列的家族，按登记的先后 */
  familyInfos(): FontFamilyInfo[] {
    return this.families_().map((f) => ({
      name: f.name,
      origin: f.origin,
      weights: f.weights,
      weightStyles: f.weightStyles,
      italic: f.italic,
      aliases: f.aliases,
    }));
  }

  private families_(): Family[] {
    return [...this.families.values()].filter((f) => !this.fallbacks.includes(f.name) && !this.resolved.has(f.name));
  }

  /**
   * 别名表：文档里常写的另一种名字 → 它可能是哪个家族（按先后试），比如 "微软雅黑" → ["Microsoft YaHei"]。
   * 系统给的本机字体只有一种名字，中文的写法要靠这张表认。大小写不论
   */
  setAliases(table: Readonly<Record<string, readonly string[]>>): void {
    this.aliasTable = new Map(Object.entries(table).map(([key, names]) => [key.toLowerCase(), names]));
    this.nameIndex = null;
  }

  /**
   * 文档里写的这个字体名对应我们这里的哪个家族：名字一样的、大小写不同的、别名（字体文件里的其他写法、别名表）。
   * 没有时 null（文档里自带的字体按名字现找，见 setResolver）
   */
  canonical(name: string): string | null {
    return this.family(name)?.name ?? null;
  }

  /**
   * 文档里写的字体我们没有时换成哪个显示（见 FontSubstitute）。换了的文字照样能改、能导出（导出的是替代的字体），
   * 字体名不变：以后装上了这个字体（或者加进文档），自动换回来
   */
  setSubstitute(substitute: FontSubstitute | null): void {
    this.substitute = substitute;
  }

  /** 这个字体我们没有（会换成替代的字体显示） */
  isMissing(name: string): boolean {
    return !this.family(name);
  }

  /** 缺的字体在这个位置换成了哪个；不缺时 null */
  substituteOf(name: string, slot: 'latin' | 'cjk'): string | null {
    return this.family(name) ? null : (this.substitute?.(name, slot) ?? null);
  }

  /**
   * 增删了家族（本机字体读到了、用户加了字体文件）以后调用：以前没找到的名字重新找；排版用过的名字换了着落的
   * （缺的找到了、用的被去掉了），排版结果的缓存作废、通知重画。没有换着落的不通知：字体还没加载完时重排，
   * 自动布局、版式的排法会按没排好的文字把东西推开。
   * 文档里自带的字体找到过的不用重找：名字里的资源 id 是内容的指纹，同一个名字总是同一个文件
   */
  refresh(): void {
    for (const [name, label] of [...this.resolved]) if (label === null) this.resolved.delete(name);
    this.nameIndex = null;
    this._revision += 1;
    const changed = [...this.used].some(([name, was]) => this.actualName(name, was.slot) !== was.actual);
    // 没换着落的不通知：通知会让编辑器重排所有文字（见上面）。字体菜单另外听字体来源的变化
    if (!changed) return;
    this.used.clear();
    this._epoch += 1;
    this.notify();
  }

  /** 登记的家族增删过几次。字体菜单按它判断要不要重新列（排版结果的缓存看 epoch） */
  get revision(): number {
    return this._revision;
  }

  /** 文档里写的名字实际用哪个家族排：有的用它，缺的用替代的 */
  private actualName(name: string, slot: 'latin' | 'cjk'): string | null {
    return this.family(name)?.name ?? this.substitute?.(name, slot) ?? null;
  }

  /** 小写的名字 → 家族名：家族名自己、登记时带的别名 */
  private index(): Map<string, string> {
    if (this.nameIndex) return this.nameIndex;
    const index = new Map<string, string>();
    // 先放家族名，再放别名：别的家族的别名正好和某个家族名一样时，家族名优先；同名的先登记的优先
    for (const family of this.families.values()) {
      const key = family.name.toLowerCase();
      if (!index.has(key)) index.set(key, family.name);
    }
    for (const family of this.families.values()) {
      for (const alias of family.aliases)
        if (!index.has(alias.toLowerCase())) index.set(alias.toLowerCase(), family.name);
    }
    return (this.nameIndex = index);
  }

  /**
   * 文档里自带的字体（比如打开 PDF 时带来的内嵌字体，家族名是 "asset:资源 id"）：排版用到一个没登记过的家族时问 resolver，
   * 它给出字体文件就登记上。宿主（网页）从资源库里取文件。这些家族不出现在字体菜单的列表里，显示的名字见 label
   */
  setResolver(resolver: ((name: string) => (FontFamilySource & { label?: string }) | null) | null): void {
    this.resolver = resolver;
    this.resolved.clear();
  }

  /** 字体家族显示的名字：文档里自带的字体用它自己的名字，别的就是家族名 */
  label(name: string): string {
    this.family(name);
    return this.resolved.get(name) ?? name;
  }

  /** 按名字找家族：登记过的（含大小写不同、别名），没有的问 resolver（每个名字只问一次） */
  private family(name: string): Family | undefined {
    const known = this.families.get(name) ?? this.byAlias(name);
    if (known || !this.resolver || this.resolved.has(name)) return known;
    const source = this.resolver(name);
    this.resolved.set(name, source ? (source.label ?? name) : null);
    if (!source) return undefined;
    // 排版中途现找到的：不算字体变了（不作废缓存），用到的字体文件加载完时自然会通知
    this.register({ name, faces: source.faces, origin: 'document' });
    return this.families.get(name);
  }

  private byAlias(name: string): Family | undefined {
    const key = name.trim().toLowerCase();
    if (!key) return undefined;
    const lookupKey = (k: string): Family | undefined => {
      const index = this.index();
      const direct = index.get(k);
      if (direct) return this.families.get(direct);
      for (const candidate of this.aliasTable.get(k) ?? []) {
        const found = index.get(candidate.toLowerCase());
        if (found) return this.families.get(found);
      }
      return undefined;
    };
    const exact = lookupKey(key);
    if (exact) return exact;
    // 文档里常把字重拼进家族名（如 "微软雅黑 Light"、"Microsoft YaHei Light"、"PingFang SC Medium"），
    // 找不到独立家族时去掉尾部字重词再认家族
    const stripped = key
      .replace(
        /[\s_-]+(?:hairline|thin|extralight|ultralight|extra\s+light|ultra\s+light|semilight|demilight|light|book|regular|normal|medium|semibold|demibold|semi\s+bold|demi\s+bold|bold|extrabold|ultrabold|extra\s+bold|ultra\s+bold|heavy|black|italic|oblique|细体?|常规|中等|粗体?|特粗|极细)$/i,
        '',
      )
      .trim();
    return stripped && stripped !== key ? lookupKey(stripped) : undefined;
  }

  /**
   * 后备字体：每段文字都在自己的西文、中文字体后面接上这几个家族，那两个里没有的字（符号、表情）由它们来画，
   * 不至于画成方框。按顺序优先。它们不出现在字体菜单里
   */
  setFallbacks(names: readonly string[]): void {
    this.fallbacks = [...names];
  }

  /**
   * 彩色表情的位图从哪来（见 emoji.ts）。设了以后表情画成彩色的位图（排版不变，还按单色的 Noto Emoji 排），
   * null 表示照旧画单色的字形。换了以后排版结果的缓存作废，重画一遍
   */
  setColorEmoji(source: ColorEmojiSource | null): void {
    this.emojiSource = source;
    this.emojiPngs.clear();
    this._epoch += 1;
    this.notify();
  }

  /** 有没有彩色表情 */
  get colorEmoji(): boolean {
    return this.emojiSource !== null;
  }

  /** 一个表情的彩色位图（PNG），画不出来或者没设彩色表情时 null */
  emojiPng(cluster: string): Uint8Array | null {
    if (!this.emojiSource) return null;
    let png = this.emojiPngs.get(cluster);
    if (png === undefined) {
      try {
        png = this.emojiSource.png(cluster);
      } catch {
        png = null;
      }
      this.emojiPngs.set(cluster, png);
    }
    return png;
  }

  /**
   * 文本样式里的 [西文字体, 中文字体] → 实际排版用的家族：名字换成我们登记的家族名（大小写、别名），
   * 没有的换成替代的字体，最后接上后备字体（已经在里面的不重复）
   */
  private expand(families: readonly string[]): string[] {
    const out: string[] = [];
    families.forEach((name, i) => {
      const slot = i === 0 ? 'latin' : 'cjk';
      const actual = this.actualName(name, slot);
      if (!this.used.has(name)) this.used.set(name, { slot, actual });
      if (actual && !out.includes(actual)) out.push(actual);
    });
    for (const name of [...this.lastResort, ...this.fallbacks]) if (!out.includes(name)) out.push(name);
    return out;
  }

  /**
   * 最后兜底的家族：接在文本自己的两个字体后面、符号和表情的后备字体前面。中文那一格选了没有中文字的字体
   * （本机的西文字体）时中文字由它来画，不画成方框。和后备字体不同，它照常出现在字体菜单里
   */
  setLastResort(names: readonly string[]): void {
    this.lastResort = [...names];
  }

  /** 某个家族有哪些字重可选（正体、斜体合起来） */
  weightsOf(family: string): number[] {
    return this.family(family)?.weights ?? [];
  }

  /** 某个家族各字重对应的真实样式名（如 { 300: 'Light', 400: 'Regular', 700: 'Bold' }） */
  weightStylesOf(family: string): Readonly<Record<number, string>> {
    return this.family(family)?.weightStyles ?? {};
  }

  /**
   * 可变字体的粗细轴范围：这个范围里的任何字重都排得出来（不只是 weightsOf 列的 100 一档）。不是可变字体时 null
   */
  weightRangeOf(family: string): readonly [number, number] | null {
    return this.family(family)?.weightRange ?? null;
  }

  /** 某个家族有没有斜体。没有时设成斜体也按正体显示（中文字体通常都没有斜体） */
  hasItalic(family: string): boolean {
    return this.family(family)?.italic ?? false;
  }

  /**
   * 算出排版一段文字需要哪些字体文件，并开始加载还没加载的。
   * families 是文本样式里的 [西文字体, 中文字体]（没有的字体换成替代的，见 setSubstitute）。
   * 每个字符由第一个包含它的家族负责，所以排在前面的家族优先。
   */
  resolve(families: readonly string[], text: string, weight: number, italic = false): FontResolution {
    const { chunks } = this.plan(families, text, weight, italic);
    let pending = false;
    for (const chunk of chunks) {
      const face = pickFace(chunk, weight, italic);
      if (!face) continue;
      if (face.status === 'idle') this.load(chunk, face);
      if (face.status === 'loading') pending = true;
    }
    return { names: chunks.map((c) => c.skFamily), pending };
  }

  /** 等一段文字需要的字体全部加载完。导出和测试用 */
  async ensure(families: readonly string[], text: string, weight: number, italic = false): Promise<void> {
    // 本机、文档里带的字体加载完才知道覆盖哪些字，这之后可能还要给它没有的字加载后面的字体：再算一遍
    for (let round = 0; round < 4; round++) {
      const { chunks } = this.plan(families, text, weight, italic);
      const waits: Promise<void>[] = [];
      let fresh = false;
      for (const chunk of chunks) {
        const face = pickFace(chunk, weight, italic);
        if (!face) continue;
        if (face.status === 'idle') this.load(chunk, face);
        if (face.status === 'loading') fresh = true;
        if (face.promise) waits.push(face.promise);
      }
      await Promise.all(waits);
      if (!fresh) return;
    }
  }

  /**
   * 排版时某个内部家族名（resolve 返回的 names 之一）在这个字重下实际用的是哪个文件。
   * 排版引擎在同一个家族的几个字重里挑最接近的，这里用同样的规则。还没加载时返回 null。
   */
  loadedFace(skFamily: string, weight: number, italic = false): LoadedFace | null {
    const familyName = this.chunkFamilies.get(skFamily);
    const chunk = familyName ? this.families.get(familyName)?.bySkFamily.get(skFamily) : undefined;
    if (!chunk || !familyName) return null;
    const loaded = new Map([...chunk.faces].filter(([, face]) => face.status === 'loaded'));
    const face = pickFace({ ...chunk, faces: loaded }, weight, italic);
    if (!face?.bytes) return null;
    const bytes = face.bytes;
    // 可变字体：排版时设的轴（命名样子的轴值，或者按字重设粗细轴），导出时按它实例化
    const axes = axesFor(face.variation, weight);
    const suffix = axes
      ? `v${Object.entries(axes)
          .map(([tag, value]) => `${tag}=${Math.round(value * 100) / 100}`)
          .join(',')}`
      : '';
    return {
      key: `${skFamily}@${faceKey(face.source.weight, !!face.source.italic)}${suffix}`,
      family: familyName,
      weight: face.variation?.kind === 'weight' ? axes!.wght! : face.source.weight,
      italic: !!face.source.italic,
      bytes,
      ...(axes ? { variation: axes } : {}),
      embeddable: () => {
        face.embeddable ??= face.source.loadEmbeddable?.() ?? Promise.resolve(face.rawBytes ?? bytes);
        // 失败了下次重试，不要把失败缓存起来
        face.embeddable.catch(() => (face.embeddable = null));
        return face.embeddable;
      },
    };
  }

  /**
   * 几个家族里所有已经加载的字体文件（每个分片按字重挑一个），按家族的顺序排列。
   * 导出时认字体文件用：有的字不在分片声明的区间里，排版引擎却从别的分片里找到了它
   */
  loadedFaces(families: readonly string[], weight: number, italic = false): LoadedFace[] {
    const out: LoadedFace[] = [];
    for (const name of this.expand(families)) {
      const family = this.family(name);
      if (!family) continue;
      const sup = pickSupplementalChunk(family, weight, italic);
      if (sup) {
        const face = this.loadedFace(sup.skFamily, weight, italic);
        if (face) out.push(face);
      }
      for (const chunk of family.chunks) {
        const face = this.loadedFace(chunk.skFamily, weight, italic);
        if (face) out.push(face);
      }
    }
    return out;
  }

  /**
   * 排版一段字时要设的轴（CanvasKit 的 fontVariations）：这几个内部家族名（resolve 返回的 names）里第一个
   * 已经加载的可变字体，按要的字重挑出的那个字体的轴值。没有可变字体时 null（普通字体不受轴影响，但不设可以
   * 省得引擎每段字都复制一份字体）。一段字只能设一组轴，两格都是可变字体时以前面的为准
   */
  variationsFor(
    skFamilies: readonly string[],
    weight: number,
    italic = false,
  ): { axis: string; value: number }[] | null {
    for (const skFamily of skFamilies) {
      const familyName = this.chunkFamilies.get(skFamily);
      const chunk = familyName ? this.families.get(familyName)?.bySkFamily.get(skFamily) : undefined;
      if (!chunk) continue;
      const loaded = new Map([...chunk.faces].filter(([, face]) => face.status === 'loaded'));
      const axes = axesFor(pickFace({ ...chunk, faces: loaded }, weight, italic)?.variation ?? null, weight);
      if (axes) return Object.entries(axes).map(([axis, value]) => ({ axis, value }));
    }
    return null;
  }

  /** 字体文件加载完成时通知。同一时刻完成的多个文件只通知一次 */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private plan(families: readonly string[], text: string, weight: number, italic: boolean): { chunks: Chunk[] } {
    const remaining = new Set<number>();
    for (const char of text) {
      const cp = char.codePointAt(0)!;
      if (cp > 0x20) remaining.add(cp);
    }
    // 空格总是需要：即使文字为空，也要靠第一个家族确定行高
    remaining.add(0x20);

    const chunks: Chunk[] = [];
    const seen = new Set<Chunk>();
    const add = (chunk: Chunk): void => {
      if (seen.has(chunk)) return;
      seen.add(chunk);
      chunks.push(chunk);
    };

    for (const name of this.expand(families)) {
      const family = this.family(name);
      if (!family) continue;
      // 若请求的字重命中该家族的补充字重分片（如本机装的 Noto Sans SC Medium 500），优先走它，
      // 缺字再回退到该家族的基础分片和后续家族
      const sup = pickSupplementalChunk(family, weight, italic);
      if (sup) {
        add(sup);
        if (sup.covered) {
          for (const cp of [...remaining]) if (sup.covered.has(cp)) remaining.delete(cp);
        } else if ([...sup.faces.values()].some((f) => f.status !== 'failed')) {
          remaining.clear();
        }
      }
      for (const chunk of family.catchAll) {
        add(chunk);
        if (chunk.covered) {
          // 加载后知道了覆盖哪些字：只认这些，别的交给后面的家族
          for (const cp of [...remaining]) if (chunk.covered.has(cp)) remaining.delete(cp);
        } else if (this.coverable(family) && [...chunk.faces.values()].some((f) => f.status !== 'failed')) {
          // 本机、文档里带的字体还没加载：先当它全包了，等加载完知道了覆盖范围再给它没有的字找后面的家族，
          // 免得每次都把后面字体的分片（中文字体几十个）也下载一遍
          remaining.clear();
        }
        // 别的没声明区间的（PDF 里内嵌的字体）：不知道到底覆盖哪些字，总是带上它，但不把任何字算作"已解决"，
        // 这样后面的家族仍会为这些字准备回退
      }
      for (const cp of [...remaining]) {
        const owner = lookup(family, cp);
        if (!owner) continue;
        add(owner);
        remaining.delete(cp);
      }
    }
    return { chunks };
  }

  /** 加载后能读覆盖范围的家族：本机的、文档里带的（PDF 内嵌的字体按名字现找，字符映射表常常不全，不读） */
  private coverable(family: Family): boolean {
    return family.origin !== 'bundled' && !this.resolved.has(family.name);
  }

  private load(chunk: Chunk, face: Face): void {
    face.status = 'loading';
    face.promise = face.source
      .load()
      .then((loaded) => {
        let bytes = loaded;
        // 可变字体：文件里写的字重改成这一档的字重。排版引擎按它认样子，不改的话拿默认是常规的文件排粗体，
        // 会在粗细轴变粗之上再模拟加粗一次
        const variation = faceVariation(bytes, face.source);
        if (variation) {
          const patched = withWeightClass(new Uint8Array(bytes), face.source.weight);
          bytes = patched.slice().buffer as ArrayBuffer;
          face.variation = variation;
        } else {
          // 静态字体：部分本机/中文字体文件（如 msyhl.ttc 写 290，或独立 Light/Medium/Heavy 文件内部写 400）
          // 的 OS/2 字重和登记字重不一致，校准给排版引擎的副本，让 Skia 按所选字重精确挑出对应字形
          bytes = patchStaticWeight(bytes, face.source.weight);
        }
        this.provider.registerFont(bytes, chunk.skFamily);
        face.bytes = bytes;
        face.rawBytes = loaded;
        const familyName = this.chunkFamilies.get(chunk.skFamily);
        const family = familyName ? this.families.get(familyName) : undefined;
        if (!chunk.ranges && !chunk.covered && family && (chunk.supplement || this.coverable(family))) {
          try {
            chunk.covered = new Set(readCmap(new Uint8Array(bytes)).keys());
          } catch {
            // 读不出：照旧不知道覆盖范围
          }
        }
        face.status = 'loaded';
        this._epoch += 1;
        this.notify();
      })
      .catch((error: unknown) => {
        face.status = 'failed';
        // 失败也要通知重排：加载中暂时沿用了旧排版，或者需要退回后面的兜底字体
        this._epoch += 1;
        this.notify();
        console.warn(
          `[shiba] 字体加载失败：${chunk.skFamily} ${faceKey(face.source.weight, !!face.source.italic)}`,
          error,
        );
      });
  }

  private notify(): void {
    if (this.notifyQueued) return;
    this.notifyQueued = true;
    queueMicrotask(() => {
      this.notifyQueued = false;
      for (const listener of [...this.listeners]) listener();
    });
  }
}

/** 汇总每个字重的样式名（同一字重优先留正体的、非空样式名） */
function collectWeightStyles(faces: readonly FontFaceSource[]): Record<number, string> {
  const out: Record<number, string> = {};
  const fromItalic = new Set<number>();
  for (const face of faces) {
    const raw = face.style?.trim();
    if (!raw) continue;
    // 去掉后缀的 Italic/Oblique，得到纯粗细名（如 "Bold Italic" -> "Bold"）
    const clean = raw.replace(/\s*(italic|oblique)$/i, '').trim() || raw;
    if (!out[face.weight] || (fromItalic.has(face.weight) && !face.italic)) {
      out[face.weight] = clean;
      if (face.italic) fromItalic.add(face.weight);
      else fromItalic.delete(face.weight);
    }
  }
  return out;
}

/** 静态字体如果 OS/2 usWeightClass 与登记字重不一致，校准给 Skia 的副本；WOFF2 或解析失败时原样返回 */
function patchStaticWeight(bytes: ArrayBuffer, weight: number): ArrayBuffer {
  try {
    const data = new Uint8Array(bytes);
    if (isWoff2(data)) return bytes;
    const font = parseSfnt(data);
    if (font.weight === weight) return bytes;
    return withWeightClass(font.bytes, weight).slice().buffer as ArrayBuffer;
  } catch {
    return bytes;
  }
}

/** 请求的 (weight, italic) 是否比该家族基础分片更贴近某个补充字重分片；若是则返回那个补充分片 */
function pickSupplementalChunk(family: Family, weight: number, italic: boolean): Chunk | null {
  if (family.supplemental.length === 0) return null;
  let baseDistance = Infinity;
  for (const face of family.baseFaces) {
    const dist = Math.abs(face.weight - weight) + (!!face.italic === italic ? 0 : 10_000);
    if (dist < baseDistance) baseDistance = dist;
  }
  let best: Chunk | null = null;
  let bestDistance = baseDistance;
  for (const chunk of family.supplemental) {
    const face = pickFace(chunk, weight, italic);
    if (!face || face.status === 'failed') continue;
    const dist = Math.abs(face.source.weight - weight) + (!!face.source.italic === italic ? 0 : 10_000);
    if (dist < bestDistance) {
      bestDistance = dist;
      best = chunk;
    }
  }
  return best;
}

/** 几个字体文件的粗细轴范围合起来；都不是可变字体时 null */
function unionRange(faces: readonly FontFaceSource[]): readonly [number, number] | null {
  let range: [number, number] | null = null;
  for (const face of faces) {
    if (!face.weightRange) continue;
    const [min, max] = face.weightRange;
    range = range ? [Math.min(range[0], min), Math.max(range[1], max)] : [min, max];
  }
  return range && range[1] > range[0] ? range : null;
}

/** 可变字体按粗细轴的范围展开成 100 一档的几个字重（加上范围的两头），都读同一个文件 */
function expandVariable(faces: readonly FontFaceSource[]): FontFaceSource[] {
  const out: FontFaceSource[] = [];
  for (const face of faces) {
    if (!face.weightRange) {
      out.push(face);
      continue;
    }
    const [min, max] = face.weightRange;
    const steps = new Set<number>([Math.round(min), Math.round(max)]);
    for (let w = Math.ceil(min / 100) * 100; w <= max; w += 100) steps.add(w);
    for (const weight of [...steps].sort((a, b) => a - b)) out.push({ ...face, weight });
  }
  return out;
}

/**
 * 加载的字体文件是可变字体时怎么设轴：对得上命名样子的用它的轴值；标准刻度的粗细轴按字重设；
 * 都不是（刻度不标准、又不知道是哪个样子）时 null，用默认的样子。读不了（WOFF2 这些）时也是 null
 */
function faceVariation(bytes: ArrayBuffer, source: FontFaceSource): FaceVariation | null {
  try {
    const data = new Uint8Array(bytes);
    if (!variationInfo(data)) return null;
    if (source.instance) {
      const coordinates = instanceCoordinates(data, source.instance);
      if (coordinates) return { kind: 'instance', coordinates };
    }
    const range = weightRange(data);
    return range ? { kind: 'weight', range } : null;
  } catch {
    return null;
  }
}

/**
 * 取请求的字重和正斜体；没有就取最接近的：先保证正斜体一致（没有斜体文件时只好用正体），再挑字重最近的。
 * 排版引擎在同一个家族的几个文件里也是这样挑的。
 */
function pickFace(chunk: Chunk, weight: number, italic: boolean): Face | undefined {
  const exact = chunk.faces.get(faceKey(weight, italic));
  if (exact) return exact;
  let best: Face | undefined;
  let bestDistance = Infinity;
  for (const face of chunk.faces.values()) {
    const distance = Math.abs(face.source.weight - weight) + (!!face.source.italic === italic ? 0 : 10_000);
    if (distance < bestDistance) {
      best = face;
      bestDistance = distance;
    }
  }
  return best;
}

function lookup(family: Family, cp: number): Chunk | null {
  let lo = 0;
  let hi = family.starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < family.starts[mid]!) hi = mid - 1;
    else if (cp > family.ends[mid]!) lo = mid + 1;
    else return family.owners[mid]!;
  }
  return null;
}

/** 解析 CSS unicode-range 的写法，例如 "U+0000-00FF,U+0131" */
export function parseUnicodeRange(value: string): [number, number][] {
  const out: [number, number][] = [];
  for (const part of value.split(',')) {
    const [from, to] = part.trim().replace(/^U\+/i, '').split('-');
    const start = parseInt(from ?? '', 16);
    const end = parseInt(to ?? from ?? '', 16);
    if (Number.isFinite(start) && Number.isFinite(end)) out.push([start, end]);
  }
  return out;
}
