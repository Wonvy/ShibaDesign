import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { changelogSection, describeInstaller, releaseNotes } from '../src/release-notes';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (file: string): string => readFileSync(path.join(root, file), 'utf8');
const versionOf = (file: string): string => (JSON.parse(read(file)) as { version: string }).version;

const SAMPLE = `# 更新记录

开头的说明。

## 0.2.0（2026-11-29）

桌面版。

### 桌面版

- 有了安装包。

## 0.1.0（2026-11-29）

第一个版本。
`;

describe('更新记录里取一个版本那一节', () => {
  it('取到下一个版本的标题之前', () => {
    expect(changelogSection(SAMPLE, '0.2.0')).toBe('桌面版。\n\n### 桌面版\n\n- 有了安装包。');
    expect(changelogSection(SAMPLE, '0.1.0')).toBe('第一个版本。');
  });

  it('没有这个版本、只是开头一样的版本号都不算', () => {
    expect(changelogSection(SAMPLE, '0.3.0')).toBeNull();
    expect(changelogSection(SAMPLE, '0.2')).toBeNull();
    expect(changelogSection(SAMPLE, '0.1.0.1')).toBeNull();
    expect(changelogSection('## 0.2.01\n\nx\n', '0.2.0')).toBeNull();
    expect(changelogSection('## 0.2.0\r\n\r\n只有版本号的标题\r\n', '0.2.0')).toBe('只有版本号的标题');
  });

  it('仓库里的 CHANGELOG.md 有现在这个版本的一节', () => {
    const section = changelogSection(read('CHANGELOG.md'), versionOf('package.json'));
    expect(section).not.toBeNull();
    expect(section!.length).toBeGreaterThan(20);
  });
});

describe('安装包给谁用', () => {
  it('按扩展名和芯片认', () => {
    expect(describeInstaller('ShibaDesign-mac-arm64.dmg')).toMatchObject({ system: 'macOS' });
    expect(describeInstaller('ShibaDesign-mac-arm64.dmg')!.note).toContain('Apple');
    expect(describeInstaller('ShibaDesign-mac-x64.dmg')!.note).toContain('Intel');
    expect(describeInstaller('ShibaDesign-win-x64.exe')!.system).toBe('Windows');
    expect(describeInstaller('ShibaDesign-win-arm64.exe')!.note).toContain('ARM64');
    expect(describeInstaller('ShibaDesign-win-x64.zip')!.note).toContain('免安装');
    expect(describeInstaller('ShibaDesign-linux-x86_64.AppImage')!.system).toBe('Linux');
    expect(describeInstaller('ShibaDesign-linux-amd64.deb')!.note).toContain('deb');
    expect(describeInstaller('ShibaDesign-linux-arm64.deb')!.note).toContain('ARM64');
  });

  it('不是安装包的不进表（校验和、自动更新用的 latest*.yml 和 .blockmap）', () => {
    expect(describeInstaller('SHA256SUMS.txt')).toBeNull();
    expect(describeInstaller('latest.yml')).toBeNull();
    expect(describeInstaller('latest-mac.yml')).toBeNull();
    expect(describeInstaller('latest-linux-arm64.yml')).toBeNull();
    expect(describeInstaller('ShibaDesign-win-x64.exe.blockmap')).toBeNull();
    expect(describeInstaller('ShibaDesign-mac-arm64.dmg.blockmap')).toBeNull();
    expect(describeInstaller('builder-debug.yml')).toBeNull();
    expect(describeInstaller('source.zip')).toBeNull();
  });
});

describe('发布说明', () => {
  const files = [
    'SHA256SUMS.txt',
    'latest.yml',
    'ShibaDesign-win-x64.exe.blockmap',
    'ShibaDesign-linux-amd64.deb',
    'ShibaDesign-win-x64.exe',
    'ShibaDesign-mac-x64.dmg',
    'ShibaDesign-mac-arm64.dmg',
    'ShibaDesign-linux-x86_64.AppImage',
  ];

  it('先是下载的表（每个文件直接链到这个版本的下载地址），再是第一次打开和更新的说明，最后是这个版本的更新记录', () => {
    const notes = releaseNotes(SAMPLE, '0.2.0', files);
    expect(notes.startsWith('## Download · 下载')).toBe(true);
    expect(notes).toContain(
      '| macOS | Apple silicon (M1 and later) · Apple 芯片 | [ShibaDesign-mac-arm64.dmg](https://github.com/Wonvy/ShibaDesign/releases/download/v0.2.0/ShibaDesign-mac-arm64.dmg) |',
    );
    expect(notes).toContain('Open Anyway');
    expect(notes).toContain('仍要打开');
    expect(notes).toContain('SHA256SUMS.txt');
    expect(notes.indexOf('仍要打开')).toBeLessThan(notes.indexOf('桌面版。'));
    expect(notes.trimEnd().endsWith('- 有了安装包。')).toBe(true);
    expect(notes).not.toContain('第一个版本');
    // 表里按 macOS、Windows、Linux 排，同一个系统里常用的在前
    const order = ['mac-arm64.dmg', 'mac-x64.dmg', 'win-x64.exe', 'x86_64.AppImage', 'amd64.deb'].map((name) =>
      notes.indexOf(name),
    );
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // 校验和、更新信息不在表里
    expect(notes).not.toContain('[SHA256SUMS.txt]');
    expect(notes).not.toContain('[latest.yml]');
    expect(notes).not.toContain('.blockmap');
  });

  it('更新记录里没有这个版本时指到 CHANGELOG.md，没有安装包时不放表', () => {
    const notes = releaseNotes(SAMPLE, '9.9.9', []);
    expect(notes).toContain('CHANGELOG.md');
    expect(notes).toContain('/blob/v9.9.9/');
    expect(notes).not.toContain('## Download');
    expect(notes).toContain('第一次打开');
  });
});

describe('版本号', () => {
  it('根目录、界面、桌面版和各个包的版本号是同一个（安装包的版本、"关于"里显示的、发布的标签都按它）', () => {
    const version = versionOf('package.json');
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    for (const file of [
      'apps/web/package.json',
      'apps/desktop/package.json',
      'packages/core/package.json',
      'packages/editor/package.json',
      'packages/io/package.json',
      'packages/player/package.json',
      'packages/renderer/package.json',
    ]) {
      expect(versionOf(file), file).toBe(version);
    }
  });
});
