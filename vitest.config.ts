import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // apps/web/test 里只放不依赖浏览器的部分（比如内置模板），同样在 Node 里跑；
    // apps/desktop/test 里是主进程不依赖 Electron 的部分（网址对应到文件、文件令牌、窗口位置）
    include: ['packages/*/test/**/*.test.ts', 'apps/web/test/**/*.test.ts', 'apps/desktop/test/**/*.test.ts'],
    environment: 'node',
  },
});
