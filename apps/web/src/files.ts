import { useSyncExternalStore } from 'react';
import {
  DEFAULT_JPEG_QUALITY,
  encodedImageSize,
  exportFileName,
  jpegQuality,
  type ExportSetting,
  type SceneNode,
  DocStore,
  artboards,
  referencedAssetIds,
  slides,
  sortByZOrder,
  topLevelOnly,
  type Asset,
  type DocumentData,
  type NodeId,
  type Point,
} from '@shiba/core';
import {
  documentFragment,
  importLibrary,
  pasteFragment,
  playableSlides,
  relayoutAll,
  replaceNodesWithFragment,
  type Editor,
} from '@shiba/editor';
import {
  PdfImportError,
  isAiPlaceholder,
  sniffAiFile,
  PptxImportError,
  PsdImportError,
  MAX_SVG_BYTES,
  SHIBA_EXTENSION,
  SvgImportError,
  type SvgImportReport,
  SHIBA_MIME,
  ShibaFileError,
  embedShibaInSvg,
  extractShibaFromPdf,
  extractShibaFromPptx,
  extractShibaFromPsd,
  extractShibaFromSvg,
  packShiba,
  unpackShiba,
  zipFiles,
  type FontLookup,
  type PdfImportResult,
  type PdfIssues,
} from '@shiba/io';
import { buildPresentationHtml } from '@shiba/player';
import type { PdfExportOptions, PdfOutputIntent } from '@shiba/renderer/pdf';
import { i18n } from './i18n';
import { displayName } from './names';
import {
  DEFAULT_PDF_CHOICE,
  buildPdfExportOptions,
  parseIccProfile,
  parsePageRange,
  type PdfExportChoice,
} from './pdf-export';
import { compilePresentation } from './present/compile';
import type { TemplateDef } from './templates/builtin';
import { addTemplate, templateFile, type TemplateMeta } from './templates/library';
import { BLANK_PRESETS, blankDocument, type BlankPreset } from './templates/presets';
import { bitmapToPng, COVER_OPTIONS, coverOf, documentThumbnail } from './templates/preview';
import { VideoUnsupportedError, type VideoSettings } from './present/video-settings';
import {
  ensurePermission,
  forgetRecentFile,
  rememberRecentFile,
  setRecentThumbnail,
  type RecentFile,
  type RecentHandle,
} from './storage/recent';
import { pngSize, writeFilesToFolder, type FolderHandle } from './export-helpers';
import { busyToast, toast } from './ui/toast';
import { askPdfPassword } from './components/PasswordDialog';
import { fontSourcesOf } from './font-sources';
import { BUNDLED_FAMILIES, PDF_FONTS } from './fonts';
import { desktopBridge, type DesktopFile } from './desktop/bridge';
import { desktopHandle, isDesktopHandle } from './desktop/handle';
import { logInfo, logWarn } from './logger';

/**
 * 文件操作：新建、打开、保存 .shiba 文件，打开 PDF，导出图片、PDF、SVG、网页和视频，导入图片。
 *
 * 浏览器支持"文件系统访问"接口时（Chrome、Edge），保存会直接写回用户选的那个文件；
 * 不支持时（Safari、Firefox）退回成下载一个文件。
 * 桌面版里打开、另存为文档用系统的对话框（desktop/handle.ts 的句柄，也是直接写回文件），导出和在 Chrome 里一样。
 */

// ───────────── 当前文件的状态 ─────────────

export interface FileState {
  /** 当前文件名；还没保存过时为 null */
  name: string | null;
  /** 自上次保存以来是否有修改 */
  dirty: boolean;
}

interface SaveHandle {
  name: string;
  createWritable(): Promise<{ write(data: Uint8Array<ArrayBuffer>): Promise<void>; close(): Promise<void> }>;
  getFile(): Promise<File>;
  isSameEntry?(other: unknown): Promise<boolean>;
}

interface PickerType {
  description: string;
  accept: Record<string, string[]>;
}

interface PickerWindow {
  showSaveFilePicker?(options: { suggestedName: string; types: PickerType[] }): Promise<SaveHandle>;
  showOpenFilePicker?(options: { types: PickerType[]; multiple: boolean }): Promise<SaveHandle[]>;
  showDirectoryPicker?(options: { mode: 'readwrite'; id?: string }): Promise<FolderHandle<SaveHandle>>;
}

const picker = window as unknown as PickerWindow;
const t = (key: string, options: Record<string, unknown> = {}): string => i18n.t(key, options);

interface EditorFileRecord {
  state: FileState;
  handle: SaveHandle | null;
  /** 是否尚未被用户修改或打开过文档（用于判断打开新文件时能否复用初始空白标签） */
  untouched: boolean;
}

export interface TabOpener {
  focusIfOpen(handle: SaveHandle): Promise<boolean>;
  acquireTarget(current: Editor): { editor: Editor; cancel: () => void };
}

const EMPTY_STATE: FileState = { name: null, dirty: false };
const records = new WeakMap<Editor, EditorFileRecord>();
let activeEditor: Editor | null = null;
let tabOpener: TabOpener | null = null;
let saveAsFallbackOpener: ((suggestedName: string) => void) | null = null;
const listeners = new Set<() => void>();

function recordOf(editor: Editor): EditorFileRecord {
  let rec = records.get(editor);
  if (!rec) {
    rec = { state: EMPTY_STATE, handle: null, untouched: true };
    records.set(editor, rec);
  }
  return rec;
}

function notifyFileListeners(): void {
  for (const listener of [...listeners]) listener();
}

function setRecord(
  editor: Editor,
  patch: Partial<FileState> & { handle?: SaveHandle | null; untouched?: boolean },
): void {
  const rec = recordOf(editor);
  const nextName = patch.name !== undefined ? patch.name : rec.state.name;
  const nextDirty = patch.dirty !== undefined ? patch.dirty : rec.state.dirty;
  if (nextName !== rec.state.name || nextDirty !== rec.state.dirty) {
    rec.state = { name: nextName, dirty: nextDirty };
  }
  if (patch.handle !== undefined) rec.handle = patch.handle;
  if (patch.untouched !== undefined) rec.untouched = patch.untouched;
  notifyFileListeners();
}

export function registerTabOpener(opener: TabOpener | null): void {
  tabOpener = opener;
}

/** 注册降级保存框（不支持系统保存框的浏览器里用于选择文件名与格式） */
export function registerSaveAsFallback(opener: ((suggestedName: string) => void) | null): void {
  saveAsFallbackOpener = opener;
}

export function setActiveFileEditor(editor: Editor | null): void {
  if (activeEditor === editor) return;
  activeEditor = editor;
  notifyFileListeners();
}

export function initFileRecord(
  editor: Editor,
  init: { name: string | null; dirty?: boolean; untouched?: boolean; handle?: SaveHandle | null },
): void {
  records.set(editor, {
    state: { name: init.name, dirty: init.dirty ?? false },
    handle: init.handle ?? null,
    untouched: init.untouched ?? init.name === null,
  });
  notifyFileListeners();
}

export function fileStateOf(editor: Editor): FileState {
  return recordOf(editor).state;
}

export function isTabUntouched(editor: Editor): boolean {
  return recordOf(editor).untouched;
}

export function fileHandleOf(editor: Editor): SaveHandle | null {
  return recordOf(editor).handle;
}

export function desktopTokenOf(editor: Editor): string | null {
  const h = recordOf(editor).handle;
  return isDesktopHandle(h) ? h.desktopToken : null;
}

export function useFileState(): FileState {
  return useSyncExternalStore(onFileStateChange, fileState);
}

/** 当前文件的状态，不在组件里用的时候取这个（桌面版拿它写窗口标题） */
export function fileState(): FileState {
  return activeEditor ? recordOf(activeEditor).state : EMPTY_STATE;
}

/** 文件名、有没有修改变了的时候通知。返回取消监听的函数 */
export function onFileStateChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** 当前文件是桌面版里按令牌读写的那种时，它的令牌；不是（没保存过、在浏览器里）时是 null */
export function currentDesktopToken(): string | null {
  return activeEditor ? desktopTokenOf(activeEditor) : null;
}

/** 文档一有修改就标记为"未保存" */
export function trackChanges(store: DocStore, editor?: Editor): () => void {
  return store.subscribe((change) => {
    if (change.source === 'load' || change.source === 'silent') return;
    const target = editor ?? activeEditor;
    if (!target) return;
    const rec = recordOf(target);
    if (!rec.state.dirty || rec.untouched) setRecord(target, { dirty: true, untouched: false });
  });
}

// ───────────── 小工具 ─────────────

const SHIBA_TYPES: PickerType[] = [{ description: 'ShibaDesign', accept: { [SHIBA_MIME]: [SHIBA_EXTENSION] } }];
const PDF_EXTENSION = '.pdf';
const PDF_MIME = 'application/pdf';
const PPTX_EXTENSION = '.pptx';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const PSD_EXTENSIONS = ['.psd', '.psb'];
const PSD_MIME = 'image/vnd.adobe.photoshop';
const SVG_EXTENSIONS = ['.svg', '.svgz'];
/** Illustrator 的文件。系统报的类型五花八门（application/postscript 也是 .eps、.ps 的），主要按扩展名认 */
const AI_EXTENSION = '.ai';
const AI_MIME = 'application/illustrator';
/** "打开"能打开的文件：自己的格式，以及可以转换成文档的 PDF、Illustrator、PPTX、PSD、SVG */
const OPEN_TYPES: PickerType[] = [
  {
    description: 'ShibaDesign / PDF / AI / PPTX / PSD / SVG',
    accept: {
      [SHIBA_MIME]: [SHIBA_EXTENSION],
      [PDF_MIME]: [PDF_EXTENSION],
      [AI_MIME]: [AI_EXTENSION],
      [PPTX_MIME]: [PPTX_EXTENSION],
      [PSD_MIME]: PSD_EXTENSIONS,
      'image/svg+xml': SVG_EXTENSIONS,
    },
  },
];
/** PSD 最大多少字节 */
const MAX_PSD_BYTES = 1024 * 1024 * 1024;
/** PPTX 最大多少字节（解压出来的总大小另有上限） */
const MAX_PPTX_BYTES = 512 * 1024 * 1024;
const MAX_PDF_BYTES = 512 * 1024 * 1024;
const PNG_TYPES: PickerType[] = [{ description: 'PNG', accept: { 'image/png': ['.png'] } }];
const JPEG_TYPES: PickerType[] = [{ description: 'JPEG', accept: { 'image/jpeg': ['.jpg', '.jpeg'] } }];
const HTML_TYPES: PickerType[] = [{ description: 'HTML', accept: { 'text/html': ['.html'] } }];
const PDF_TYPES: PickerType[] = [{ description: 'PDF', accept: { [PDF_MIME]: [PDF_EXTENSION] } }];
const AI_TYPES: PickerType[] = [{ description: 'Adobe Illustrator', accept: { [AI_MIME]: [AI_EXTENSION] } }];
const PPTX_TYPES: PickerType[] = [{ description: 'PowerPoint', accept: { [PPTX_MIME]: [PPTX_EXTENSION] } }];
const PSD_TYPES: PickerType[] = [{ description: 'Adobe Photoshop', accept: { [PSD_MIME]: ['.psd'] } }];
const SVG_MIME = 'image/svg+xml';
const SVG_TYPES: PickerType[] = [{ description: 'SVG', accept: { [SVG_MIME]: ['.svg'] } }];

export type SaveFormat = 'shiba' | 'ai' | 'pdf' | 'svg' | 'psd' | 'pptx';

export interface SaveFormatInfo {
  readonly format: SaveFormat;
  readonly extension: string;
  readonly mime: string;
  readonly label: string;
  readonly pickerType: PickerType;
}

