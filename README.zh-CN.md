<div align="center">

<img src="apps/desktop/build/icon.png" width="112" height="112" alt="ShibaDesign 图标">

# ShibaDesign

**矢量绘图、演示、动画、修图，一个软件全搞定。**

[![最新版本](https://img.shields.io/github/v/release/Wonvy/ShibaDesign?style=flat-square&color=2563eb&label=%E7%89%88%E6%9C%AC)](https://github.com/Wonvy/ShibaDesign/releases/latest)
[![下载次数](https://img.shields.io/github/downloads/Wonvy/ShibaDesign/total?style=flat-square&color=16a34a&label=%E4%B8%8B%E8%BD%BD)](#下载)
![支持的系统](https://img.shields.io/badge/%E7%B3%BB%E7%BB%9F-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20%E7%BD%91%E9%A1%B5-475569?style=flat-square)

[English](README.md) · **简体中文**

[![下载 macOS 版](https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-macOS%20%E7%89%88-111827?style=for-the-badge)](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-mac-arm64.dmg)
[![下载 Windows 版](https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-Windows%20%E7%89%88-2563eb?style=for-the-badge)](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-win-x64.exe)
[![下载 Linux 版](https://img.shields.io/badge/%E4%B8%8B%E8%BD%BD-Linux%20%E7%89%88-f59e0b?style=for-the-badge)](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-linux-x86_64.AppImage)

<sub>点上面的按钮直接下载最新版本（最常见的电脑用的那一份）。别的芯片、别的格式见[下面的表](#下载)。</sub>

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/screenshot-dark.png">
  <img src="docs/images/screenshot-light.png" alt="ShibaDesign 正在编辑一张仪表盘设计稿，左边是图层面板，右边是属性面板">
</picture>

## 能做什么

- **设计**：自由画布和幻灯片在同一份文档里，画布上方配有悬浮胶囊工具栏。钢笔、铅笔，四个角分别设、可以平滑的圆角，布尔运算、轮廓化描边、偏移路径，并支持 CAD 方向框选（从左往右实线全框、从右往左虚线碰到即选）。画框、约束、自动布局，带变体的组件，颜色和文字样式，有亮暗两套值的变量。吸附、智能参考线、标尺、版面网格。图标库里有三十几套开源图标（Lucide 随应用带着，断网也能用）。
- **文字**：中英文混排，段落样式和列表，竖排，沿路径排列，彩色表情。可以用电脑上装的字体（桌面版直接用，Chrome、Edge 里允许一次），也可以把字体文件加进文档，可变字体也行；专设"字体"选项卡支持拼音首字母与中英文搜索并实时以字体本身渲染预览，文件里用了本机没有的字体时先用替代字体显示，装上或加进来以后自动换回来。
- **修图**：调色、光影（高光/阴影/白色/黑色）、HSL 8 色系分色、曲线、锐化、模糊、暗角、滤镜预设、`.cube` 查找表；在自己电脑上去背景，再用画笔修蒙版；以及魔棒、快速选择、仿制图章、修补工具（泊松无缝融合）、污点修复画笔、内容识别填充和马赛克/模糊打码画笔，支持动态蚂蚁线选区、快速蒙版红膜预览（`Q` 键）、羽化选区联动无损局部调色/局部曲线与局部直方图，所有修补与局部调整均非破坏保存，随时对比或恢复原图。图片可以链接原图（像 Illustrator 那样），在 Photoshop 里改完存一下，切回来点"更新"就换成新的；也可以直接插入可以免费商用的图片：Openverse、Wikimedia Commons 不用设置，Pixabay、Pexels、Unsplash、Flickr、Smithsonian 填上自己申请的免费密钥就能用。
- **动画和演示**：进入、强调、退出效果，动作路径，关键帧（曲线编辑器、After Effects 式的表达式），幻灯片之间的平滑切换，背景音乐和音效。全屏演示，有演讲者视图。
- **打开和导出**：打开 PDF 直接改；打开 SVG、Illustrator（AI）、PowerPoint（PPTX）、Photoshop（PSD）文件；导出 PNG、JPEG、SVG、PDF（统一选项对话框：快捷预设、纸张尺寸与适配、出血与裁切标记、图片压缩/DPI 降采样与实时大小估算、文字转轮廓、链接、书签、无障碍标签，支持 PDF/A-2b 和 PDF/X-4）、Illustrator（AI）、PowerPoint（PPTX）、Photoshop（PSD），演示稿还能导出成可以单独打开的网页、MP4 或 GIF。
- **按自己的习惯来**：多标签页同时打开多个项目，中英文界面（在"设置"里导出语言包翻译好再导入，就能加别的语言），亮色和暗色主题，面板可以停靠也可以浮动（收起的鼠标停上去就弹出来），画布上的工具栏能拖到任意一边，命令面板，自定义快捷键。

## 下载

下面每个链接下载的都是**最新版本**。

| 系统                        | 下载                                                                                                                                                                                                                                               | 说明                                                   |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| **macOS** · Apple 芯片      | [**ShibaDesign-mac-arm64.dmg**](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-mac-arm64.dmg)                                                                                                                           | M1 及以后的芯片（2021 年以后的 Mac 大多是）            |
| **macOS** · Intel           | [ShibaDesign-mac-x64.dmg](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-mac-x64.dmg)                                                                                                                                   | Intel 处理器的老款 Mac                                 |
| **Windows** · 64 位         | [**ShibaDesign-win-x64.exe**](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-win-x64.exe)                                                                                                                               | 安装程序，大多数电脑选这个                             |
| **Windows** · ARM64         | [ShibaDesign-win-arm64.exe](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-win-arm64.exe)                                                                                                                               | 骁龙等 ARM 芯片的电脑用的安装程序                      |
| **Windows** · 免安装        | [ShibaDesign-win-x64.zip](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-win-x64.zip)                                                                                                                                   | 解压就能用，不会自动更新                               |
| **Linux** · AppImage        | [**ShibaDesign-linux-x86_64.AppImage**](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-linux-x86_64.AppImage) · [ARM64](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-linux-arm64.AppImage) | 大多数发行版都能用                                     |
| **Linux** · Debian / Ubuntu | [ShibaDesign-linux-amd64.deb](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-linux-amd64.deb) · [ARM64](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-linux-arm64.deb)                      | 用软件中心安装，或者 `sudo apt install ./<文件名>.deb` |

<details>
<summary><b>不知道选哪个？</b></summary>

- **Mac**：点屏幕左上角的苹果菜单 →"关于本机"。写着"芯片 Apple M…"的下载 _Apple 芯片_，写着"处理器 Intel"的下载 _Intel_。
- **Windows**：打开"设置 → 系统 → 系统信息"，看"系统类型"。"基于 x64 的处理器"选 64 位，"基于 ARM 的处理器"选 ARM64。
- **Linux**：在终端里运行 `uname -m`。`x86_64` 选第一个链接，`aarch64` 选 ARM64。

</details>

所有版本、校验和（`SHA256SUMS.txt`）和每个版本的说明在[发布页](https://github.com/Wonvy/ShibaDesign/releases)。

### 第一次打开

安装包还没有代码签名，第一次打开时系统会拦一下：

- **macOS**：打开 `.dmg`，把 ShibaDesign 拖进"应用程序"文件夹。第一次打开时提示"无法验证开发者"：到"系统设置 → 隐私与安全性"，拉到最下面点"仍要打开"。
- **Windows**：SmartScreen 提示"Windows 已保护你的电脑"时，点"更多信息"→"仍要运行"。安装程序的文字跟着系统语言。装好并打开过一次 ShibaDesign 以后，资源管理器里的 .shiba 文件显示封面的缩略图。
- **Linux**：AppImage 先加上可执行权限：`chmod +x ShibaDesign-linux-*.AppImage`。

### 更新

**Windows** 和 **Linux**（AppImage、deb）会在后台下载新版本，下好了提示重启。**macOS** 版查到新版本时提示一下，点"下载"就去下载。提示里带着这个版本更新了什么，不想要的版本可以跳过。在"帮助 → 关于 ShibaDesign"里可以关掉自动检查、马上检查一次，或者也接收测试版。检查更新只连 GitHub，不带任何关于你的信息。

## 从源码运行

要先装 [Node.js 24](https://nodejs.org/)。

```bash
git clone https://github.com/Wonvy/ShibaDesign.git
cd ShibaDesign
npm install
npm run dev
```

然后打开 <http://localhost:5178>。想试桌面版的话，先 `npm run build`，再 `npm run start -w @shiba/desktop`。

去背景要用一个 44 MB 的模型文件，不在仓库里：用 `npm run fetch-models` 下载。

## 现状

ShibaDesign 由一个人在持续开发。主要在 Chromium 内核的浏览器（Chrome、Edge）和 Apple 芯片的 Mac 上的桌面版里测过；Safari、Firefox，以及真的 Windows、Linux 电脑还没有系统地测。每个版本做了什么见[更新记录](CHANGELOG.md)。

## 给开发者

- [docs/development.md](docs/development.md)：怎么运行和部署、目录结构、怎么扩展、几条约定、现在做到了哪一步
- [docs/architecture.md](docs/architecture.md)：产品范围、架构，每个功能怎么做的、怎么验证的
- [docs/backlog.md](docs/backlog.md)：还没做的功能
- [AGENTS.md](AGENTS.md)：用 AI 开发工具接手时先看这个

---

<div align="center">
<sub>作者 <a href="https://github.com/Wonvy">Wonvy</a></sub>
</div>
