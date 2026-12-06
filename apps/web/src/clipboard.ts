import type { NodeId, Point } from '@shiba/core';
import {
  FragmentError,
  copyFragment,
  fragmentFromHtml,
  fragmentToHtml,
  pasteFragment,
  pastePlainText,
  type ClipboardFragment,
  type Editor,
  type PasteMode,
} from '@shiba/editor';
import { looksLikeSvg } from '@shiba/io';
import { desktopBridge } from './desktop/bridge';
import {
  importImageBytes,
  importImageFile,
  insertSvg,
  insertSvgFile,
  isDocumentFile,
  isImageFile,
  isSvgFile,
  openDroppedDocument,
  selectionExportIds,
} from './files';
import { i18n } from './i18n';
import { selectionCss } from './inspect';
import { logError, logInfo, logWarn } from './logger';
import { toast } from './ui/toast';

/**
 * 系统剪贴板和编辑器之间的桥。
 *
 * ⌘C / ⌘X / ⌘V 走浏览器的 copy、cut、paste 事件：同步、不弹权限提示，所以这三个键不放进快捷键表
 * （快捷键表命中时会拦住按键，事件就不来了）。菜单里的"粘贴"没有这个事件，只能用异步剪贴板接口，
 * Chrome 第一次会问权限，读不到时退回到这个页面里最近一次复制的内容。
 */

/** 最近一次复制的内容。读不了系统剪贴板（没给权限、浏览器不支持）时用 */
let lastCopied: ClipboardFragment | null = null;

const t = (key: string, options: Record<string, unknown> = {}): string => i18n.t(key, options);

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

/** 粘贴到别的软件里时看到的文字：文本的内容，别的对象用名字 */
function plainTextOf(editor: Editor, fragment: ClipboardFragment): string {
  const roots = new Set(fragment.roots);
  const texts = fragment.nodes.filter((n) => n.type === 'text').map((n) => (n.type === 'text' ? n.text : ''));
  if (texts.length > 0) return texts.join('\n');
  return fragment.nodes
    .filter((n) => roots.has(n.id))
    .map((n) => editor.labelOf(n))
    .join('\n');
}

function encode(editor: Editor): { fragment: ClipboardFragment; html: string; plain: string } | null {
  const fragment = copyFragment(editor);
  if (!fragment) return null;
  const plain = plainTextOf(editor, fragment);
  return { fragment, html: fragmentToHtml(fragment, plain), plain };
}

async function paste(editor: Editor, fragment: ClipboardFragment, mode: PasteMode): Promise<void> {
  const result = await pasteFragment(editor, fragment, mode);
  if (result.missingAssets > 0) toast(t('clipboard.assetsMissing', { count: result.missingAssets }), 'warning');
}

function reportInvalid(error: unknown): void {
  if (error instanceof FragmentError) toast(t('clipboard.invalid'), 'error');
  else throw error;
}

