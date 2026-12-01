import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 打开网页时只下载要用的：打开 PPTX、PSD、SVG 的转换器不进主脚本（见 architecture.md 的"加载和体积"）。
 * 主脚本里只引用它们的错误类和判断 SVG、.ai 的小函数，这些放在单独的小文件里、不引用别的东西（只引用类型的可以，编译后就没了）；
 * 转换器本身由 importers.ts 按需加载。有人在主脚本的文件里直接 import 转换器，主脚本就又变大了，这里拦一下
 */

const root = path.resolve(__dirname, '../../..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');

function sources(dir: string): string[] {
  return readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const name = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return sources(name);
    return /\.tsx?$/.test(entry.name) ? [name] : [];
  });
}

describe('主脚本不带转换器', () => {
  it('错误类、判断 SVG 和 .ai 的小文件不引用别的模块', () => {
    for (const file of [
      'packages/io/src/pdf/errors.ts',
      'packages/io/src/pptx/errors.ts',
      'packages/io/src/psd/errors.ts',
      'packages/io/src/svg-import/errors.ts',
      'packages/io/src/svg-import/sniff.ts',
      'packages/io/src/pdf/ai.ts',
    ]) {
      expect(read(file), file).not.toMatch(/^import (?!type )/m);
    }
  });

  it('网页里只有 importers.ts 引用 importPptx、importPsd、importSvg，别处按需 import 它', () => {
    const offenders = sources('apps/web/src').filter((file) => {
      if (file.endsWith('/importers.ts')) return false;
      const text = read(file);
      const statics = [...text.matchAll(/import\s*{([^}]*)}\s*from\s*'@shiba\/io'/g)].map((m) => m[1]!);
      return statics.some((names) => /\bimport(Pptx|Psd|Svg|Pdf)\b/.test(names));
    });
    expect(offenders).toEqual(['apps/web/src/pdf.ts']);
    // pdf.ts 自己就是按需加载的（files.ts 里 import('./pdf')）
    expect(read('apps/web/src/files.ts')).toMatch(/import\('\.\/pdf'\)/);
    expect(read('apps/web/src/files.ts')).toMatch(/import\('\.\/importers'\)/);
    expect(read('packages/io/package.json')).toMatch(/"sideEffects": false/);
  });

  it('网页里不静态引用 writePptx、writePsd 或 @shiba/renderer/pptx、psd，保持导出按需分包', () => {
    const offenders = sources('apps/web/src').filter((file) => {
      const text = read(file);
      const ioStatics = [...text.matchAll(/import\s*{([^}]*)}\s*from\s*'@shiba\/io'/g)].map((m) => m[1]!);
      if (ioStatics.some((names) => /\bwrite(Pptx|Psd)\b/.test(names))) return true;
      return /from\s*['"]@shiba\/renderer\/(pptx|psd)['"]/.test(text);
    });
    expect(offenders).toEqual([]);
  });
});
