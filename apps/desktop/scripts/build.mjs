import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

/**
 * 把主进程和预加载脚本各打成一个文件，放进 dist：
 * - main.js：主进程，ES 模块
 * - preload.cjs：预加载脚本。它跑在沙箱里，只能是一个 CommonJS 文件，除了 electron 不能引用别的模块
 * electron 由运行时提供，不打进去；自动更新用的 electron-updater 和它的依赖打进 main.js。安装包里只带这两个文件，不带 node_modules。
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
