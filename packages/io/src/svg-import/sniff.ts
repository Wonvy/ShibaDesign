/**
 * 不用解析就能回答的两件事（网页的主脚本里要用，单独放一个小文件，导入器本身用到时才加载）：
 * 文件最大多大、粘贴的文字是不是 SVG 代码
 */

/** 文件（解压以后）最大多少字节 */
export const MAX_SVG_BYTES = 64 * 1024 * 1024;

/** 看起来像不像一段 SVG（粘贴的文字是不是 SVG 代码） */
export function looksLikeSvg(text: string): boolean {
  const head = text.slice(0, 4096).replace(/<\?xml[^>]*>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>/gi, '');
  return /^\s*<svg[\s>]/i.test(head) && /<\/svg\s*>\s*$/i.test(text.slice(-1024));
}
