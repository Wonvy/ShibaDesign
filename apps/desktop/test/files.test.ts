import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileTokens } from '../src/file-tokens';
import { filesFromArgv, isLinkable, isOpenable, isWritable, saveFiltersFor } from '../src/open-files';

const abs = (name: string): string => path.resolve('/home/user/designs', name);

describe('命令行里要打开的文件', () => {
  it('只认能打开的扩展名，补成绝对路径', () => {
    const cwd = path.resolve('/home/user');
    expect(filesFromArgv(['/opt/ShibaDesign/shibadesign', 'designs/海报.shiba', abs('a.PDF')], cwd)).toEqual([
      path.resolve(cwd, 'designs/海报.shiba'),
      abs('a.PDF'),
    ]);
  });

  it('跳过程序自己、开关、不认识的参数，同一个文件只算一次', () => {
    const cwd = path.resolve('/home/user');
    const argv = [
      // 第一个参数是程序自己，名字像文件也不算
      '/opt/tools/electron.shiba',
      '.',
      '--dev',
      '-psn_0_12345',
      '--some-flag=/tmp/x.shiba',
      'notes.txt',
      '',
      'a.shiba',
      './a.shiba',
      'deck.pptx',
    ];
    expect(filesFromArgv(argv, cwd)).toEqual([path.resolve(cwd, 'a.shiba'), path.resolve(cwd, 'deck.pptx')]);
  });

  it('能打开的和能写回去的', () => {
    for (const name of ['a.shiba', 'A.SHIBA', 'b.pdf', 'c.pptx', 'd.psd', 'e.psb', 'f.svg', 'g.svgz', 'h.ai', 'I.AI']) {
      expect(isOpenable(name), name).toBe(true);
    }
    for (const name of ['a.txt', 'shiba', 'a.shiba.exe', '.shiba/x', '']) expect(isOpenable(name), name).toBe(false);
    for (const name of ['a.shiba', 'A.SHIBA', 'a.ai', 'b.pdf', 'c.svg', 'd.psd', 'e.pptx']) {
      expect(isWritable(name), name).toBe(true);
    }
    // .psb、.svgz 与不认识的扩展名不允许直接写回
    for (const name of ['a.psb', 'a.svgz', 'a.txt', 'a.shiba.exe', '']) {
      expect(isWritable(name), name).toBe(false);
    }
    expect(saveFiltersFor('未命名.shiba')[0]!.extensions).toEqual(['shiba']);
    expect(saveFiltersFor('poster.ai')[0]!.extensions).toEqual(['ai']);
    expect(saveFiltersFor('deck.PPTX')[0]!.extensions).toEqual(['pptx']);
    expect(saveFiltersFor('photo.psd')[0]!.extensions).toEqual(['psd']);
    expect(saveFiltersFor('unknown.foo')[0]!.extensions).toEqual(['shiba']);
  });
});

