/**
 * 打开 PPTX、PSD、SVG 的转换器：只在打开、插入这些文件时才加载（files.ts 里 import('./importers')），
 * 不进主脚本，打开网页时少下载、少解析一些（见 architecture.md 的"加载和体积"）
 */
export { importPptx, importPsd, importSvg } from '@shiba/io';
