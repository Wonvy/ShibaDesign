/**
 * 发布说明：GitHub Release 页面上的那段文字。由发布流程（.github/workflows/release.yml）在打完安装包以后生成：
 * 先是"下载哪个"的表（按实际打出来的文件列，每个文件直接是下载链接），然后是第一次打开、更新要知道的事，
 * 最后是 CHANGELOG.md 里这个版本的那一节。表和说明英文在前、中文在后（README 也是英文为主）；更新记录照原样（中文）。
 *
 * 这个文件不引用别的模块（流程里用 Node 直接跑，见 scripts/release-notes.mjs），在 Node 里单测。
 */

const REPOSITORY_URL = 'https://github.com/Wonvy/ShibaDesign';

/** CHANGELOG.md 里某个版本那一节的正文（不带"## 0.2.0（日期）"这一行）；没有这个版本时是 null */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split(/\r?\n/);
  const isHeading = (line: string): boolean => /^## /.test(line);
  const start = lines.findIndex((line) => {
    if (!isHeading(line)) return false;
    // 标题是"## 0.2.0（2026-11-29）"这样：版本号后面不能紧跟着别的数字、点（0.2.0 不能认成 0.2.01、0.2.0.1）
    const rest = line.slice(3).trim();
    return rest === version || (rest.startsWith(version) && !/[\d.]/.test(rest[version.length]!));
  });
  if (start < 0) return null;
  let end = lines.findIndex((line, index) => index > start && isHeading(line));
  if (end < 0) end = lines.length;
  return lines
    .slice(start + 1, end)
    .join('\n')
    .trim();
}

/** 一个安装包给谁用（英文 · 中文）。认不出来的（校验和、更新信息 latest*.yml、.blockmap）是 null，不进表 */
export function describeInstaller(file: string): { system: string; note: string; order: number } | null {
  const name = file.toLowerCase();
  const arm = /arm64|aarch64/.test(name);
  const bits = arm ? 'ARM64' : '64-bit · 64 位';
  if (name.endsWith('.dmg')) {
    return {
      system: 'macOS',
      note: arm ? 'Apple silicon (M1 and later) · Apple 芯片' : 'Intel · Intel 芯片',
      order: arm ? 0 : 1,
    };
  }
  if (name.endsWith('.exe')) {
    return {
      system: 'Windows',
      note: arm ? 'Installer, ARM64 · 安装程序' : 'Installer, 64-bit (most PCs) · 安装程序（大多数电脑）',
      order: arm ? 11 : 10,
    };
  }
  if (name.endsWith('.zip') && name.includes('-win-')) {
    return { system: 'Windows', note: `Portable, ${bits} · 免安装，解压后运行`, order: arm ? 13 : 12 };
  }
  if (name.endsWith('.appimage')) {
    return { system: 'Linux', note: `AppImage, ${bits}`, order: arm ? 21 : 20 };
  }
  if (name.endsWith('.deb')) {
    return { system: 'Linux', note: `Debian / Ubuntu (.deb), ${bits}`, order: arm ? 23 : 22 };
  }
  return null;
}

const FIRST_RUN = `### First launch · 第一次打开

The installers aren’t code-signed yet, so the system asks once:
安装包还没有代码签名，第一次打开时系统会拦一下：

- **macOS**: “Apple could not verify…” → open **System Settings → Privacy & Security** and click **Open Anyway** at the bottom.
  提示"无法验证开发者"时，到"系统设置 → 隐私与安全性"，在最下面点"仍要打开"。
- **Windows**: “Windows protected your PC” → click **More info**, then **Run anyway**.
  SmartScreen 提示"Windows 已保护你的电脑"时，点"更多信息"，再点"仍要运行"。
- **Linux**: make the AppImage executable first (\`chmod +x\`).
  AppImage 下载后先加上可执行权限（\`chmod +x\`）再运行。

### Updates · 更新

Windows and Linux (AppImage, .deb) download new versions in the background and install them when you restart. On macOS the app tells you when a new version is out and opens the download.
Windows 和 Linux（AppImage、deb）在后台下载新版本，重启后装上；macOS 版会提示有新版本，点一下就去下载。

Checksums for every file are in \`SHA256SUMS.txt\`. · 每个文件的校验和在 \`SHA256SUMS.txt\` 里。`;

/**
 * 整段发布说明。files 是这次 Release 上的文件名；changelog 里没有这个版本那一节时，换成一句话指到 CHANGELOG.md
 */
export function releaseNotes(changelog: string, version: string, files: readonly string[]): string {
  const tag = `v${version}`;
  const section =
    changelogSection(changelog, version) ??
    `See [CHANGELOG.md](${REPOSITORY_URL}/blob/${tag}/CHANGELOG.md). · 更新记录见 CHANGELOG.md。`;
  const rows = files
    .flatMap((file) => {
      const about = describeInstaller(file);
      return about ? [{ file, ...about }] : [];
    })
    .sort((a, b) => a.order - b.order || a.file.localeCompare(b.file));
  const table =
    rows.length === 0
      ? ''
      : [
          '## Download · 下载',
          '',
          '| System | For · 适用 | Download · 下载 |',
          '| --- | --- | --- |',
          ...rows.map(
            (row) =>
              `| ${row.system} | ${row.note} | [${row.file}](${REPOSITORY_URL}/releases/download/${tag}/${encodeURIComponent(row.file)}) |`,
          ),
          '',
        ].join('\n');
  return [table, FIRST_RUN, '', `## What’s new · 更新内容`, '', section, ''].join('\n');
}
