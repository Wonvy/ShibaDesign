import type { Editor, KeyOverride } from '@shiba/editor';

/** 用户自定义的快捷键，记在浏览器里 */
const KEY = 'shiba.keybindings';

/** 导出的文件里认的标记和版本；导入时不是这个格式的不认 */
const FILE_KIND = 'shiba.keybindings';
const FILE_VERSION = 1;
/** 一份快捷键设置最多几条，远多于所有的命令 */
const MAX_OVERRIDES = 1000;

/**
 * 整理一组自定义快捷键（来自浏览器的存储或者导入的文件，都按不可信输入处理）：
 * 命令名、快捷键是长度合理的文字（快捷键可以是 null，表示去掉），参数能写成不太长的 JSON；不对的条目丢掉
 */
export function cleanOverrides(list: unknown): KeyOverride[] {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_OVERRIDES).flatMap((o): KeyOverride[] => {
    if (typeof o !== 'object' || o === null) return [];
    const { command, key, args } = o as Record<string, unknown>;
    if (typeof command !== 'string' || command.length === 0 || command.length > 100) return [];
    if (key !== null && (typeof key !== 'string' || key.length === 0 || key.length > 40)) return [];
    if (args !== undefined) {
      let json: string | undefined;
      try {
        json = JSON.stringify(args);
      } catch {
        return [];
      }
      if (json === undefined || json.length > 500) return [];
      return [{ command, args, key }];
    }
    return [{ command, key }];
  });
}

export function loadOverrides(): KeyOverride[] {
  try {
    const raw = localStorage.getItem(KEY);
    return cleanOverrides(raw ? (JSON.parse(raw) as unknown) : []);
  } catch {
    return [];
  }
}

export function saveOverrides(editor: Editor, overrides: readonly KeyOverride[]): void {
  editor.keymap.setOverrides(overrides);
  try {
    if (overrides.length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(overrides));
  } catch {
    // 隐私模式下存不了：这次打开有效，下次恢复默认
  }
}

/** 导出的文件内容（换电脑时带走） */
export function overridesFile(overrides: readonly KeyOverride[]): string {
  return JSON.stringify({ kind: FILE_KIND, version: FILE_VERSION, overrides }, null, 2);
}

/**
 * 读导入的文件：格式不对返回 null；认得的话返回整理过的快捷键，只留现在有的命令
 * @param known 命令在不在（编辑器的命令表）
 */
export function parseOverridesFile(text: string, known: (command: string) => boolean): KeyOverride[] | null {
  if (text.length > 1_000_000) return null;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof data !== 'object' || data === null) return null;
  const { kind, version, overrides } = data as Record<string, unknown>;
  if (kind !== FILE_KIND || typeof version !== 'number' || version > FILE_VERSION || !Array.isArray(overrides)) {
    return null;
  }
  return cleanOverrides(overrides).filter((o) => known(o.command));
}
