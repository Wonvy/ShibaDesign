import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, Menu, shell } from 'electron';

/**
 * 冒烟测试：真的把桌面版开起来走一遍，检查主进程和界面接得上。用 `npm run smoke -w @shiba/desktop` 跑
 * （先要 `npm run build` 构建出界面）。发布流程里每个系统打包之前也跑一遍。
 *
 * 做法：这个脚本自己当 Electron 的入口，把用户数据目录换到临时文件夹、把系统的对话框换成假的（直接回答），
 * 再加载真的主进程（dist/main.js），然后像用户一样操作：按键、拖鼠标、让系统"交来"一个文件、关窗口。
 * 检查的事项见下面每一步的 check。有一项不对就以非零的状态退出。
 *
 * 自动更新：起一个本地的假更新服务器（像 GitHub Release 上那样放 latest*.yml 和一个假的安装包，版本 99.0.0），
 * 用环境变量 SHIBA_UPDATE_FEED 让主进程从这里查（只在没打包时认）。Windows 上按"自己装"的做法测到下载好、
 * 提示重启为止（不真的装）；macOS、Linux 按"提示下载"的做法测到点"下载"打开的地址为止（浏览器换成假的，记下地址）。
 *
 * 环境变量 SHIBA_SMOKE_SHOT 是一个路径时，把最后的窗口截一张图存到那里。
 */

const work = mkdtempSync(path.join(os.tmpdir(), 'shiba-smoke-'));
app.setPath('userData', path.join(work, 'user-data'));
// 用 electron scripts/smoke.mjs 启动时 Electron 找不到桌面版的 package.json，版本号用的是它自己的
// （Linux 上是 "0.0"，自动更新认不出来、直接报错）。设成桌面版的版本号，和打好的包一样
app.setVersion(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);

const saved = path.join(work, 'smoke.shiba');
const second = path.join(work, '第二个 文件.shiba');
/** "置入链接的图片"选的图片（1×1 的 PNG） */
const linkedImage = path.join(work, '链接 图片.png');
const LINKED_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
/** 假的对话框被问到了什么、怎么答的 */
const asked = { save: 0, open: 0, link: 0, message: [] };
/** 询问框下一次答第几个按钮：0 保存，1 不保存，2 取消 */
let answer = 2;
dialog.showSaveDialog = async () => {
  asked.save += 1;
  return { canceled: false, filePath: saved };
};
dialog.showOpenDialog = async (_window, options) => {
  // 选要链接的图片的对话框（只列图片）
  if (options?.filters?.some((filter) => filter.extensions.includes('png'))) {
    asked.link += 1;
    return { canceled: false, filePaths: [linkedImage] };
  }
  asked.open += 1;
  return { canceled: false, filePaths: [second] };
};
dialog.showMessageBox = async (_window, options) => {
  asked.message.push({ message: options.message, buttons: options.buttons });
  return { response: answer };
};

/** 浏览器换成假的：记下要打开的地址 */
const opened = [];
shell.openExternal = async (url) => {
  opened.push(url);
};

// ───── 假的更新服务器 ─────
const installMode = process.platform === 'win32';
const fakeInstaller = randomBytes(64 * 1024);
const sha512 = createHash('sha512').update(fakeInstaller).digest('base64');
const updateFiles = {
  darwin: ['ShibaDesign-mac-x64.dmg', 'ShibaDesign-mac-arm64.dmg'],
  win32: ['ShibaDesign-win-x64.exe', 'ShibaDesign-win-arm64.exe'],
  linux: ['ShibaDesign-linux-x86_64.AppImage', 'ShibaDesign-linux-amd64.deb'],
}[process.platform];
const updateInfo = [
  'version: 99.0.0',
  'files:',
  ...updateFiles.flatMap((url) => [`  - url: ${url}`, `    sha512: ${sha512}`, `    size: ${fakeInstaller.length}`]),
  `path: ${updateFiles[0]}`,
  `sha512: ${sha512}`,
  "releaseDate: '2026-11-29T00:00:00.000Z'",
  '',
].join('\n');
const served = [];
const updateServer = createServer((request, response) => {
  const name = decodeURIComponent(new URL(request.url, 'http://localhost').pathname.slice(1));
  served.push(name);
  if (/^latest(-mac|-linux(-arm64)?)?\.yml$/.test(name)) {
    response.writeHead(200, { 'Content-Type': 'text/yaml' });
    response.end(updateInfo);
  } else if (updateFiles.includes(name)) {
    response.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': fakeInstaller.length });
    response.end(fakeInstaller);
  } else {
    response.writeHead(404);
    response.end();
  }
});
await new Promise((resolve) => updateServer.listen(0, '127.0.0.1', resolve));
process.env.SHIBA_UPDATE_FEED = `http://127.0.0.1:${updateServer.address().port}/`;
if (installMode) process.env.SHIBA_UPDATE_MODE = 'install';