/** 保存与另存为支持的文档格式：原生 .shiba 以及内嵌完整无损源数据的兼容格式 */
export const SAVE_FORMAT_LIST: readonly SaveFormatInfo[] = [
  { format: 'shiba', extension: SHIBA_EXTENSION, mime: SHIBA_MIME, label: 'ShibaDesign', pickerType: SHIBA_TYPES[0]! },
  {
    format: 'ai',
    extension: AI_EXTENSION,
    mime: AI_MIME,
    label: 'Adobe Illustrator',
    pickerType: AI_TYPES[0]!,
  },
  { format: 'pdf', extension: PDF_EXTENSION, mime: PDF_MIME, label: 'PDF', pickerType: PDF_TYPES[0]! },
  { format: 'svg', extension: '.svg', mime: SVG_MIME, label: 'SVG', pickerType: SVG_TYPES[0]! },
  {
    format: 'psd',
    extension: '.psd',
    mime: PSD_MIME,
    label: 'Adobe Photoshop',
    pickerType: PSD_TYPES[0]!,
  },
  {
    format: 'pptx',
    extension: PPTX_EXTENSION,
    mime: PPTX_MIME,
    label: 'PowerPoint',
    pickerType: PPTX_TYPES[0]!,
  },
];

/** 按文件名扩展名判断保存格式，不认识时归为 .shiba */
export function saveFormatOf(name: string): SaveFormat {
  const lower = name.toLowerCase();
  for (const item of SAVE_FORMAT_LIST) {
    if (lower.endsWith(item.extension)) return item.format;
  }
  return 'shiba';
}

function saveFormatInfo(format: SaveFormat): SaveFormatInfo {
  return SAVE_FORMAT_LIST.find((item) => item.format === format) ?? SAVE_FORMAT_LIST[0]!;
}

/** 按建议文件名排列保存框的格式列表，把当前格式排在第一位 */
function savePickerTypesFor(suggested: string): PickerType[] {
  const format = saveFormatOf(suggested);
  const idx = SAVE_FORMAT_LIST.findIndex((item) => item.format === format);
  if (idx <= 0) return SAVE_FORMAT_LIST.map((item) => item.pickerType);
  return [
    SAVE_FORMAT_LIST[idx]!.pickerType,
    ...SAVE_FORMAT_LIST.slice(0, idx).map((item) => item.pickerType),
    ...SAVE_FORMAT_LIST.slice(idx + 1).map((item) => item.pickerType),
  ];
}
const ZIP_MIME = 'application/zip';
const VIDEO_TYPES: Record<VideoSettings['format'], { mime: string; extension: string }> = {
  mp4: { mime: 'video/mp4', extension: '.mp4' },
  gif: { mime: 'image/gif', extension: '.gif' },
};
const ZIP_TYPES: PickerType[] = [{ description: 'ZIP', accept: { [ZIP_MIME]: ['.zip'] } }];
/** 插入图片能选的文件：位图，以及拆成可以编辑的对象插进来的 SVG */
const IMAGE_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,image/bmp,image/svg+xml,.svg,.svgz';
/**
 * 图片长边超过这个值才在导入时缩小。4096 以上的图片原样存着，编辑时用缩小的代理图（在 Worker 里解码），
 * 导出时才解码原图（见渲染器的 ImageCache）；再大的原图解码一次就要上 GB 内存，缩到这么大
 */
const MAX_IMAGE_SIDE = 16384;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
/** 模板缩略图的最大边长，像素 */
const TEMPLATE_THUMB = 480;

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function toBuffer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(bytes);
}

export function download(name: string, bytes: Uint8Array, mime: string): void {
  const url = URL.createObjectURL(new Blob([toBuffer(bytes)], { type: mime }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 弹出系统的文件选择框 */
export function pickFiles(accept: string, multiple: boolean): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.addEventListener('change', () => resolve([...(input.files ?? [])]));
    input.addEventListener('cancel', () => resolve([]));
    input.click();
  });
}

function starterDocument(): DocumentData {
  return blankDocument(BLANK_PRESETS[0]!);
}

/** 一个只有一张空白画板（一页 16:9 的幻灯片）的新文档 */
export function createStarterDocument(): DocumentData {
  return starterDocument();
}

/** 换文档之前，如果有没保存的修改，先问一下 */
function confirmDiscard(editor: Editor): boolean {
  return !recordOf(editor).state.dirty || window.confirm(t('file.discardConfirm'));
}

// ───────────── 新建、打开、保存 ─────────────

/**
 * 从模板或空白尺寸新建：注册了多标签时优先复用未动过的空白标签、否则新开一个标签页；
 * 没注册多标签时替换当前文档（有没保存的修改时先问）。返回是否新建成功
 */
function startFrom(editor: Editor, document: DocumentData, assets: readonly Asset[]): boolean {
  let target = editor;
  if (tabOpener) {
    target = tabOpener.acquireTarget(editor).editor;
  } else if (!confirmDiscard(editor)) {
    return false;
  }
  target.setTool('select');
  target.assets.replaceAll([...assets]);
  target.store.load(document);
  // 内置模板是在编辑器外面生成的，自动布局的位置只是估的：按已经加载的字体排一次（不进历史）。
  // 字体还没到的话，到了以后编辑器会再排一次
  relayoutAll(target);
  target.setViewMode(slides(target.store).length > 0 ? 'slides' : 'canvas');
  target.zoomToFit();
  setRecord(target, { handle: null, name: null, dirty: false, untouched: false });
  return true;
}

/** 按空白尺寸新建 */
export function newBlankDocument(editor: Editor, preset: BlankPreset): boolean {
  return startFrom(editor, blankDocument(preset), []);
}

/** 从内置模板新建，示例文字用当前的语言 */
export function newFromBuiltin(editor: Editor, template: TemplateDef): boolean {
  return startFrom(editor, template.build(t), template.assets?.() ?? []);
}

/** 从"我的模板"新建。模板文件坏了时提示原因 */
export async function newFromUserTemplate(editor: Editor, template: TemplateMeta): Promise<boolean> {
  try {
    const bytes = await templateFile(template.id);
    if (!bytes) return false;
    const parsed = unpackShiba(bytes);
    return startFrom(editor, parsed.document, parsed.assets);
  } catch (error) {
    const reason = error instanceof ShibaFileError ? error.reason : 'badDocument';
    if (!(error instanceof ShibaFileError)) console.error(error);
    toast(t('file.openFailed', { reason: t(`file.reason.${reason}`) }), 'error');
    return false;
  }
}

/** 把当前文档存成"我的模板"：连同用到的图片打包，再画一张封面的缩略图 */
export async function saveAsTemplate(editor: Editor, name: string): Promise<void> {
  try {
    const cover = coverOf(editor.store);
    if (cover) await editor.fontsReady(cover);
    // 文件里带的封面缩略图就是模板的缩略图，不用再画一遍
    const { bytes, thumbnail } = await buildFile(editor);
    await addTemplate({
      name,
      file: bytes,
      thumbnail: thumbnail ? new Blob([toBuffer(thumbnail)], { type: 'image/png' }) : null,
      slides: slides(editor.store).length,
    });
    toast(t('template.saved', { name }));
  } catch (error) {
    console.error(error);
    toast(t('template.saveFailed'), 'error');
  }
}

/** 把"我的模板"导出成 .shiba 文件（备份、发给别人） */
export async function exportUserTemplate(template: TemplateMeta): Promise<void> {
  await saveExported(
    `${fileSafe(template.name)}${SHIBA_EXTENSION}`,
    SHIBA_TYPES,
    SHIBA_MIME,
    t('template.exporting'),
    async () => {
      const bytes = await templateFile(template.id);
      if (!bytes) throw new Error(`模板 ${template.id} 不存在`);
      return bytes;
    },
  );
}

/**
 * 把"我的模板"全部导出成一个 ZIP（里面每个模板一个 .shiba 文件）：发给同事，解压后在新建对话框里"导入"
 * 就能用（可以一次选好几个）。团队共享要靠云端同步，现在没有服务器，先这样传文件
 */
export async function exportAllTemplates(templates: readonly TemplateMeta[]): Promise<void> {
  if (templates.length === 0) return;
  await saveExported(t('template.bundleName'), ZIP_TYPES, ZIP_MIME, t('template.exporting'), async () => {
    const used = new Set<string>();
    const files: { name: string; bytes: Uint8Array }[] = [];
    for (const template of templates) {
      const bytes = await templateFile(template.id);
      if (!bytes) continue;
      // 同名的模板加个序号，ZIP 里的文件名不能重
      let name = `${fileSafe(template.name)}${SHIBA_EXTENSION}`;
      for (let n = 2; used.has(name); n++) name = `${fileSafe(template.name)} ${n}${SHIBA_EXTENSION}`;
      used.add(name);
      files.push({ name, bytes });
    }
    return zipFiles(files);
  });
}

/**
 * 导入组件库：选一个 .shiba 文件，把里面的主组件和样式导进来（见 editor 的 commands/library.ts）。
 * 库名是文件名；再选同名的文件就是更新。文件按不可信输入解包、校验
 */
export async function importLibraryFile(editor: Editor): Promise<void> {
  const [file] = await pickFiles(SHIBA_EXTENSION, false);
  if (!file) return;
  try {
    const parsed = unpackShiba(new Uint8Array(await file.arrayBuffer()));
    const name = file.name.replace(/\.shiba$/i, '');
    const result = importLibrary(editor, {
      name,
      boardName: t('library.board', { name }),
      document: parsed.document,
      assets: parsed.assets,
    });
    if (result.components === 0 && result.styles === 0) toast(t('library.empty', { name }), 'error');
    else
      toast(
        t(result.updated ? 'library.updated' : 'library.imported', {
          name,
          components: result.components,
          styles: result.styles,
        }),
      );
  } catch (error) {
    const reason = error instanceof ShibaFileError ? error.reason : 'badDocument';
    if (!(error instanceof ShibaFileError)) console.error(error);
    toast(t('file.openFailed', { reason: t(`file.reason.${reason}`) }), 'error');
  }
}

/** 把 .shiba 文件导入成"我的模板"。文件按不可信输入解包、校验，坏的提示原因 */
export async function importTemplateFiles(editor: Editor): Promise<void> {
  const files = await pickFiles(SHIBA_EXTENSION, true);
  for (const file of files) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const parsed = unpackShiba(bytes);
      // 文件里带着缩略图时直接用（本应用 2026-11-29 以后存的文件都带），没有时画一张
      const thumbnail = parsed.thumbnail
        ? new Blob([toBuffer(parsed.thumbnail)], { type: 'image/png' })
        : await documentThumbnail(editor.ck, parsed.document, parsed.assets, TEMPLATE_THUMB);
      const count = parsed.document.nodes
        ? Object.values(parsed.document.nodes).filter((n) => n.type === 'artboard' && n.deck).length
        : 0;
      const name = file.name.replace(/\.shiba$/i, '');
      await addTemplate({ name, file: bytes, thumbnail, slides: count });
      toast(t('template.imported', { name }));
    } catch (error) {
      const reason = error instanceof ShibaFileError ? error.reason : 'badDocument';
      if (!(error instanceof ShibaFileError)) console.error(error);
      toast(t('file.openFailed', { reason: t(`file.reason.${reason}`) }), 'error');
    }
  }
}

/** 把一个 .shiba 文件的内容装进编辑器。文件有问题时提示原因，当前文档不受影响 */
/** 打开 .shiba 文件。成功时返回文件里带的封面缩略图（以前的版本存的文件没有，是 null），失败时返回 false */
async function loadShiba(editor: Editor, file: File, from: SaveHandle | null): Promise<Uint8Array | null | false> {
  try {
    const parsed = unpackShiba(new Uint8Array(await file.arrayBuffer()));
    editor.setTool('select');
    // 先换资源再换文档，这样文档一出现图片就已经在了
    editor.assets.replaceAll(parsed.assets);
    editor.store.load(parsed.document);
    editor.zoomToFit();
    setRecord(editor, { handle: from, name: file.name, dirty: false, untouched: false });
    return parsed.thumbnail ?? null;
  } catch (error) {
    const reason = error instanceof ShibaFileError ? error.reason : 'badDocument';
    if (!(error instanceof ShibaFileError)) console.error(error);
    toast(t('file.openFailed', { reason: t(`file.reason.${reason}`) }), 'error');
    return false;
  }
}

/**
 * 把一个 PDF 转成文档装进编辑器：每页一个画板，页面上的内容变成可以编辑的对象。
 * 转换出来的是一份还没保存的新文档——原来的 PDF 不会被改动，保存时另存为 .shiba。
 *
 * Illustrator 的 .ai（kind 是 'ai'）也走这里：存的时候勾着"创建 PDF 兼容文件"（默认就勾着）的 .ai 本身就是 PDF，
 * 每个画板一页（见 io 的 pdf/ai.ts）。打不开的两种——老的 PostScript 格式、没勾"PDF 兼容"存的——
 * 先看文件头、转完再看一眼认出来，提示用户在 Illustrator 里怎么重存，而不是打开一页说明或者报"不是 PDF"
 */
