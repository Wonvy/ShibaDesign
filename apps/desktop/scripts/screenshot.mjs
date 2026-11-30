import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, nativeTheme } from 'electron';

/**
 * README 开头的截图（docs/images/screenshot-light.png、screenshot-dark.png）：把桌面版开起来，用内置的"仪表盘"模板新建，
 * 选中里面的一块，亮色、暗色各截一张。界面改了样子以后重新跑一次：`npm run screenshot -w @shiba/desktop`（先 `npm run build`）。
 * 用的是英文界面（README 以英文为主），用户数据目录是临时的，不碰本机的草稿。
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const out = path.join(root, 'docs/images');
const work = mkdtempSync(path.join(os.tmpdir(), 'shiba-shot-'));
app.setPath('userData', path.join(work, 'user-data'));
app.commandLine.appendSwitch('lang', 'en-US');
process.env.SHIBA_NO_UPDATES = '1';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(what, test, timeout = 30000) {
  const start = Date.now();
  for (;;) {
    try {
      const value = await test();
      if (value) return value;
    } catch {
      // 页面还在加载
    }
    if (Date.now() - start > timeout) throw new Error(`等不到：${what}`);
    await sleep(100);
  }
}

async function run() {
  await app.whenReady();
  nativeTheme.themeSource = 'light';
  const window = await until('主窗口', () => BrowserWindow.getAllWindows()[0]);
  const contents = window.webContents;
  const page = (code) => contents.executeJavaScript(code, true);
  window.setContentSize(1440, 900);
  await until('界面加载好', () => page(`performance.getEntriesByName('shiba:ready').length > 0`), 60000);
  // 点第一行文字是 text 的那个元素（菜单项后面还跟着快捷键）
  const click = (selector, text) =>
    page(
      `(() => { const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.innerText.trim().split('\\n')[0].trim() === ${JSON.stringify(text)}); el?.click(); return !!el; })()`,
    );
  await until('文件菜单', () => click('.menubar-button', 'File'));
  await until('新建', () => click('.menu-item', 'New…'));
  await until('仪表盘模板', () => click('.template-card', 'Dashboard (desktop)'));
  await sleep(3000);
  // 选中右边的柱状图那一块，属性面板里有东西
  const canvas = await page(
    `(() => { const r = document.querySelector('canvas').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`,
  );
  const x = Math.round(canvas.x + canvas.w * 0.62);
  const y = Math.round(canvas.y + canvas.h * 0.62);
  contents.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  contents.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  await sleep(800);
  mkdirSync(out, { recursive: true });
  for (const theme of ['light', 'dark']) {
    nativeTheme.themeSource = theme;
    await sleep(1200);
    const image = (await contents.capturePage()).resize({ width: 1600, quality: 'best' });
    writeFileSync(path.join(out, `screenshot-${theme}.png`), image.toPNG());
    console.log(`docs/images/screenshot-${theme}.png  ${image.getSize().width} × ${image.getSize().height}`);
  }
}

app.on('will-quit', (event) => event.preventDefault());
await import('../dist/main.js');
run().then(
  () => {
    rmSync(work, { recursive: true, force: true });
    app.exit(0);
  },
  (error) => {
    console.error(error);
    app.exit(1);
  },
);