/**
 * 主进程打出来的警告和没接住的错误：没通过时一起报出来。发布流程的日志要登录才能看，
 * 写进注解里不用登录也看得到（比如主窗口没建出来，原因多半在这里）
 */
const mainLog = [];
const describe = (value) => (value instanceof Error ? (value.stack ?? value.message) : String(value));
const originalWarn = console.warn;
console.warn = (...args) => {
  mainLog.push(args.map(describe).join(' '));
  originalWarn(...args);
};
process.on('uncaughtException', (error) => {
  mainLog.push(`uncaughtException: ${describe(error)}`);
  console.error(error);
});
process.on('unhandledRejection', (error) => {
  mainLog.push(`unhandledRejection: ${describe(error)}`);
  console.error(error);
});

const failures = [];
function check(name, ok, detail = '') {
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  (${detail})` : ''}`);
  if (!ok) failures.push(name);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 发布流程的运行器慢（没有显卡，渲染引擎用处理器画）：等的时间放宽 */
const SLOW = process.env.CI ? 4 : 1;
async function until(what, test, timeout = 30000) {
  timeout *= SLOW;
  const start = Date.now();
  for (;;) {
    try {
      const value = await test();
      if (value) return value;
    } catch {
      // 页面还在加载时执行不了脚本：接着等
    }
    if (Date.now() - start > timeout) throw new Error(`等不到：${what}`);
    await sleep(100);
  }
}

/**
 * 画布在窗口里的位置和大小。"shiba:ready"在编辑器建好时就标了，React 这时还没把画布画进页面，
 * 发布流程的运行器慢，马上去找会找不到（executeJavaScript 报"Script failed to execute"）：等到画布出来、有了大小
 */
function canvasBox(run) {
  return until(
    '画布',
    () =>
      run(
        `(() => { const c = document.querySelector('canvas'); if (!c) return null; const r = c.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? { x: r.x, y: r.y, w: r.width, h: r.height } : null; })()`,
      ),
    20000,
  );
}