describe('文件令牌', () => {
  const counter = (): (() => string) => {
    let n = 0;
    return () => `token-${String(++n).padStart(4, '0')}`;
  };

  it('同一个路径总是同一个令牌，不同的路径不同', () => {
    const tokens = new FileTokens(8, counter());
    const a = tokens.issue(abs('a.shiba'));
    expect(tokens.issue(abs('a.shiba'))).toBe(a);
    expect(tokens.issue(abs('./x/../a.shiba'))).toBe(a);
    const b = tokens.issue(abs('b.shiba'));
    expect(b).not.toBe(a);
    expect(tokens.pathOf(a)).toBe(abs('a.shiba'));
    expect(tokens.pathOf(b)).toBe(abs('b.shiba'));
  });

  it('不认识的令牌没有路径', () => {
    const tokens = new FileTokens(8, counter());
    tokens.issue(abs('a.shiba'));
    expect(tokens.pathOf('token-9999')).toBeNull();
    expect(tokens.pathOf('')).toBeNull();
    expect(tokens.pathOf(abs('a.shiba'))).toBeNull();
  });

  it('默认发的令牌是猜不到的随机串', () => {
    const tokens = new FileTokens();
    const a = tokens.issue(abs('a.shiba'));
    const b = tokens.issue(abs('b.shiba'));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(a).not.toBe(b);
  });

  it('超出上限时去掉最久没用的', () => {
    const tokens = new FileTokens(3, counter());
    const a = tokens.issue(abs('a.shiba'), 1);
    const b = tokens.issue(abs('b.shiba'), 2);
    const c = tokens.issue(abs('c.shiba'), 3);
    // 读了一下 a，它就不是最久没用的了
    expect(tokens.pathOf(a, 4)).toBe(abs('a.shiba'));
    const d = tokens.issue(abs('d.shiba'), 5);
    expect(tokens.pathOf(b, null)).toBeNull();
    expect(tokens.pathOf(a, null)).toBe(abs('a.shiba'));
    expect(tokens.pathOf(c, null)).toBe(abs('c.shiba'));
    expect(tokens.pathOf(d, null)).toBe(abs('d.shiba'));
    expect(tokens.toJSON()).toHaveLength(3);
  });

  it('存下来再读回来，令牌还认', () => {
    const tokens = new FileTokens(8, counter());
    const a = tokens.issue(abs('a.shiba'), 10);
    const b = tokens.issue(abs('文档 b.pdf'), 20);
    const restored = FileTokens.fromJSON(JSON.parse(JSON.stringify(tokens.toJSON())), 8, counter());
    expect(restored.pathOf(a, null)).toBe(abs('a.shiba'));
    expect(restored.pathOf(b, null)).toBe(abs('文档 b.pdf'));
    // 读回来以后同一个路径还是原来的令牌，不另发
    expect(restored.issue(abs('a.shiba'))).toBe(a);
  });

  it('存的内容被改坏了：不对的条目丢掉，不报错', () => {
    expect(FileTokens.fromJSON(null).toJSON()).toEqual([]);
    expect(FileTokens.fromJSON('x').toJSON()).toEqual([]);
    expect(FileTokens.fromJSON({ token: 'a' }).toJSON()).toEqual([]);
    const good = { token: 'token-0001', path: abs('a.shiba'), at: 5 };
    const restored = FileTokens.fromJSON([
      good,
      null,
      'x',
      { token: 'token-0002' },
      { token: 'short', path: abs('b.shiba'), at: 1 },
      { token: 'token-0003', path: 'relative/c.shiba', at: 1 },
      // 不是我们能打开的文件：有人想借存的表让界面读到别的文件
      { token: 'token-0004', path: abs('../.ssh/id_rsa'), at: 1 },
      { token: 'token-0005', path: '/etc/passwd', at: 1 },
      // 没有整理过的路径（中间带 ..）
      { token: 'token-0006', path: `${abs('x')}${path.sep}..${path.sep}d.shiba`, at: 1 },
      // 令牌重复、路径重复
      { token: 'token-0001', path: abs('e.shiba'), at: 9 },
      { token: 'token-0007', path: abs('a.shiba'), at: 9 },
      { token: 'token-0008', path: abs('f.shiba'), at: 'soon' },
    ]);
    expect(restored.toJSON()).toEqual([good, { token: 'token-0008', path: abs('f.shiba'), at: 0 }]);
  });

  it('链接的图片另外记：只认图片，别的文件（.shiba、没有扩展名的）丢掉', () => {
    const restored = FileTokens.fromJSON(
      [
        { token: 'token-0001', path: abs('photo.JPG'), at: 3 },
        { token: 'token-0002', path: abs('a.shiba'), at: 2 },
        { token: 'token-0003', path: abs('id_rsa'), at: 1 },
        { token: 'token-0004', path: abs('logo.svg'), at: 1 },
      ],
      8,
      counter(),
      isLinkable,
    );
    expect(restored.toJSON().map((entry) => entry.token)).toEqual(['token-0001']);
    expect(isLinkable(abs('x.webp'))).toBe(true);
    expect(isLinkable(abs('x.png.exe'))).toBe(false);
  });

  it('读回来的条目比上限多时留最近用过的', () => {
    const entries = Array.from({ length: 10 }, (_, i) => ({
      token: `token-${String(i).padStart(4, '0')}`,
      path: abs(`${i}.shiba`),
      at: i,
    }));
    const restored = FileTokens.fromJSON(entries, 4);
    expect(restored.toJSON().map((entry) => entry.at)).toEqual([9, 8, 7, 6]);
  });
});
