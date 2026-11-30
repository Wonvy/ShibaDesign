import { describe, expect, it } from 'vitest';
import {
  manualDownloadUrl,
  parseUpdateSettings,
  updateMode,
  windowsUninstaller,
  type UpdateEnvironment,
} from '../src/update-policy';

const base: UpdateEnvironment = {
  platform: 'win32',
  packaged: true,
  testFeed: false,
  testMode: null,
  disabled: false,
  windowsInstalled: false,
  appImage: false,
  packageType: null,
};

describe('哪种更新做法', () => {
  it('Windows：安装程序装的自己装，免安装版只提示', () => {
    expect(updateMode({ ...base, windowsInstalled: true })).toBe('install');
    expect(updateMode({ ...base, windowsInstalled: false })).toBe('download');
  });

  it('macOS 没有正式签名，只提示', () => {
    expect(updateMode({ ...base, platform: 'darwin' })).toBe('download');
  });

  it('Linux：AppImage 和 deb 自己装，别的只提示', () => {
    expect(updateMode({ ...base, platform: 'linux', appImage: true })).toBe('install');
    expect(updateMode({ ...base, platform: 'linux', packageType: 'deb' })).toBe('install');
    expect(updateMode({ ...base, platform: 'linux', packageType: 'rpm' })).toBe('download');
    expect(updateMode({ ...base, platform: 'linux' })).toBe('download');
  });

  it('开发版不检查；测试用的地址只在没打包时认', () => {
    expect(updateMode({ ...base, packaged: false, windowsInstalled: true })).toBe('off');
    expect(updateMode({ ...base, packaged: false, testFeed: true })).toBe('download');
    expect(updateMode({ ...base, packaged: false, testFeed: true, testMode: 'install' })).toBe('install');
    // 打包好的不认测试指定的做法
    expect(updateMode({ ...base, testFeed: true, testMode: 'install' })).toBe('download');
  });

  it('用环境变量关掉了就不检查', () => {
    expect(updateMode({ ...base, windowsInstalled: true, disabled: true })).toBe('off');
    expect(updateMode({ ...base, packaged: false, testFeed: true, disabled: true })).toBe('off');
  });

  it('Windows 的卸载程序在程序旁边', () => {
    expect(windowsUninstaller('C:\\Users\\me\\AppData\\Local\\Programs\\ShibaDesign\\ShibaDesign.exe')).toBe(
      'C:\\Users\\me\\AppData\\Local\\Programs\\ShibaDesign\\Uninstall ShibaDesign.exe',
    );
  });
});

describe('手动下载的地址', () => {
  const macFiles = [{ url: 'ShibaDesign-mac-x64.dmg' }, { url: 'ShibaDesign-mac-arm64.dmg' }];
  const release = 'https://github.com/Wonvy/ShibaDesign/releases';

  it('macOS 按芯片挑 dmg，直接下载这个版本的', () => {
    expect(manualDownloadUrl('0.4.0', macFiles, 'darwin', 'arm64')).toBe(
      `${release}/download/v0.4.0/ShibaDesign-mac-arm64.dmg`,
    );
    expect(manualDownloadUrl('0.4.0', macFiles, 'darwin', 'x64')).toBe(
      `${release}/download/v0.4.0/ShibaDesign-mac-x64.dmg`,
    );
  });

  it('Apple 芯片的 Mac 上没有对应的包时退回 Intel 的；Intel 的 Mac 上没有对应的包时去发布页', () => {
    const intelOnly = [{ url: 'ShibaDesign-mac-x64.dmg' }];
    expect(manualDownloadUrl('0.4.0', intelOnly, 'darwin', 'arm64')).toBe(
      `${release}/download/v0.4.0/ShibaDesign-mac-x64.dmg`,
    );
    const armOnly = [{ url: 'ShibaDesign-mac-arm64.dmg' }];
    expect(manualDownloadUrl('0.4.0', armOnly, 'darwin', 'x64')).toBe(`${release}/tag/v0.4.0`);
  });

  it('Windows 的免安装版下载新的压缩包；没有 ARM64 的压缩包，去发布页', () => {
    expect(manualDownloadUrl('0.4.0', [], 'win32', 'x64')).toBe(`${release}/download/v0.4.0/ShibaDesign-win-x64.zip`);
    expect(manualDownloadUrl('0.4.0', [], 'win32', 'arm64')).toBe(`${release}/tag/v0.4.0`);
    expect(manualDownloadUrl('0.4.0', [], 'linux', 'x64')).toBe(`${release}/tag/v0.4.0`);
  });

  it('更新信息是从网上来的：文件名、版本号不对劲时不拼进地址', () => {
    const evil = [{ url: '../../evil.dmg' }, { url: 'https://evil.example/x.dmg' }, { url: '.hidden.dmg' }];
    // 带路径的只取文件名，"evil.dmg""x.dmg"都不是这种芯片的包，Apple 芯片上退回第一个 dmg
    const url = manualDownloadUrl('0.4.0', evil, 'darwin', 'arm64');
    expect(url.startsWith(`${release}/download/v0.4.0/`)).toBe(true);
    expect(url).not.toContain('..');
    expect(url).not.toContain('evil.example');
    expect(manualDownloadUrl('0.4.0/../../x', macFiles, 'darwin', 'arm64')).toBe(release);
    expect(manualDownloadUrl('', macFiles, 'darwin', 'arm64')).toBe(release);
  });
});

describe('更新的设置', () => {
  it('默认自动检查，读不懂的用默认值', () => {
    expect(parseUpdateSettings(null)).toEqual({ autoCheck: true });
    expect(parseUpdateSettings('x')).toEqual({ autoCheck: true });
    expect(parseUpdateSettings({ autoCheck: 'no' })).toEqual({ autoCheck: true });
    expect(parseUpdateSettings({ autoCheck: false })).toEqual({ autoCheck: false });
  });
});
