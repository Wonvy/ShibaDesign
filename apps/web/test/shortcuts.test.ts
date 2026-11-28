import { describe, expect, it } from 'vitest';
import { cleanOverrides, overridesFile, parseOverridesFile } from '../src/shortcuts';

describe('快捷键设置的导出导入', () => {
  const overrides = [
    { command: 'tool.set', args: 'rect', key: 'r' },
    { command: 'edit.duplicate', key: null },
  ];
  const known = (command: string) => command !== 'gone.command';

  it('导出的文件读得回来', () => {
    expect(parseOverridesFile(overridesFile(overrides), known)).toEqual(overrides);
  });

  it('不是导出的格式、版本太新的不认；不认识的命令、类型不对的条目丢掉', () => {
    expect(parseOverridesFile('not json', known)).toBeNull();
    expect(parseOverridesFile(JSON.stringify({ overrides }), known)).toBeNull();
    expect(parseOverridesFile(JSON.stringify({ kind: 'shiba.keybindings', version: 99, overrides }), known)).toBeNull();
    const mixed = JSON.stringify({
      kind: 'shiba.keybindings',
      version: 1,
      overrides: [
        ...overrides,
        { command: 'gone.command', key: 'x' },
        { command: 'edit.copy', key: 5 },
        { command: '', key: 'y' },
        'junk',
      ],
    });
    expect(parseOverridesFile(mixed, known)).toEqual(overrides);
  });

  it('参数太长的不要', () => {
    expect(cleanOverrides([{ command: 'x', args: 'a'.repeat(600), key: 'k' }])).toEqual([]);
  });
});
