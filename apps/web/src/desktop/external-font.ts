import { fontsInUse, type CharacterStyle } from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { FontFormatError } from '@shiba/io';
import { recordRecentFont } from '../font-search';
import { fontSourcesOf } from '../font-sources';
import {
  desktopFontUrl,
  type DesktopDocumentFontsResult,
  type DesktopExternalFontRequest,
  type DesktopExternalFontResult,
} from './bridge';

function findRegisteredFamily(
  editor: Editor,
  request: DesktopExternalFontRequest,
): { name: string; exactStyle: boolean } | null {
  const candidates = [request.familyEn, request.familyZh, request.displayName, request.postscriptName].filter(
    (s): s is string => typeof s === 'string' && s.trim().length > 0,
  );
  const infos = editor.fonts.familyInfos();
  const byName = new Map(infos.map((info) => [info.name, info]));

  for (const candidate of candidates) {
    const canonical = editor.fonts.canonical(candidate);
    if (!canonical) continue;
    const info = byName.get(canonical);
    if (!info) continue;
    const weightOk =
      request.weight === undefined ||
      info.weights.length === 0 ||
      info.weights.some((w) => Math.abs(w - request.weight!) <= 50);
    const italicOk = request.italic !== true || info.italic;
    return { name: canonical, exactStyle: weightOk && italicOk };
  }
  return null;
}

/**
 * 响应外部字体管理器（如 ShibaFont）的点击应用请求：
 * 1. 先检查当前有没有选中文本或在编辑文字；
 * 2. 优先匹配已登记的字体（内置、文档、本机），找不到或缺少该字重且主进程给了文件令牌时，
 *    从 app://shiba/.font/<令牌> 读字体字节并登记为当前会话的外部字体（不嵌入文档）；
 * 3. 调用 text.style 应用到当前选中文本（不抢走焦点，方便在字体管理器里连续点选试字）。
 */
export async function applyExternalFont(
  editor: Editor,
  request: DesktopExternalFontRequest,
): Promise<DesktopExternalFontResult> {
  if (!editor.commands.canRun('text.style')) {
    return { requestId: request.requestId, ok: false, code: 'no_selection' };
  }

  const sources = fontSourcesOf(editor);
  const existing = findRegisteredFamily(editor, request);
  let targetFamily: string | null = existing?.exactStyle ? existing.name : null;

  if (!targetFamily && request.fileToken && sources) {
    try {
      const response = await fetch(desktopFontUrl(request.fileToken));
      if (response.ok) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        const registered = await sources.addExternalFont(bytes, {
          familyEn: request.familyEn,
          familyZh: request.familyZh,
          displayName: request.displayName,
          postscriptName: request.postscriptName,
          weight: request.weight,
          italic: request.italic,
        });
        if (registered) targetFamily = registered;
      }
    } catch (error) {
      if (error instanceof FontFormatError) {
        return { requestId: request.requestId, ok: false, code: 'invalid_font' };
      }
      console.warn('[shiba] 读取外部字体文件失败', error);
    }
  }

  if (!targetFamily && existing) targetFamily = existing.name;
  if (!targetFamily) {
    return { requestId: request.requestId, ok: false, code: 'font_not_found' };
  }

  const patch: Partial<CharacterStyle> = {
    fontFamily: { latin: targetFamily, cjk: targetFamily },
    ...(typeof request.weight === 'number' && request.weight >= 100 && request.weight <= 1000
      ? { fontWeight: request.weight }
      : {}),
    ...(typeof request.italic === 'boolean' ? { italic: request.italic } : {}),
  };

  editor.commands.run('text.style', { patch, refocus: false });
  recordRecentFont(targetFamily);
  return {
    requestId: request.requestId,
    ok: true,
    code: 'applied',
    appliedFamily: targetFamily,
  };
}

/** 收集当前文档里用到的字体列表，交给外部字体管理器（如 ShibaFont 的字体补齐） */
export function collectDocumentFonts(
  editor: Editor,
  documentName: string,
  requestId: string,
): DesktopDocumentFontsResult {
  const used = fontsInUse(editor.store);
  const seen = new Set<string>();
  const fonts: DesktopDocumentFontsResult['fonts'] = [];
  for (const item of used) {
    const family = editor.fonts.canonical(item.family) ?? item.family;
    if (seen.has(family)) continue;
    seen.add(family);
    fonts.push({ family, styles: [] });
  }
  return { requestId, documentName, fonts };
}