async function loadPdf(
  editor: Editor,
  file: File,
  kind: 'pdf' | 'ai' = 'pdf',
  preloadedBytes?: Uint8Array,
): Promise<boolean> {
  // reason 是 io 给的原因（invalid、empty……）或者 .ai 自己的两种，提示按格式分开写（file.reason.pdfInvalid、aiInvalid）
  const fail = (reason: string): false => {
    const key = `${kind}${reason[0]!.toUpperCase()}${reason.slice(1)}`;
    toast(t('file.openFailed', { reason: t(`file.reason.${key}`) }), 'error');
    return false;
  };
  if (file.size > MAX_PDF_BYTES) return fail('tooLarge');
  const progress = busyToast(t(`${kind}.opening`));
  try {
    const bytes = preloadedBytes ?? new Uint8Array(await file.arrayBuffer());
    if (kind === 'ai') {
      const sniffed = sniffAiFile(bytes);
      if (sniffed !== 'pdf') {
        progress.close();
        return fail(sniffed === 'postscript' ? 'postscript' : 'invalid');
      }
    }
    // 解析库体积不小，用到时才加载
    const { importPdfBytes } = await import('./pdf');
    const onProgress = (page: number, total: number): void => progress.update(t(`${kind}.progress`, { page, total }));
    // 有密码保护的：问密码，输错了再问，取消就不打开了
    let password: string | undefined;
    let result: PdfImportResult | null = null;
    while (!result) {
      try {
        result = await importPdfBytes(bytes, onProgress, password, (await fontOptions(editor)).findFont);
      } catch (error) {
        const reason = error instanceof PdfImportError ? error.reason : null;
        if (reason !== 'password' && reason !== 'wrongPassword') throw error;
        const typed = await askPdfPassword(file.name, reason === 'wrongPassword');
        if (typed === null) {
          progress.close();
          return false;
        }
        password = typed;
      }
    }
    if (kind === 'ai' && isAiPlaceholder(result.document)) {
      progress.close();
      return fail('noPdfContent');
    }
    editor.setTool('select');
    editor.assets.replaceAll(result.assets);
    editor.store.load(result.document);
    editor.zoomToFit();
    const name = file.name.replace(kind === 'ai' ? /\.ai$/i : /\.pdf$/i, '');
    setRecord(editor, { handle: null, name: `${name}${SHIBA_EXTENSION}`, dirty: true, untouched: false });
    progress.close();

    const { report } = result;
    toast(t(`${kind}.opened`, { name: file.name, pages: report.pages, objects: report.objects }));
    if (report.pages < report.totalPages) {
      toast(t(`${kind}.truncated`, { pages: report.pages, total: report.totalPages }));
    }
    const issues = (Object.keys(report.issues) as (keyof PdfIssues)[])
      .filter((key) => report.issues[key] > 0)
      .map((key) => t(`pdf.issue.${key}`, { count: report.issues[key] }));
    if (issues.length > 0) toast(t('pdf.lossy', { items: issues.join(t('pdf.separator')) }), 'warning');
    return true;
  } catch (error) {
    progress.close();
    const reason = error instanceof PdfImportError ? error.reason : 'failed';
    if (reason === 'failed') console.error(error);
    return fail(reason);
  }
}

/**
 * 把一个 PPTX 转成文档装进编辑器：每页幻灯片一个画板（#69，见 io 的 pptx/import.ts）。
 * 和 PDF 一样是一份还没保存的新文档，保存时另存为 .shiba
 */
async function loadPptx(editor: Editor, file: File, preloadedBytes?: Uint8Array): Promise<boolean> {
  const fail = (reason: string): false => {
    toast(t('file.openFailed', { reason: t(`file.reason.${reason}`) }), 'error');
    return false;
  };
  if (file.size > MAX_PPTX_BYTES) return fail('pptxTooLarge');
  const progress = busyToast(t('pptx.opening'));
  try {
    // 原文件的字体本机有就直接用；没有的保留原名，显示时按无衬线、衬线、等宽换成我们有的（和打开 PDF 用同一组）
    const { importPptx } = await import('./importers');
    const result = await importPptx(preloadedBytes ?? new Uint8Array(await file.arrayBuffer()), {
      fonts: PDF_FONTS,
      ...(await fontOptions(editor)),
    });
    editor.setTool('select');
    editor.assets.replaceAll(result.assets);
    editor.store.load(result.document);
    editor.zoomToFit();
    setRecord(editor, {
      handle: null,
      name: `${file.name.replace(/\.pptx$/i, '')}${SHIBA_EXTENSION}`,
      dirty: true,
      untouched: false,
    });
    progress.close();
    const { report } = result;
    toast(t('pptx.opened', { name: file.name, slides: report.slides, objects: report.objects }));
    const issues = (Object.keys(report.issues) as (keyof typeof report.issues)[])
      .filter((key) => report.issues[key] > 0)
      .map((key) => t(`pptx.issue.${key}`, { count: report.issues[key] }));
    if (issues.length > 0) toast(t('pdf.lossy', { items: issues.join(t('pdf.separator')) }), 'warning');
    return true;
  } catch (error) {
    progress.close();
    const reason = error instanceof PptxImportError ? error.reason : 'failed';
    if (reason === 'failed' || reason === 'invalid') console.error(error);
    return fail(`pptx${reason[0]!.toUpperCase()}${reason.slice(1)}`);
  }
}

// ───────────── SVG ─────────────

const SVG_OPTIONS = { fonts: PDF_FONTS, families: BUNDLED_FAMILIES };
/** 打开 SVG 的选项：<switch> 按界面的语言挑子元素；字体按名字找本机的（同 PPTX） */
const svgOptions = async (editor: Editor, name: string) => ({
  ...SVG_OPTIONS,
  ...(await fontOptions(editor)),
  name,
  language: i18n.language,
});

/**
 * 打开别的文件（PDF、PPTX、SVG）时字体怎么办：等本机字体读好（允许过的话很快），原文件的字体按名字找
 * 本机、随应用带的、文档里带的（见 font-sources.ts）；PPTX、SVG 里没有的保留原名，显示时换成替代字体
 */
async function fontOptions(editor: Editor): Promise<{ findFont?: FontLookup; keepMissingFonts: boolean }> {
  const sources = fontSourcesOf(editor);
  if (!sources) return { keepMissingFonts: false };
  await sources.local.settled;
  return { findFont: sources.lookup, keepMissingFonts: true };
}

/** 文件名去掉 .svg / .svgz */
function svgBaseName(name: string): string {
  return name.replace(/\.svgz?$/i, '');
}

/** 打开、插入 SVG 时没能完全还原的地方，提示一句 */
function reportSvgIssues(report: SvgImportReport): void {
  const issues = (Object.keys(report.issues) as (keyof SvgImportReport['issues'])[])
    .filter((key) => report.issues[key] > 0)
    .map((key) => t(`svg.issue.${key}`, { count: report.issues[key] }));
  if (issues.length > 0) toast(t('pdf.lossy', { items: issues.join(t('pdf.separator')) }), 'warning');
}

function svgReason(error: unknown): string {
  const reason = error instanceof SvgImportError ? error.reason : 'failed';
  if (reason === 'failed') console.error(error);
  return `svg${reason[0]!.toUpperCase()}${reason.slice(1)}`;
}

/**
 * 打开 SVG：一份新文档，一个和 SVG 一样大的画板，里面的图形、文字都是可以编辑的对象（见 io 的 svg-import）。
 * 和 PDF 一样是还没保存的新文档
 */
async function loadSvg(editor: Editor, file: File, preloadedBytes?: Uint8Array): Promise<boolean> {
  const fail = (reason: string): false => {
    toast(t('file.openFailed', { reason: t(`file.reason.${reason}`) }), 'error');
    return false;
  };
  if (file.size > MAX_SVG_BYTES) return fail('svgTooLarge');
  try {
    const name = svgBaseName(file.name);
    const { importSvg } = await import('./importers');
    const result = await importSvg(
      preloadedBytes ?? new Uint8Array(await file.arrayBuffer()),
      await svgOptions(editor, name),
    );
    editor.setTool('select');
    editor.assets.replaceAll(result.assets);
    editor.store.load(result.document);
    editor.zoomToFit();
    setRecord(editor, { handle: null, name: `${name}${SHIBA_EXTENSION}`, dirty: true, untouched: false });
    toast(t('svg.opened', { name: file.name, count: result.report.objects }));
    reportSvgIssues(result.report);
    return true;
  } catch (error) {
    return fail(svgReason(error));
  }
}

/**
 * 把一段 SVG 拆成可以编辑的对象放进当前文档（拖进来、插入图片、粘贴 SVG 代码）：包成一个编组，名字是文件名；
 * at 是世界坐标，内容的中心放在那里；不给时按粘贴的规则找位置。放好以后选中它
 */
export async function insertSvg(
  editor: Editor,
  source: string | Uint8Array,
  name: string,
  at?: Point,
): Promise<boolean> {
  try {
    const { importSvg } = await import('./importers');
    const result = await importSvg(source, await svgOptions(editor, name));
    const fragment = documentFragment(result.document, result.assets, result.board, name);
    if (!fragment) throw new SvgImportError('empty');
    await pasteFragment(editor, fragment, at ? { kind: 'at', point: at } : { kind: 'auto' });
    reportSvgIssues(result.report);
    return true;
  } catch (error) {
    toast(t('svg.insertFailed', { name, reason: t(`file.reason.${svgReason(error)}`) }), 'error');
    return false;
  }
}

/**
 * 把一段 SVG 图标拆成可编辑对象，直接替换画布上的目标图形/原图标（等比调整尺寸并继承原轮廓与颜色）。
 * 如果目标在异步导入期间都被删掉了，就退回在 at 处直接插入
 */
export async function replaceSvg(
  editor: Editor,
  source: string | Uint8Array,
  name: string,
  targetIds: NodeId | readonly NodeId[],
  at?: Point,
): Promise<boolean> {
  try {
    const { importSvg } = await import('./importers');
    const result = await importSvg(source, await svgOptions(editor, name));
    const fragment = documentFragment(result.document, result.assets, result.board, name);
    if (!fragment) throw new SvgImportError('empty');
    const ids = (typeof targetIds === 'string' ? [targetIds] : targetIds).filter((id) => editor.store.has(id));
    if (ids.length > 0) {
      await replaceNodesWithFragment(editor, ids, fragment);
    } else {
      await pasteFragment(editor, fragment, at ? { kind: 'at', point: at } : { kind: 'auto' });
    }
    reportSvgIssues(result.report);
    return true;
  } catch (error) {
    toast(t('svg.insertFailed', { name, reason: t(`file.reason.${svgReason(error)}`) }), 'error');
    return false;
  }
}

export async function insertSvgFile(editor: Editor, file: File, at?: Point): Promise<boolean> {
  const name = svgBaseName(file.name || t('node.group'));
  if (file.size > MAX_SVG_BYTES) {
    toast(t('svg.insertFailed', { name, reason: t('file.reason.svgTooLarge') }), 'error');
    return false;
  }
  return insertSvg(editor, new Uint8Array(await file.arrayBuffer()), name, at);
}

/**
 * 把一个 PSD 转成文档装进编辑器：一个画板，像素图层是图片、文字图层是文字、形状图层是路径，图层组变成编组
 * （#70、#198，见 io 的 psd/import.ts）。
 * 和 PDF 一样是一份还没保存的新文档
 */
