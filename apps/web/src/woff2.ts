/**
 * WOFF2 的解码器单独成一个模块，加字体文件遇到 .woff2 时才加载：里面的 Brotli 解码器带着一份 120 KB 的字典，
 * 不该占首屏
 */
export { woff2ToSfnt } from '@shiba/io';
