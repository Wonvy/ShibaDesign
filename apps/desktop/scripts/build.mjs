import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/**
 * 把主进程和预加载脚本各打成一个文件，放进 dist：
 * - main.js：主进程，ES 模块
 * - preload.cjs：预加载脚本。它跑在沙箱里，只能是一个 CommonJS 文件，除了 electron 不能引用别的模块
 * electron 由运行时提供，不打进去；自动更新用的 electron-updater 和它的依赖打进 main.js。安装包里只带这两个文件，不带 node_modules。
 *
 * 在 Windows 上另外编 .shiba 的缩略图处理程序（thumbnail/ShibaThumbnail.cs → dist/thumbnail/ShibaThumbnail.dll），
 * 打包时放进安装包的 resources/thumbnail（electron-builder.yml 的 win.extraResources），不进 asar。
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'dist');
rmSync(out, { recursive: true, force: true });

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  external: ['electron'],
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'info',
};

await build({
  ...common,
  entryPoints: [path.join(root, 'src/main.ts')],
  outfile: path.join(out, 'main.js'),
  format: 'esm',
  // 打进来的 electron-updater 是 CommonJS，里面用 require('electron')：ES 模块里没有 require，补一个
  banner: {
    js: "import { createRequire as __shibaRequire } from 'node:module';\nconst require = __shibaRequire(import.meta.url);",
  },
});
await build({
  ...common,
  entryPoints: [path.join(root, 'src/preload.ts')],
  outfile: path.join(out, 'preload.cjs'),
  format: 'cjs',
});

if (process.platform === 'win32') buildThumbnailHandler();

/**
 * 用 Windows 自带的 C# 编译器（.NET Framework 4 的 csc.exe，不用另装工具）编缩略图处理程序。
 * 编成 AnyCPU 的程序集：x64、arm64 的安装包用同一个文件
 */
function buildThumbnailHandler() {
  const windows = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
  const csc = ['Framework64', 'Framework']
    .map((dir) => path.join(windows, 'Microsoft.NET', dir, 'v4.0.30319', 'csc.exe'))
    .find((file) => existsSync(file));
  if (!csc) throw new Error('找不到 .NET Framework 4 的 C# 编译器（csc.exe），编不了缩略图处理程序');
  const target = path.join(out, 'thumbnail');
  mkdirSync(target, { recursive: true });
  execFileSync(
    csc,
    [
      '/nologo',
      '/target:library',
      '/platform:anycpu',
      '/optimize+',
      '/warnaserror+',
      `/out:${path.join(target, 'ShibaThumbnail.dll')}`,
      '/r:System.Drawing.dll',
      '/r:System.IO.Compression.dll',
      path.join(root, 'thumbnail', 'ShibaThumbnail.cs'),
    ],
    { stdio: 'inherit' },
  );
  console.log('  dist\\thumbnail\\ShibaThumbnail.dll');
}
