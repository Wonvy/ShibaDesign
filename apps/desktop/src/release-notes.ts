/**
 * 发布说明：GitHub Release 页面上的那段文字。由发布流程（.github/workflows/release.yml）在打完安装包以后生成：
 * CHANGELOG.md 里这个版本的那一节，加上"下载哪个"的表（按实际打出来的文件列）和第一次打开时要注意的事。
 *
 * 这个文件不引用别的模块（流程里用 Node 直接跑，见 scripts/release-notes.mjs），在 Node 里单测。
 */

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

/** 一个安装包给谁用。认不出来的（校验和之类）是 null，不进表 */
export function describeInstaller(file: string): { system: string; note: string; order: number } | null {
  const name = file.toLowerCase();
  const arm = /arm64|aarch64/.test(name);
  if (name.endsWith('.dmg')) {
    return { system: 'macOS', note: arm ? 'Apple 芯片（M 系列）' : 'Intel 芯片', order: arm ? 0 : 1 };
  }
  if (name.endsWith('.exe')) {
    return { system: 'Windows', note: `安装程序，${arm ? 'ARM64' : '64 位（大多数电脑）'}`, order: arm ? 11 : 10 };
  }
  if (name.endsWith('.zip') && name.includes('-win-')) {
    return { system: 'Windows', note: `免安装，解压后运行，${arm ? 'ARM64' : '64 位'}`, order: arm ? 13 : 12 };
  }
  if (name.endsWith('.appimage')) {
    return { system: 'Linux', note: `AppImage，${arm ? 'ARM64' : '64 位'}`, order: arm ? 21 : 20 };
  }
  if (name.endsWith('.deb')) {
    return { system: 'Linux', note: `Debian / Ubuntu 的 deb 包，${arm ? 'ARM64' : '64 位'}`, order: arm ? 23 : 22 };
  }
  return null;
}

const FIRST_RUN = `### 第一次打开

安装包没有花钱买的代码签名，系统会拦一下：

- **macOS**：打开时提示"无法验证开发者"。到"系统设置 → 隐私与安全性"，在最下面点"仍要打开"。
- **Windows**：SmartScreen 提示"Windows 已保护你的电脑"。点"更多信息"，再点"仍要运行"。
- **Linux**：AppImage 下载后先加上可执行权限（\`chmod +x\`）再运行。

文件有没有下坏、被换过，可以拿 \`SHA256SUMS.txt\` 里的校验和核对。`;

/**
 * 整段发布说明。files 是这次打出来的文件名；changelog 里没有这个版本那一节时，开头换成一句话指到 CHANGELOG.md
 */
export function releaseNotes(changelog: string, version: string, files: readonly string[]): string {
  const section =
    changelogSection(changelog, version) ??
    `这个版本的更新记录见 [CHANGELOG.md](https://github.com/Wonvy/ShibaDesign/blob/v${version}/CHANGELOG.md)。`;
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
          '### 下载哪个',
          '',
          '| 系统 | 适用 | 文件 |',
          '| --- | --- | --- |',
          ...rows.map((row) => `| ${row.system} | ${row.note} | \`${row.file}\` |`),
          '',
        ].join('\n');
  return [section, '', '## 桌面版安装包', '', table, FIRST_RUN, ''].join('\n');
}
