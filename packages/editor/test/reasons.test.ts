import { beforeAll, describe, expect, it } from 'vitest';
import type { CanvasKit } from '@shiba/renderer';
import { REASON_IDS } from '../src';
import { canvasKit, scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

describe('命令不能用的原因', () => {
  it('能用时没有原因；没选中、不够几个、实例里的对象各有各的说法', () => {
    const s = scene(ck, [
      [0, 0, 50, 50],
      [100, 0, 50, 50],
      [200, 0, 50, 50],
    ]);
    const { commands } = s.editor;
    expect(commands.reason('group.create')).toBe('noSelection');
    // 场景刚建好时有建对象的历史，可以撤销；没有可以重做的
    expect(commands.reason('edit.undo')).toBeNull();
    expect(commands.reason('edit.redo')).toBe('nothingToRedo');
    expect(commands.reason('arrange.distribute')).toBe('noSelection');

    s.editor.select([s.rects[0]!]);
    expect(commands.canRun('group.create')).toBe(true);
    expect(commands.reason('group.create')).toBeNull();
    expect(commands.reason('mask.create')).toBe('needTwo');
    expect(commands.reason('arrange.distribute')).toBe('needThree');
    expect(commands.reason('text.outline')).toBe('notText');
    expect(commands.reason('image.resetRatio')).toBe('noImage');
    expect(commands.reason('path.outlineStroke')).toBe('noStroke');
    expect(commands.reason('mask.release')).toBe('noMask');
    expect(commands.reason('component.detach')).toBe('notInstance');

    // 做成组件、放一个实例，选中实例里的对象：不能编组
    s.editor.select([s.rects[0]!, s.rects[1]!]);
    expect(commands.reason('mask.create')).toBeNull();
    commands.run('component.create');
    const main = s.editor.selection[0]!;
    commands.run('component.place', { componentId: main, at: { x: 500, y: 300 } });
    const instance = s.editor.selection[0]!;
    const inside = s.store.children(instance)[0]!.id;
    s.editor.select([inside]);
    expect(commands.canRun('group.create')).toBe(false);
    expect(commands.reason('group.create')).toBe('inInstance');
    expect(commands.reason('component.create')).toBe('inInstance');
    // 选中主组件：里面不能再做组件
    s.editor.select([main]);
    expect(commands.reason('component.create')).toBe('containsComponent');
  });

  it('原因都是登记过的 id；没有说法的命令返回 null', () => {
    const s = scene(ck);
    const { commands } = s.editor;
    // 不带参数的命令：什么都没选中时说出来的原因都认得
    const ids = ['group.create', 'mask.create', 'boolean.create', 'component.create', 'arrange.align', 'text.onPath'];
    for (const id of ids) {
      expect(commands.canRun(id)).toBe(false);
      const reason = commands.reason(id);
      if (reason !== null) expect(REASON_IDS).toContain(reason);
    }
    expect(commands.reason('no.such.command')).toBeNull();
  });
});
