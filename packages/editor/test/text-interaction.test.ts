import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TEXT_CLIPBOARD_MIME, copyTextRange, createNode, rgba, solid, translation, type TextNode } from '@shiba/core';
import { ensureTextFonts, type CanvasKit } from '@shiba/renderer';
import { addInterFont, canvasKit, pointer, scene } from './helpers';

let ck: CanvasKit;
beforeAll(async () => {
  ck = await canvasKit();
});

/** Node 环境里给文本工具用的轻量 <textarea> 替身：只实现文本工具会调到的事件和选区属性 */
class FakeTextarea extends EventTarget {
  value = '';
  spellcheck = false;
  tabIndex = -1;
  wrap = 'off';
  selectionStart = 0;
  selectionEnd = 0;
  selectionDirection: 'forward' | 'backward' | 'none' = 'forward';
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  removed = false;

  setAttribute(name: string, val: string): void {
    this.attrs.set(name, val);
  }

  setSelectionRange(start: number, end: number, dir: 'forward' | 'backward' | 'none' = 'forward'): void {
    this.selectionStart = start;
    this.selectionEnd = end;
    this.selectionDirection = dir;
  }

  setRangeText(
    replacement: string,
    start = this.selectionStart,
    end = this.selectionEnd,
    mode: 'select' | 'start' | 'end' | 'preserve' = 'preserve',
  ): void {
    this.value = this.value.slice(0, start) + replacement + this.value.slice(end);
    const caret = mode === 'start' ? start : start + replacement.length;
    this.selectionStart = mode === 'select' ? start : caret;
    this.selectionEnd = caret;
  }

  focus(): void {}

  remove(): void {
    this.removed = true;
  }
}