/** 从剪贴板 HTML 里提取内嵌的 <img src="data:image/...;base64,..."> 作为最后一层图片兜底 */
function extractDataUrlImage(html: string): { bytes: Uint8Array; mime: string } | null {
  if (!html) return null;
  const match = html.match(/src=["'](data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+))["']/i);
  if (!match?.[2] || !match[3]) return null;
  try {
    const bin = atob(match[3].replace(/\s+/g, ''));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.byteLength > 0 ? { bytes, mime: match[2].toLowerCase() } : null;
  } catch {
    return null;
  }
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 剪贴板图片兜底读取：
 * 1. 桌面版优先走 Electron 主进程原生剪贴板（带 0/50/100/180ms 延迟渲染重试 + 本地图片文件路径读取）；
 * 2. 浏览器（或原生返回空）走 navigator.clipboard.read() 短退避重试；
 * 3. 最后尝试从剪贴板 HTML 提取 data:image base64。
 */
async function recoverClipboardImage(
  editor: Editor,
  html: string,
  fallbackName: string,
): Promise<{ assetId: string; source: string } | null> {
  const desktop = desktopBridge();
  if (desktop) {
    try {
      const native = await desktop.readClipboardImage();
      if (native && native.bytes.byteLength > 0) {
        const assetId = await importImageBytes(editor, native.bytes, {
          mime: native.mime,
          name: native.name || fallbackName,
          silent: true,
        });
        if (assetId) {
          logInfo('paste', 'recovered clipboard image via desktop native clipboard', {
            source: native.source,
            attempts: native.attempts,
            bytes: native.bytes.byteLength,
            mime: native.mime,
          });
          return { assetId, source: `desktop:${native.source}` };
        }
      }
    } catch (error) {
      logWarn('paste', 'desktop.readClipboardImage failed', error);
    }
  }

  if (typeof navigator !== 'undefined' && navigator.clipboard?.read) {
    for (const delay of [60, 140]) {
      await wait(delay);
      try {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          for (const type of item.types) {
            if (!type.startsWith('image/')) continue;
            const blob = await item.getType(type);
            const bytes = new Uint8Array(await blob.arrayBuffer());
            if (bytes.byteLength === 0) continue;
            const assetId = await importImageBytes(editor, bytes, { mime: type, name: fallbackName, silent: true });
            if (assetId) {
              logInfo('paste', 'recovered clipboard image via navigator.clipboard.read retry', {
                delay,
                type,
                bytes: bytes.byteLength,
              });
              return { assetId, source: 'web-clipboard-retry' };
            }
          }
        }
      } catch (error) {
        logWarn('paste', 'navigator.clipboard.read retry failed', { delay, error: String(error) });
        break;
      }
    }
  }

  const embedded = extractDataUrlImage(html);
  if (embedded) {
    const assetId = await importImageBytes(editor, embedded.bytes, {
      mime: embedded.mime,
      name: fallbackName,
      silent: true,
    });
    if (assetId) {
      logInfo('paste', 'recovered clipboard image via html data URL', {
        mime: embedded.mime,
        bytes: embedded.bytes.byteLength,
      });
      return { assetId, source: 'html-data-url' };
    }
  }

  return null;
}

/** 粘贴剪贴板里的图片文件：先用预读字节，首次失败时自动走原生剪贴板与重试兜底，彻底避免需要 Ctrl+V 两次 */
async function pasteClipboardImages(
  editor: Editor,
  files: readonly File[],
  prefetched: ReadonlyMap<File, Promise<Uint8Array | null>>,
  html: string,
  at?: Point,
): Promise<boolean> {
  let offset = 0;
  let placed = 0;
  let recoveredOnce = false;
  for (const file of files) {
    const pos = at ? { x: at.x + offset, y: at.y + offset } : undefined;
    if (isSvgFile(file)) {
      await insertSvgFile(editor, file, pos);
      offset += 24;
      placed += 1;
      continue;
    }
    const prefetchedBytes = (await prefetched.get(file)) ?? null;
    let assetId = await importImageFile(editor, file, { prefetchedBytes, silent: true });
    if (!assetId && !recoveredOnce) {
      recoveredOnce = true;
      logWarn('paste', 'initial clipboard image import failed, attempting recovery', {
        name: file.name,
        type: file.type,
        fileSize: file.size,
        prefetchedBytes: prefetchedBytes?.byteLength ?? null,
      });
      const recovered = await recoverClipboardImage(editor, html, file.name || 'image.png');
      assetId = recovered?.assetId ?? null;
    }
    if (!assetId) {
      logError('paste', 'clipboard image paste failed after all retries', {
        name: file.name,
        type: file.type,
        fileSize: file.size,
      });
      toast(t('image.unsupported', { name: file.name || t('node.image') }), 'error');
      continue;
    }
    editor.commands.run('image.place', { assetId, at: pos });
    offset += 24;
    placed += 1;
  }
  return placed > 0 || files.length > 0;
}

/** 处理一份剪贴板数据（paste 事件里的，或者异步接口读出来的）。认出来并处理了返回 true */
async function pasteData(
  editor: Editor,
  data: { html: string; text: string; files: File[]; prefetched?: ReadonlyMap<File, Promise<Uint8Array | null>> },
  mode: PasteMode,
): Promise<boolean> {
  if (data.html) {
    try {
      const fragment = fragmentFromHtml(data.html);
      if (fragment) {
        logInfo('paste', 'pasting shiba fragment from html', { htmlLen: data.html.length });
        await paste(editor, fragment, mode);
        return true;
      }
    } catch (error) {
      logWarn('paste', 'invalid shiba fragment in html', error);
      reportInvalid(error);
      return true;
    }
  }
  const document = data.files.find(isDocumentFile);
  if (document) {
    logInfo('paste', 'opening document from clipboard', { name: document.name, size: document.size });
    await openDroppedDocument(editor, document);
    return true;
  }
  const images = data.files.filter(isImageFile);
  if (images.length > 0) {
    await pasteClipboardImages(
      editor,
      images,
      data.prefetched ?? new Map(),
      data.html,
      mode.kind === 'at' ? mode.point : undefined,
    );
    return true;
  }
  // SVG 代码（从图标网站、别的设计软件"复制为 SVG"来的）：拆成可以编辑的对象
  if (looksLikeSvg(data.text)) {
    logInfo('paste', 'inserting svg from clipboard text', { textLen: data.text.length });
    await insertSvg(editor, data.text, t('clipboard.svgName'), mode.kind === 'at' ? mode.point : undefined);
    return true;
  }
  if (data.text.trim()) {
    logInfo('paste', 'pasting plain text from clipboard', { textLen: data.text.length });
    pastePlainText(editor, data.text);
    return true;
  }
  return false;
}

/** 用异步剪贴板接口读出来再粘贴（菜单里的粘贴、原位粘贴）。读不了时走原生剪贴板图片兜底，最后用页面里最近复制的内容 */
async function pasteFromSystem(editor: Editor, mode: PasteMode): Promise<void> {
  logInfo('paste', 'pasteFromSystem invoked', { mode: mode.kind });
  try {
    const items = await navigator.clipboard.read();
    let html = '';
    let text = '';
    const files: File[] = [];
    for (const item of items) {
      if (item.types.includes('text/html')) html = await (await item.getType('text/html')).text();
      if (item.types.includes('text/plain')) text = await (await item.getType('text/plain')).text();
      for (const type of item.types) {
        if (type.startsWith('image/')) files.push(new File([await item.getType(type)], 'image.png', { type }));
      }
    }
    if (await pasteData(editor, { html, text, files }, mode)) return;
  } catch (error) {
    logWarn('paste', 'navigator.clipboard.read failed in pasteFromSystem', error);
    // 没给权限或者浏览器不支持：往下走桌面原生剪贴板与页面内缓存
  }
  const recovered = await recoverClipboardImage(editor, '', 'image.png');
  if (recovered) {
    editor.commands.run('image.place', {
      assetId: recovered.assetId,
      at: mode.kind === 'at' ? mode.point : undefined,
    });
    return;
  }
  if (lastCopied) {
    await paste(editor, lastCopied, mode);
    return;
  }
  toast(t('clipboard.readDenied'), 'error');
}

/** 用异步剪贴板接口写（菜单里的复制、剪切） */
async function copyToSystem(editor: Editor): Promise<boolean> {
  const encoded = encode(editor);
  if (!encoded) return false;
  lastCopied = encoded.fragment;
  try {
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([encoded.html], { type: 'text/html' }),
        'text/plain': new Blob([encoded.plain], { type: 'text/plain' }),
      }),
    ]);
  } catch {
    // 写不了系统剪贴板时，这个页面里照样能粘贴
  }
  return true;
}