async function run() {
  await app.whenReady();
  const window = await until('主窗口', () => BrowserWindow.getAllWindows()[0]).catch((error) => {
    // 拿不到单实例锁的话主进程直接退出，不建窗口
    throw new Error(`${error.message}（单实例锁：${app.hasSingleInstanceLock()}）`);
  });
  const contents = window.webContents;
  const page = (code) => contents.executeJavaScript(code, true);
  const consoleErrors = [];
  contents.on('console-message', (event) => {
    if (event.level === 'error') consoleErrors.push(event.message);
  });
  const mod = process.platform === 'darwin' ? 'meta' : 'control';
  const key = (keyCode, modifiers = []) => {
    contents.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    contents.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };

  // 1. 界面加载好
  await until('界面加载好', () => page(`performance.getEntriesByName('shiba:ready').length > 0`), 60000);
  // 带 --dev 跑的时候（npm run smoke -w @shiba/desktop -- --dev，要先开着 npm run dev）界面来自开发服务器
  const home = process.argv.includes('--dev') ? 'http://localhost:5173/' : 'app://shiba/';
  check(`界面从 ${home} 加载`, contents.getURL() === home, contents.getURL());
  check('界面里有 shibaDesktop', await page(`typeof window.shibaDesktop === 'object'`));
  check('界面碰不到 Node', await page(`typeof require === 'undefined' && typeof process === 'undefined'`));
  if (process.platform === 'darwin') {
    // 标题标签栏和窗口合成一条：左边给红绿灯让出位置
    check(
      '标题栏给红绿灯让出了位置',
      await page(
        `document.documentElement.dataset.desktop === 'darwin' && parseFloat(getComputedStyle(document.querySelector('.titlebar')).paddingLeft) >= 76`,
      ),
    );
  } else if (process.platform === 'win32') {
    // Windows 隐藏系统默认标题栏，由标题标签栏右侧自绘最小化、最大化/还原、关闭按钮
    check(
      '标题栏右侧显示窗口控制按钮',
      await page(
        `(() => {
          if (document.documentElement.dataset.desktop !== 'win32') return false;
          const ctrls = document.querySelectorAll('.titlebar .window-controls .window-ctrl');
          if (ctrls.length !== 3) return false;
          const r = ctrls[2].getBoundingClientRect();
          return r.width > 0 && r.height > 0 && r.right <= window.innerWidth + 1;
        })()`,
      ),
    );
    const wasMaximized = window.isMaximized();
    if (wasMaximized) window.unmaximize();
    await until('窗口非最大化', () => !window.isMaximized(), 5000);
    await page(`document.querySelector('.window-ctrl-maximize')?.click()`);
    await until(
      '窗口最大化且按钮切为还原',
      async () =>
        window.isMaximized() &&
        (await page(`document.querySelector('.window-controls')?.dataset.maximized === 'true'`)),
      5000,
    ).catch(() => undefined);
    check(
      '点击最大化按钮放大窗口并切换为还原图标',
      window.isMaximized() && (await page(`document.querySelector('.window-controls')?.dataset.maximized === 'true'`)),
    );
    await page(`document.querySelector('.window-ctrl-maximize')?.click()`);
    await until(
      '窗口还原',
      async () =>
        !window.isMaximized() &&
        (await page(`document.querySelector('.window-controls')?.dataset.maximized === 'false'`)),
      5000,
    ).catch(() => undefined);
    check(
      '再次点击还原按钮恢复窗口大小',
      !window.isMaximized() &&
        (await page(`document.querySelector('.window-controls')?.dataset.maximized === 'false'`)),
    );
  }
  // 多标签页：新建第二个标签、切回第一个、关掉第二个
  await page(`document.querySelector('.tab-add')?.click()`);
  await until('新建第二个标签页', () => page(`document.querySelectorAll('.doc-tab').length === 2`), 5000).catch(
    () => undefined,
  );
  check(
    '点击新建标签页后出现第二个标签并激活',
    await page(
      `document.querySelectorAll('.doc-tab').length === 2 && document.querySelectorAll('.doc-tab')[1]?.classList.contains('is-active')`,
    ),
  );
  await page(`document.querySelectorAll('.doc-tab')[0]?.click()`);
  await until(
    '切回第一个标签页',
    () => page(`document.querySelectorAll('.doc-tab')[0]?.classList.contains('is-active')`),
    5000,
  ).catch(() => undefined);
  check(
    '可以切换回第一个标签页',
    await page(`document.querySelectorAll('.doc-tab')[0]?.classList.contains('is-active')`),
  );
  await page(`document.querySelectorAll('.doc-tab .doc-tab-close')[1]?.click()`);
  await until('关掉第二个标签页', () => page(`document.querySelectorAll('.doc-tab').length === 1`), 5000).catch(
    () => undefined,
  );
  check('关掉第二个标签页后恢复为一个标签', await page(`document.querySelectorAll('.doc-tab').length === 1`));
  check('跨源隔离（去背景可以多线程）', await page(`crossOriginIsolated === true`));
  // 自己的协议上本来就不许注册（getRegistrations 会拒绝），两种都算没有
  check(
    '没有注册 Service Worker',
    (await page(`navigator.serviceWorker.getRegistrations().then((r) => r.length, () => 0)`)) === 0,
  );
  check('本地草稿用的 OPFS 能用', await page(`navigator.storage.getDirectory().then(() => true, () => false)`));
  // 内容安全策略：不许 eval；渲染引擎（WebAssembly）照样起来（下面"画布出来了"）。
  // 试 eval 时浏览器报的那一条违反策略的错是我们自己引起的，不算界面的报错
  const errorsBefore = consoleErrors.length;
  check(
    '内容安全策略挡住了 eval',
    await page(`(() => { try { (0, eval)('1'); return false; } catch { return true; } })()`),
  );
  // Worker（blob: 的，继承页面的策略）里照样能编译 WebAssembly：去背景的模型在 Worker 里跑
  check(
    '内容安全策略下 Worker 能编译 WebAssembly',
    await page(`new Promise((resolve) => {
      const code = 'WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0])).then(() => postMessage(true), () => postMessage(false))';
      const worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
      worker.onmessage = (event) => { resolve(event.data); worker.terminate(); };
      worker.onerror = () => resolve(false);
      setTimeout(() => resolve(false), 5000);
    })`),
  );
  await new Promise((resolve) => setTimeout(resolve, 200));
  consoleErrors
    .splice(errorsBefore)
    .filter((message) => !/unsafe-eval|Content Security Policy/i.test(message))
    .forEach((m) => consoleErrors.push(m));
  // 本机字体：主进程给了权限，不用问就能读（字体菜单里列出系统装的字体）
  const localFonts = await page(`navigator.permissions.query({ name: 'local-fonts' }).then(
    (p) => p.state === 'granted' ? window.queryLocalFonts().then((list) => ({ state: p.state, count: list.length }), (e) => ({ state: p.state, error: String(e) })) : { state: p.state },
    (e) => ({ error: String(e) }),
  )`);
  check(
    '本机字体：有权限，读得到',
    localFonts.state === 'granted' && !localFonts.error && localFonts.count >= 0,
    `${localFonts.state ?? ''} ${localFonts.count ?? localFonts.error ?? ''}`,
  );
  const canvas = await canvasBox(page);
  check('画布出来了', canvas.w > 200 && canvas.h > 200, `${canvas.w} × ${canvas.h}`);
  await until('窗口标题', () => window.getTitle().includes('ShibaDesign') && window.getTitle() !== 'ShibaDesign');
  const untitled = window.getTitle();
  check('标题是"未命名"加应用名', / — ShibaDesign$/.test(untitled), untitled);

  // 2. 画一个矩形：文档有了没保存的修改
  key('R');
  const cx = Math.round(canvas.x + canvas.w / 2);
  const cy = Math.round(canvas.y + canvas.h / 2);
  contents.sendInputEvent({ type: 'mouseDown', x: cx - 60, y: cy - 40, button: 'left', clickCount: 1 });
  for (let step = 1; step <= 6; step += 1) {
    contents.sendInputEvent({ type: 'mouseMove', x: cx - 60 + step * 20, y: cy - 40 + step * 14, button: 'left' });
    await sleep(16);
  }
  contents.sendInputEvent({ type: 'mouseUp', x: cx + 60, y: cy + 44, button: 'left', clickCount: 1 });
  const dirty = () => (process.platform === 'darwin' ? window.isDocumentEdited() : window.getTitle().startsWith('●'));
  await until('画完以后标成有修改', dirty, 5000).then(
    () => check('画了一个矩形，窗口标成有没保存的修改', true),
    () => check('画了一个矩形，窗口标成有没保存的修改', false, window.getTitle()),
  );

  // 3. 关窗口时问要不要保存，选"取消"：不关
  answer = 2;
  window.close();
  await until('关窗口前的询问', () => asked.message.length > 0, 5000).catch(() => undefined);
  await sleep(300);
  check('有修改时关窗口会问', asked.message.length === 1, JSON.stringify(asked.message[0] ?? null));
  check('选"取消"以后窗口还在', !window.isDestroyed() && window.isVisible());

  // 4. 保存（⌘S / Ctrl+S）：没存过，弹存储对话框，写到选的路径
  key('S', [mod]);
  await until('保存到文件', () => existsSync(saved) && statSync(saved).size > 0, 15000).then(
    () => check('⌘S 弹了存储对话框，文件写出来了', asked.save === 1, `${statSync(saved).size} 字节`),
    () => check('⌘S 弹了存储对话框，文件写出来了', false, `问了 ${asked.save} 次`),
  );
  await until('存完不再是有修改', () => !dirty(), 5000).catch(() => undefined);
  check('存完以后标题是文件名、没有修改了', window.getTitle().startsWith('smoke.shiba') && !dirty(), window.getTitle());
  if (process.platform === 'darwin') {
    check('标题栏知道是哪个文件', window.getRepresentedFilename() === saved, window.getRepresentedFilename());
  }
  // 存出来的文件带着封面的缩略图（画的矩形直接在画布上、没有画板时，封面是整个页面）；
  // Windows 上再用缩略图处理程序（资源管理器用的那个）从这个文件里取一遍
  check('存出来的文件里有封面的缩略图', readFileSync(saved).includes('thumbnail.png'));
  if (process.platform === 'win32') {
    const result = readThumbnailOnWindows(saved);
    check('缩略图处理程序取得出这个文件的缩略图', result.ok, result.detail);
  }

  // 5. 系统交来一个文件（macOS 的 open-file；别的系统是再启动一次带着路径，走 second-instance）
  copyFileSync(saved, second);
  if (process.platform === 'darwin') app.emit('open-file', { preventDefault() {} }, second);
  else app.emit('second-instance', {}, ['shibadesign', second], work);
  await until('打开交来的文件', () => window.getTitle().startsWith('第二个 文件.shiba'), 15000).then(
    () => check('系统交来的文件在窗口里打开了', true, window.getTitle()),
    () => check('系统交来的文件在窗口里打开了', false, window.getTitle()),
  );

  // 6. 改一下再存：直接写回那个文件，不再弹对话框
  const before = statSync(second).mtimeMs;
  await sleep(50);
  key('A', [mod]);
  key('Delete');
  await until('删掉以后标成有修改', dirty, 5000).catch(() => undefined);
  key('S', [mod]);
  await until('写回原文件', () => statSync(second).mtimeMs > before && !dirty(), 15000).then(
    () => check('改了以后 ⌘S 直接写回原文件', asked.save === 1, `${statSync(second).size} 字节`),
    () => check('改了以后 ⌘S 直接写回原文件', false, `修改时间没变，问了 ${asked.save} 次`),
  );
  check('旁边没有留下临时文件', !existsSync(`${second}.${process.pid}.tmp`));

  // 7. "打开最近"里记着这两个文件（存在界面的 IndexedDB 里，记的是令牌不是路径）
  const recent = await page(`new Promise((resolve) => {
    const open = indexedDB.open('shibadesign-recent');
    open.onerror = () => resolve(null);
    open.onsuccess = () => {
      const request = open.result.transaction('recent').objectStore('recent').get('files');
      request.onsuccess = () => resolve((request.result ?? []).map((f) => ({ name: f.name, kind: f.handle && f.handle.kind, token: typeof (f.handle && f.handle.token) })));
      request.onerror = () => resolve(null);
    };
  })`);
  check(
    '"打开最近"里有这两个文件',
    Array.isArray(recent) &&
      recent.length === 2 &&
      recent.every((f) => f.kind === 'shiba-desktop-file' && f.token === 'string'),
    JSON.stringify(recent),
  );
  const table = JSON.parse(readFileSync(path.join(app.getPath('userData'), 'opened-files.json'), 'utf8'));
  check(
    '主进程记着这两个令牌对应的路径',
    table.length === 2 && table.some((e) => e.path === saved) && table.some((e) => e.path === second),
  );
  check(
    '界面拿不到没发过令牌的文件',
    (await page(`fetch('app://shiba/.file/00000000-0000-0000-0000-000000000000').then((r) => r.status)`)) === 404,
  );
  check(
    '界面跳不出自己的文件夹',
    (await page(`fetch('app://shiba/%2e%2e/%2e%2e/package.json').then((r) => r.status)`)) === 404,
  );

  // 8. 从文件菜单的"打开…"打开（系统的打开对话框）
  key('O', [mod]);
  await until('打开对话框', () => asked.open === 1, 5000).then(
    () => check('⌘O 弹了系统的打开对话框', true),
    () => check('⌘O 弹了系统的打开对话框', false),
  );

  // 8½. 链接的图片：选一张图片拿到链接用的令牌（不是路径），按令牌从 app://shiba/.link/ 读得到原图；
  // 不认识的令牌、拿链接的令牌去读打开的文件，都读不到
  writeFileSync(linkedImage, LINKED_PNG);
  const linked = await page(`window.shibaDesktop.pickLinkedImages(false)`);
  check(
    '"置入链接的图片"弹了只列图片的打开对话框，给了令牌和文件名',
    asked.link === 1 && linked.length === 1 && linked[0].name === '链接 图片.png' && !linked[0].token.includes(work),
    JSON.stringify(linked),
  );
  const linkToken = linked[0]?.token ?? 'missing-token';
  const linkRead = await page(
    `Promise.all([
      fetch('app://shiba/.link/' + encodeURIComponent(${JSON.stringify(linkToken)})).then(async (r) => r.ok ? (await r.arrayBuffer()).byteLength : -r.status),
      fetch('app://shiba/.link/00000000-0000-0000-0000-000000000000').then((r) => r.status),
      fetch('app://shiba/.file/' + encodeURIComponent(${JSON.stringify(linkToken)})).then((r) => r.status),
    ])`,
  );
  check(
    '按链接的令牌读得到原图，别的读不到',
    linkRead[0] === LINKED_PNG.length && linkRead[1] === 404 && linkRead[2] === 404,
    JSON.stringify(linkRead),
  );

  // 9. 关于：系统菜单里的"关于"让界面打开自己的关于对话框
  contents.send('desktop:menu-command', 'about');
  const about = await until(
    '关于对话框',
    () => page(`document.querySelector('.dialog.about')?.innerText ?? ''`),
    5000,
  ).catch(() => '');
  check('"关于"对话框打开了，写着版本号', /\d+\.\d+\.\d+/.test(about), about.replace(/\s+/g, ' ').slice(0, 120));
  // 开关的状态是向主进程要的，晚一点出来
  const updatesRow = await until(
    '关于里的更新一行',
    async () =>
      /Check automatically|自动检查/.test(await page(`document.querySelector('.dialog.about')?.innerText ?? ''`)),
    5000,
  ).catch(() => false);
  check('"关于"里有自动检查更新的开关', updatesRow === true);

  if (process.env.SHIBA_SMOKE_SHOT) {
    await sleep(300);
    writeFileSync(process.env.SHIBA_SMOKE_SHOT, (await contents.capturePage()).toPNG());
  }
  await page(`document.querySelector('.dialog.about .text-btn.is-primary')?.click()`);

  // 10. 检查更新：从假的更新服务器查到 99.0.0
  if (process.platform === 'darwin') {
    const appMenu = Menu.getApplicationMenu()?.items[0]?.submenu?.items ?? [];
    check(
      'macOS 的应用菜单里有"检查更新"',
      appMenu.some((item) => item.label === 'Check for Updates…' || item.label === '检查更新…'),
    );
  }
  await page(`window.shibaDesktop.checkForUpdates()`);
  const toastText = () => page(`[...document.querySelectorAll('.toast')].map((t) => t.innerText).join(' | ')`);
  if (installMode) {
    // 自己装的做法：后台下载假的安装包，校验 sha512，下好了提示重启
    await until('下载好了', async () => /99\.0\.0 is ready|99\.0\.0 下载好了/.test(await toastText()), 20000).then(
      async () => check('查到新版本、在后台下载好了，提示重启', true, await toastText()),
      async () =>
        check('查到新版本、在后台下载好了，提示重启', false, `${await toastText()}；服务器发过 ${served.join(', ')}`),
    );
    check('下载的是这种芯片的安装程序', served.includes(`ShibaDesign-win-${process.arch}.exe`), served.join(', '));
  } else {
    // 提示下载的做法：点"下载"在浏览器里打开对应的安装包
    await until(
      '有新版本的提示',
      async () => /99\.0\.0 is available|99\.0\.0 出来了/.test(await toastText()),
      20000,
    ).then(
      async () => check('查到新版本，提示可以下载', true, await toastText()),
      async () => check('查到新版本，提示可以下载', false, `${await toastText()}；服务器发过 ${served.join(', ')}`),
    );
    await page(
      `[...document.querySelectorAll('.toast .toast-action')].find((b) => b.innerText === 'Download' || b.innerText === '下载')?.click()`,
    );
    const expected =
      process.platform === 'darwin'
        ? `https://github.com/Wonvy/ShibaDesign/releases/download/v99.0.0/ShibaDesign-mac-${process.arch}.dmg`
        : 'https://github.com/Wonvy/ShibaDesign/releases/tag/v99.0.0';
    await until('打开下载地址', () => opened.length > 0, 5000).catch(() => undefined);
    check('点"下载"打开这种芯片的安装包', opened[0] === expected, opened.join(', '));
  }

  // 11. 多窗口：新建窗口有自己的一份草稿；关掉它（还有第一个窗口开着）时窗口关了、它的草稿扔掉
  const windowsFile = path.join(app.getPath('userData'), 'windows.json');
  const titleBefore = window.getTitle();
  await page(`window.shibaDesktop.newWindow()`);
  const other = await until(
    '新窗口',
    () => BrowserWindow.getAllWindows().find((w) => w !== window && w.webContents.getURL().includes('window=2')),
    10000,
  ).catch(() => null);
  check('"新建窗口"开了第二个窗口', !!other, other ? other.webContents.getURL() : '');
  if (other) {
    const page2 = (code) => other.webContents.executeJavaScript(code, true);
    await until('第二个窗口加载好', () => page2(`performance.getEntriesByName('shiba:ready').length > 0`), 60000);
    const area = await canvasBox(page2);
    const box = { x: area.x + area.w / 2, y: area.y + area.h / 2 };
    other.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'R' });
    other.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'R' });
    other.webContents.sendInputEvent({
      type: 'mouseDown',
      x: Math.round(box.x - 40),
      y: Math.round(box.y - 30),
      button: 'left',
      clickCount: 1,
    });
    other.webContents.sendInputEvent({
      type: 'mouseMove',
      x: Math.round(box.x + 40),
      y: Math.round(box.y + 30),
      button: 'left',
    });
    other.webContents.sendInputEvent({
      type: 'mouseUp',
      x: Math.round(box.x + 40),
      y: Math.round(box.y + 30),
      button: 'left',
      clickCount: 1,
    });
    const folders = (run) =>
      run(
        `navigator.storage.getDirectory().then(async (root) => { const out = []; for await (const [name] of root.entries()) out.push(name); return out; })`,
      );
    await until('第二个窗口的草稿', async () => (await folders(page2)).includes('draft-2'), 10000).catch(
      () => undefined,
    );
    check(
      '第二个窗口的草稿存在自己的文件夹里',
      (await folders(page2)).includes('draft-2'),
      (await folders(page2)).join(', '),
    );
    check('第一个窗口的文档没变', window.getTitle() === titleBefore, window.getTitle());
    check('记着开着的两个窗口', readFileSync(windowsFile, 'utf8') === '[1,2]', readFileSync(windowsFile, 'utf8'));
    answer = 1;
    const otherClosed = new Promise((resolve) => other.once('closed', resolve));
    other.close();
    await Promise.race([otherClosed, sleep(8000 * SLOW)]);
    check('关掉第二个窗口，第一个还开着', other.isDestroyed() && !window.isDestroyed());
    await until('草稿扔掉了', async () => !(await folders(page)).includes('draft-2'), 5000).catch(() => undefined);
    check('关掉的窗口的草稿扔掉了', !(await folders(page)).includes('draft-2'), (await folders(page)).join(', '));
    check('只记着第一个窗口', readFileSync(windowsFile, 'utf8') === '[1]', readFileSync(windowsFile, 'utf8'));
  }

  // 12. 再画一个，关窗口，选"不保存"：窗口关掉、应用退出
  key('R');
  contents.sendInputEvent({ type: 'mouseDown', x: cx - 30, y: cy - 30, button: 'left', clickCount: 1 });
  contents.sendInputEvent({ type: 'mouseMove', x: cx + 30, y: cy + 30, button: 'left' });
  contents.sendInputEvent({ type: 'mouseUp', x: cx + 30, y: cy + 30, button: 'left', clickCount: 1 });
  await until('又有了修改', dirty, 5000).catch(() => undefined);
  answer = 1;
  const closed = new Promise((resolve) => window.once('closed', resolve));
  const state = path.join(app.getPath('userData'), 'window-state.json');
  window.close();
  await Promise.race([closed, sleep(8000 * SLOW)]);
  check('选"不保存"以后窗口关了', window.isDestroyed());
  check('记下了窗口的位置', existsSync(state), existsSync(state) ? readFileSync(state, 'utf8') : '');
  // 运行器上没有显卡时浏览器自己会报几条建不了 WebGL 的错（界面会改用处理器画），那里只列出来、不算没通过
  if (process.env.CI) console.log(`界面的报错 ${consoleErrors.length} 条：${consoleErrors.slice(0, 5).join(' | ')}`);
  else check('界面没有报错', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
}

