import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * pdf.js 解析某些 PDF 时要按需下载的附带资源：字符映射表（东亚文字）、标准字体（PDF 没有内嵌的 Helvetica、Times 等）、
 * 图片解码器（JPEG 2000、JBIG2）和色彩配置。它们放在 /pdfjs/ 下：开发时直接从 node_modules 里读，构建时拷进产物。
 */
function pdfjsAssets(): Plugin {
  const root = path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const directories = ['cmaps', 'standard_fonts', 'wasm', 'iccs'];
  // 脚本沙箱是给 PDF 表单里的 JavaScript 用的，我们不执行 PDF 里的脚本
  const wanted = (file: string): boolean => !file.startsWith('quickjs');
  const contentType = (file: string): string =>
    file.endsWith('.wasm') ? 'application/wasm' : file.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';

  return {
    name: 'shiba:pdfjs-assets',
    configureServer(server) {
      server.middlewares.use('/pdfjs', (request, response, next) => {
        const [directory, file, ...rest] = decodeURIComponent((request.url ?? '').split('?')[0]!)
          .replace(/^\/+/, '')
          .split('/');
        // 只放行这几个目录下的单个文件，不允许借路径跳到别处
        const allowed =
          directory !== undefined &&
          file !== undefined &&
          rest.length === 0 &&
          directories.includes(directory) &&
          path.basename(file) === file &&
          wanted(file);
        if (!allowed) return next();
        try {
          const data = readFileSync(path.join(root, directory, file));
          response.setHeader('Content-Type', contentType(file));
          response.end(data);
        } catch {
          next();
        }
      });
    },
    generateBundle() {
      for (const directory of directories) {
        for (const file of readdirSync(path.join(root, directory))) {
          if (!wanted(file)) continue;
          this.emitFile({
            type: 'asset',
            fileName: `pdfjs/${directory}/${file}`,
            source: readFileSync(path.join(root, directory, file)),
          });
        }
      }
    },
  };
}

/**
 * 构建出来的全部文件列一张清单（asset-manifest.json），给离线用的 Service Worker 和"有新版本"的提示用：
 * - Service Worker 联网打开网页时取一次清单，存着的文件里新旧两个版本都不用的删掉（public/sw.js 的 prune）
 * - 网页隔一阵取一次清单，自己的脚本不在清单里了就是部署了新版本，提示刷新（src/offline.ts）
 * 去背景的模型（models/）不经过 Service Worker，不列。清单本身不列
 */
const ASSET_MANIFEST = 'asset-manifest.json';

function assetManifest(): Plugin {
  const list = (root: string, prefix = ''): string[] =>
    readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) return name === 'models' ? [] : list(root, name);
      return name === ASSET_MANIFEST ? [] : [name];
    });
  return {
    name: 'shiba:asset-manifest',
    apply: 'build',
    writeBundle(options) {
      const dir = options.dir;
      if (!dir) return;
      const files = list(dir).sort();
      writeFileSync(path.join(dir, ASSET_MANIFEST), JSON.stringify({ files }) + '\n');
    },
  };
}

/**
 * 跨源隔离：页面有了 SharedArrayBuffer，去背景的模型才能多线程跑（见 workers/matting.worker.ts）。
 * 代价是页面里的跨源资源都要明确允许被嵌入（CORP / CORS）；我们的字体、脚本、模型都是同源的，演讲者视图这类弹窗
 * 是同源的 about:blank，不受影响。部署时静态服务器也要加上这两个响应头，不加时照常能用，只是去背景回到单线程
 */
const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  plugins: [react(), pdfjsAssets(), assetManifest()],
  server: { port: 5173, strictPort: true, headers: ISOLATION_HEADERS },
  preview: { headers: ISOLATION_HEADERS },
  optimizeDeps: { include: ['canvaskit-wasm'] },
});