/** 选中的对象画成两倍的 PNG：几个对象合成一张，画面正好框住它们（和导出 PNG 一样走渲染器，和画布上一模一样） */
async function selectionPng(editor: Editor, ids: readonly NodeId[]): Promise<Blob> {
  const bytes = await editor.exportPngNodes(ids, 2);
  if (!bytes) throw new Error('export failed');
  return new Blob([bytes.slice().buffer], { type: 'image/png' });
}

/**
 * 注册剪贴板相关的命令，开始监听 copy / cut / paste 事件。返回取消监听的函数（命令留着）。
 * 命令放在界面层是因为要用浏览器的剪贴板接口；菜单、命令面板照样按 id 引用它们
 */
export function installClipboard(editor: Editor): () => void {
  const hasSelection = (e: Editor): boolean => e.selection.length > 0;
  editor.commands
    .register({ id: 'edit.copy', enabled: hasSelection, run: (e) => void copyToSystem(e) })
    .register({
      id: 'edit.cut',
      enabled: hasSelection,
      run: (e) =>
        void copyToSystem(e).then((ok) => {
          if (ok) e.commands.run('edit.delete');
        }),
    })
    .register({ id: 'edit.paste', run: (e) => void pasteFromSystem(e, { kind: 'auto' }) })
    .register({ id: 'edit.pasteInPlace', run: (e) => void pasteFromSystem(e, { kind: 'inPlace' }) })
    .register<Point>({ id: 'edit.pasteHere', run: (e, point) => void pasteFromSystem(e, { kind: 'at', point }) })
    .register({
      id: 'edit.copyAsPng',
      enabled: hasSelection,
      run(e) {
        const ids = selectionExportIds(e);
        // ClipboardItem 收一个 Promise：Safari 要求写剪贴板的调用发生在这次点击里，内容可以晚一点到
        navigator.clipboard
          .write([new ClipboardItem({ 'image/png': selectionPng(e, ids) })])
          .then(() => toast(t('clipboard.copiedPng')))
          .catch(() => toast(t('clipboard.writeFailed'), 'error'));
      },
    })
    .register({
      id: 'edit.copyAsCss',
      enabled: hasSelection,
      run(e) {
        navigator.clipboard
          .writeText(selectionCss(e))
          .then(() => toast(t('clipboard.copiedCss')))
          .catch(() => toast(t('clipboard.writeFailed'), 'error'));
      },
    })
    .register({
      id: 'edit.copyAsSvg',
      enabled: hasSelection,
      run(e) {
        e.exportSvgNodes(selectionExportIds(e), { text: 'text' })
          .then((svg) => navigator.clipboard.writeText(svg))
          .then(() => toast(t('clipboard.copiedSvg')))
          .catch(() => toast(t('clipboard.writeFailed'), 'error'));
      },
    });

  const onCopy = (event: ClipboardEvent): void => {
    // 输入框里（包括正在编辑的文字）交给浏览器自己处理
    if (isEditable(event.target) || editor.keyboardTarget || !event.clipboardData) return;
    const encoded = encode(editor);
    if (!encoded) return;
    event.preventDefault();
    lastCopied = encoded.fragment;
    event.clipboardData.setData('text/html', encoded.html);
    event.clipboardData.setData('text/plain', encoded.plain);
  };

  const onCut = (event: ClipboardEvent): void => {
    if (isEditable(event.target) || editor.keyboardTarget || !event.clipboardData) return;
    onCopy(event);
    if (event.defaultPrevented) editor.commands.run('edit.delete');
  };

  const onPaste = (event: ClipboardEvent): void => {
    if (isEditable(event.target) || editor.keyboardTarget || !event.clipboardData) return;
    const cb = event.clipboardData;
    const html = cb.getData('text/html');
    const text = cb.getData('text/plain');
    const files: File[] = [...cb.files];
    // 某些情况下 Chromium 把剪贴板图片只放在 items 里而 files 为空，这里一并收集
    if (files.length === 0 && cb.items) {
      for (const item of [...cb.items]) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    // 必须在 paste 事件同步返回前启动 arrayBuffer()，防止事件结束后 Chromium 回收临时剪贴板 Blob 句柄
    const prefetched = new Map<File, Promise<Uint8Array | null>>();
    for (const file of files) {
      if (isImageFile(file) && !isSvgFile(file)) {
        prefetched.set(
          file,
          file
            .arrayBuffer()
            .then((buf) => new Uint8Array(buf))
            .catch((error: unknown) => {
              logWarn('paste', 'prefetch clipboard image arrayBuffer failed', {
                name: file.name,
                type: file.type,
                size: file.size,
                error: String(error),
              });
              return null;
            }),
        );
      }
    }
    logInfo('paste', 'paste event received', {
      types: [...cb.types],
      items: cb.items ? [...cb.items].map((it) => `${it.kind}:${it.type}`) : [],
      files: files.map((f) => ({ name: f.name, type: f.type, size: f.size })),
      htmlLen: html.length,
      textLen: text.length,
    });
    event.preventDefault();
    void pasteData(editor, { html, text, files, prefetched }, { kind: 'auto' }).then(async (handled) => {
      if (handled) return;
      // Windows 延迟渲染或复制图片文件时，首次 paste 事件里 clipboardData 可能全空：尝试原生剪贴板兜底
      const recovered = await recoverClipboardImage(editor, html, 'image.png');
      if (recovered) {
        editor.commands.run('image.place', { assetId: recovered.assetId });
        return;
      }
      // 剪贴板里是空的（或者只有这个页面认不出的东西）：用页面里记着的
      if (lastCopied) await paste(editor, lastCopied, { kind: 'auto' });
    });
  };

  document.addEventListener('copy', onCopy);
  document.addEventListener('cut', onCut);
  document.addEventListener('paste', onPaste);
  return () => {
    document.removeEventListener('copy', onCopy);
    document.removeEventListener('cut', onCut);
    document.removeEventListener('paste', onPaste);
  };
}
