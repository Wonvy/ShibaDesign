import { app, Menu, type MenuItemConstructorOptions } from 'electron';
import type { DesktopMenuCommand, DesktopStrings } from '../../web/src/desktop/bridge';

/**
 * 系统菜单。界面自己有一条菜单栏（文件、编辑、对象、文字、视图、帮助），Windows 和 Linux 上就用它，不要系统菜单。
 * macOS 屏幕顶上总有一条系统菜单，放最基本的三组：
 * - 应用菜单：关于、检查更新、服务、隐藏、退出
 * - 编辑：撤销、重做、剪切、复制、粘贴、全选。macOS 上 ⌘C、⌘V 这些要靠菜单里的这几项才会变成网页里的
 *   copy、paste 事件；⌘Z、⌘A 界面自己的快捷键先接到（按键先给网页，网页没处理的才轮到菜单），输入框里的走这里
 * - 窗口：新建窗口（⇧⌘N，#214）、最小化、缩放、全屏
 *
 * 文字是界面按当前语言译好交过来的（strings）；界面还没交过来的那一小会儿（刚启动）用 Electron 自带的英文。
 * 界面菜单栏的那几组还没有搬到系统菜单里（见 backlog）。
 */
export function applyMenu(
  strings: DesktopStrings | null,
  actions: { send(command: DesktopMenuCommand): void; checkForUpdates(): void; newWindow(): void },
  dev: boolean,
): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  const s = strings;
  /** 系统自带行为的一项，文字用我们的译文 */
  const role = (name: NonNullable<MenuItemConstructorOptions['role']>, label?: string): MenuItemConstructorOptions =>
    label ? { role: name, label } : { role: name };
  const separator: MenuItemConstructorOptions = { type: 'separator' };
  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        s ? { label: s.about, click: () => actions.send('about') } : role('about'),
        { label: s?.checkForUpdates ?? 'Check for Updates…', click: () => actions.checkForUpdates() },
        separator,
        role('services', s?.services),
        separator,
        role('hide', s?.hide),
        role('hideOthers', s?.hideOthers),
        role('unhide', s?.showAll),
        separator,
        role('quit', s?.quit),
      ],
    },
    {
      label: s?.edit ?? 'Edit',
      submenu: [
        role('undo', s?.undo),
        role('redo', s?.redo),
        separator,
        role('cut', s?.cut),
        role('copy', s?.copy),
        role('paste', s?.paste),
        role('selectAll', s?.selectAll),
      ],
    },
    // 开发时用：刷新、开发者工具
    ...(dev
      ? [{ label: 'Develop', submenu: [role('reload'), role('forceReload'), role('toggleDevTools')] }]
      : ([] as MenuItemConstructorOptions[])),
    {
      label: s?.window ?? 'Window',
      role: 'window',
      submenu: [
        { label: s?.newWindow ?? 'New Window', accelerator: 'Shift+CmdOrCtrl+N', click: () => actions.newWindow() },
        separator,
        role('minimize', s?.minimize),
        role('zoom', s?.zoom),
        separator,
        role('togglefullscreen', s?.fullScreen),
        separator,
        role('front', s?.bringAllToFront),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