async function loadPsd(editor: Editor, file: File, preloadedBytes?: Uint8Array): Promise<boolean> {
  const fail = (reason: string): false => {
    toast(t('file.openFailed', { reason: t(`file.reason.${reason}`) }), 'error');
    return false;
  };
  if (file.size > MAX_PSD_BYTES) return fail('psdTooLarge');
  const progress = busyToast(t('psd.opening'));
  try {
    const { importPsd } = await import('./importers');
    // 文字图层的字体本机有就直接用，没有的保留原名（同打开 PPTX）
    const result = await importPsd(preloadedBytes ?? new Uint8Array(await file.arrayBuffer()), {
      fonts: PDF_FONTS,
      ...(await fontOptions(editor)),
    });
    editor.setTool('select');
    editor.assets.replaceAll(result.assets);
    editor.store.load(result.document);
    editor.zoomToFit();
    setRecord(editor, {
      handle: null,
      name: `${file.name.replace(/\.ps[db]$/i, '')}${SHIBA_EXTENSION}`,
      dirty: true,
      untouched: false,
    });
    progress.close();
    const { report } = result;
    toast(t('psd.opened', { name: file.name, count: report.layers }));
    const issues = (Object.keys(report.issues) as (keyof typeof report.issues)[])
      .filter((key) => report.issues[key] > 0)
      .map((key) => t(`psd.issue.${key}`, { count: report.issues[key] }));
    if (issues.length > 0) toast(t('pdf.lossy', { items: issues.join(t('pdf.separator')) }), 'warning');
    return true;
  } catch (error) {
    progress.close();
    const reason = error instanceof PsdImportError ? error.reason : 'failed';
    if (reason === 'failed' || reason === 'invalid') console.error(error);
    return fail(`psd${reason[0]!.toUpperCase()}${reason.slice(1)}`);
  }
}

/**
 * 尝试从兼容格式（.ai / .pdf / .svg / .pptx / .psd）中提取本应用保存时内嵌的 .shiba 源数据。
 * 若校验通过，则直接无损还原完整文档并保留原文件句柄（后续按 Ctrl+S 直接写回原格式）；否则返回 false 退回常规导入。
 */
async function tryLoadEmbeddedShiba(
  editor: Editor,
  file: File,
  from: SaveHandle | null,
  bytes: Uint8Array,
  extract: (data: Uint8Array) => Uint8Array | null,
): Promise<Uint8Array | null | false> {
  const embedded = extract(bytes);
  if (!embedded) return false;
  try {
    const parsed = unpackShiba(embedded);
    editor.setTool('select');
    editor.assets.replaceAll(parsed.assets);
    editor.store.load(parsed.document);
    editor.zoomToFit();
    setRecord(editor, { handle: from, name: file.name, dirty: false, untouched: false });
    return parsed.thumbnail ?? null;
  } catch (error) {
    console.warn('[shiba] 内嵌的源数据校验未通过，退回常规格式导入', error);
    return false;
  }
}

/**
 * 按文件类型打开。from 是文件选择框给的句柄：
 * - .shiba 以及由本应用保存、带有完好内嵌源数据的 .ai / .pdf / .svg / .pptx / .psd 会保留句柄，保存时直接写回原格式；
 * - 外部软件创建的文件转换成新文档打开，不绑定句柄，避免直接覆盖原文件。
 * 有句柄、打开成功时记进"打开最近"。返回打开成功没有
 */
async function loadFile(editor: Editor, file: File, from: SaveHandle | null): Promise<boolean> {
  // .ai 先认：有的系统把它报成 PDF 类型，按 .ai 走才有对得上的提示
  if (isAiFile(file) || isPdfFile(file)) {
    const kind = isAiFile(file) ? 'ai' : 'pdf';
    if (file.size <= MAX_PDF_BYTES) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const embedded = await tryLoadEmbeddedShiba(editor, file, from, bytes, extractShibaFromPdf);
      if (embedded !== false) {
        if (from) void rememberOpened(editor, from, embedded);
        return true;
      }
      const ok = await loadPdf(editor, file, kind, bytes);
      if (ok && from) void rememberOpened(editor, from, null);
      return ok;
    }
    return loadPdf(editor, file, kind);
  }
  if (isPptxFile(file)) {
    if (file.size <= MAX_PPTX_BYTES) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const embedded = await tryLoadEmbeddedShiba(editor, file, from, bytes, extractShibaFromPptx);
      if (embedded !== false) {
        if (from) void rememberOpened(editor, from, embedded);
        return true;
      }
      const ok = await loadPptx(editor, file, bytes);
      if (ok && from) void rememberOpened(editor, from, null);
      return ok;
    }
    return loadPptx(editor, file);
  }
  if (isPsdFile(file)) {
    if (file.size <= MAX_PSD_BYTES) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const embedded = await tryLoadEmbeddedShiba(editor, file, from, bytes, extractShibaFromPsd);
      if (embedded !== false) {
        if (from) void rememberOpened(editor, from, embedded);
        return true;
      }
      const ok = await loadPsd(editor, file, bytes);
      if (ok && from) void rememberOpened(editor, from, null);
      return ok;
    }
    return loadPsd(editor, file);
  }
  if (isSvgFile(file)) {
    if (file.size <= MAX_PDF_BYTES) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const embedded = await tryLoadEmbeddedShiba(editor, file, from, bytes, extractShibaFromSvg);
      if (embedded !== false) {
        if (from) void rememberOpened(editor, from, embedded);
        return true;
      }
      const ok = await loadSvg(editor, file, bytes);
      if (ok && from) void rememberOpened(editor, from, null);
      return ok;
    }
    return loadSvg(editor, file);
  }
  const loaded = await loadShiba(editor, file, from);
  if (loaded !== false && from) void rememberOpened(editor, from, loaded);
  return loaded !== false;
}

/**
 * 打开的文件记进"打开最近"，带上封面的缩略图：.shiba 文件里带着的直接用；
 * PDF、.ai、PPTX、PSD 和以前存的 .shiba 文件没有，先记下来（沿用这个文件上次的缩略图），画好封面再补上
 */
async function rememberOpened(editor: Editor, from: RecentHandle, embedded: Uint8Array | null): Promise<void> {
  if (embedded) return rememberRecentFile(from, pngBlob(embedded));
  await rememberRecentFile(from);
  const drawn = await coverThumbnail(editor);
  if (drawn) await setRecentThumbnail(from, pngBlob(drawn));
}

function pngBlob(bytes: Uint8Array): Blob {
  return new Blob([toBuffer(bytes)], { type: 'image/png' });
}

/** 能不能记住最近打开的文件（浏览器要有文件系统访问接口；桌面版总是能） */
export function supportsRecentFiles(): boolean {
  return !!picker.showOpenFilePicker || desktopBridge() !== null;
}

/** 打开文件到标签页：已打开的直接切过去；否则复用未改过的空白标签或新建一个标签加载，加载失败时自动收起新建的标签 */
async function openIntoTab(
  editor: Editor,
  from: SaveHandle | null,
  getFile: () => Promise<File | null>,
): Promise<boolean> {
  if (!tabOpener) {
    const file = await getFile();
    return file ? loadFile(editor, file, from) : false;
  }
  if (from && (await tabOpener.focusIfOpen(from))) return true;
  const file = await getFile();
  if (!file) return false;
  const target = tabOpener.acquireTarget(editor);
  const ok = await loadFile(target.editor, file, from);
  if (!ok) target.cancel();
  return ok;
}

/**
 * 打开最近的一个文件（文件菜单的"打开最近"、新建对话框里的"最近打开"）：先要读写的权限（浏览器会问一下），
 * 文件已经不在了时提示并从列表里去掉。要在用户点的那一下里调用。返回打开了没有
 */
export async function openRecentFile(editor: Editor, recent: RecentFile): Promise<boolean> {
  if (!tabOpener && !confirmDiscard(editor)) return false;
  return openIntoTab(editor, recent.handle as SaveHandle, async () => {
    if (!(await ensurePermission(recent.handle))) {
      toast(t('file.recentDenied', { name: recent.name }), 'error');
      return null;
    }
    try {
      return await recent.handle.getFile();
    } catch (error) {
      console.warn(error);
      toast(t('file.recentMissing', { name: recent.name }), 'error');
      void forgetRecentFile(recent.handle);
      return null;
    }
  });
}

/**
 * 打开桌面版里的一个文件：系统交过来的（双击 .shiba、拖到图标上），或者在系统的"打开"对话框里选的。
 * ask 为 false 时不再问要不要丢掉没保存的修改（调用的地方问过了）
 */
export async function openDesktopFile(editor: Editor, picked: DesktopFile, ask = true): Promise<void> {
  if (ask && !tabOpener && !confirmDiscard(editor)) return;
  const from = desktopHandle(picked);
  await openIntoTab(editor, from, async () => {
    try {
      return await from.getFile();
    } catch (error) {
      console.warn(error);
      toast(t('file.recentMissing', { name: picked.name }), 'error');
      return null;
    }
  });
}

export async function openDocument(editor: Editor): Promise<void> {
  if (!tabOpener && !confirmDiscard(editor)) return;
  try {
    const desktop = desktopBridge();
    if (desktop) {
      const picked = await desktop.pickOpenFile();
      if (picked) await openDesktopFile(editor, picked, false);
      return;
    }
    if (picker.showOpenFilePicker) {
      const [picked] = await picker.showOpenFilePicker({ types: OPEN_TYPES, multiple: false });
      if (picked) await openIntoTab(editor, picked, () => picked.getFile());
      return;
    }
    const [file] = await pickFiles(
      [SHIBA_EXTENSION, PDF_EXTENSION, AI_EXTENSION, PPTX_EXTENSION, ...PSD_EXTENSIONS, ...SVG_EXTENSIONS].join(','),
      false,
    );
    if (file) await openIntoTab(editor, null, async () => file);
  } catch (error) {
    if (!isAbort(error)) throw error;
  }
}

/** 打开一个拖进窗口的文档：.shiba，或者转换成新文档的 PDF、.ai、PPTX、PSD */
export async function openDroppedDocument(editor: Editor, file: File): Promise<void> {
  if (!tabOpener && !confirmDiscard(editor)) return;
  await openIntoTab(editor, null, async () => file);
}

/**
 * 把当前文档打成 .shiba 文件，带一张封面的缩略图（长边 TEMPLATE_THUMB 像素）。
 * 文档在画缩略图之前就取好，画的时候用户接着改也不会存进半截的状态
 */
async function buildFile(editor: Editor): Promise<{ bytes: Uint8Array; thumbnail: Uint8Array | null }> {
  // 只写入文档实际引用的图片：撤销掉的、换掉的图片不占文件体积
  const referenced = referencedAssetIds(editor.store);
  const document = editor.store.toJSON();
  const assets = editor.assets.all().filter((asset) => referenced.has(asset.meta.id));
  const thumbnail = await coverThumbnail(editor);
  return { bytes: packShiba({ document, assets, ...(thumbnail ? { thumbnail } : {}) }), thumbnail };
}

/** 封面的缩略图（PNG）。画不出来（没有画板、浏览器编码失败）时是 null，文件照样存 */
async function coverThumbnail(editor: Editor): Promise<Uint8Array | null> {
  try {
    const cover = coverOf(editor.store);
    if (!cover) return null;
    await editor.fontsReady(cover);
    const bitmap = editor.renderThumbnail(cover, TEMPLATE_THUMB, TEMPLATE_THUMB, COVER_OPTIONS);
    const blob = bitmap ? await bitmapToPng(bitmap) : null;
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  } catch (error) {
    console.warn('[shiba] 封面缩略图没画出来', error);
    return null;
  }
}

async function writeTo(target: SaveHandle, bytes: Uint8Array): Promise<void> {
  const writable = await target.createWritable();
  await writable.write(toBuffer(bytes));
  await writable.close();
}

class NoContentSaveError extends Error {}

/** 选文档存到哪（支持 .shiba / .ai / .pdf / .svg / .psd / .pptx）：桌面版用系统存储框，浏览器用文件系统访问接口。没有时返回 null */
async function pickSaveTarget(suggested: string): Promise<SaveHandle | null> {
  const desktop = desktopBridge();
  if (desktop) {
    const picked = await desktop.pickSaveFile(suggested);
    if (!picked) throw new DOMException('cancelled', 'AbortError');
    return desktopHandle(picked);
  }
  if (!picker.showSaveFilePicker) return null;
  return picker.showSaveFilePicker({ suggestedName: suggested, types: savePickerTypesFor(suggested) });
}

/** 兼容格式保存时要写进页面的节点：优先所有画板，没有画板时取画布上顶层可见对象 */
function saveRootsOf(editor: Editor): NodeId[] {
  const boards = exportOrder(editor.store);
  if (boards.length > 0) return boards;
  return editor.store
    .children(editor.store.root.id)
    .filter((node) => node.visible)
    .map((node) => node.id);
}

