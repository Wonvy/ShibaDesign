import {
  fontsInUse,
  MAX_DOCUMENT_FONTS,
  MAX_FONT_ALIASES,
  MAX_FONT_BYTES,
  MAX_FONT_NAME,
  type DocumentFont,
  type FontUsage,
  type PageNode,
} from '@shiba/core';
import type { Editor } from '@shiba/editor';
import {
  FontFormatError,
  extractFace,
  isWoff2,
  outlineFormat,
  parseSfnt,
  readFontDetails,
  readFontFaces,
  type FontDetails,
  type FontLookup,
} from '@shiba/io';
import type { FontFaceSource, FontFamilySource } from '@shiba/renderer';
import { fontLookup } from './font-names';
import { FALLBACK_FONTS, substituteFont } from './fonts';
import { i18n } from './i18n';
import { openOverlay } from './menus/overlays';
import { toast } from './ui/toast';
import { LocalFonts, UnsupportedFontError, type LocalFamily } from './local-fonts';
import { LocalFontNames, representativeFace } from './local-font-names';

/** 本机字体的中文名：几个标签页（几个编辑器）共用一份，只在后台读一遍 */
let sharedLocalNames: LocalFontNames | null = null;
function localFontNames(): LocalFontNames {
  return (sharedLocalNames ??= new LocalFontNames());
}

/**
 * 字体的三个来源合到一起登记进 FontManager：随应用带的（registerFonts 先登记好）、本机装的（local-fonts.ts）、
 * 文档里带的（PageNode.fonts，用户加进文档的字体文件）。
 *
 * 同名的按这个先后：随应用带的 > 文档里带的 > 本机的。文档里带的比本机的优先：那是用户特意放进去的，
 * 换一台电脑打开也是这个文件，在自己电脑上看到的就该是它。本机字体读到了、文档换了、文档里的字体增删了，
 * 都重新算一遍，只增删变了的家族。
 */
