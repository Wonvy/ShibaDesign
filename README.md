<div align="center">

<img src="apps/desktop/build/icon.png" width="112" height="112" alt="ShibaDesign icon">

# ShibaDesign

**Vector graphics, presentations, animation and photo editing — in one app.**

[![Latest release](https://img.shields.io/github/v/release/Wonvy/ShibaDesign?style=flat-square&color=2563eb&label=release)](https://github.com/Wonvy/ShibaDesign/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/Wonvy/ShibaDesign/total?style=flat-square&color=16a34a)](#download)
![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Web-475569?style=flat-square)

**English** · [简体中文](README.zh-CN.md)

[![Download for macOS](https://img.shields.io/badge/Download%20for-macOS-111827?style=for-the-badge)](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-mac-arm64.dmg)
[![Download for Windows](https://img.shields.io/badge/Download%20for-Windows-2563eb?style=for-the-badge)](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-win-x64.exe)
[![Download for Linux](https://img.shields.io/badge/Download%20for-Linux-f59e0b?style=for-the-badge)](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-linux-x86_64.AppImage)

<sub>The buttons download the latest version for the most common computers. Other chips and formats are [listed below](#download).</sub>

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/screenshot-dark.png">
  <img src="docs/images/screenshot-light.png" alt="ShibaDesign editing a dashboard design, with the layers panel on the left and the properties panel on the right">
</picture>

## What you can do

- **Design** — a free canvas and slides in the same document, with a floating canvas toolbar. Pen, pencil, shapes with per-corner and smooth corners, boolean operations, outline stroke and offset path, and CAD-style directional marquee selection (blue enclose, green cross). Frames, constraints, auto layout, components with variants, color and text styles, variables with light and dark modes. Snapping, smart guides, rulers and layout grids. An icon library with more than thirty open-source icon sets (Lucide ships with the app and works offline).
- **Text** — mixed Chinese and English typesetting, paragraph styles and lists, vertical text, text on a path, color emoji. Use the fonts installed on your computer (in the desktop app, or in Chrome and Edge once you allow it) or add font files to the document, variable fonts included; browse a dedicated Fonts tab with Pinyin initial and bilingual search plus live font-family preview, while fonts a file uses that you don’t have are shown in a substitute until you install or add them.
- **Photos** — images can stay linked to the file they came from (like Illustrator): edit the original in Photoshop, come back, and click Update. Insert free-to-use images from Openverse and Wikimedia Commons, or from Pixabay, Pexels, Unsplash, Flickr and Smithsonian Open Access with your own free API key. Color & tone adjustments (highlights, shadows, whites, blacks, vignette), 8-band HSL color grading, curves, sharpen and blur, filter presets, `.cube` color lookup tables, local background removal with a mask touch-up brush, and non-destructive retouching & local grading: Magic Wand, Quick Selection, Clone Stamp, Patch Tool, Spot Healing Brush, Content-Aware Fill, Mosaic/Blur Brush, Quick Mask ruby overlay (`Q`), and feathered selection–driven local adjustments/curves with local histograms, instant original comparison, and one-click restore.
- **Animation and presenting** — entrance, emphasis and exit effects, motion paths, keyframes with a curve editor and After Effects–style expressions, Smart transitions between slides, background music and sound effects. Present full screen with a presenter view.
- **Open and export** — open and edit PDFs; open SVG, Illustrator (AI), PowerPoint (PPTX) and Photoshop (PSD) files; export PNG, JPEG, SVG, PDF (with presets, page size & fit, bleed & crop marks, image compression/DPI & live size estimate, text outlines, links, bookmarks, accessibility tags, PDF/A-2b and PDF/X-4), Illustrator (AI), PowerPoint (PPTX) and Photoshop (PSD), or a self-contained web page, MP4 or GIF of your presentation.
- **Make it yours** — multiple project tabs, English and Chinese interface (export a language pack from Settings, translate it, import it back), light and dark themes, panels you can dock or float (collapsed ones open when you hover), a canvas toolbar you can drag to any edge, a command palette and your own keyboard shortcuts.

## Download

Every link below always points to the **latest version**.

| System                      | Download                                                                                                                                                                                                                                           | Notes                                                                |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| **macOS** · Apple silicon   | [**ShibaDesign-mac-arm64.dmg**](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-mac-arm64.dmg)                                                                                                                           | Macs with an M1 chip or later (most Macs since 2021)                 |
| **macOS** · Intel           | [ShibaDesign-mac-x64.dmg](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-mac-x64.dmg)                                                                                                                                   | Older Macs with an Intel processor                                   |
| **Windows** · 64-bit        | [**ShibaDesign-win-x64.exe**](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-win-x64.exe)                                                                                                                               | Installer — the right choice for most PCs                            |
| **Windows** · ARM64         | [ShibaDesign-win-arm64.exe](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-win-arm64.exe)                                                                                                                               | Installer for Snapdragon and other ARM PCs                           |
| **Windows** · portable      | [ShibaDesign-win-x64.zip](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-win-x64.zip)                                                                                                                                   | No installation — unzip and run. Doesn't update itself               |
| **Linux** · AppImage        | [**ShibaDesign-linux-x86_64.AppImage**](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-linux-x86_64.AppImage) · [ARM64](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-linux-arm64.AppImage) | Runs on most distributions                                           |
| **Linux** · Debian / Ubuntu | [ShibaDesign-linux-amd64.deb](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-linux-amd64.deb) · [ARM64](https://github.com/Wonvy/ShibaDesign/releases/latest/download/ShibaDesign-linux-arm64.deb)                      | Install with your software center or `sudo apt install ./<file>.deb` |

<details>
<summary><b>Which one do I need?</b></summary>

- **Mac**: open the Apple menu → **About This Mac**. If it says **Chip: Apple M…**, download _Apple silicon_; if it says **Processor: Intel**, download _Intel_.
- **Windows**: open **Settings → System → About** and look at **System type**. _x64-based processor_ → 64-bit; _ARM-based processor_ → ARM64.
- **Linux**: run `uname -m`. `x86_64` → the first link; `aarch64` → ARM64.

</details>

All versions, checksums (`SHA256SUMS.txt`) and release notes are on the [releases page](https://github.com/Wonvy/ShibaDesign/releases).

### First launch

The apps aren't code-signed yet, so your system asks once before opening them:

- **macOS** — open the `.dmg` and drag ShibaDesign into **Applications**. The first time you open it, macOS says it can't verify the developer: go to **System Settings → Privacy & Security**, scroll down and click **Open Anyway**.
- **Windows** — if SmartScreen says _"Windows protected your PC"_, click **More info** → **Run anyway**. The installer follows your Windows language. Once you have opened ShibaDesign, `.shiba` files show their cover as a thumbnail in File Explorer.
- **Linux** — make the AppImage executable first: `chmod +x ShibaDesign-linux-*.AppImage`.

### Updates

On **Windows** and **Linux** (AppImage, .deb), ShibaDesign downloads new versions in the background and asks you to restart when one is ready. On **macOS** it lets you know when a new version is out and opens the download for you. The notice shows what's new, and you can skip a version you don't want. In **Help → About ShibaDesign** you can turn automatic checks off, check right away, or opt into beta versions. Checking only talks to GitHub and sends nothing about you.

## Run from source

You need [Node.js 24](https://nodejs.org/).

```bash
git clone https://github.com/Wonvy/ShibaDesign.git
cd ShibaDesign
npm install
npm run dev
```

Then open <http://localhost:5178>. To try the desktop app instead, run `npm run build` and then `npm run start -w @shiba/desktop`.

Background removal needs a 44 MB model that isn't in the repository: download it with `npm run fetch-models`.

## Status

ShibaDesign is under active development by one person. It has mostly been tested in Chromium-based browsers (Chrome, Edge) and in the desktop app on macOS with Apple silicon; Safari, Firefox, and real Windows and Linux machines haven't been tested thoroughly yet. See what changed in each version in the [changelog](CHANGELOG.md).

## For developers

The developer documentation is written in Chinese:

- [docs/development.md](docs/development.md) — running and deploying, project layout, how to extend it, conventions, current status
- [docs/architecture.md](docs/architecture.md) — scope, architecture, and how each feature works and was verified
- [docs/backlog.md](docs/backlog.md) — what's not done yet
- [AGENTS.md](AGENTS.md) — read this first if you're an AI coding tool

---

<div align="center">
<sub>Made by <a href="https://github.com/Wonvy">Wonvy</a></sub>
</div>
