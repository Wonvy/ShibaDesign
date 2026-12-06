/**
 * 轻量纯算法子入口（供 Web Worker 按需导入，不引入文档模型、树操作或外部依赖）：
 * 只包含泊松无缝融合与多尺度 PatchMatch 内容识别填充。
 */
export { poissonBlend, type PoissonBlendMode, type PoissonBlendOptions, type PoissonPatchResult } from './poisson';
export { contentAwareFill, type ContentAwareOptions } from './inpaint';