export class FontSources {
  readonly local = new LocalFonts();
  /** 登记进 FontManager 的本机、文档里带的家族：家族名 → 指纹（来源和文件），没变的不重新登记 */
  private registered = new Map<string, string>();
  /** 给随应用带的内置家族补充的额外字重指纹（本机/文档/外部同名家族的非 400/700 字重） */
  private supplementRegistered = new Map<string, string>();
  /** 随应用带的家族名（含后备字体），这些名字不让别的来源占 */
  private readonly bundled: Set<string>;
  /** 本机字体的 PostScript 名 → 家族名 */
  private postscript = new Map<string, string>();
  private listeners = new Set<() => void>();
  private readonly offs: (() => void)[] = [];
  private reportVersion = 0;
  /** 排版引擎画不了的本机字体（家族名和它的字体，见 unusableKey） */
  private readonly unusable = loadUnusable();
  /** 打开别的文件时按字体名找字体，见 font-names.ts */
  readonly lookup: FontLookup;
  /** 本机字体的中文名（后台读名字表，见 local-font-names.ts） */
  private readonly localNames = localFontNames();
  /** 悬停字体时显示的详细信息，按家族名和它的指纹记着 */
  private readonly detailCache = new Map<string, Promise<FontDetails | null>>();
  /** 外部字体管理器（如 ShibaFont）临时注入的字体：当前会话有效，不写进文档也不占撤销历史 */
  private readonly external = new Map<
    string,
    { aliases: Set<string>; faces: Map<string, { signature: string; face: FontFaceSource }> }
  >();
  private externalSeq = 0;
  private scanTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly editor: Editor) {
    this.bundled = new Set([...editor.fonts.familyNames(), ...FALLBACK_FONTS]);
    this.lookup = fontLookup(editor.fonts, (name) => this.postscript.get(name) ?? null);
  }

  /** 开始：登记文档里带的字体，去读本机字体（允许过的话）；启动时恢复的草稿、以后每次打开文件都查一下缺不缺字体 */
  start(): void {
    this.sync();
    this.offs.push(
      this.local.subscribe(() => {
        this.sync();
        this.scanNames();
      }),
    );
    this.offs.push(this.localNames.subscribe(() => this.sync()));
    const { store } = this.editor;
    this.offs.push(
      store.subscribe((change) => {
        // 换了文档，或者根节点（字体清单在它身上）变了
        if (change.source === 'load' || change.patches.some((p) => p.id === store.root.id)) this.sync();
        if (change.source === 'load') void this.reportMissing();
      }),
    );
    void this.local.init();
    void this.reportMissing();
  }

  /**
   * 读一个本机字体的文件。轮廓画不了的（苹方）：记下这个家族用不了（存在浏览器里，下次不再列、不再读那几十兆），
   * 从字体菜单里去掉，用到它的文字换成替代字体，提示一句
   */
  private async loadLocal(family: LocalFamily, postscriptName: string): Promise<ArrayBuffer> {
    try {
      return await this.local.loadFace(postscriptName);
    } catch (error) {
      if (error instanceof UnsupportedFontError && !this.unusable.has(unusableKey(family))) {
        this.unusable.add(unusableKey(family));
        saveUnusable(this.unusable);
        queueMicrotask(() => this.sync());
        toast(
          i18n.t('fonts.unsupportedLocal', { name: family.name, substitute: substituteFont(family.name, 'latin') }),
          'warning',
        );
      }
      throw error;
    }
  }

  /** 文档里用到、我们这里没有的字体（换成替代字体显示的），按第一次出现的先后 */
  missing(): FontUsage[] {
    return fontsInUse(this.editor.store).filter((usage) => this.editor.fonts.isMissing(usage.family));
  }

  /**
   * 缺字体时提示一句，带一个"查看"打开"文档里的字体"。要等本机字体读好再查，
   * 否则刚打开时本机有的字体也算缺；等的时候又换了文档的，只报最后那份
   */
  private async reportMissing(): Promise<void> {
    const version = ++this.reportVersion;
    await this.local.settled;
    if (version !== this.reportVersion) return;
    const missing = this.missing();
    if (missing.length === 0) return;
    const names = missing.slice(0, 3).map((usage) => this.editor.fonts.label(usage.family));
    toast(
      i18n.t('fonts.missingToast', {
        count: missing.length,
        names: names.join(i18n.t('pdf.separator')) + (missing.length > names.length ? '…' : ''),
      }),
      'warning',
      // 浏览器里还没允许读本机字体：按钮直接去要权限（点按钮是用户的操作，浏览器才肯弹框），读完再查一遍
      this.local.state === 'prompt'
        ? { label: i18n.t('fonts.allowLocal'), run: () => void this.local.request().then(() => this.reportMissing()) }
        : { label: i18n.t('fonts.review'), run: () => openOverlay('fonts') },
    );
  }

  dispose(): void {
    for (const off of this.offs.splice(0)) off();
    if (this.scanTimer !== null) clearTimeout(this.scanTimer);
  }

  /**
   * 读到本机字体列表以后，过几秒（别和启动抢）在后台读还没读过的字体的中文名。
   * 几个标签页共用一份结果，同时只读一轮
   */
  private scanNames(): void {
    if (this.local.state !== 'ready' || this.scanTimer !== null) return;
    this.scanTimer = setTimeout(() => {
      this.scanTimer = null;
      const families = this.local.families.filter((family) => !this.unusable.has(unusableKey(family)));
      void this.localNames.scan(families, (postscriptName) => this.local.readFile(postscriptName));
    }, 3000);
  }

  /**
   * 悬停字体时显示的详细信息（版本、厂商、设计师、版权）：本机字体读系统给的文件，文档里带的读资源库里的文件，
   * 都只读最接近常规的那一个字体。随应用带的、读不了的给 null
   */
  details(name: string): Promise<FontDetails | null> {
    const info = this.editor.fonts.familyInfos().find((f) => f.name === name);
    if (!info || info.origin === 'bundled') return Promise.resolve(null);
    const key = `${name}\n${this.registered.get(name) ?? ''}`;
    let cached = this.detailCache.get(key);
    if (!cached) {
      cached = this.readDetails(name, info.origin).catch(() => null);
      this.detailCache.set(key, cached);
    }
    return cached;
  }

  private async readDetails(name: string, origin: 'local' | 'document'): Promise<FontDetails | null> {
    if (origin === 'local') {
      const family = this.local.families.find((f) => f.name === name);
      const face = family ? representativeFace(family) : null;
      if (!face) return null;
      return readFontDetails(await this.local.readFile(face.postscriptName), face.postscriptName);
    }
    const entries = documentFamilies(this.editor.store.root as PageNode).get(name) ?? [];
    const entry = [...entries].sort(
      (a, b) => Math.abs(a.weight - 400) + (a.italic ? 1000 : 0) - (Math.abs(b.weight - 400) + (b.italic ? 1000 : 0)),
    )[0];
    const bytes = entry ? this.editor.assets.get(entry.assetId) : null;
    return bytes ? readFontDetails(bytes) : null;
  }

  /** 字体清单变了（本机字体读到了、文档里的字体增删了）时通知：字体菜单重新列 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * 登记外部字体管理器传入的字体文件（只留在当前会话内存里，不嵌入文档）。
   * 返回登记后的家族名；文件里没有可用轮廓时返回 null
   */
  async addExternalFont(
    rawBytes: Uint8Array,
    hints: {
      familyEn?: string;
      familyZh?: string;
      displayName?: string;
      postscriptName?: string;
      weight?: number;
      italic?: boolean;
    } = {},
  ): Promise<string | null> {
    let bytes = rawBytes;
    if (isWoff2(bytes)) bytes = (await import('./woff2')).woff2ToSfnt(bytes);
    const faces = readFontFaces(bytes);
    if (faces.length === 0) return null;

    let chosenFamily: string | null = null;
    const seq = ++this.externalSeq;
    for (const face of faces) {
      if (face.family.startsWith('.')) continue;
      const data = extractFace(bytes, face.index);
      if (!outlineFormat(data)) continue;
      const family = face.family.slice(0, MAX_FONT_NAME);
      if (!chosenFamily) chosenFamily = family;

      let entry = this.external.get(family);
      if (!entry) {
        entry = { aliases: new Set<string>(), faces: new Map() };
        this.external.set(family, entry);
      }
      for (const alias of [
        ...face.aliases,
        ...(hints.familyZh ? [hints.familyZh] : []),
        ...(hints.familyEn ? [hints.familyEn] : []),
        ...(hints.displayName ? [hints.displayName] : []),
      ]) {
        const trimmed = alias.trim();
        if (trimmed && trimmed.length <= MAX_FONT_NAME && trimmed !== family) entry.aliases.add(trimmed);
      }

      const weight = Math.min(1000, Math.max(1, Math.round(face.weight)));
      const range = face.weightRange
        ? ([Math.max(1, Math.round(face.weightRange[0])), Math.min(1000, Math.round(face.weightRange[1]))] as const)
        : null;
      const copy = data.slice();
      const faceSource: FontFaceSource = {
        chunk: 'all',
        weight,
        style: face.style,
        italic: face.italic,
        ...(range && range[0] < range[1] ? { weightRange: range } : {}),
        load: () => Promise.resolve(copy.slice().buffer as ArrayBuffer),
      };
      entry.faces.set(`${weight}${face.italic ? 'i' : ''}`, {
        signature: `${seq}:${weight}${face.italic ? 'i' : ''}${range ? `~${range.join('-')}` : ''}`,
        face: faceSource,
      });
    }
    if (!chosenFamily) return null;
    this.sync();
    return chosenFamily;
  }

  private sync(): void {
    const { fonts } = this.editor;
    const wanted = new Map<string, { signature: string; source: FontFamilySource }>();
    const supplements = new Map<string, { sigs: string[]; faces: FontFaceSource[] }>();
    const addSupplement = (name: string, sig: string, faces: readonly FontFaceSource[]): void => {
      if (faces.length === 0) return;
      let bucket = supplements.get(name);
      if (!bucket) {
        bucket = { sigs: [], faces: [] };
        supplements.set(name, bucket);
      }
      bucket.sigs.push(sig);
      bucket.faces.push(...faces);
    };
    this.postscript.clear();
    for (const family of this.local.families) {
      // 读过、发现排版引擎画不了的（苹方）：当缺字体，换成替代字体显示
      if (this.unusable.has(unusableKey(family))) continue;
      for (const face of family.faces) this.postscript.set(face.postscriptName, family.name);
      const localFaces: FontFaceSource[] = family.faces.map((face) => ({
        chunk: 'all',
        weight: face.weight,
        style: face.style,
        italic: face.italic,
        // 可变字体的命名样子（系统把它们分开列，给的是同一个文件）：加载后按它对上轴值
        instance: { postscriptName: face.postscriptName, style: face.style },
        load: () => this.loadLocal(family, face.postscriptName),
      }));
      if (this.bundled.has(family.name)) {
        // 本机安装了与内置同名的字体（如本机装了思源黑体 Medium 500 / Light 300）：把内置缺失的字重补充进去
        addSupplement(family.name, `local:${family.faces.map((f) => f.postscriptName).join(',')}`, localFaces);
        continue;
      }
      const chinese = this.localNames.get(family);
      wanted.set(family.name, {
        signature: `local:${family.faces.map((f) => f.postscriptName).join(',')}`,
        source: {
          name: family.name,
          origin: 'local',
          // 中文名（后台从字体文件里读到的）：中文界面显示它，按它搜得到，别的文件里写中文名也认得出
          aliases: chinese ? [chinese] : [],
          faces: localFaces,
        },
      });
    }
    for (const [name, entry] of this.external) {
      const faceList = [...entry.faces.values()];
      if (this.bundled.has(name)) {
        addSupplement(
          name,
          `external:${faceList.map((f) => f.signature).join(',')}`,
          faceList.map((f) => f.face),
        );
        continue;
      }
      wanted.set(name, {
        signature: `external:${faceList.map((f) => f.signature).join(',')}`,
        source: {
          name,
          origin: 'local',
          aliases: [...entry.aliases].slice(0, MAX_FONT_ALIASES),
          faces: faceList.map((f) => f.face),
        },
      });
    }
    for (const [name, entries] of documentFamilies(this.editor.store.root as PageNode)) {
      const { assets } = this.editor;
      const docFaces: FontFaceSource[] = entries.map((entry) => ({
        chunk: 'all',
        weight: entry.weight,
        italic: entry.italic,
        // 可变字体：登记时按粗细轴展开成 100 一档的几个字重
        ...(entry.weightRange ? { weightRange: entry.weightRange } : {}),
        load: async () => {
          const bytes = assets.get(entry.assetId);
          if (!bytes) throw new Error(`missing font asset ${entry.assetId}`);
          return bytes.slice().buffer as ArrayBuffer;
        },
      }));
      const docSig = `document:${entries.map((e) => `${e.assetId}@${e.weight}${e.italic ? 'i' : ''}${e.weightRange ? `~${e.weightRange.join('-')}` : ''}`).join(',')}`;
      if (this.bundled.has(name)) {
        addSupplement(name, docSig, docFaces);
        continue;
      }
      wanted.set(name, {
        signature: docSig,
        source: {
          name,
          origin: 'document',
          aliases: [...new Set(entries.flatMap((e) => e.aliases ?? []))],
          faces: docFaces,
        },
      });
    }

    let changed = false;
    for (const [name, signature] of [...this.registered]) {
      if (wanted.get(name)?.signature === signature) continue;
      fonts.removeFamily(name);
      this.registered.delete(name);
      changed = true;
    }
    for (const [name, { signature, source }] of wanted) {
      if (this.registered.has(name)) {
        // 登记过的本机字体后来读到了中文名：只换别名，不重新登记（已经加载的字体文件照用）
        if (source.origin === 'local' && fonts.setFamilyAliases(name, source.aliases ?? [])) changed = true;
        continue;
      }
      fonts.addFamily(source);
      this.registered.set(name, signature);
      changed = true;
    }
    for (const [name] of [...this.supplementRegistered]) {
      if (supplements.has(name)) continue;
      fonts.setSupplementalFaces(name, []);
      this.supplementRegistered.delete(name);
      changed = true;
    }
    for (const [name, { sigs, faces }] of supplements) {
      const sig = sigs.join('|');
      if (this.supplementRegistered.get(name) === sig) continue;
      fonts.setSupplementalFaces(name, faces);
      this.supplementRegistered.set(name, sig);
      changed = true;
    }
    // 以前按名字没找到的（文档里写着刚读到的本机字体的名字）重新找
    if (changed) fonts.refresh();
    for (const listener of [...this.listeners]) listener();
  }
}

