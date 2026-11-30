import * as pdfjs from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import {
  GUESS_CANDIDATES,
  GlyphOutlines,
  importPdf,
  parseSfnt,
  readCmap,
  woff2ToSfnt,
  type FontCategory,
  type FontLookup,
  type PdfImportResult,
} from '@shiba/io';
import { PDF_FONTS, referenceFontUrls } from './fonts';

/**
 * 打开 PDF 用到的解析库。这个模块只在用户第一次打开 PDF 时才加载（见 files.ts 里的动态 import），
 * 所以解析库不会拖慢平时的启动。
 *
 * 解析在单独的工作线程里进行，界面不会卡住。
 */

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

/** 附带资源的目录，由构建配置里的 pdfjsAssets 插件提供。工作线程里没有"当前页面"，所以要给完整地址 */
function assetUrl(directory: string): string {
  return new URL(`${import.meta.env.BASE_URL}pdfjs/${directory}/`, window.location.href).href;
}

/** 参考字体里候选字的轮廓，按文件缓存（读不了的是 null，不再试） */
const referenceSets = new Map<string, Promise<Map<string, number[]> | null>>();

function referenceSet(url: string): Promise<Map<string, number[]> | null> {
  let pending = referenceSets.get(url);
  if (!pending) {
    pending = (async () => {
      const response = await fetch(url);
      if (!response.ok) return null;
      const font = parseSfnt(woff2ToSfnt(new Uint8Array(await response.arrayBuffer())));
      const cmap = readCmap(font.bytes);
      const outlines = new GlyphOutlines(font);
      const set = new Map<string, number[]>();
      for (const char of GUESS_CANDIDATES) {
        const glyph = cmap.get(char.codePointAt(0)!);
        if (glyph !== undefined) set.set(char, outlines.get(glyph));
      }
      return set;
    })().catch(() => null);
    referenceSets.set(url, pending);
  }
  return pending;
}

/** 原文件没写是什么字的字形，拿随应用带的字体比对着猜（见 io 的 glyph-guess.ts） */
async function referenceGlyphs(category: FontCategory, bold: boolean): Promise<Map<string, number[]>[]> {
  const sets = await Promise.all(referenceFontUrls(category, bold).map(referenceSet));
  return sets.filter((set): set is Map<string, number[]> => set !== null);
}

export function importPdfBytes(
  bytes: Uint8Array,
  onProgress: (done: number, total: number) => void,
  password?: string,
  findFont?: FontLookup,
): Promise<PdfImportResult> {
  return importPdf(
    {
      pdfjs,
      cMapUrl: assetUrl('cmaps'),
      standardFontDataUrl: assetUrl('standard_fonts'),
      wasmUrl: assetUrl('wasm'),
      iccUrl: assetUrl('iccs'),
    },
    bytes,
    {
      fonts: PDF_FONTS,
      referenceGlyphs,
      onProgress,
      ...(password !== undefined ? { password } : {}),
      ...(findFont ? { findFont } : {}),
    },
  );
}
