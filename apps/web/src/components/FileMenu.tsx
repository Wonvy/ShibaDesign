import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Editor } from '@shiba/editor';
import { useEditor } from '../editor/context';
import { exportImage, openDocument, registerSaveAsFallback, saveDocument, saveDocumentAs } from '../files';
import { useTabs } from '../tabs/context';
import type { TabsManager } from '../tabs/manager';
import { ExportJpegDialog } from './ExportJpegDialog';
import { ExportPsdDialog } from './ExportPsdDialog';
import { ExportSvgDialog } from './ExportSvgDialog';
import { ExportVideoDialog } from './ExportVideoDialog';
import { NewDocumentDialog } from './NewDocumentDialog';
import { SaveAsDialog } from './SaveAsDialog';
import { SaveTemplateDialog } from './SaveTemplateDialog';

/**
 * 文件名、文件相关的对话框和快捷键。菜单项在菜单栏的"文件"一栏里（menus/definitions.ts），
 * 要打开对话框时调 openFileDialog
 */

export type FileDialog = 'new' | 'template' | 'saveAs' | 'svg' | 'jpeg' | 'psd' | 'video';

let dialog: FileDialog | null = null;
const listeners = new Set<() => void>();

/** 打开文件相关的对话框（新建、存为模板、导出 SVG、导出 JPEG、导出视频）；null 关掉 */
export function openFileDialog(next: FileDialog | null): void {
  dialog = next;
  for (const listener of [...listeners]) listener();
}

function useFileDialog(): FileDialog | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => dialog,
  );
}

const SHORTCUTS: Record<string, (editor: Editor, tabs: TabsManager) => void> = {
  'mod+o': (editor) => void openDocument(editor),
  'mod+s': (editor) => void saveDocument(editor),
  'mod+shift+s': (editor) => void saveDocumentAs(editor),
  'mod+shift+e': (editor) => void exportImage(editor, 'png', 1),
  'mod+t': (_editor, tabs) => void tabs.newBlankTab(),
  'mod+w': (_editor, tabs) => void tabs.closeTab(tabs.active.id),
};

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName);
}

/**
 * 文件与标签页相关的全局快捷键。
 * 这些快捷键在输入框里也要生效（否则会弹出浏览器自己的"保存网页"），所以单独监听，不走编辑器的快捷键表。
 * 粘贴图片和文件在 clipboard.ts 里
 */
function useFileShortcuts(editor: Editor, tabs: TabsManager): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      // Ctrl+Tab / Ctrl+Shift+Tab、Ctrl+PageUp / PageDown 循环切换标签页
      if (event.ctrlKey && !event.metaKey && !event.altKey) {
        if (event.key === 'Tab' || event.key === 'PageDown' || event.key === 'PageUp') {
          event.preventDefault();
          const backward = event.key === 'Tab' ? event.shiftKey : event.key === 'PageUp';
          tabs.cycleTab(backward ? -1 : 1);
          return;
        }
      }
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      // Mod+1..9 在非输入框中按序号直达标签页（9 跳到最后一个）
      if (!event.shiftKey && /^Digit[1-9]$/.test(event.code) && !isEditable(event.target)) {
        event.preventDefault();
        const digit = Number(event.code.slice(5));
        tabs.activateByIndex(digit === 9 ? tabs.allSessions.length - 1 : digit - 1);
        return;
      }
      const key = event.key.toLowerCase();
      const run = SHORTCUTS[`mod+${event.shiftKey ? 'shift+' : ''}${key}`];
      if (!run) return;
      event.preventDefault();
      run(editor, tabs);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [editor, tabs]);
}

export function FileMenu(): ReactNode {
  const editor = useEditor();
  const tabs = useTabs();
  const open = useFileDialog();
  const [saveAsName, setSaveAsName] = useState('');
  useFileShortcuts(editor, tabs);
  useEffect(() => {
    registerSaveAsFallback((suggested) => {
      setSaveAsName(suggested);
      openFileDialog('saveAs');
    });
    return () => registerSaveAsFallback(null);
  }, []);
  const close = (): void => openFileDialog(null);

  return (
    <>
      {open === 'new' && <NewDocumentDialog onClose={close} />}
      {open === 'template' && <SaveTemplateDialog onClose={close} />}
      {open === 'saveAs' && <SaveAsDialog initialName={saveAsName} onClose={close} />}
      {open === 'svg' && <ExportSvgDialog onClose={close} />}
      {open === 'jpeg' && <ExportJpegDialog onClose={close} />}
      {open === 'psd' && <ExportPsdDialog onClose={close} />}
      {open === 'video' && <ExportVideoDialog onClose={close} />}
    </>
  );
}
