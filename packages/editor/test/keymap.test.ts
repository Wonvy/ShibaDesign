import { describe, expect, it } from 'vitest';
import { DEFAULT_BINDINGS, Keymap, keyOf } from '../src/keymap';

function key(init: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    key: '',
    code: '',
    ...init,
  } as KeyboardEvent;
}

describe('快捷键匹配', () => {
  it('字母和数字按物理键认，Mac 上按着 Option 打出别的字符也配得上', () => {
    expect(keyOf(key({ key: '˚', code: 'KeyK', altKey: true, metaKey: true }))).toBe('mod+alt+k');
    expect(keyOf(key({ key: '!', code: 'Digit1', shiftKey: true }))).toBe('shift+1');
    expect(keyOf(key({ key: 'V', code: 'KeyV', shiftKey: true }))).toBe('shift+v');
  });

  it('标点也按物理键认，写不按 Shift 时的字；方向键、功能键按 event.key 认', () => {
    expect(keyOf(key({ key: ']', code: 'BracketRight', metaKey: true }))).toBe('mod+]');
    expect(keyOf(key({ key: '“', code: 'BracketLeft', metaKey: true, altKey: true }))).toBe('mod+alt+[');
    expect(keyOf(key({ key: '+', code: 'Equal', shiftKey: true }))).toBe('shift+=');
    expect(keyOf(key({ key: '>', code: 'Period', shiftKey: true, metaKey: true }))).toBe('mod+shift+.');
    expect(keyOf(key({ key: 'ArrowLeft', code: 'ArrowLeft', shiftKey: true }))).toBe('shift+arrowleft');
  });

  it('没有 code 的事件（模拟出来的、某些虚拟键盘）退回 event.key', () => {
    expect(keyOf(key({ key: 'v' }))).toBe('v');
  });

  it('默认绑定：Shift+1 适应画面、Shift+0 缩放到 100%，以及 Ctrl+Shift+[/]（含中文括号）置底置顶', () => {
    const keymap = new Keymap().add(...DEFAULT_BINDINGS);
    expect(keymap.match(key({ key: '!', code: 'Digit1', shiftKey: true }))?.command).toBe('view.zoomToFit');
    expect(keymap.match(key({ key: ')', code: 'Digit0', shiftKey: true }))?.command).toBe('view.zoom100');
    expect(keymap.match(key({ key: '}', code: 'BracketRight', ctrlKey: true, shiftKey: true }))).toMatchObject({
      command: 'arrange.order',
      args: 'front',
    });
    expect(keymap.match(key({ key: '】', code: 'BracketRight', ctrlKey: true, shiftKey: true }))).toMatchObject({
      command: 'arrange.order',
      args: 'front',
    });
    expect(keymap.match(key({ key: '】', ctrlKey: true, shiftKey: true }))).toMatchObject({
      command: 'arrange.order',
      args: 'front',
    });
    expect(keymap.match(key({ key: '{', code: 'BracketLeft', ctrlKey: true, shiftKey: true }))).toMatchObject({
      command: 'arrange.order',
      args: 'back',
    });
    expect(keymap.match(key({ key: '【', ctrlKey: true, shiftKey: true }))).toMatchObject({
      command: 'arrange.order',
      args: 'back',
    });
    expect(keymap.match(key({ key: ']', code: 'BracketRight' }))).toMatchObject({
      command: 'arrange.order',
      args: 'front',
    });
    expect(keymap.match(key({ key: '[', code: 'BracketLeft' }))).toMatchObject({
      command: 'arrange.order',
      args: 'back',
    });
  });
});

describe('自定义快捷键', () => {
  it('改过的命令不再用默认的键；去掉的没有快捷键；用户的键优先', () => {
    const keymap = new Keymap().add(
      { key: 'v', command: 'tool.set', args: 'select' },
      { key: 'r', command: 'tool.set', args: 'rect' },
    );
    keymap.setOverrides([
      { command: 'tool.set', args: 'rect', key: 'shift+r' },
      { command: 'tool.set', args: 'select', key: null },
    ]);
    expect(keymap.keyFor('tool.set', 'rect')).toBe('shift+r');
    expect(keymap.keyFor('tool.set', 'select')).toBeUndefined();
    expect(keymap.bindingFor('r')).toBeUndefined();
    expect(keymap.bindingFor('shift+r')).toMatchObject({ command: 'tool.set', args: 'rect' });
    expect(keymap.list().map((b) => b.key)).toEqual(['shift+r']);
    keymap.setOverrides([]);
    expect(keymap.keyFor('tool.set', 'select')).toBe('v');
  });
});