/** 在 Node 测试里临时挂上最小 DOM 环境，让文本工具真的建出 session 和隐藏输入框 */
function installFakeDom() {
  const created: FakeTextarea[] = [];
  const docTarget = new EventTarget();
  const fakeDocument = {
    activeElement: null as FakeTextarea | null,
    createElement(tag: string) {
      if (tag !== 'textarea') throw new Error(`unexpected tag ${tag}`);
      const ta = new FakeTextarea();
      created.push(ta);
      return ta;
    },
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
  };
  const fakeWindow = {
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  const fakeContainer = {
    appendChild(el: FakeTextarea) {
      return el;
    },
  };
  vi.stubGlobal('document', fakeDocument);
  vi.stubGlobal('window', fakeWindow);
  return {
    container: fakeContainer as unknown as HTMLElement,
    lastTextarea: () => created[created.length - 1] ?? null,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function textScene(text = 'Hello world') {
  const s = scene(ck, [[500, 100, 80, 80]]);
  addInterFont(s.editor);
  const node = s.store.transact('create text', (tx) =>
    tx.create(
      createNode('text', {
        parent: s.board,
        index: s.store.indexOnTop(s.board),
        seq: 1,
        transform: translation(100, 100),
        text,
        style: {
          fontFamily: { latin: 'Inter', cjk: 'Inter' },
          fontSize: 24,
          fontWeight: 400,
          lineHeight: 1.4,
          letterSpacing: 0,
        },
        align: 'left',
        sizing: 'auto',
        fill: solid(rgba(0, 0, 0)),
      }),
    ),
  ) as TextNode;
  await ensureTextFonts(s.editor.fonts, node);
  s.store.sealHistory();
  const dom = installFakeDom();
  vi.spyOn(s.editor, 'container', 'get').mockReturnValue(dom.container);
  return { ...s, textId: node.id, rectId: s.rects[0]!, dom };
}

function click(
  editor: Awaited<ReturnType<typeof textScene>>['editor'],
  at: { x: number; y: number },
  opts: { shift?: boolean; alt?: boolean; mod?: boolean } = {},
) {
  editor.tool.onPointerDown!(pointer(at, opts), editor);
  editor.tool.onPointerUp!(pointer(at, { down: false, ...opts }), editor);
}

describe('文本框选中后单击直接定位编辑', () => {
  it('首次单击只选中文本框；已选中后再单击文字内直接进入编辑并将光标定位到点击处', async () => {
    const { editor, store, textId, dom } = await textScene('Hello world');
    const node = store.get(textId) as TextNode;
    const box = editor.geometry.worldBounds(node);
    // 点在文字中部（大约第 5～6 个字符的位置）
    const mid = { x: box.x + box.w * 0.5, y: box.y + box.h * 0.5 };
    const expectedOffset = editor.textLayouts.offsetAt(node, mid.x - box.x, mid.y - box.y);
    expect(expectedOffset).toBeGreaterThan(0);
    expect(expectedOffset).toBeLessThan(node.text.length);

    const setCursor = vi.spyOn(editor, 'setCursor');

    // 未选中时悬停：保持默认箭头，首次单击只选中文本框，不进编辑
    editor.tool.onPointerMove!(pointer(mid, { down: false }), editor);
    expect(setCursor).toHaveBeenLastCalledWith('default');
    click(editor, mid);
    expect(editor.selection).toEqual([textId]);
    expect(editor.tool.id).toBe('select');
    expect(editor.getState().textEditing).toBeNull();

    // 已单独选中时悬停：光标变成 text，提示可直接点进去
    editor.tool.onPointerMove!(pointer(mid, { down: false }), editor);
    expect(setCursor).toHaveBeenLastCalledWith('text');

    // 已选中后再单击：直接进入文本编辑，且光标落在点击处而不是末尾
    click(editor, mid);
    expect(editor.tool.id).toBe('text');
    expect(editor.getState().textEditing).toMatchObject({
      nodeId: textId,
      start: expectedOffset,
      end: expectedOffset,
    });
    expect(dom.lastTextarea()?.selectionStart).toBe(expectedOffset);
  });

  it('已选中文本框时按下并拖动仍然移动文本框，不误入文本编辑', async () => {
    const { editor, store, textId } = await textScene('Hello world');
    const node = store.get(textId) as TextNode;
    const box = editor.geometry.worldBounds(node);
    const start = { x: box.x + box.w * 0.4, y: box.y + box.h * 0.5 };
    const end = { x: start.x + 60, y: start.y + 30 };

    editor.select([textId]);
    const setCursor = vi.spyOn(editor, 'setCursor');
    editor.tool.onPointerDown!(pointer(start, { mod: false }), editor);
    editor.tool.onPointerMove!(pointer(end, { mod: true }), editor);
    expect(setCursor).toHaveBeenCalledWith('default');
    editor.tool.onPointerUp!(pointer(end, { down: false, mod: true }), editor);

    expect(editor.tool.id).toBe('select');
    expect(editor.getState().textEditing).toBeNull();
    const moved = store.get(textId) as TextNode;
    expect(moved.transform[4]).toBeCloseTo(160, 1);
    expect(moved.transform[5]).toBeCloseTo(130, 1);
  });

  it('多选时单击文本框只收拢选中，不直接进入编辑；Shift 单击照常取消选中', async () => {
    const { editor, store, textId, rectId } = await textScene('Hello world');
    const box = editor.geometry.worldBounds(store.get(textId)!);
    const mid = { x: box.x + box.w * 0.5, y: box.y + box.h * 0.5 };

    editor.select([textId, rectId]);
    click(editor, mid);
    expect(editor.selection).toEqual([textId]);
    expect(editor.tool.id).toBe('select');

    click(editor, mid, { shift: true });
    expect(editor.selection).toEqual([]);
    expect(editor.tool.id).toBe('select');
  });

  it('双击未选中文本框后紧跟的 dblclick 不会误选整个词；双击已选中文本框则选中词语', async () => {
    const { editor, store, textId } = await textScene('Hello world');
    const node = store.get(textId) as TextNode;
    const box = editor.geometry.worldBounds(node);
    const onHello = { x: box.x + 22, y: box.y + box.h * 0.5 };

    // 模拟未选中时的双击：第 1 下选中 → 第 2 下 pointerup 进入编辑 → 紧接着派发 dblclick
    click(editor, onHello);
    click(editor, onHello);
    editor.tool.onDoubleClick!(pointer(onHello, { down: false }), editor);
    const afterUnselectedDbl = editor.getState().textEditing;
    expect(afterUnselectedDbl).not.toBeNull();
    expect(afterUnselectedDbl!.start).toBe(afterUnselectedDbl!.end);

    // 退出编辑后文本框仍处于选中态；此时直接双击单词：第 1 下进编辑，第 2 下在文字工具内点击 + dblclick 选中 "Hello"
    editor.setTool('select');
    expect(editor.selection).toEqual([textId]);
    click(editor, onHello);
    click(editor, onHello);
    editor.tool.onDoubleClick!(pointer(onHello, { down: false }), editor);
    expect(editor.getState().textEditing).toMatchObject({ nodeId: textId, start: 0, end: 5 });
  });
});

describe('文本编辑：粘贴为纯文字快捷键与命令', () => {
  it('Ctrl/Cmd+Shift+V 后原生 paste 忽略富文本与 HTML 样式，按纯文字插入并继承光标样式，支持一步撤销', async () => {
    const { editor, store, textId, dom } = await textScene('Hello world');
    const redBoldSource = createNode('text', {
      parent: store.root.id,
      index: 'z0',
      seq: 2,
      transform: translation(0, 0),
      text: 'Styled',
      style: {
        fontFamily: { latin: 'Inter', cjk: 'Inter' },
        fontSize: 48,
        fontWeight: 700,
        lineHeight: 1.4,
        letterSpacing: 0,
      },
      align: 'left',
      sizing: 'auto',
      fill: solid(rgba(1, 0, 0)),
    });
    const richClip = JSON.stringify(copyTextRange(redBoldSource, 0, 6));

    // 未进入文本编辑时 text.pastePlain 不可用
    expect(editor.commands.canRun('text.pastePlain')).toBe(false);

    // 进入编辑并将光标放到 "Hello " 之后（偏移 6）
    editor.commands.run('text.edit', { id: textId });
    expect(editor.commands.canRun('text.pastePlain')).toBe(true);
    const ta = dom.lastTextarea()!;
    ta.setSelectionRange(6, 6);

    // 按下 Ctrl+Shift+V，随后浏览器派发带着富文本和 HTML 的 paste 事件
    const keydown = Object.assign(new Event('keydown', { cancelable: true }), {
      ctrlKey: true,
      metaKey: false,
      shiftKey: true,
      altKey: false,
      isComposing: false,
      keyCode: 86,
      code: 'KeyV',
      key: 'V',
    });
    ta.dispatchEvent(keydown);

    const pasteData = new Map<string, string>([
      [TEXT_CLIPBOARD_MIME, richClip],
      ['text/html', '<b style="color:red;font-size:48px">Styled</b>'],
      ['text/plain', 'Styled\r\n'],
    ]);
    const pasteEvent = Object.assign(new Event('paste', { cancelable: true }), {
      clipboardData: {
        getData: (type: string) => pasteData.get(type) ?? '',
      },
    });
    ta.dispatchEvent(pasteEvent);

    expect(pasteEvent.defaultPrevented).toBe(true);
    const updated = store.get(textId) as TextNode;
    expect(updated.text).toBe('Hello Styled\nworld');
    // 没有任何富文本字重/颜色/字号被带进来
    expect(updated.spans).toBeUndefined();

    // 一步撤销恢复原状
    store.undo();
    expect((store.get(textId) as TextNode).text).toBe('Hello world');
  });

  it('text.pastePlain 命令直接插入纯文字，并遵守光标处刚切换的待输入样式', async () => {
    const { editor, store, textId, dom } = await textScene('AB');
    editor.commands.run('text.edit', { id: textId });
    const ta = dom.lastTextarea()!;
    ta.setSelectionRange(1, 1);

    // 光标处打开粗体再粘贴纯文字：新插入的字应继承光标处的待输入粗体样式
    editor.commands.run('text.toggle', 'bold');
    editor.commands.run('text.pastePlain', 'XYZ');

    const updated = store.get(textId) as TextNode;
    expect(updated.text).toBe('AXYZB');
    expect(updated.spans?.some((span) => span.start === 1 && span.end === 4 && span.style.fontWeight === 700)).toBe(
      true,
    );
  });
});
