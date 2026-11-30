import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // apps/web/test 里只放不依赖浏览器的部分（比如内置模板），同样在 Node 里跑；
    // apps/desktop/test 里是主进程不依赖 Electron 的部分（网址对应到文件、文件令牌、窗口位置）
    include: ['packages/*/test/**/*.test.ts', 'apps/web/test/**/*.test.ts', 'apps/desktop/test/**/*.test.ts'],
    environment: 'node',
    // 默认的 5 秒在慢的机器上不够：真的排版、渲染、导出的测试是算出来的，GitHub Actions 的运行器比开发用的电脑慢好几倍
    //（本机最慢的一条一起跑时 2 秒，在运行器上超过了 5 秒）。真卡住的测试到 30 秒照样会失败
    testTimeout: 30_000,
  },
});
