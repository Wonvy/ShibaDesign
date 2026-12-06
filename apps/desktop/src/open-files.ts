import path from 'node:path';

/**
 * 系统交给我们打开的文件：双击 .shiba 文件、"打开方式"、把文件拖到图标上、命令行参数。
 * 这个文件不依赖 Electron，在 Node 里单测。
 */

/** 能打开的扩展名，和网页"打开"能选的一样（apps/web/src/files.ts 的 OPEN_TYPES） */
export const OPENABLE_EXTENSIONS = ['.shiba', '.pdf', '.ai', '.pptx', '.psd', '.psb', '.svg', '.svgz'] as const;
/** 保存时能写回去的只有自己的格式：PDF、.ai、PPTX 这些是转换成一份新文档打开的，原文件不动 */
export const WRITABLE_EXTENSIONS = ['.shiba'] as const;

/**
 * 能链接的图片（"置入链接的图片"，见 main.ts 的 pickLinkedImages）：界面按令牌读原图，看改过没有。
 * 只认位图；SVG 放进来是拆成可以编辑的对象，不是一张图片，不能链接
 */
export const LINKABLE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif'] as const;

/** 外部字体管理器传入的字体文件扩展名 */
export const FONT_EXTENSIONS = ['.ttf', '.otf', '.ttc', '.otc', '.woff', '.woff2'] as const;

function hasExtension(file: string, extensions: readonly string[]): boolean {
  return extensions.includes(path.extname(file).toLowerCase());
}

export function isOpenable(file: string): boolean {
  return hasExtension(file, OPENABLE_EXTENSIONS);
}

export function isLinkable(file: string): boolean {
  return hasExtension(file, LINKABLE_EXTENSIONS);
}

export function isFontFile(file: string): boolean {
  return hasExtension(file, FONT_EXTENSIONS);
}

export function isWritable(file: string): boolean {
  return hasExtension(file, WRITABLE_EXTENSIONS);
}

/**
 * 命令行参数里要打开的文件，补成绝对路径。第一个参数是程序自己，跳过；开关（- 开头，Chromium 和 macOS 会塞进来一些）
 * 和扩展名不认识的参数（开发时的 "."）不算。只按扩展名认，文件在不在、读不读得了留到真的去读的时候
 */
export function filesFromArgv(argv: readonly string[], cwd: string): string[] {
  const files: string[] = [];
  for (const arg of argv.slice(1)) {
    if (!arg || arg.startsWith('-') || !isOpenable(arg)) continue;
    const file = path.resolve(cwd, arg);
    if (!files.includes(file)) files.push(file);
  }
  return files;
}
