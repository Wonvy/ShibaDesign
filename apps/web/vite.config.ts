import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { brotliCompress, constants as zlibConstants } from 'node:zlib';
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
      // 预先压缩好的 .br 是服务器替原文件发的，网页、Service Worker 不按这个名字取
      return name === ASSET_MANIFEST || name.endsWith('.br') ? [] : [name];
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
 * 渲染引擎的 WASM（7 MB，压缩后两三 MB）是打开网页时最大的一个文件。不提示的话，浏览器要等主脚本下载、执行完，
 * 调到 CanvasKitInit 时才开始下它；在 index.html 里写一个 preload，和主脚本同时开始下载。
 * crossorigin 让这次预先下载和 CanvasKit 自己的 fetch（同源、带 cookie 的那种）对得上，浏览器才会拿来用
 */
function preloadEngine(): Plugin {
  let base = '/';
  return {
    name: 'shiba:preload-engine',
    apply: 'build',
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml: {
      order: 'post',
      handler(_html, context) {
        const wasm = Object.values(context.bundle ?? {}).find(
          (file) => file.type === 'asset' && /canvaskit-[^/]*\.wasm$/.test(file.fileName),
        );
        if (!wasm) return [];
        return [
          {
            tag: 'link',
            attrs: {
              rel: 'preload',
              href: `${base}${wasm.fileName}`,
              as: 'fetch',
              type: 'application/wasm',
              crossorigin: true,
            },
            injectTo: 'head',
          },
        ];
      },
    },
  };
}

/**
 * 预先压缩：脚本、样式、WASM 这些能压的文件旁边放一份 .br（Brotli 最高档）。服务器开了 brotli_static（nginx）
 * 或者同类的设置时直接发压好的：渲染引擎的 WASM 当场 gzip 约 2.9 MB，Brotli 最高档 2.2 MB；当场压的 Brotli
 * 为了快一般只用四五档，差得多。gzip 不另放：当场压和最高档只差百分之一二，不值得多占一份部署的空间。
 * 服务器不认这些文件时照常发原文件，没有坏处。
 * Brotli 最高档很慢（7 MB 的 WASM 要十秒），所以几个文件一起压，结果按内容的 SHA-1 存在 node_modules/.cache 里，
 * 下次构建内容没变的直接拿来用。按内容而不是按文件名认：清单、index.html 这些不带哈希的文件每次内容都可能不一样
 * （以前按"文件名像带哈希"认，asset-manifest.json 被当成了带哈希的，发出去的是上一次构建的清单）
 */
const COMPRESSIBLE = /\.(js|mjs|css|html|json|wasm|svg|txt|xml)$/;
const MIN_COMPRESS_BYTES = 1024;

function precompress(): Plugin {
  const brotli = promisify(brotliCompress);
  const cacheDir = path.resolve('node_modules/.cache/shiba-precompress');
  let outDir = '';
  const files = (dir: string, prefix = ''): string[] =>
    readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) return name === 'models' ? [] : files(dir, name);
      return COMPRESSIBLE.test(name) ? [name] : [];
    });
  return {
    name: 'shiba:precompress',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      mkdirSync(cacheDir, { recursive: true });
      await Promise.all(
        files(outDir).map(async (name) => {
          const file = path.join(outDir, name);
          if (statSync(file).size < MIN_COMPRESS_BYTES) return;
          const source = readFileSync(file);
          const cached = path.join(cacheDir, `${createHash('sha1').update(source).digest('hex')}.br`);
          let packed: Buffer;
          if (existsSync(cached)) packed = readFileSync(cached);
          else {
            packed = await brotli(source, {
              params: {
                [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
                [zlibConstants.BROTLI_PARAM_SIZE_HINT]: source.length,
              },
            });
            writeFileSync(cached, packed);
          }
          // 压不小的（已经压过的数据）不放
          if (packed.length < source.length * 0.9) writeFileSync(`${file}.br`, packed);
        }),
      );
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
  plugins: [react(), pdfjsAssets(), assetManifest(), preloadEngine(), precompress()],
  server: { host: '127.0.0.1', port: 5178, strictPort: true, headers: ISOLATION_HEADERS },
  preview: { headers: ISOLATION_HEADERS },
  optimizeDeps: { include: ['canvaskit-wasm'] },
});
