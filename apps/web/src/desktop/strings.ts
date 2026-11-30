import type { DesktopStrings } from './bridge';

/**
 * 桌面版的主进程要显示的文字（macOS 的系统菜单、关窗口前的询问）：主进程不带语言包，界面按当前语言译好交过去
 * （见 install.ts）。能用界面里已有的译文就用已有的，系统菜单独有的那几项在语言包的 desktop 一组里。
 * 单独一个文件：不引用界面别的代码，单测里能直接用。
 */

export type Translate = (key: string, options?: Record<string, unknown>) => string;

/** 主进程要显示的文字。name 是当前的文件名（没保存过时是"未命名"） */
export function desktopStrings(t: Translate, name: string): DesktopStrings {
  return {
    about: t('about.menu'),
    services: t('desktop.services'),
    hide: t('desktop.hide'),
    hideOthers: t('desktop.hideOthers'),
    showAll: t('desktop.showAll'),
    quit: t('desktop.quit'),
    edit: t('menu.edit'),
    undo: t('action.undo'),
    redo: t('action.redo'),
    cut: t('menu.cut'),
    copy: t('menu.copy'),
    paste: t('menu.paste'),
    selectAll: t('menu.selectAll'),
    window: t('menu.window'),
    newWindow: t('desktop.newWindow'),
    minimize: t('desktop.minimize'),
    zoom: t('desktop.zoom'),
    fullScreen: t('desktop.fullScreen'),
    bringAllToFront: t('desktop.bringAllToFront'),
    checkForUpdates: t('desktop.checkForUpdates'),
    closeMessage: t('desktop.closeMessage', { name }),
    closeDetail: t('desktop.closeDetail'),
    save: t('file.save'),
    dontSave: t('desktop.dontSave'),
    cancel: t('file.cancel'),
  };
}
