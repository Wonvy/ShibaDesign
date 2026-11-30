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
import { FontFormatError, extractFace, isWoff2, parseSfnt, readFontFaces, type FontLookup } from '@shiba/io';
import type { FontFamilySource } from '@shiba/renderer';
import { fontLookup } from './font-names';
import { FALLBACK_FONTS, substituteFont } from './fonts';
import { i18n } from './i18n';
import { openOverlay } from './menus/overlays';
import { toast } from './ui/toast';
import { LocalFonts, UnsupportedFontError, type LocalFamily } from './local-fonts';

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

  constructor(private readonly editor: Editor) {
    this.bundled = new Set([...editor.fonts.familyNames(), ...FALLBACK_FONTS]);
    this.lookup = fontLookup(editor.fonts, (name) => this.postscript.get(name) ?? null);
  }

  /** 开始：登记文档里带的字体，去读本机字体（允许过的话）；启动时恢复的草稿、以后每次打开文件都查一下缺不缺字体 */
  start(): void {
    this.sync();
    this.offs.push(this.local.subscribe(() => this.sync()));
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
  }

  /** 字体清单变了（本机字体读到了、文档里的字体增删了）时通知：字体菜单重新列 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private sync(): void {
    const { fonts } = this.editor;
    const wanted = new Map<string, { signature: string; source: FontFamilySource }>();
    this.postscript.clear();
    for (const family of this.local.families) {
      // 读过、发现排版引擎画不了的（苹方）：当缺字体，换成替代字体显示
      if (this.unusable.has(unusableKey(family))) continue;
      for (const face of family.faces) this.postscript.set(face.postscriptName, family.name);
      if (this.bundled.has(family.name)) continue;
      wanted.set(family.name, {
        signature: `local:${family.faces.map((f) => f.postscriptName).join(',')}`,
        source: {
          name: family.name,
          origin: 'local',
          faces: family.faces.map((face) => ({
            chunk: 'all',
            weight: face.weight,
            italic: face.italic,
            // 可变字体的命名样子（系统把它们分开列，给的是同一个文件）：加载后按它对上轴值
            instance: { postscriptName: face.postscriptName, style: face.style },
            load: () => this.loadLocal(family, face.postscriptName),
          })),
        },
      });
    }
    for (const [name, entries] of documentFamilies(this.editor.store.root as PageNode)) {
      if (this.bundled.has(name)) continue;
      const { assets } = this.editor;
      wanted.set(name, {
        signature: `document:${entries.map((e) => `${e.assetId}@${e.weight}${e.italic ? 'i' : ''}${e.weightRange ? `~${e.weightRange.join('-')}` : ''}`).join(',')}`,
        source: {
          name,
          origin: 'document',
          aliases: [...new Set(entries.flatMap((e) => e.aliases ?? []))],
          faces: entries.map((entry) => ({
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
          })),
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
      if (this.registered.has(name)) continue;
      fonts.addFamily(source);
      this.registered.set(name, signature);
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