/**
 * 按目标格式序列化文档：
 * - .shiba：直接打包；
 * - .ai / .pdf / .svg / .psd / .pptx：写出目标软件可直接打开编辑的画面与图层，同时嵌入完整 .shiba 源数据，
 *   之后在 ShibaDesign 里再次打开时能无损还原全部可编辑特性。
 */
async function buildSavedFile(
  editor: Editor,
  format: SaveFormat,
  fileName: string,
): Promise<{ bytes: Uint8Array; thumbnail: Uint8Array | null; mime: string; singleBoardFormat?: boolean }> {
  const built = await buildFile(editor);
  const info = saveFormatInfo(format);
  if (format === 'shiba') {
    return { bytes: built.bytes, thumbnail: built.thumbnail, mime: info.mime };
  }
  const title = fileName.replace(/\.(shiba|pdf|ai|pptx|ps[db]|svg)$/i, '') || t('file.untitled');
  const busy = busyToast(t('file.savingFormat', { format: info.label }));
  try {
    if (format === 'ai') {
      const roots = saveRootsOf(editor);
      if (roots.length === 0) throw new NoContentSaveError();
      const bytes = await editor.exportPdf(roots, { title, layers: true, shibaSource: built.bytes });
      return { bytes, thumbnail: built.thumbnail, mime: info.mime };
    }
    if (format === 'pdf') {
      const roots = saveRootsOf(editor);
      if (roots.length === 0) throw new NoContentSaveError();
      const bytes = await editor.exportPdf(roots, {
        title,
        ...pdfExtras(editor, roots),
        shibaSource: built.bytes,
      });
      return { bytes, thumbnail: built.thumbnail, mime: info.mime };
    }
    if (format === 'pptx') {
      const roots = saveRootsOf(editor);
      if (roots.length === 0) throw new NoContentSaveError();
      const bytes = await editor.exportPptx(roots, { title, shibaSource: built.bytes });
      return { bytes, thumbnail: built.thumbnail, mime: info.mime };
    }
    if (format === 'svg') {
      const boards = exportOrder(editor.store);
      const board = editor.activeArtboard ?? (boards[0] ? editor.store.get(boards[0]) : undefined);
      let rawSvg: string;
      if (board?.type === 'artboard') {
        rawSvg = await editor.exportSvg(board.id, { text: 'text', title });
      } else {
        const roots = saveRootsOf(editor);
        if (roots.length === 0) throw new NoContentSaveError();
        rawSvg = await editor.exportSvgNodes(roots, { text: 'text', title });
      }
      const bytes = new TextEncoder().encode(embedShibaInSvg(rawSvg, built.bytes));
      return {
        bytes,
        thumbnail: built.thumbnail,
        mime: info.mime,
        singleBoardFormat: boards.length > 1,
      };
    }
    // psd
    const boards = exportOrder(editor.store);
    const board = editor.activeArtboard ?? (boards[0] ? editor.store.get(boards[0]) : undefined);
    if (board?.type !== 'artboard') throw new NoContentSaveError();
    const bytes = await editor.exportPsd(board.id, { scale: 1, shibaSource: built.bytes });
    return {
      bytes,
      thumbnail: built.thumbnail,
      mime: info.mime,
      singleBoardFormat: boards.length > 1,
    };
  } finally {
    busy.close();
  }
}

/** 降级浏览器（无系统保存框）按用户选定的文件名和格式下载保存 */
export async function saveDocumentAsFormat(editor: Editor, baseName: string, format: SaveFormat): Promise<void> {
  const info = saveFormatInfo(format);
  const name = `${fileSafe(baseName)}${info.extension}`;
  try {
    const built = await buildSavedFile(editor, format, name);
    download(name, built.bytes, built.mime);
    setRecord(editor, { handle: null, name, dirty: false, untouched: false });
    toast(t('file.downloaded', { name }));
    if (built.singleBoardFormat) toast(t('file.savedMultiBoardNote', { format: format.toUpperCase() }));
  } catch (error) {
    if (error instanceof NoContentSaveError) {
      toast(t('file.noArtboards'), 'error');
      return;
    }
    console.error(error);
    toast(t('file.saveFailed'), 'error');
  }
}

export async function saveDocumentAs(editor: Editor): Promise<void> {
  const rec = recordOf(editor);
  const suggested = rec.state.name ?? `${t('file.untitled')}${SHIBA_EXTENSION}`;
  // 浏览器不支持系统文件保存框时，弹出内置"另存为"对话框让用户选格式
  if (!desktopBridge() && !picker.showSaveFilePicker && saveAsFallbackOpener) {
    saveAsFallbackOpener(suggested);
    return;
  }
  try {
    // 先弹保存框（浏览器里要在用户点击的那一下里弹），选好了再按目标格式打包
    const target = await pickSaveTarget(suggested);
    if (target) {
      const format = saveFormatOf(target.name);
      const built = await buildSavedFile(editor, format, target.name);
      await writeTo(target, built.bytes);
      setRecord(editor, { handle: target, name: target.name, dirty: false, untouched: false });
      void rememberRecentFile(target, built.thumbnail ? pngBlob(built.thumbnail) : null);
      toast(t('file.saved', { name: target.name }));
      if (built.singleBoardFormat) toast(t('file.savedMultiBoardNote', { format: format.toUpperCase() }));
      return;
    }
    const format = saveFormatOf(suggested);
    const built = await buildSavedFile(editor, format, suggested);
    download(suggested, built.bytes, built.mime);
    setRecord(editor, { name: suggested, dirty: false, untouched: false });
    toast(t('file.downloaded', { name: suggested }));
  } catch (error) {
    if (isAbort(error)) return;
    if (error instanceof NoContentSaveError) {
      toast(t('file.noArtboards'), 'error');
      return;
    }
    console.error(error);
    toast(t('file.saveFailed'), 'error');
  }
}

export async function saveDocument(editor: Editor): Promise<void> {
  const rec = recordOf(editor);
  if (!rec.handle) return saveDocumentAs(editor);
  const target = rec.handle;
  const format = saveFormatOf(target.name);
  try {
    const built = await buildSavedFile(editor, format, target.name);
    await writeTo(target, built.bytes);
    setRecord(editor, { dirty: false, untouched: false });
    // 存回原文件：最近文件里这一条换上新的缩略图，排到最前面
    void rememberRecentFile(target, built.thumbnail ? pngBlob(built.thumbnail) : null);
    toast(t('file.saved', { name: target.name }));
  } catch (error) {
    if (isAbort(error)) return;
    if (error instanceof NoContentSaveError) {
      toast(t('file.noArtboards'), 'error');
      return;
    }
    console.error(error);
    toast(t('file.saveFailed'), 'error');
  }
}

// ───────────── 导出 ─────────────

export type ImageFormat = 'png' | 'jpeg';

/**
 * PNG → JPEG，用浏览器自己的编码器（渲染引擎的默认构建里没有 JPEG 编码器）。
 * JPEG 没有透明，透明的地方垫成白色，不然会变成黑色。编码失败时返回 null
 */
