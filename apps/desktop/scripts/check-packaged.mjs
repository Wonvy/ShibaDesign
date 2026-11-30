import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 把打好的包真的启动一下（`npm run check-packaged -w @shiba/desktop`，要先 `npm run dist`）。
 * 冒烟测试（smoke.mjs）跑的是没打包的主进程；这里查的是打包这一步有没有弄坏：界面有没有放进安装包、
 * 主进程在 asar 里找不找得到它、关掉的那几个开关（electronFuses）会不会让程序起不来。发布流程里每个系统都跑。
 *
 * 做法：找到 release 里和这台机器芯片一样的那份没压成安装包的程序，用一个临时的用户数据目录启动，
 * 命令行带一个 .shiba 文件，然后从外面看它留下的两个文件：
 * - opened-files.json 里记下了这个文件：主进程起来了，界面从安装包里加载出来、渲染引擎起来了、
 *   预加载脚本接上了，界面来取了要打开的文件
 * - 让它退出以后有 window-state.json：关窗口时主进程和界面的一问一答走通了（Windows 上只能强行结束，不查这一项）
 * 另外查一下自动更新要的 app-update.yml 打进去了没有。
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const release = path.join(root, 'release');

/** 这台机器能直接跑的那份程序 */
function findExecutable() {
  const arch = process.arch;
  const candidates =
    process.platform === 'darwin'
      ? [`mac-${arch}`, 'mac'].map((dir) => path.join(release, dir, 'ShibaDesign.app/Contents/MacOS/ShibaDesign'))
      : process.platform === 'win32'
        ? [`win-${arch}-unpacked`, 'win-unpacked'].map((dir) => path.join(release, dir, 'ShibaDesign.exe'))
        : [`linux-${arch}-unpacked`, 'linux-unpacked'].map((dir) => path.join(release, dir, 'shibadesign'));
  // x64 的那份文件夹名字里不带芯片：只有这台机器是 x64 时才用它
  const usable = candidates.filter((file, index) => existsSync(file) && (index === 0 || arch === 'x64'));
  if (usable.length === 0) {
    const have = existsSync(release) ? readdirSync(release).join(', ') : '（没有 release 文件夹）';
    throw new Error(`release 里没有这台机器（${process.platform} ${arch}）能跑的程序：${have}`);
  }
  return usable[0];
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** 在发布流程里，把没通过的原因标到这次运行上（GitHub Actions 的注解） */
function fail(message) {
  if (process.env.GITHUB_ACTIONS) console.log(`::error title=check-packaged (${process.platform})::${message}`);
  console.error(`✗ ${message}`);
  process.exitCode = 1;
}

const executable = findExecutable();

// 自动更新要的 app-update.yml 打进了安装包（electron-builder.yml 的 publish 一段），写着我们的仓库
const resources =
  process.platform === 'darwin'
    ? path.resolve(path.dirname(executable), '../Resources')
    : path.join(path.dirname(executable), 'resources');
try {
  const config = readFileSync(path.join(resources, 'app-update.yml'), 'utf8');
  if (/provider: github/.test(config) && /repo: ShibaDesign/.test(config))
    console.log('✓ 带着自动更新的设置（app-update.yml）');
  else fail(`app-update.yml 的内容不对：${config}`);
} catch (error) {
  fail(`安装包里没有 app-update.yml：${error.message}`);
}
const work = mkdtempSync(path.join(os.tmpdir(), 'shiba-packaged-'));
const userData = path.join(work, 'user-data');
const sample = path.join(work, '检查 用的.shiba');
// 内容不是真的文档也行：界面会提示打不开，但能看出它来取过这个文件
writeFileSync(sample, 'not a real document');

console.log(`启动 ${path.relative(root, executable)}`);
const output = [];
// 不让它去 GitHub 查更新（SHIBA_NO_UPDATES）：检查的是打包这一步，不是网络
const child = spawn(executable, [`--user-data-dir=${userData}`, sample], {
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, SHIBA_NO_UPDATES: '1' },
});
child.stdout.on('data', (chunk) => output.push(String(chunk)));
child.stderr.on('data', (chunk) => output.push(String(chunk)));
const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
let gone = null;
void exited.then((result) => (gone = result));

const tokensFile = path.join(userData, 'opened-files.json');
const opened = () => {
  try {
    return JSON.parse(readFileSync(tokensFile, 'utf8')).some((entry) => entry.path === sample);
  } catch {
    return false;
  }
};
const deadline = Date.now() + 90_000;
while (!opened() && gone === null && Date.now() < deadline) await sleep(250);

if (opened()) console.log('✓ 界面加载出来了，来取了命令行里的文件');
else if (gone) fail(`程序自己退出了（${JSON.stringify(gone)}）：${output.join('').slice(-1500)}`);
else fail(`等了 90 秒界面没有来取文件：${output.join('').slice(-1500)}`);

if (gone === null) {
  if (process.platform === 'win32') {
    child.kill();
  } else {
    // 像用户退出应用那样结束：主进程让界面把草稿写完，再记下窗口的位置
    child.kill('SIGTERM');
    const result = await Promise.race([exited, sleep(20_000).then(() => null)]);
    if (result === null) {
      fail('让它退出，20 秒还没退');
      child.kill('SIGKILL');
    } else if (opened()) {
      if (existsSync(path.join(userData, 'window-state.json'))) console.log('✓ 正常退出，记下了窗口的位置');
      else fail('退出了，但没有记下窗口的位置（关窗口时界面没有回话？）');
    }
  }
  await Promise.race([exited, sleep(5000)]);
}

try {
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
} catch {
  // Windows 上刚结束的程序可能还占着文件：临时文件夹留着也没关系
}
if (process.exitCode) console.error('\n打好的包有问题');
else console.log('\n打好的包能用');
