# 给 AI 开发工具的说明

ShibaDesign 是基于 Web 的设计工具：矢量绘图、演示、动画、轻量修图合在一起。接手开发前先读这三份文档：

- [docs/development.md](docs/development.md)：怎么运行和部署、目录结构、怎么扩展（各种注册表）、几条代码约定、当前状态。
- [docs/architecture.md](docs/architecture.md)：产品范围、技术选型、每个子系统的做法、做到了哪一步、怎么验证的。以它为准。
- [docs/backlog.md](docs/backlog.md)：还没做的功能，每项写了现状、涉及的代码、注意事项、怎么算做完，以及建议的顺序。

## 沟通和写法

- 用户用中文沟通。代码注释、文档、提交信息都用中文，写成平实的大白话，照着现有代码的风格写：说清楚"为什么"，不写空话。
- 例外是 README：给用户看的介绍和下载，`README.md` 是英文（主要的），`README.zh-CN.md` 是同样内容的中文，开头互相链接；改了一份另一份也要改。给开发者看的内容放在 `docs/development.md`（中文），不放进 README。
- 界面上给人看的文字全部走语言包（`apps/web/src/i18n/locales/`），`zh-CN.json` 和 `en.json` 两份都要加。内核包不产生给人看的文字。

## 命令

```bash
npm install
npm run dev          # 开发服务器，http://localhost:5173
npm test             # 全部单元测试（vitest，在 Node 里跑）
npm run typecheck
npm run build
npx prettier --check apps/web/src apps/web/test apps/desktop/src apps/desktop/test apps/desktop/scripts packages/*/src packages/*/test docs README.md README.zh-CN.md

# 桌面版（apps/desktop，Electron）
npm run dev -w @shiba/desktop             # 界面来自开发服务器（先开着 npm run dev）
npm run smoke -w @shiba/desktop           # 冒烟测试：真的开起来走一遍（先 npm run build）
npm run dist -w @shiba/desktop            # 打当前系统的安装包（先 npm run build）
npm run check-packaged -w @shiba/desktop  # 把打好的包启动一下
npm run check-thumbnail -w @shiba/desktop # Windows 资源管理器用的 .shiba 缩略图处理程序（只在 Windows 上）
npm run assets -w @shiba/desktop          # 重新画图标、安装界面的图片
npm run screenshot -w @shiba/desktop      # 重新截 README 的截图（先 npm run build）
```

一项改动做完之前，类型检查、全部测试、格式检查都要通过。

## 验证

- 单元测试在 Node 里跑（`packages/*/test`，以及 `apps/web/test` 里不依赖浏览器的部分），CanvasKit（`canvaskit-wasm`）和 fontsource 的字体文件直接从 `node_modules` 读，可以真的排版、渲染、导出。导出类的功能尽量和画布逐像素比较，写明差异有多大、差在哪。
- 能在浏览器里看到的改动要实际打开看。开发版里 `window.shiba` 是编辑器实例，可以在控制台里造数据、调命令、导出。
- 只在 Chromium 内核的浏览器里验证过的，在文档里写明。
- 改了桌面版（`apps/desktop`，或者 `apps/web/src/desktop`、`files.ts` 里打开保存的部分）要跑冒烟测试；改了缩略图处理程序（`apps/desktop/thumbnail`）在 Windows 上跑 `check-thumbnail`（要走资源管理器的那条路加 `-- --shell`，并且要在没提权的终端里跑，见 architecture.md"资源管理器里的缩略图"）；改了打包配置要打一次包、跑 `check-packaged`。本机只能验证当前这个系统，别的系统靠 `.github/workflows/release.yml`（改了桌面版推到 `main` 时会跑，只打包不发布）。

## 代码约定（详见 docs/development.md 的"几条约定"）

- 依赖方向：`web → editor → renderer → core`，`renderer` 导出时用 `io`，`io` 只依赖 `core`，`player` 不依赖任何包。除了 `web`，其他包都不依赖 React。`desktop` 不依赖别的包，只引用它和界面之间的约定 `apps/web/src/desktop/bridge.ts`；界面不依赖 `desktop`。
- 桌面版的界面跑在沙箱里，拿不到文件路径，只有主进程发的令牌；主进程对界面发来的每条消息都先检查来源和参数。主进程要显示的文字由界面按当前语言译好交过去（语言包的 `desktop` 一组），主进程里不写给人看的文字。主进程里不依赖 Electron 的逻辑单独放一个文件，在 Node 里单测。
- 所有文档修改都走 `store.transact(label, fn)`，一次事务是一步撤销；拖动这类连续操作传同一个 `mergeKey`，结束时 `store.sealHistory()`。节点是不可变的。
- CanvasKit 的对象（`Path`、`Paint`、`Paragraph`、`Image`、`Surface`、`Typeface` 等）用完要 `delete()`。
- 打开的文件（.shiba、PDF、字体、图片）一律按不可信输入处理：`core/src/validate.ts` 校验文档结构，限制大小，越界时报错而不是崩溃。
- 新加的数据字段尽量做成可选的，省略时等于以前的行为，旧文件不用迁移；同时更新 `validate.ts`。保真外观的指纹（`core/src/text-appearance.ts` 的 `textAppearanceBasis`）要包含新的排版参数。
- 播放器函数 `runPlayer`（`packages/player/src/player.ts`）的源码会原样写进导出的网页，函数体里不能引用函数外面的任何东西。它的元素带着 `data-shiba` 标记，导出视频时靠这些标记读画面（`packages/player/src/record.ts`），改结构时两边一起改。
- 只在导出时用到的代码单独打包、用到时才加载（`@shiba/renderer/pdf`、`@shiba/renderer/svg`、`apps/web/src/present/video.ts`）。

## 文档

做完一项功能：

1. 在 `docs/architecture.md` 里更新需求表的状态，在对应章节写明做法、验证结果和还没做的部分。
2. 更新 `docs/development.md` 的"当前状态"（目录结构有变化时也更新）；用户看得到的大变化（新功能、下载方式）同时改 `README.md` 和 `README.zh-CN.md` 的"能做什么"。
3. 从 `docs/backlog.md` 删掉做完的那一项，新发现没做的事加进去。

## Git

- 每个功能一个分支，从 `main` 拉出，命名 `feature/xxx`；做完快进合并回 `main`。
- 提交信息第一行写"新增……：……"这样一句概括，正文按模块分组列要点，最后写测试数量。看 `git log` 里的例子。
- 作者名是 Wonvy，仓库的 git 配置已经设好，不要改。
- 提交、合并、推送都要先得到用户的同意。打版本标签（`v0.2.0` 这样的）会触发发布流程、对外发安装包，同样要先得到同意。
