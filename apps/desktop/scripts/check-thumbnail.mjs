import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 检查 Windows 上 .shiba 的缩略图处理程序：`npm run check-thumbnail -w @shiba/desktop`（会先编一遍）。
 * 真正的检查在 check-thumbnail.ps1 里（要在 Windows 上把处理程序建出来调），这里只是找到编好的 DLL、把参数传过去。
 * 别的系统上什么也不做。
 *
 * 参数原样交给 check-thumbnail.ps1：
 *   --files a.shiba b.shiba   另外拿这几个真文件试
 *   --out <文件夹>             把拿到的缩略图存成 PNG，用眼睛看
 *   --shell                    另外走一遍资源管理器取缩略图的路（会临时往当前用户的注册表里登记一个测试用的扩展名，测完删掉）
 */

if (process.platform !== 'win32') {
  console.log('缩略图处理程序只在 Windows 上有，跳过');
  process.exit(0);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dll = path.join(root, 'dist', 'thumbnail', 'ShibaThumbnail.dll');
if (!existsSync(dll)) {
  console.error(`没有 ${dll}：先 node scripts/build.mjs`);
  process.exit(1);
}

const args = ['-Dll', dll];
const rest = process.argv.slice(2);
for (let i = 0; i < rest.length; i++) {
  const arg = rest[i];
  if (arg === '--shell') args.push('-Shell');
  else if (arg === '--out') args.push('-Out', path.resolve(rest[++i] ?? '.'));
  else if (arg === '--files') {
    const files = [];
    while (i + 1 < rest.length && !rest[i + 1].startsWith('--')) files.push(path.resolve(rest[++i]));
    // -File 方式下传不了数组：用 | 隔开（Windows 的文件名里不会有 |）
    if (files.length > 0) args.push('-Files', files.join('|'));
  } else {
    console.error(`不认识的参数 ${arg}`);
    process.exit(1);
  }
}

const windows = process.env.SystemRoot ?? 'C:\\Windows';
const powershell = path.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const result = spawnSync(
  powershell,
  [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    path.join(root, 'scripts', 'check-thumbnail.ps1'),
    ...args,
  ],
  { stdio: 'inherit' },
);
process.exit(result.status ?? 1);