const UNUSABLE_KEY = 'shiba.unusableLocalFonts';

/** 记"用不了"时连同它的几个字体一起记：系统更新换了字体文件（PostScript 名变了）就重新试 */
function unusableKey(family: LocalFamily): string {
  return `${family.name}|${family.faces.map((f) => f.postscriptName).join(',')}`;
}

function loadUnusable(): Set<string> {
  try {
    const saved = JSON.parse(localStorage.getItem(UNUSABLE_KEY) ?? '[]') as unknown;
    return new Set(Array.isArray(saved) ? saved.filter((s): s is string => typeof s === 'string') : []);
  } catch {
    return new Set();
  }
}

function saveUnusable(keys: Set<string>): void {
  try {
    localStorage.setItem(UNUSABLE_KEY, JSON.stringify([...keys].slice(-200)));
  } catch {
    // 隐私模式下存不了：下次用到时再读一遍、再发现一次
  }
}

/** 文档里带的字体按家族分组，每个家族里同样字重和正斜体的只留最后加的那个 */
function documentFamilies(page: PageNode): Map<string, DocumentFont[]> {
  const out = new Map<string, Map<string, DocumentFont>>();
  for (const font of page.fonts ?? []) {
    let faces = out.get(font.family);
    if (!faces) out.set(font.family, (faces = new Map()));
    faces.set(`${font.weight}${font.italic ? 'i' : ''}`, font);
  }
  return new Map([...out].map(([name, faces]) => [name, [...faces.values()]]));
}