/** 用编好的缩略图处理程序（dist/thumbnail/ShibaThumbnail.dll）从文件里取缩略图，见 check-thumbnail.ps1 */
function readThumbnailOnWindows(file) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const system32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  const run = spawnSync(
    path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    [
      ...[
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        path.join(here, 'check-thumbnail.ps1'),
      ],
      ...['-Dll', path.join(here, '..', 'dist', 'thumbnail', 'ShibaThumbnail.dll'), '-Files', file, '-FilesOnly'],
    ],
    { encoding: 'utf8', timeout: 60000 },
  );
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim();
  return { ok: run.status === 0, detail: output.split(/\r?\n/).slice(-3).join(' | ') };
}

// 关了窗口主进程会退出应用：在它真的退出之前把结果报出来
app.on('will-quit', (event) => {
  event.preventDefault();
  setTimeout(() => finish(), 300);
});

let finished = false;
function finish(error) {
  if (finished) return;
  finished = true;
  if (error) {
    const text = error instanceof Error ? (error.stack ?? error.message) : JSON.stringify(error);
    console.error(text);
    failures.push(text);
  }
  console.log(failures.length === 0 ? '\n全部通过' : `\n${failures.length} 项没通过：${failures.join('；')}`);
  if (failures.length > 0 && mainLog.length > 0) console.log(`主进程的警告和错误：\n${mainLog.join('\n')}`);
  // 在发布流程里，把没通过的几项（和主进程最后几条警告）标到这次运行上（GitHub Actions 的注解）
  if (failures.length > 0 && process.env.GITHUB_ACTIONS) {
    const notes = mainLog.length > 0 ? `；主进程：${mainLog.slice(-5).join(' / ')}` : '';
    console.log(`::error title=smoke (${process.platform})::${(failures.join('；') + notes).replace(/\r?\n/g, ' ')}`);
  }
  updateServer.close();
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {
    // Windows 上程序还开着的时候有的文件删不掉：临时文件夹留着也没关系
  }
  app.exit(failures.length === 0 ? 0 : 1);
}

await import('../dist/main.js');
run().then(
  () => finish(),
  (error) => finish(error),
);
setTimeout(() => finish(new Error('太久没跑完')), 120000 * SLOW);
