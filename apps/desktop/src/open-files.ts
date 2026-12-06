import path from 'node:path';

/**
 * 系统交给我们打开的文件：双击 .shiba 文件、"打开方式"、把文件拖到图标上、命令行参数。
 * 这个文件不依赖 Electron，在 Node 里单测。
 */

/** 能打开的扩展名，和网页"打开"能选的一样（apps/web/src/files.ts 的 OPEN_TYPES） */
export const OPENABLE_EXTENSIONS = ['.shiba', '.pdf', '.ai', '.pptx', '.psd', '.psb', '.svg', '.svgz'] as const;
/**
 * 保存与另存为支持的格式：原生 .shiba 以及嵌入了无损可编辑源数据的兼容格式（.ai / .pdf / .svg / .psd / .pptx）。
 * 外部软件创建的非 ShibaDesign 文件打开时不绑定写回句柄，只有用户在存储框选过或本应用存出的文件才写回
 */
export const WRITABLE_EXTENSIONS = ['.shiba', '.ai', '.pdf', '.svg', '.psd', '.pptx'] as const;

export interface SaveFormatFilter {
  readonly name: string;
  readonly extensions: readonly string[];
}

const ALL_SAVE_FILTERS: readonly SaveFormatFilter[] = [
  { name: 'ShibaDesign', extensions: ['shiba'] },
  { name: 'Adobe Illustrator', extensions: ['ai'] },
  { name: 'PDF', extensions: ['pdf'] },
  { name: 'SVG', extensions: ['svg'] },
  { name: 'Adobe Photoshop', extensions: ['psd'] },
  { name: 'PowerPoint', extensions: ['pptx'] },
];

/** 根据建议文件名的扩展名排列存储对话框的格式列表，把当前格式排在第一位 */
export function saveFiltersFor(suggestedName: string): SaveFormatFilter[] {
  const ext = path.extname(suggestedName).replace(/^\./, '').toLowerCase();
  const idx = ext ? ALL_SAVE_FILTERS.findIndex((f) => f.extensions.includes(ext)) : -1;
  if (idx <= 0) return [...ALL_SAVE_FILTERS];
  return [ALL_SAVE_FILTERS[idx]!, ...ALL_SAVE_FILTERS.slice(0, idx), ...ALL_SAVE_FILTERS.slice(idx + 1)];
}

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