const sources = new WeakMap<Editor, FontSources>();

/** 编辑器的字体来源（启动时建好）；模板预览这类没有的返回 null */
export function fontSourcesOf(editor: Editor): FontSources | null {
  return sources.get(editor) ?? null;
}

export function attachFontSources(editor: Editor): FontSources {
  const created = new FontSources(editor);
  sources.set(editor, created);
  created.start();
  return created;
}

/** 加字体文件的结果：加进来的家族，读不了的文件（文件名和原因） */
export interface AddFontsResult {
  families: string[];
  failed: { file: string; reason: 'tooLarge' | 'invalid' | 'tooMany' }[];
}

/** 加字体文件时认的扩展名 */
export const FONT_FILE_ACCEPT = '.ttf,.otf,.ttc,.otc,.woff,.woff2';

/**
 * 把字体文件加进文档：每个字体（.ttc 里有好几个）拆成单独的文件存进资源库，记进文档的字体清单（一步撤销）。
 * 同一个家族里同样字重和正斜体的，新加的替换旧的
 */
export async function addFontFiles(editor: Editor, files: readonly File[]): Promise<AddFontsResult> {
  const result: AddFontsResult = { families: [], failed: [] };
  const added: DocumentFont[] = [];
  for (const file of files) {
    if (file.size > MAX_FONT_BYTES) {
      result.failed.push({ file: file.name, reason: 'tooLarge' });
      continue;
    }
    let bytes: Uint8Array = new Uint8Array(await file.arrayBuffer());
    try {
      // WOFF2 先解开：解码器（带 Brotli 的字典）用到时才加载
      if (isWoff2(bytes)) bytes = (await import('./woff2')).woff2ToSfnt(bytes);
      for (const face of readFontFaces(bytes)) {
        // 系统界面专用的隐藏字体（名字以点开头）不要
        if (face.family.startsWith('.')) continue;
        const data = extractFace(bytes, face.index);
        const mime = parseSfnt(data).outlines === 'cff' ? 'font/otf' : 'font/ttf';
        const meta = await editor.assets.add(data, { mime, width: 0, height: 0, name: file.name });
        const family = face.family.slice(0, MAX_FONT_NAME);
        const aliases = face.aliases
          .filter((a) => a.trim() && a.length <= MAX_FONT_NAME && a !== family)
          .slice(0, MAX_FONT_ALIASES);
        const range = face.weightRange
          ? ([Math.max(1, Math.round(face.weightRange[0])), Math.min(1000, Math.round(face.weightRange[1]))] as const)
          : null;
        added.push({
          family,
          assetId: meta.id,
          weight: Math.min(1000, Math.max(1, Math.round(face.weight))),
          italic: face.italic,
          ...(aliases.length > 0 ? { aliases } : {}),
          ...(range && range[0] < range[1] ? { weightRange: range } : {}),
        });
        if (!result.families.includes(family)) result.families.push(family);
      }
    } catch (error) {
      if (!(error instanceof FontFormatError)) throw error;
      result.failed.push({ file: file.name, reason: 'invalid' });
    }
  }
  if (added.length === 0) return result;
  const { store } = editor;
  const page = store.root as PageNode;
  const same = (a: DocumentFont, b: DocumentFont): boolean =>
    a.family === b.family && a.weight === b.weight && a.italic === b.italic;
  const kept = (page.fonts ?? []).filter((old) => !added.some((font) => same(old, font)));
  const next = [...kept, ...added];
  if (next.length > MAX_DOCUMENT_FONTS) {
    return { families: [], failed: files.map((f) => ({ file: f.name, reason: 'tooMany' as const })) };
  }
  store.transact('add fonts', (tx) => tx.update(page.id, { fonts: next }));
  store.sealHistory();
  return result;
}

/** 从文档里去掉一个家族的字体文件（一步撤销）。用到它的文字换回替代字体显示 */
export function removeDocumentFamily(editor: Editor, family: string): void {
  const { store } = editor;
  const page = store.root as PageNode;
  const fonts = (page.fonts ?? []).filter((font) => font.family !== family);
  if (fonts.length === (page.fonts ?? []).length) return;
  store.transact('remove font', (tx) => tx.update(page.id, { fonts: fonts.length > 0 ? fonts : undefined }));
  store.sealHistory();
}