async function pngToJpeg(png: Uint8Array, quality: number): Promise<Uint8Array | null> {
  try {
    const bitmap = await createImageBitmap(new Blob([toBuffer(png)], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    return new Uint8Array(await blob.arrayBuffer());
  } catch (error) {
    console.error(error);
    return null;
  }
}

/** 导出 PNG 或 JPEG 时导出什么：选中了对象就导出它们（几个合成一张），否则导出当前画板 */
export function imageExportIds(editor: Editor): NodeId[] {
  const selected = selectionExportIds(editor);
  if (selected.length > 0) return selected;
  const board = editor.activeArtboard;
  return board ? [board.id] : [];
}

/** 估算当前 PNG / JPEG 导出结果的像素尺寸与字节大小 */
export async function estimateImageExport(
  editor: Editor,
  format: ImageFormat,
  scale: number,
  quality = DEFAULT_JPEG_QUALITY,
): Promise<{ width: number; height: number; bytes: number } | null> {
  const ids = imageExportIds(editor);
  if (ids.length === 0) return null;
  const png = await editor.exportPngNodes(ids, scale);
  if (!png) return null;
  const size = pngSize(png);
  if (!size) return null;
  const bytes = format === 'jpeg' ? await pngToJpeg(png, jpegQuality({ quality })) : png;
  if (!bytes) return null;
  return { width: size.width, height: size.height, bytes: bytes.length };
}

/** 统计文档里通过“导出设置”面板配置了多少对象与导出任务，以及总画板数/幻灯片数 */
export function exportDocumentSummary(editor: Editor): {
  artboards: number;
  slides: number;
  batchNodes: number;
  batchJobs: number;
} {
  const { store } = editor;
  let batchNodes = 0;
  let batchJobs = 0;
  for (const node of store.all()) {
    const count = node.exports?.length ?? 0;
    if (count > 0) {
      batchNodes++;
      batchJobs += count;
    }
  }
  return {
    artboards: exportOrder(store, false).length,
    slides: playableSlides(editor).length,
    batchNodes,
    batchJobs,
  };
}

/**
 * 导出 PNG 或 JPEG：选中了对象就导出它们，几个对象合成一张，画面正好框住它们；没选中时导出当前画板。
 * @param quality JPEG 的压缩质量（1～100），省略时用默认的 92
 */
export async function exportImage(
  editor: Editor,
  format: ImageFormat,
  scale: number,
  quality = DEFAULT_JPEG_QUALITY,
): Promise<void> {
  const ids = imageExportIds(editor);
  if (ids.length === 0) return;
  const png = await editor.exportPngNodes(ids, scale);
  const bytes = png && format === 'jpeg' ? await pngToJpeg(png, jpegQuality({ quality })) : png;
  if (!bytes) {
    toast(t('file.exportFailed'), 'error');
    return;
  }
  const single = ids.length === 1 ? editor.store.get(ids[0]!) : undefined;
  const base = single ? displayName(single, t) : documentTitle(editor);
  const extension = format === 'jpeg' ? 'jpg' : 'png';
  const name = `${fileSafe(base)}${scale === 1 ? '' : `@${scale}x`}.${extension}`;
  try {
    if (picker.showSaveFilePicker) {
      const types = format === 'jpeg' ? JPEG_TYPES : PNG_TYPES;
      const out = await picker.showSaveFilePicker({ suggestedName: name, types });
      await writeTo(out, bytes);
      toast(t('file.exported', { name: out.name }));
      return;
    }
    download(name, bytes, format === 'jpeg' ? 'image/jpeg' : 'image/png');
    toast(t('file.exported', { name }));
  } catch (error) {
    if (isAbort(error)) return;
    console.error(error);
    toast(t('file.saveFailed'), 'error');
  }
}

/** 导出的网页里内嵌的音频超过这么多字节时提示（#206） */
export const LARGE_AUDIO_BYTES = 10 * 1024 * 1024;

/**
 * 音频整个内嵌进网页（data: 地址，还要再大三分之一）：很大的音乐会让文件大很多、手机上打开慢。超过 LARGE_AUDIO_BYTES 时提示一句，
 * 说怎么变小（剪短、换成压缩过的格式）。照样导出
 */
function warnLargeAudio(bytes: number): void {
  if (bytes <= LARGE_AUDIO_BYTES) return;
  toast(t('file.largeAudio', { size: Math.round(bytes / 1024 / 1024) }), 'warning');
}

/**
 * 把演示稿导出成一个可以独立播放的 HTML 文件：图片和播放器都内嵌在文件里，
 * 断网也能播，发给别人双击就能打开。
 */
export async function exportHtml(editor: Editor): Promise<void> {
  const title = documentTitle(editor);
  const compiled = await compilePresentation(editor, 'export', title);
  if (compiled.data.slides.length === 0) {
    toast(t('present.empty'), 'error');
    return;
  }
  warnLargeAudio(compiled.audioBytes);
  const bytes = new TextEncoder().encode(buildPresentationHtml(compiled.data));
  const name = `${title}.html`;
  try {
    if (picker.showSaveFilePicker) {
      const out = await picker.showSaveFilePicker({ suggestedName: name, types: HTML_TYPES });
      await writeTo(out, bytes);
      toast(t('file.exported', { name: out.name }));
      return;
    }
    download(name, bytes, 'text/html');
    toast(t('file.exported', { name }));
  } catch (error) {
    if (isAbort(error)) return;
    console.error(error);
    toast(t('file.saveFailed'), 'error');
  }
}

/**
 * 发到手机上看：和导出 HTML 是同一个网页文件（播放器和图片都在里面，不用联网）。
 * 浏览器能分享文件时（Mac 上的 Chrome、Safari 能隔空投送，手机上的浏览器能发到别的 App）弹出系统的分享，
 * 不能时下载下来，提示自己发到手机上。分享要用户刚点过（编译太久时浏览器会拒绝），被拒绝时也改成下载
 */
export async function sendToPhone(editor: Editor): Promise<void> {
  const title = documentTitle(editor);
  const compiled = await compilePresentation(editor, 'export', title);
  if (compiled.data.slides.length === 0) {
    toast(t('present.empty'), 'error');
    return;
  }
  warnLargeAudio(compiled.audioBytes);
  const bytes = new TextEncoder().encode(buildPresentationHtml(compiled.data));
  const name = `${title}.html`;
  const file = new File([toBuffer(bytes)], name, { type: 'text/html' });
  const nav = navigator as Navigator & { canShare?: (data: ShareData) => boolean };
  if (typeof nav.share === 'function' && nav.canShare?.({ files: [file] })) {
    try {
      await nav.share({ files: [file], title });
      toast(t('file.sentToPhone'));
      return;
    } catch (error) {
      if (isAbort(error)) return;
      console.warn('[shiba] 分享不了，改成下载', error);
    }
  }
  download(name, bytes, 'text/html');
  toast(t('file.phoneDownloaded', { name }));
}

/** 导出全部画板时的顺序：先是幻灯片（按播放顺序），再是其余的画板 */
function exportOrder(store: DocStore, skipHidden = false): NodeId[] {
  const ordered = slides(store)
    .filter((board) => !skipHidden || !board.deck?.skip)
    .map((board) => board.id);
  const rest = artboards(store)
    .filter((board) => board.deck === null)
    .map((board) => board.id);
  return [...ordered, ...rest];
}

/** 文档里有没有隐藏的幻灯片（文件菜单里这时多一项"导出 PDF（不含隐藏的幻灯片）"） */
export function hasHiddenSlides(store: DocStore): boolean {
  return slides(store).some((board) => board.deck?.skip === true);
}

/**
 * 导出 PDF 的书签、标签这些附加信息：每页一个书签（页面的名字，幻灯片按节分组）、无障碍标签，
 * 文档的语言（有中文时是 zh-CN，否则 en）
 */
function pdfExtras(
  editor: Editor,
  pages: readonly NodeId[],
): Pick<PdfExportOptions, 'bookmarks' | 'tagged' | 'language'> {
  const { store } = editor;
  // 节从有名字的那一页开始，接着往后的页都属于它，直到下一个有名字的节
  const sections = new Map<NodeId, string | undefined>();
  let section: string | undefined;
  for (const slide of slides(store)) {
    if (slide.deck?.section) section = slide.deck.section;
    sections.set(slide.id, section);
  }
  const bookmarks = pages.map((id) => {
    const node = store.get(id);
    if (!node) return null;
    const name = sections.get(id);
    return { title: displayName(node, t), ...(name ? { section: name } : {}) };
  });
  const cjk = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/;
  const hasCjk = [...store.all()].some((node) => node.type === 'text' && cjk.test(node.text));
  return { bookmarks, tagged: true, language: hasCjk ? 'zh-CN' : 'en' };
}

export interface PdfExportTargets {
  all: number;
  playable: number;
  current: string | null;
  selection: number;
  hasHidden: boolean;
}

/** 导出 PDF 时有哪些可选目标：画板数量、当前画板名、选中对象数量、有没有隐藏幻灯片 */
export function pdfExportTargets(editor: Editor): PdfExportTargets {
  const { store } = editor;
  const all = exportOrder(store, false).length;
  const playable = exportOrder(store, true).length;
  const active = editor.activeArtboard;
  return {
    all,
    playable,
    current: active ? displayName(active, t) : null,
    selection: selectionExportIds(editor).length,
    hasHidden: hasHiddenSlides(store),
  };
}

/** 按用户的范围选择决定导出哪些页面（画板或选中的对象） */
export function resolvePdfPages(editor: Editor, choice: PdfExportChoice): NodeId[] {
  const { store } = editor;
  if (choice.scope === 'current') {
    const active = editor.activeArtboard;
    return active ? [active.id] : [];
  }
  if (choice.scope === 'selection') {
    return selectionExportIds(editor);
  }
  const all = exportOrder(store, choice.scope === 'all' && choice.skipHidden);
  if (choice.scope === 'range') {
    const parsed = parsePageRange(choice.pageRange, all.length);
    if (!parsed.ok) return [];
    return parsed.indices.map((i) => all[i]!);
  }
  return all;
}

/**
 * PDF/X 的印刷条件：让用户选印刷厂给的色彩配置文件（.icc / .icm），要是输出设备（打印机）类的 CMYK、RGB 或灰度配置文件。
 * 我们不随应用带印刷用的配置文件（版权、而且印刷条件因厂而异）
 */
export async function pickPdfIccProfile(): Promise<
  { status: 'ok'; intent: PdfOutputIntent; fileName: string } | { status: 'invalid' } | { status: 'cancelled' }
> {
  const [file] = await pickFiles('.icc,.icm', false);
  if (!file) return { status: 'cancelled' };
  const profile = new Uint8Array(await file.arrayBuffer());
  const intent = parseIccProfile(profile, file.name);
  if (!intent) return { status: 'invalid' };
  return { status: 'ok', intent, fileName: file.name };
}

/** 按指定选项渲染 PDF 字节（正式导出与对话框内估算文件大小共用） */
async function renderPdfBytes(
  editor: Editor,
  pages: readonly NodeId[],
  choice: PdfExportChoice,
  title: string,
  outputIntent?: PdfOutputIntent,
): Promise<Uint8Array> {
  const extras = pdfExtras(editor, pages);
  let shibaSource: Uint8Array | undefined;
  if (choice.embedSource && choice.standard === 'standard') {
    shibaSource = (await buildFile(editor)).bytes;
  }
  const options = buildPdfExportOptions(choice, {
    title,
    bookmarks: extras.bookmarks,
    language: extras.language,
    outputIntent,
    shibaSource,
  });
  return editor.exportPdf(pages, options);
}

/** 估算按当前选项导出的 PDF 大小（字节）；没有可导出的页时返回 null */
export async function estimatePdfBytes(
  editor: Editor,
  choice: PdfExportChoice,
  outputIntent?: PdfOutputIntent,
): Promise<{ pages: number; bytes: number } | null> {
  const pages = resolvePdfPages(editor, choice);
  if (pages.length === 0) return null;
  const bytes = await renderPdfBytes(editor, pages, choice, documentTitle(editor), outputIntent);
  return { pages: pages.length, bytes: bytes.length };
}

/**
 * 导出 PDF：按用户选定的范围、格式标准（标准 PDF / PDF/A-2b / PDF/X-4）、纸张尺寸、出血与裁切标记、
 * 图片压缩与分辨率、文字转轮廓等选项写出。
 * 能直接写文件的浏览器先选好保存位置再导出：导出要取字体文件、压缩图片，可能要好几秒，
 * 而选择保存位置的对话框只能在用户刚点过按钮时弹出。
 */
export async function exportPdf(
  editor: Editor,
  choice: PdfExportChoice = DEFAULT_PDF_CHOICE,
  outputIntent?: PdfOutputIntent,
): Promise<void> {
  const pages = resolvePdfPages(editor, choice);
  if (pages.length === 0) {
    toast(t(choice.scope === 'selection' ? 'file.nothingSelected' : 'file.noArtboards'), 'error');
    return;
  }
  const title = documentTitle(editor);
  const singleNode = pages.length === 1 && choice.scope !== 'all' ? editor.store.get(pages[0]!) : undefined;
  const baseName = fileSafe(singleNode ? displayName(singleNode, t) : title);
  const name = `${baseName}.pdf`;
  let out: SaveHandle | null = null;
  try {
    if (picker.showSaveFilePicker) out = await picker.showSaveFilePicker({ suggestedName: name, types: PDF_TYPES });
  } catch (error) {
    if (isAbort(error)) return;
    console.error(error);
  }

  const busy = busyToast(t('file.exportingPdf', { count: pages.length }));
  let bytes: Uint8Array;
  try {
    bytes = await renderPdfBytes(editor, pages, choice, title, outputIntent);
  } catch (error) {
    console.error(error);
    busy.close();
    toast(t('file.exportPdfFailed'), 'error');
    return;
  }
  busy.close();
  try {
    if (out) {
      await writeTo(out, bytes);
      toast(t('file.exported', { name: out.name }));
      return;
    }
    download(name, bytes, PDF_MIME);
    toast(t('file.exported', { name }));
  } catch (error) {
    if (isAbort(error)) return;
    console.error(error);
    toast(t('file.saveFailed'), 'error');
  }
}

/**
 * 导出 Adobe Illustrator (.ai)：基于矢量 PDF 导出，加上 OCG 图层结构（顶层编组/画框和隐藏图层各自成为命名图层）。
 */
export async function exportAi(editor: Editor): Promise<void> {
  const pages = exportOrder(editor.store);
  if (pages.length === 0) {
    toast(t('file.noArtboards'), 'error');
    return;
  }
  const title = documentTitle(editor);
  const name = `${fileSafe(title)}${AI_EXTENSION}`;
  await saveExported(
    name,
    AI_TYPES,
    AI_MIME,
    t('file.exportingAi', { count: pages.length }),
    () => editor.exportPdf(pages, { title, layers: true }),
    t('file.exportAiFailed'),
  );
}

/**
 * 导出静态 PowerPoint (.pptx)：保留隐藏幻灯片标志（show="0"）和演讲者备注。
 */
export async function exportPptx(editor: Editor): Promise<void> {
  const pages = exportOrder(editor.store);
  if (pages.length === 0) {
    toast(t('file.noArtboards'), 'error');
    return;
  }
  const title = documentTitle(editor);
  const name = `${fileSafe(title)}${PPTX_EXTENSION}`;
  await saveExported(
    name,
    PPTX_TYPES,
    PPTX_MIME,
    t('file.exportingPptx', { count: pages.length }),
    () => editor.exportPptx(pages, { title }),
    t('file.exportPptxFailed'),
  );
}

export interface PsdExportChoice {
  scope: 'current' | 'all';
  scale: 1 | 2;
}

/** 导出 PSD 时有哪些可选：当前画板叫什么、一共有几个画板 */
export function psdExportTargets(editor: Editor): { current: string | null; all: number } {
  const active = editor.activeArtboard;
  return {
    current: active ? displayName(active, t) : null,
    all: exportOrder(editor.store).length,
  };
}

/**
 * 导出 PSD：单个画板直接保存为 .psd；多个画板打包为 ZIP（选了"存到文件夹"时直接存进文件夹）。
 */
export async function exportPsd(editor: Editor, choice: PsdExportChoice): Promise<void> {
  const { store } = editor;
  const active = editor.activeArtboard;
  const boards = choice.scope === 'all' ? exportOrder(store) : active ? [active.id] : [];
  if (boards.length === 0) {
    toast(t('file.noArtboards'), 'error');
    return;
  }
  const nodeName = (id: NodeId): string => {
    const node = store.get(id);
    return fileSafe(node ? displayName(node, t) : t('file.untitled'));
  };
  const single = boards.length === 1;
  const name = single ? `${nodeName(boards[0]!)}.psd` : `${fileSafe(documentTitle(editor))}.zip`;
  const render = async (): Promise<{ name: string; bytes: Uint8Array }[]> => {
    const files: { name: string; bytes: Uint8Array }[] = [];
    for (const [index, id] of boards.entries()) {
      const bytes = await editor.exportPsd(id, { scale: choice.scale });
      const prefix = single ? '' : `${String(index + 1).padStart(String(boards.length).length, '0')} `;
      files.push({ name: `${prefix}${nodeName(id)}.psd`, bytes });
    }
    return files;
  };
  if (!single && (await exportToFolder(render, t('file.exportingPsd', { count: boards.length })))) return;
  await saveExported(
    name,
    single ? PSD_TYPES : ZIP_TYPES,
    single ? PSD_MIME : ZIP_MIME,
    t('file.exportingPsd', { count: boards.length }),
    async () => {
      const files = await render();
      return single ? files[0]!.bytes : zipFiles(files);
    },
    t('file.exportPsdFailed'),
  );
}

/** 当前文档的标题：文件名去掉扩展名 */
function documentTitle(editor: Editor): string {
  return (recordOf(editor).state.name ?? t('file.untitled')).replace(/\.(shiba|pdf|ai|pptx|ps[db]|svg)$/i, '');
}

/** 文件名里不能出现的字符换成下划线 */
function fileSafe(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim() || t('file.untitled');
}

export interface SvgExportChoice {
  /** selection：选中的对象，合成一个文件；current：当前画板；all：全部画板，打包成 ZIP */
  scope: 'selection' | 'current' | 'all';
  /** text：保留成文字（内嵌字体子集）；outline：转成轮廓 */
  text: 'text' | 'outline';
}

/** 导出"选中的对象"时导出哪些：选区里最外层的那些，按层序从下到上 */
/** 选中的对象里要导出的：只取最上层的（选了编组又选了组里的东西时只算编组）、看得见的，按从下到上的顺序 */
export function selectionExportIds(editor: Editor): NodeId[] {
  const { store } = editor;
  return sortByZOrder(store, topLevelOnly(store, editor.selection))
    .filter((node) => node.visible)
    .map((node) => node.id);
}

/** 导出 SVG 时有哪些可选：选中了几个对象、当前画板叫什么、一共有几个画板 */
export function svgExportTargets(editor: Editor): { selection: number; current: string | null; all: number } {
  const active = editor.activeArtboard;
  return {
    selection: selectionExportIds(editor).length,
    current: active ? displayName(active, t) : null,
    all: exportOrder(editor.store).length,
  };
}

/**
 * 导出 SVG：选中的对象合成一个文件；画板每个一个文件，导出全部画板时打包成一个 ZIP。
 * 要在用户点"导出"的那一下里调用：能直接写文件的浏览器先弹出保存位置的对话框，再慢慢导出
 */
export async function exportSvg(editor: Editor, choice: SvgExportChoice): Promise<void> {
  const { store } = editor;
  const nodeName = (id: NodeId): string => {
    const node = store.get(id);
    return fileSafe(node ? displayName(node, t) : t('file.untitled'));
  };
  if (choice.scope === 'selection') {
    const ids = selectionExportIds(editor);
    if (ids.length === 0) {
      toast(t('file.nothingSelected'), 'error');
      return;
    }
    const name = `${ids.length === 1 ? nodeName(ids[0]!) : fileSafe(documentTitle(editor))}.svg`;
    await saveExported(name, SVG_TYPES, SVG_MIME, t('file.exportingSvgSelection'), async () => {
      const title = ids.length === 1 ? displayName(store.get(ids[0]!)!, t) : documentTitle(editor);
      return new TextEncoder().encode(await editor.exportSvgNodes(ids, { text: choice.text, title }));
    });
    return;
  }

  const active = editor.activeArtboard;
  const boards = choice.scope === 'all' ? exportOrder(store) : active ? [active.id] : [];
  if (boards.length === 0) {
    toast(t('file.noArtboards'), 'error');
    return;
  }
  const single = boards.length === 1;
  const name = single ? `${nodeName(boards[0]!)}.svg` : `${fileSafe(documentTitle(editor))}.zip`;
  const render = async (): Promise<{ name: string; bytes: Uint8Array }[]> => {
    const encoder = new TextEncoder();
    const files: { name: string; bytes: Uint8Array }[] = [];
    for (const [index, id] of boards.entries()) {
      const node = store.get(id);
      const title = node ? displayName(node, t) : undefined;
      const svg = await editor.exportSvg(id, { text: choice.text, title });
      // 打包的文件名前面加上序号，解压出来按幻灯片的顺序排
      const prefix = single ? '' : `${String(index + 1).padStart(String(boards.length).length, '0')} `;
      files.push({ name: `${prefix}${nodeName(id)}.svg`, bytes: encoder.encode(svg) });
    }
    return files;
  };
  // 几张画板、选了"存到文件夹"：存进一个文件夹，不打 ZIP
  if (!single && (await exportToFolder(render, t('file.exportingSvg', { count: boards.length })))) return;
  await saveExported(
    name,
    single ? SVG_TYPES : ZIP_TYPES,
    single ? SVG_MIME : ZIP_MIME,
    t('file.exportingSvg', { count: boards.length }),
    async () => {
      const files = await render();
      return single ? files[0]!.bytes : zipFiles(files);
    },
  );
}

/** 导出图片填充用的原图（导入时的文件，没有任何调整）：存成原来的格式，文件名用导入时的名字 */
export async function exportOriginalImage(editor: Editor, node: SceneNode): Promise<void> {
  const fill = 'fill' in node && node.fill?.type === 'image' ? node.fill : null;
  if (!fill) return;
  const bytes = editor.assets.get(fill.assetId);
  const meta = editor.assets.meta(fill.assetId);
  if (!bytes || !meta) {
    toast(t('file.exportFailed'), 'error');
    return;
  }
  const extension = meta.mime.split('/')[1]?.replace('jpeg', 'jpg').replace('svg+xml', 'svg') ?? 'png';
  const base = meta.name ? meta.name.replace(/\.[^.]+$/, '') : fileSafe(displayName(node, t));
  const name = `${fileSafe(base)}.${extension}`;
  const types: PickerType[] = [{ description: extension.toUpperCase(), accept: { [meta.mime]: [`.${extension}`] } }];
  await saveExported(
    name,
    types,
    meta.mime,
    t('export.exporting', { count: 1 }),
    async () => bytes,
    t('file.exportFailed'),
  );
}

/** 一条导出设置导出成的文件内容；做不成时返回 null。PDF 也可以是画板以外的对象（按画出来的范围开一页） */
async function renderExport(editor: Editor, node: SceneNode, setting: ExportSetting): Promise<Uint8Array | null> {
  const title = displayName(node, t);
  switch (setting.format) {
    case 'png':
      return editor.exportPng(node.id, setting.scale);
    case 'jpeg': {
      const png = await editor.exportPng(node.id, setting.scale);
      return png ? pngToJpeg(png, jpegQuality(setting)) : null;
    }
    case 'svg': {
      const svg =
        node.type === 'artboard'
          ? await editor.exportSvg(node.id, { text: 'text', title })
          : await editor.exportSvgNodes([node.id], { text: 'text', title });
      return new TextEncoder().encode(svg);
    }
    case 'pdf':
      return editor.exportPdf([node.id], { title });
  }
}

const EXPORT_TYPES: Record<ExportSetting['format'], { types: PickerType[]; mime: string }> = {
  png: { types: PNG_TYPES, mime: 'image/png' },
  jpeg: { types: JPEG_TYPES, mime: 'image/jpeg' },
  svg: { types: SVG_TYPES, mime: SVG_MIME },
  pdf: { types: PDF_TYPES, mime: PDF_MIME },
};

// ───────────── 导出到文件夹、导出的预览 ─────────────

const FOLDER_KEY = 'shiba.exportToFolder';

/** 浏览器能不能把好几个文件直接存进一个文件夹（Chrome、Edge 有 showDirectoryPicker） */
export function supportsFolderExport(): boolean {
  return typeof picker.showDirectoryPicker === 'function';
}

/** 好几个文件时存进文件夹（而不是打成 ZIP）：用户在导出一节里选的，记在浏览器里 */
export function exportsToFolder(): boolean {
  try {
    return supportsFolderExport() && localStorage.getItem(FOLDER_KEY) === '1';
  } catch {
    return false;
  }
}

export function setExportsToFolder(on: boolean): void {
  try {
    if (on) localStorage.setItem(FOLDER_KEY, '1');
    else localStorage.removeItem(FOLDER_KEY);
  } catch {
    // 存不了就只在这次有效
  }
}

/** 一条导出设置导出来多大：字节数，位图还有像素大小。导出设置一节的预览用；做不成时 null */
export async function exportPreview(
  editor: Editor,
  node: SceneNode,
  setting: ExportSetting,
): Promise<{ bytes: number; width?: number; height?: number } | null> {
  if (setting.format === 'png' || setting.format === 'jpeg') {
    const png = await editor.exportPng(node.id, setting.scale);
    if (!png) return null;
    const size = pngSize(png);
    const bytes = setting.format === 'png' ? png : await pngToJpeg(png, jpegQuality(setting));
    return bytes ? { bytes: bytes.length, ...(size ?? {}) } : null;
  }
  const bytes = await renderExport(editor, node, setting);
  return bytes ? { bytes: bytes.length } : null;
}

/** 按导出设置把这些对象导出成一个个文件（文件名重名的加序号） */
async function renderJobs(
  editor: Editor,
  jobs: readonly { node: SceneNode; setting: ExportSetting }[],
): Promise<{ name: string; bytes: Uint8Array }[]> {
  const files: { name: string; bytes: Uint8Array }[] = [];
  const used = new Map<string, number>();
  for (const { node, setting } of jobs) {
    const bytes = await renderExport(editor, node, setting);
    if (!bytes) continue;
    let fileName = exportFileName(fileSafe(displayName(node, t)), setting);
    const seen = used.get(fileName) ?? 0;
    used.set(fileName, seen + 1);
    if (seen > 0) fileName = fileName.replace(/(\.[a-z]+)$/, ` (${seen + 1})$1`);
    files.push({ name: fileName, bytes });
  }
  if (files.length === 0) throw new Error('没有导出任何文件');
  return files;
}

/**
 * 好几个文件存进用户选的文件夹（导出一节里选了"存到文件夹"、浏览器支持时）。
 * 先选文件夹（要在用户点击的那一下里弹），再生成文件。返回 false 表示没走这条路（调用方照常打 ZIP）
 */
async function exportToFolder(
  produce: () => Promise<{ name: string; bytes: Uint8Array }[]>,
  busyMessage: string,
): Promise<boolean> {
  if (!exportsToFolder() || !picker.showDirectoryPicker) return false;
  let folder: FolderHandle;
  try {
    folder = await picker.showDirectoryPicker({ mode: 'readwrite', id: 'shiba-export' });
  } catch (error) {
    if (isAbort(error)) return true;
    console.error(error);
    return false;
  }
  const busy = busyToast(busyMessage);
  try {
    const count = await writeFilesToFolder(folder, await produce());
    busy.close();
    toast(t('export.savedToFolder', { count, name: folder.name }));
  } catch (error) {
    console.error(error);
    busy.close();
    toast(t('file.exportFailed'), 'error');
  }
  return true;
}

/**
 * 按对象上的导出设置导出（属性面板"导出"一节的按钮、文件菜单的"导出全部"）：ids 省略时是文档里所有设置了导出的对象。
 * 只有一个文件时直接存，多个打成一个 ZIP（选了"存到文件夹"时存进一个文件夹），重名的文件后面加序号
 */
export async function exportBySettings(editor: Editor, ids?: readonly NodeId[]): Promise<void> {
  const { store } = editor;
  const nodes = (ids ? ids.map((id) => store.get(id)) : [...store.all()]).filter(
    (n): n is SceneNode => !!n && (n.exports?.length ?? 0) > 0,
  );
  const jobs = nodes.flatMap((node) => node.exports!.map((setting) => ({ node, setting })));
  if (jobs.length === 0) {
    toast(t('export.none'), 'error');
    return;
  }
  const single = jobs.length === 1 ? jobs[0]! : null;
  if (
    !single &&
    (await exportToFolder(() => renderJobs(editor, jobs), t('export.exporting', { count: jobs.length })))
  ) {
    return;
  }
  const name = single
    ? exportFileName(fileSafe(displayName(single.node, t)), single.setting)
    : `${fileSafe(documentTitle(editor))}.zip`;
  const kind = single ? EXPORT_TYPES[single.setting.format] : { types: ZIP_TYPES, mime: ZIP_MIME };
  await saveExported(
    name,
    kind.types,
    kind.mime,
    t('export.exporting', { count: jobs.length }),
    async () => {
      const files = await renderJobs(editor, jobs);
      return single ? files[0]!.bytes : zipFiles(files);
    },
    t('file.exportFailed'),
  );
}

/**
 * 导出 SVG 的公共步骤：先选保存位置（能直接写文件的浏览器），再显示"正在导出"并生成内容，最后写文件或者下载
 */
async function saveExported(
  name: string,
  types: PickerType[],
  mime: string,
  busyMessage: string,
  produce: () => Promise<Uint8Array>,
  failMessage = t('file.exportSvgFailed'),
): Promise<void> {
  let out: SaveHandle | null = null;
  try {
    if (picker.showSaveFilePicker) out = await picker.showSaveFilePicker({ suggestedName: name, types });
  } catch (error) {
    if (isAbort(error)) return;
    console.error(error);
  }

  const busy = busyToast(busyMessage);
  let bytes: Uint8Array;
  try {
    bytes = await produce();
  } catch (error) {
    console.error(error);
    busy.close();
    toast(failMessage, 'error');
    return;
  }
  busy.close();
  try {
    if (out) {
      await writeTo(out, bytes);
      toast(t('file.exported', { name: out.name }));
      return;
    }
    download(name, bytes, mime);
    toast(t('file.exported', { name }));
  } catch (error) {
    if (isAbort(error)) return;
    console.error(error);
    toast(t('file.saveFailed'), 'error');
  }
}

/**
 * 把演示稿导出成 MP4 视频或 GIF 动图。要等一阵子，提示里显示进度，可以中途取消。
 * 和导出 PDF 一样，能直接写文件的浏览器先选好保存位置再开始
 */
export async function exportVideo(editor: Editor, settings: VideoSettings): Promise<void> {
  if (playableSlides(editor).length === 0) {
    toast(t('present.empty'), 'error');
    return;
  }
  const type = VIDEO_TYPES[settings.format];
  const name = `${fileSafe(documentTitle(editor))}${type.extension}`;
  let out: SaveHandle | null = null;
  try {
    if (picker.showSaveFilePicker) {
      out = await picker.showSaveFilePicker({
        suggestedName: name,
        types: [{ description: settings.format.toUpperCase(), accept: { [type.mime]: [type.extension] } }],
      });
    }
  } catch (error) {
    if (isAbort(error)) return;
    console.error(error);
  }

  const controller = new AbortController();
  const busy = busyToast(t('file.exportingVideo', { percent: 0 }), {
    label: t('file.cancel'),
    run: () => controller.abort(),
  });
  let bytes: Uint8Array;
  try {
    let shown = 0;
    // 录制和编码的代码只在这里用到，用到时才加载
    const { renderVideo } = await import('./present/video');
    bytes = await renderVideo(editor, settings, {
      signal: controller.signal,
      onProgress(fraction) {
        const percent = Math.floor(fraction * 100);
        if (percent === shown) return;
        shown = percent;
        busy.update(t('file.exportingVideo', { percent }));
      },
    });
  } catch (error) {
    busy.close();
    if (isAbort(error)) {
      toast(t('file.exportCancelled'));
      return;
    }
    console.error(error);
    toast(t(error instanceof VideoUnsupportedError ? 'file.videoUnsupported' : 'file.exportVideoFailed'), 'error');
    return;
  }
  busy.close();
  try {
    if (out) {
      await writeTo(out, bytes);
      toast(t('file.exported', { name: out.name }));
      return;
    }
    download(name, bytes, type.mime);
    toast(t('file.exported', { name }));
  } catch (error) {
    if (isAbort(error)) return;
    console.error(error);
    toast(t('file.saveFailed'), 'error');
  }
}

// ───────────── 导入图片 ─────────────

/** 取前若干字节的十六进制，写进日志便于判断是空文件还是损坏/不支持的格式头 */
function bytesHeadHex(bytes: Uint8Array, limit = 16): string {
  const n = Math.min(bytes.byteLength, limit);
  let out = '';
  for (let i = 0; i < n; i++) {
    if (i > 0) out += ' ';
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/** 兜底用 <img> 标签解码（某些剪贴板图片或带特殊色域的图在 createImageBitmap 下可能失败） */
async function decodeViaImgElement(blob: Blob): Promise<HTMLImageElement | null> {
  if (typeof Image === 'undefined' || typeof URL === 'undefined') return null;
  const url = URL.createObjectURL(blob);
  try {
    return await new Promise<HTMLImageElement | null>((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img.naturalWidth > 0 && img.naturalHeight > 0 ? img : null);
      img.onerror = () => resolve(null);
      img.src = url;
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * 用浏览器自己的解码器把图片转成 PNG。两种情况会用到：
 * 渲染引擎不认识的格式（比如 WebP、AVIF、BMP），以及需要缩小的大图。
 */
async function transcode(blob: Blob, maxSide: number): Promise<Uint8Array | null> {
  try {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    );
    const context = canvas.getContext('2d');
    if (!context) {
      bitmap.close();
      return null;
    }
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  } catch (error) {
    logWarn('image', 'createImageBitmap transcode failed, trying <img> fallback', {
      size: blob.size,
      type: blob.type,
      error: String(error),
    });
  }
  try {
    const img = await decodeViaImgElement(blob);
    if (!img) return null;
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.imageSmoothingQuality = 'high';
    context.drawImage(img, 0, 0, canvas.width, canvas.height);
    const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    return pngBlob ? new Uint8Array(await pngBlob.arrayBuffer()) : null;
  } catch (error) {
    logWarn('image', '<img> fallback transcode failed', { error: String(error) });
    return null;
  }
}

export interface ImportImageOptions {
  /** 已在剪贴板 paste 同步阶段预读进内存的字节，避免事件结束后临时 File 句柄失效 */
  prefetchedBytes?: Uint8Array | null;
  /** 静默模式：失败时不弹错误 toast，由调用方在重试/兜底都失败后统一提示 */
  silent?: boolean;
}

/** 直接把内存里的图片字节收进资源库，返回资源 id；失败时记录详细诊断日志并返回 null */
export async function importImageBytes(
  editor: Editor,
  rawBytes: Uint8Array,
  info: { mime?: string; name?: string; silent?: boolean } = {},
): Promise<string | null> {
  const display = info.name || t('node.image');
  const fail = (reason: string, detail?: Record<string, unknown>): null => {
    logWarn('image', `importImageBytes failed: ${reason}`, {
      name: info.name ?? '',
      mime: info.mime ?? '',
      bytes: rawBytes.byteLength,
      head: bytesHeadHex(rawBytes),
      ...detail,
    });
    if (!info.silent) toast(t('image.unsupported', { name: display }), 'error');
    return null;
  };
  if (rawBytes.byteLength === 0) return fail('empty-bytes');
  if (rawBytes.byteLength > MAX_IMAGE_BYTES) return fail('exceeds-max-bytes', { limit: MAX_IMAGE_BYTES });

  let bytes = rawBytes;
  let mime = info.mime || 'image/png';
  // 先看文件头就知道多大（PNG、JPEG、GIF、WebP），不用把大图整张解码一遍；别的格式解码试试
  const size = encodedImageSize(bytes) ?? editor.images.probe(bytes);
  const tooBig = size !== null && Math.max(size.width, size.height) > MAX_IMAGE_SIDE;
  if (!size || tooBig) {
    // 用已读进内存的 bytes 构造 Blob，避免二次读取临时剪贴板 File 句柄时失败
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const converted = await transcode(new Blob([copy], { type: mime }), MAX_IMAGE_SIDE);
    if (!converted) return fail(tooBig ? 'downscale-failed' : 'unrecognized-and-transcode-failed', { size });
    bytes = converted;
    mime = 'image/png';
    if (tooBig) toast(t('image.downscaled', { name: display, size: MAX_IMAGE_SIDE }));
  }
  const meta = await editor.importImage(bytes, { mime, name: info.name || undefined });
  if (!meta) return fail('editor-import-returned-null', { finalBytes: bytes.byteLength, mime });
  logInfo('image', 'image imported', {
    id: meta.id,
    name: info.name ?? '',
    mime,
    bytes: bytes.byteLength,
    width: meta.width,
    height: meta.height,
  });
  return meta.id;
}

/** 把一个图片文件收进资源库，返回资源 id；失败时记录日志并（非静默时）提示并返回 null */
export async function importImageFile(
  editor: Editor,
  file: File,
  options: ImportImageOptions = {},
): Promise<string | null> {
  const display = file.name || t('node.image');
  if (file.size > MAX_IMAGE_BYTES) {
    logWarn('image', 'file.size exceeds MAX_IMAGE_BYTES', { name: file.name, type: file.type, size: file.size });
    if (!options.silent) toast(t('image.unsupported', { name: display }), 'error');
    return null;
  }

  let bytes: Uint8Array | null = options.prefetchedBytes ?? null;
  if (!bytes) {
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch (error) {
      logWarn('image', 'file.arrayBuffer() threw', {
        name: file.name,
        type: file.type,
        size: file.size,
        error: String(error),
      });
      if (!options.silent) toast(t('image.unsupported', { name: display }), 'error');
      return null;
    }
  }
  return importImageBytes(editor, bytes, {
    mime: file.type || 'image/png',
    name: file.name || undefined,
    silent: options.silent,
  });
}

/**
 * 导入一批图片并放到画布上。at 是世界坐标；不传时放在当前画板中央。
 * 给了 targetIds 且只拖入/选中了一张位图时，直接把这张图片填进目标形状（或替换目标原有的图片）
 */
export async function placeImageFiles(
  editor: Editor,
  files: readonly File[],
  at?: Point,
  targetIds?: NodeId | readonly NodeId[],
): Promise<void> {
  const ids = targetIds
    ? (typeof targetIds === 'string' ? [targetIds] : targetIds).filter((id) => editor.store.has(id))
    : [];
  if (ids.length > 0 && files.length === 1 && !isSvgFile(files[0]!)) {
    const assetId = await importImageFile(editor, files[0]!);
    if (!assetId) return;
    if (editor.commands.canRun('image.setFill', { assetId, ids })) {
      editor.commands.run('image.setFill', { assetId, ids });
      return;
    }
    editor.commands.run('image.place', { assetId, at });
    return;
  }
  let offset = 0;
  for (const file of files) {
    // SVG 拆成可以编辑的对象（以前当成位图，被浏览器画成了一张图片）
    if (isSvgFile(file)) {
      await insertSvgFile(editor, file, at ? { x: at.x + offset, y: at.y + offset } : undefined);
      offset += 24;
      continue;
    }
    const assetId = await importImageFile(editor, file);
    if (!assetId) continue;
    editor.commands.run('image.place', { assetId, at: at ? { x: at.x + offset, y: at.y + offset } : undefined });
    offset += 24;
  }
}

export async function pickAndPlaceImages(editor: Editor): Promise<void> {
  await placeImageFiles(editor, await pickFiles(IMAGE_ACCEPT, true));
}

/** 选一张图片，作为选中形状的填充 */
export async function pickImageFill(editor: Editor): Promise<void> {
  const [file] = await pickFiles(IMAGE_ACCEPT, false);
  if (!file) return;
  const assetId = await importImageFile(editor, file);
  if (assetId) editor.commands.run('image.setFill', { assetId });
}

export function isShibaFile(file: File): boolean {
  return file.name.toLowerCase().endsWith(SHIBA_EXTENSION);
}

export function isPdfFile(file: File): boolean {
  return file.type === PDF_MIME || file.name.toLowerCase().endsWith(PDF_EXTENSION);
}

/** Illustrator 的 .ai。是不是真能打开（PDF 兼容的才行）要看文件头，在 loadPdf 里判断 */
export function isAiFile(file: File): boolean {
  return file.type === AI_MIME || file.name.toLowerCase().endsWith(AI_EXTENSION);
}

export function isPptxFile(file: File): boolean {
  return file.type === PPTX_MIME || file.name.toLowerCase().endsWith(PPTX_EXTENSION);
}

export function isPsdFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return file.type === PSD_MIME || PSD_EXTENSIONS.some((extension) => name.endsWith(extension));
}

export function isSvgFile(file: File): boolean {
  const name = file.name.toLowerCase();
  return file.type === SVG_MIME || SVG_EXTENSIONS.some((extension) => name.endsWith(extension));
}

/** 可以整个打开的文件（而不是插入到当前文档里的素材）。SVG 拖进来、粘贴时插进当前文档，用"打开"才是新文档 */
export function isDocumentFile(file: File): boolean {
  return isShibaFile(file) || isPdfFile(file) || isAiFile(file) || isPptxFile(file) || isPsdFile(file);
}

export function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || isSvgFile(file);
}
