import {
  applyToPoint,
  createNode,
  hasLiveAppearance,
  invert,
  multiply,
  nextSeq,
  paragraphIndexAt,
  paragraphRanges,
  paragraphsAfterEdit,
  copyTextRange,
  paragraphStyles,
  parseTextClipboard,
  parseTextHtml,
  pasteTextClipboard,
  TEXT_CLIPBOARD_MIME,
  textClipboardHtml,
  rangeParagraphStyle,
  rangeStyle,
  setCharacterStyle,
  mapCharacterStyle,
  setParagraphStyle,
  spansAfterEdit,
  styleAtCaret,
  textAppearanceBasis,
  rectFromPoints,
  rgba,
  solid,
  translation,
  worldTransform,
  type CharacterStyle,
  type NumericCharacterKey,
  type Color,
  type NodeId,
  type Point,
  type Matrix,
  type ListKind,
  type NodePatch,
  type ParagraphOverride,
  type Rect,
  type TextAppearance,
  type TextNode,
} from '@shiba/core';
import { ensureTextFonts, nextBoundary, prevBoundary } from '@shiba/renderer';
import type { Command } from '../commands/command';
import type { Editor } from '../editor';
import { localOrigin } from '../ops';
import type { PointerInfo } from '../types';
import type { Tool } from './tool';

/**
 * 文本工具与文本编辑。
 *
 * 文字画在画布上，但键盘输入交给一个看不见的 <textarea>：
 * 它负责输入法、组合键、剪贴板、左右移动光标这些浏览器已经做得很好的事，
 * 我们只把它的内容和选区同步到文档，再自己在画布上画光标和选区。
 * 输入法的候选窗跟着这个输入框走，所以每次都把它挪到光标所在的位置。
 *
 * 浏览器自带的"上下行移动"按输入框自己的折行来算，和画布上的排版对不上，
 * 所以上下方向键由我们接管，用真实的排版结果计算。
 *
 * 从 PDF 导入的文字平时按原文件的字形显示（保真外观）。开始编辑时先换成正常排版（"解冻"），
 * 并把文本框挪一下，让新排版的第一行基线正好落在原来的位置上；
 * 如果什么都没改就退出编辑，再换回原样，撤销历史里也不留痕迹。
 *
 * 字符级样式：新打的字接着前一个字的样式；选中一段字再改样式只改这一段；
 * 没选中时在光标处换样式，记下来给接下来打的字用（和常见的文字处理软件一样）。
 *
 * 段落样式作用于选区碰到的那几段（没选中时是光标所在的一段）；没在编辑时作用于整个文本。
 * 列表里：Tab / Shift+Tab 升降一级；在空的列表项上按回车、在列表项开头按退格，退出列表（和常见的文字处理软件一样）。
 */

const DEFAULT_TEXT_COLOR: Color = rgba(0.1, 0.1, 0.1);
const DRAG_THRESHOLD = 3;
const MIN_BOX_WIDTH = 20;
const BLINK_INTERVAL = 530;
const TYPING_PAUSE = 1000;
/** 解冻前最多等字体加载这么久；超时就先用已有的字体排版 */
const FONT_WAIT = 3000;

/** 解冻前的样子，退出编辑时如果什么都没改，就按它换回去 */
interface Thawed {
  appearance: TextAppearance;
  transform: Matrix;
}

interface Session {
  nodeId: NodeId;
  textarea: HTMLTextAreaElement;
  abort: AbortController;
  /** 输入法正在组字时，组字开始的字符位置 */
  composing: { start: number } | null;
  /** 连续上下移动时要保持的横坐标 */
  desiredX: number | null;
  /** 鼠标拖选时的起点 */
  dragAnchor: number | null;
  /** 当前这一段连续输入共用的撤销合并键 */
  mergeKey: string;
  /** 上次封存撤销历史之后有没有输入过 */
  typed: boolean;
  /** 这次编辑中改过文字 */
  changed: boolean;
  /** 这段文字是开始编辑时从保真外观解冻的 */
  thawed: Thawed | null;
  /** 光标处刚换了样式还没打字：接下来在 at 处打的字用这个样式。光标一挪就作废 */
  typing: { style: CharacterStyle; at: number } | null;
  /** 进入本次编辑会话后是否在文字内点过：避免双击未选中文本框进入编辑后紧跟的 dblclick 误选中整个词 */
  clickedInside: boolean;
  /** 刚按下 Ctrl/Cmd+Shift+V：紧接着来的原生 paste 事件按纯文字插入，不带 HTML/富文本样式 */
  pastePlainPending: boolean;
  /** 原生 paste 没触发时（如 macOS Electron / Safari）退回异步剪贴板读取的计时器 */
  pastePlainTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: number;
  blinkTimer: number;
  blinkOn: boolean;
}

interface Pending {
  start: Point;
  current: Point;
  x: number;
  y: number;
  dragging: boolean;
}

interface Selection {
  anchor: number;
  focus: number;
}

function readSelection(textarea: HTMLTextAreaElement): Selection {
  const start = textarea.selectionStart;
  const end = textarea.selectionEnd;
  return textarea.selectionDirection === 'backward' ? { anchor: end, focus: start } : { anchor: start, focus: end };
}

function writeSelection(textarea: HTMLTextAreaElement, anchor: number, focus: number): void {
  textarea.setSelectionRange(Math.min(anchor, focus), Math.max(anchor, focus), focus < anchor ? 'backward' : 'forward');
}

/** 注册文本工具，以及让别的工具进入文本编辑的 text.edit 命令 */
export function registerTextTool(editor: Editor): void {
  let session: Session | null = null;
  let pending: Pending | null = null;
  /** 上一次双击的时刻和位置：紧接着在同一处再点一下是三击，选中一整段 */
  let lastDoubleClick: { at: number; x: number; y: number } | null = null;
  /** 正在进行的"解冻后开始编辑"的编号。换了工具或者又点了别的文字，之前那次就作废 */
  let opening = 0;

  const nodeOf = (): TextNode | null => {
    const node = session ? editor.store.get(session.nodeId) : undefined;
    return node?.type === 'text' ? node : null;
  };

  const toLocal = (node: TextNode, world: Point): Point => {
    const inverse = invert(worldTransform(editor.store, node.id));
    if (!inverse) return world;
    const [x, y] = applyToPoint(inverse, world.x, world.y);
    return { x, y };
  };

  const offsetAt = (node: TextNode, world: Point): number => {
    const local = toLocal(node, world);
    return editor.textLayouts.offsetAt(node, local.x, local.y);
  };

  const resetBlink = (): void => {
    if (!session) return;
    session.blinkOn = true;
    clearInterval(session.blinkTimer);
    session.blinkTimer = window.setInterval(() => {
      if (!session) return;
      session.blinkOn = !session.blinkOn;
      editor.requestRender();
    }, BLINK_INTERVAL);
  };

  /** 结束当前这段连续输入：之后的输入算新的一步撤销。没输入过就不用封存 */
  const sealTyping = (): void => {
    if (!session || session.composing || !session.typed) return;
    session.typed = false;
    clearTimeout(session.idleTimer);
    editor.store.sealHistory();
    session.mergeKey = editor.newMergeKey('type');
  };

  /** 告诉编辑器现在选中了哪几个字，属性面板据此显示样式 */
  const publish = (): void => {
    if (!session) {
      editor.setTextEditing(null);
      return;
    }
    const { anchor, focus } = readSelection(session.textarea);
    // 光标挪走了，之前在光标处换的样式就不算数了
    if (session.typing && (anchor !== focus || focus !== session.typing.at)) session.typing = null;
    editor.setTextEditing({
      nodeId: session.nodeId,
      start: Math.min(anchor, focus),
      end: Math.max(anchor, focus),
      typing: session.typing?.style ?? null,
    });
  };

  const refresh = (): void => {
    publish();
    resetBlink();
    editor.requestRender();
  };

  /** 把输入框里的内容同步到文档。字符样式的区间跟着文字的改动挪动 */
  const syncText = (): void => {
    const node = nodeOf();
    if (!session || !node) return;
    const text = session.textarea.value.replace(/\r\n?/g, '\n');
    if (text !== node.text) {
      const typing = session.typing;
      session.typing = null;
      const spans = spansAfterEdit(node, text, typing?.style);
      const paragraphs = paragraphsAfterEdit(node, text, readSelection(session.textarea).focus);
      editor.store.transact('type', (tx) => tx.update(node.id, { text, spans, paragraphs }), {
        mergeKey: session.mergeKey,
      });
      session.typed = true;
      session.changed = true;
    }
    session.desiredX = null;
    clearTimeout(session.idleTimer);
    session.idleTimer = window.setTimeout(sealTyping, TYPING_PAUSE);
    refresh();
  };

  /** 把一段纯文字插到当前光标/选区处：继承光标处的样式，单独记为一步"粘贴"撤销 */
  const insertPlainText = (rawText: string): void => {
    const node = nodeOf();
    if (!session || !node) return;
    const plain = rawText.replace(/\r\n?/g, '\n');
    const { anchor, focus } = readSelection(session.textarea);
    const start = Math.min(anchor, focus);
    const end = Math.max(anchor, focus);
    if (plain.length === 0 && start === end) return;
    sealTyping();
    const typing = session.typing;
    session.typing = null;
    const nextText = node.text.slice(0, start) + plain + node.text.slice(end);
    const caret = start + plain.length;
    const spans = spansAfterEdit(node, nextText, typing?.style);
    const paragraphs = paragraphsAfterEdit(node, nextText, caret);
    editor.store.transact('paste', (tx) => tx.update(node.id, { text: nextText, spans, paragraphs }));
    editor.store.sealHistory();
    session.textarea.value = nextText;
    writeSelection(session.textarea, caret, caret);
    session.mergeKey = editor.newMergeKey('type');
    session.typed = false;
    session.changed = true;
    session.desiredX = null;
    refresh();
  };

  /** 从系统剪贴板异步读取纯文字并插入（兜底路径，原生 paste 没派发时用） */
  const pastePlainFromClipboard = async (): Promise<void> => {
    const current = session;
    if (!current || typeof navigator === 'undefined' || !navigator.clipboard?.readText) return;
    try {
      const text = await navigator.clipboard.readText();
      if (session !== current) return;
      insertPlainText(text);
    } catch {
      // 无剪贴板权限或非安全上下文时静默忽略
    }
  };

  /**
   * 标记接下来按纯文字粘贴：Chromium/Firefox 在 Ctrl/Cmd+Shift+V 后会同步派发原生 paste 事件，
   * 优先走原生 paste（同步、不弹权限提示）；若未收到原生事件（如 macOS Safari/Electron）则兜底走异步读取
   */
  const armPastePlain = (): void => {
    const current = session;
    if (!current) return;
    current.pastePlainPending = true;
    if (current.pastePlainTimer !== null) clearTimeout(current.pastePlainTimer);
    current.pastePlainTimer = globalThis.setTimeout(() => {
      if (session !== current || !current.pastePlainPending) return;
      current.pastePlainPending = false;
      current.pastePlainTimer = null;
      void pastePlainFromClipboard();
    }, 50);
  };

  /** 撤销或重做之后，让输入框跟上文档 */
  const syncFromDocument = (): void => {
    const node = nodeOf();
    if (!session) return;
    // 节点没了，或者撤销到了开始编辑之前（文字又按原样显示了）：退出编辑
    if (!node || hasLiveAppearance(node)) {
      end();
      editor.setTool('select');
      return;
    }
    const caret = Math.min(readSelection(session.textarea).focus, node.text.length);
    session.textarea.value = node.text;
    writeSelection(session.textarea, caret, caret);
    session.mergeKey = editor.newMergeKey('type');
    session.typing = null;
    refresh();
  };

  /**
   * 现在要改样式的对象的样式：编辑中就是选中的那几个字（没选中时是光标处），否则是选中的第一个文本节点的全部文字。
   * mixed 里是范围内不一致的样式项
   */
  const currentStyle = (): ReturnType<typeof rangeStyle> | null => {
    const node = nodeOf();
    if (session && node) {
      const { anchor, focus } = readSelection(session.textarea);
      if (anchor === focus && session.typing?.at === focus) return { style: session.typing.style, mixed: new Set() };
      return rangeStyle(node, anchor, focus);
    }
    const first = editor.selectedNodes().find((n): n is TextNode => n.type === 'text');
    return first ? rangeStyle(first, 0, first.text.length) : null;
  };

  /**
   * 改样式。编辑中：选中了字就改这几个字；没选中就记下来给接下来打的字用（空文本直接改整段）。
   * 没在编辑：改选中的所有文本节点的全部文字。
   * @param mergeKey 连续的修改（拖动取色器）合成一步撤销，由调用方在结束时封存
   * @param refocus 改完把键盘焦点还给文字，可以接着打字。点按钮时需要，在输入框里改数字时不要
   */
  /**
   * 改字符样式：`patch` 统一改成给的值；`map` 按每个字现在的值改一项数值（几段字号不一样时各按各的加减，
   * 多选时拖数字框的标签用）
   */
  const applyStyle = (change: Partial<CharacterStyle> | StyleMap, mergeKey?: string, refocus = false): void => {
    const isMap = 'next' in change;
    const patchOf = (style: CharacterStyle): Partial<CharacterStyle> =>
      isMap ? { [change.key]: change.next(style[change.key]) } : change;
    const rangePatch = (n: TextNode, start: number, end: number) =>
      isMap ? mapCharacterStyle(n, start, end, change.key, change.next) : setCharacterStyle(n, start, end, change);
    const node = nodeOf();
    if (session && node) {
      const { anchor, focus } = readSelection(session.textarea);
      const start = Math.min(anchor, focus);
      const end = Math.max(anchor, focus);
      if (start === end && node.text.length > 0) {
        const base = session.typing?.at === start ? session.typing.style : styleAtCaret(node, start);
        session.typing = { style: { ...base, ...patchOf(base) }, at: start };
      } else {
        sealTyping();
        editor.store.transact('text style', (tx) => tx.update(node.id, rangePatch(node, start, end)), {
          mergeKey,
        });
        if (!mergeKey) editor.store.sealHistory();
        session.changed = true;
      }
      if (refocus) session.textarea.focus({ preventScroll: true });
      refresh();
      return;
    }
    editor.updateSelection('text style', (n) => (n.type === 'text' ? rangePatch(n, 0, n.text.length) : null), mergeKey);
    if (!mergeKey) editor.store.sealHistory();
  };

  /** 切换粗体、斜体、下划线、删除线。范围里有的有有的没有时，统一加上 */
  const toggleStyle = (key: TextToggle): void => {
    const current = currentStyle();
    if (!current) return;
    const { style, mixed } = current;
    if (key === 'bold') {
      applyStyle({ fontWeight: style.fontWeight >= 600 && !mixed.has('fontWeight') ? 400 : 700 }, undefined, true);
    } else {
      applyStyle({ [key]: !(style[key] && !mixed.has(key)) }, undefined, true);
    }
  };

  /** 现在要改段落样式的那几段的样式：编辑中是选区碰到的段落，否则是选中的第一个文本节点的全部段落 */
  const currentParagraph = (): ReturnType<typeof rangeParagraphStyle> | null => {
    const node = nodeOf();
    if (session && node) {
      const { anchor, focus } = readSelection(session.textarea);
      return rangeParagraphStyle(node, anchor, focus);
    }
    const first = editor.selectedNodes().find((n): n is TextNode => n.type === 'text');
    return first ? rangeParagraphStyle(first, 0, first.text.length) : null;
  };

  /**
   * 改段落样式。编辑中：改选区碰到的那几段（没选中时是光标所在的一段）；没在编辑：改选中的所有文本节点的全部段落。
   * @param mergeKey 连续的修改合成一步撤销，由调用方在结束时封存
   * @param refocus 改完把键盘焦点还给文字
   */
  const applyParagraph = (patch: ParagraphOverride, mergeKey?: string, refocus = false): void => {
    const node = nodeOf();
    if (session && node) {
      const { anchor, focus } = readSelection(session.textarea);
      sealTyping();
      editor.store.transact(
        'paragraph style',
        (tx) => tx.update(node.id, setParagraphStyle(node, anchor, focus, patch)),
        { mergeKey },
      );
      if (!mergeKey) editor.store.sealHistory();
      session.changed = true;
      if (refocus) session.textarea.focus({ preventScroll: true });
      refresh();
      return;
    }
    editor.updateSelection(
      'paragraph style',
      (n) => (n.type === 'text' ? setParagraphStyle(n, 0, n.text.length, patch) : null),
      mergeKey,
    );
    if (!mergeKey) editor.store.sealHistory();
  };

  /** 设成列表或者取消：这几段已经都是这种列表时取消，否则都设成它 */
  const toggleList = (kind: ListKind): void => {
    const current = currentParagraph();
    if (!current) return;
    const on = current.style.list === kind && !current.mixed.has('list');
    applyParagraph({ list: on ? null : kind }, undefined, true);
  };

  /** 列表升降一级 */
  const shiftLevel = (delta: 1 | -1): void => {
    const current = currentParagraph();
    if (!current) return;
    applyParagraph({ level: current.style.level + delta }, undefined, true);
  };

  /**
   * 列表里的几个按键：Tab / Shift+Tab 升降一级；在空的列表项上按回车、在列表项开头按退格，退出列表。
   * 处理了返回 true
   */
  const listKey = (event: KeyboardEvent): boolean => {
    const node = nodeOf();
    if (!session || !node || event.metaKey || event.ctrlKey || event.altKey) return false;
    const { anchor, focus } = readSelection(session.textarea);
    const current = rangeParagraphStyle(node, anchor, focus);
    if (!current.style.list || current.mixed.has('list')) return false;
    if (event.key === 'Tab') {
      shiftLevel(event.shiftKey ? -1 : 1);
      return true;
    }
    if (anchor !== focus || event.shiftKey) return false;
    const range = paragraphRanges(node.text)[paragraphIndexAt(node.text, focus)]!;
    const empty = range.start === range.end;
    if ((event.key === 'Enter' && empty) || (event.key === 'Backspace' && focus === range.start)) {
      applyParagraph({ list: null });
      return true;
    }
    return false;
  };

  /** 换到上一行、下一行（竖排时是右边、左边的一列），尽量保持在原来的位置（竖排时是沿着列的位置） */
  const moveVertically = (direction: -1 | 1, extend: boolean): void => {
    const node = nodeOf();
    if (!session || !node) return;
    const { anchor, focus } = readSelection(session.textarea);
    const caret = editor.textLayouts.caretRect(node, focus);
    const x = session.desiredX ?? (node.vertical ? caret.y : caret.x);
    const next = editor.textLayouts.verticalMove(node, focus, direction, x);
    writeSelection(session.textarea, extend ? anchor : next, next);
    session.desiredX = x;
    sealTyping();
    refresh();
  };

  /** 竖排时 ↑↓ 是前一个字、后一个字（横排时这是输入框自己按 ←→ 做的）；Shift 时扩展选区 */
  const moveByChar = (direction: -1 | 1, extend: boolean): void => {
    const node = nodeOf();
    if (!session || !node) return;
    const { anchor, focus } = readSelection(session.textarea);
    let next: number;
    if (!extend && anchor !== focus) next = direction < 0 ? Math.min(anchor, focus) : Math.max(anchor, focus);
    else next = direction < 0 ? prevBoundary(node.text, focus) : nextBoundary(node.text, focus);
    writeSelection(session.textarea, extend ? anchor : next, next);
    session.desiredX = null;
    sealTyping();
    refresh();
  };

  /** 光标到这一行（画面上的行）的开头或结尾；Shift 时扩展选区 */
  const moveToLineEdge = (edge: 'start' | 'end', extend: boolean): void => {
    const node = nodeOf();
    if (!session || !node) return;
    const { anchor, focus } = readSelection(session.textarea);
    const range = editor.textLayouts.lineRange(node, focus);
    const next = edge === 'start' ? range.start : range.end;
    writeSelection(session.textarea, extend ? anchor : next, next);
    session.desiredX = null;
    sealTyping();
    refresh();
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    // 输入法组字期间的按键全部留给输入法
    if (!session || event.isComposing || event.keyCode === 229) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();

    if (event.key === 'Escape' || (mod && event.key === 'Enter')) {
      event.preventDefault();
      end();
      editor.setTool('select');
      return;
    }
    if (mod && (key === 'z' || key === 'y')) {
      // 输入框自带的撤销和文档的撤销是两套历史，只保留文档的
      event.preventDefault();
      clearTimeout(session.idleTimer);
      if (key === 'y' || event.shiftKey) editor.store.redo();
      else editor.store.undo();
      syncFromDocument();
      return;
    }
    // 竖排时方向键跟着转：↑↓ 沿着列走一个字，←→ 换到左边、右边的一列（换列是往左排的，所以 ← 是下一列）
    // 沿路径排列时不管 vertical（排版也不管它）
    const vertical = nodeOf()?.vertical === true && !nodeOf()?.onPath;
    // Home / End（Mac 上还有 ⌘← / ⌘→，竖排时是 ⌘↑ / ⌘↓）：到画面上这一行（列）的开头、结尾。
    // 隐藏的输入框不知道我们怎么折行，交给它会到整段的开头结尾
    const startKey = vertical ? 'ArrowUp' : 'ArrowLeft';
    const endKey = vertical ? 'ArrowDown' : 'ArrowRight';
    const toLineStart = event.key === 'Home' || (event.metaKey && event.key === startKey);
    const toLineEnd = event.key === 'End' || (event.metaKey && event.key === endKey);
    if ((toLineStart || toLineEnd) && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      moveToLineEdge(toLineEnd ? 'end' : 'start', event.shiftKey);
      return;
    }
    if (vertical && !mod && !event.altKey && event.key.startsWith('Arrow')) {
      event.preventDefault();
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown')
        moveByChar(event.key === 'ArrowUp' ? -1 : 1, event.shiftKey);
      else moveVertically(event.key === 'ArrowLeft' ? 1 : -1, event.shiftKey);
      return;
    }
    if ((event.key === 'ArrowUp' || event.key === 'ArrowDown') && !mod && !event.altKey) {
      event.preventDefault();
      moveVertically(event.key === 'ArrowUp' ? -1 : 1, event.shiftKey);
      return;
    }
    // ⌥←→ 改选中的字的字距、⌥↑↓ 改行高（Illustrator 的习惯）；按住 Shift 一次改得多一些
    if (event.altKey && !mod && event.key.startsWith('Arrow')) {
      event.preventDefault();
      const current = currentStyle();
      if (!current) return;
      const big = event.shiftKey ? 5 : 1;
      // 竖排时沿着列的 ↑↓ 改字距、横着的 ←→ 改行高（列距）
      const along = vertical
        ? event.key === 'ArrowUp' || event.key === 'ArrowDown'
        : event.key === 'ArrowLeft' || event.key === 'ArrowRight';
      if (along) {
        const delta = (event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 0.5 : -0.5) * big;
        const next = Math.round((current.style.letterSpacing + delta) * 10) / 10;
        applyStyle({ letterSpacing: next }, `letter-spacing:${session.nodeId}`, true);
      } else {
        // 行高按段：改选区碰到的那几段，碰到全部段落时改整个文本的
        const paragraph = currentParagraph();
        if (!paragraph) return;
        const delta = (event.key === 'ArrowUp' || event.key === 'ArrowRight' ? -0.05 : 0.05) * big;
        const next = Math.max(0.5, Math.round((paragraph.style.lineHeight + delta) * 100) / 100);
        applyParagraph({ lineHeight: next }, `line-height:${session.nodeId}`, true);
      }
      return;
    }
    if (mod && event.shiftKey && (event.code === 'KeyV' || key === 'v')) {
      // Ctrl/Cmd+Shift+V（以及 macOS ⌥⇧⌘V）：粘贴为纯文字，优先拦截随后的原生 paste 事件
      armPastePlain();
      return;
    }
    const toggle = mod && !event.altKey ? TOGGLE_KEYS[`${event.shiftKey ? 'shift+' : ''}${key}`] : undefined;
    if (toggle) {
      event.preventDefault();
      toggleStyle(toggle);
      return;
    }
    if (listKey(event)) {
      event.preventDefault();
      return;
    }
    // 快捷键表里改字号、对齐、列表的那几条，编辑文字时照样能用
    const binding = mod ? editor.keymap.match(event) : undefined;
    if (binding && EDITING_COMMANDS.has(binding.command) && editor.commands.run(binding.command, binding.args)) {
      event.preventDefault();
      return;
    }
    if (event.key === 'Tab') event.preventDefault();
  };

  const begin = (nodeId: NodeId, caret: number | null, mergeKey?: string, thawed: Thawed | null = null): void => {
    end();
    const container = editor.container;
    const node = editor.store.get(nodeId);
    if (!container || node?.type !== 'text') return;

    const textarea = document.createElement('textarea');
    textarea.value = node.text;
    textarea.spellcheck = false;
    textarea.tabIndex = -1;
    textarea.wrap = 'off';
    textarea.setAttribute('autocapitalize', 'off');
    textarea.setAttribute('autocomplete', 'off');
    textarea.setAttribute('autocorrect', 'off');
    textarea.setAttribute('aria-label', editor.labelOf(node));
    // 必须是真正可聚焦、参与布局的元素，输入法才会工作；所以用透明而不是隐藏
    textarea.style.cssText =
      'position:absolute;left:0;top:0;width:2px;height:1em;margin:0;padding:0;border:0;outline:none;' +
      'resize:none;overflow:hidden;opacity:0;pointer-events:none;white-space:pre;' +
      'background:transparent;color:transparent;caret-color:transparent;z-index:1;';
    container.appendChild(textarea);

    const abort = new AbortController();
    const options = { signal: abort.signal };
    session = {
      nodeId,
      textarea,
      abort,
      composing: null,
      desiredX: null,
      dragAnchor: null,
      mergeKey: mergeKey ?? editor.newMergeKey('type'),
      typed: false,
      changed: false,
      thawed,
      typing: null,
      clickedInside: false,
      pastePlainPending: false,
      pastePlainTimer: null,
      idleTimer: 0,
      blinkTimer: 0,
      blinkOn: true,
    };

    textarea.addEventListener('input', syncText, options);
    textarea.addEventListener('keydown', onKeyDown, options);
    textarea.addEventListener('keyup', refresh, options);
    textarea.addEventListener('select', refresh, options);
    textarea.addEventListener('focus', refresh, options);
    textarea.addEventListener('blur', () => editor.requestRender(), options);
    // 复制、剪切时带上样式；粘贴时认得这份格式就带着样式插进来，否则交给输入框按纯文字处理（见 core 的 text-clipboard.ts）
    const onCopy = (event: ClipboardEvent, cut: boolean): void => {
      const node = nodeOf();
      if (!session || !node || !event.clipboardData) return;
      const { anchor, focus } = readSelection(textarea);
      if (anchor === focus) return;
      const clip = copyTextRange(node, anchor, focus);
      event.preventDefault();
      event.clipboardData.setData('text/plain', clip.text);
      event.clipboardData.setData(TEXT_CLIPBOARD_MIME, JSON.stringify(clip));
      // 别的软件（文档、网页编辑器、邮件）读 HTML：字体、字号、粗细、颜色这些带过去
      event.clipboardData.setData('text/html', textClipboardHtml(clip));
      if (cut) {
        textarea.setRangeText('', Math.min(anchor, focus), Math.max(anchor, focus), 'start');
        syncText();
      }
    };
    textarea.addEventListener('copy', (event) => onCopy(event, false), options);
    textarea.addEventListener('cut', (event) => onCopy(event, true), options);
    textarea.addEventListener(
      'paste',
      (event) => {
        const node = nodeOf();
        if (!session || !node) return;
        const plainOnly = session.pastePlainPending;
        session.pastePlainPending = false;
        if (session.pastePlainTimer !== null) {
          clearTimeout(session.pastePlainTimer);
          session.pastePlainTimer = null;
        }
        if (plainOnly) {
          event.preventDefault();
          insertPlainText(event.clipboardData?.getData('text/plain') ?? '');
          return;
        }
        const { anchor, focus } = readSelection(textarea);
        // 先认自己的格式；没有时读别的软件的 HTML（只认几种样式，字体字号和段落样式按粘贴处的）；都没有交给输入框按纯文字
        const raw = event.clipboardData?.getData(TEXT_CLIPBOARD_MIME);
        const html = raw ? '' : (event.clipboardData?.getData('text/html') ?? '');
        const from = Math.min(anchor, focus);
        const clip = raw
          ? parseTextClipboard(raw)
          : html
            ? parseTextHtml(
                html,
                session.typing?.at === focus ? session.typing.style : styleAtCaret(node, from),
                paragraphStyles(node)[paragraphIndexAt(node.text, from)]!,
              )
            : null;
        if (!clip) return;
        event.preventDefault();
        sealTyping();
        const result = pasteTextClipboard(node, anchor, focus, clip);
        editor.store.transact('paste', (tx) =>
          tx.update(node.id, { text: result.text, spans: result.spans, paragraphs: result.paragraphs }),
        );
        editor.store.sealHistory();
        textarea.value = result.text;
        writeSelection(textarea, result.caret, result.caret);
        session.typing = null;
        session.typed = true;
        session.changed = true;
        session.desiredX = null;
        refresh();
      },
      options,
    );
    textarea.addEventListener(
      'compositionstart',
      () => {
        if (session) session.composing = { start: textarea.selectionStart };
      },
      options,
    );
    textarea.addEventListener(
      'compositionend',
      () => {
        if (!session) return;
        session.composing = null;
        // 各浏览器里 compositionend 和最后一次 input 的先后顺序不一致，这里再同步一次保证不丢字
        syncText();
      },
      options,
    );
    document.addEventListener(
      'selectionchange',
      () => {
        if (document.activeElement === textarea) refresh();
      },
      options,
    );

    editor.keyboardTarget = textarea;
    editor.select([nodeId]);
    textarea.focus({ preventScroll: true });
    const position = Math.min(caret ?? node.text.length, node.text.length);
    writeSelection(textarea, position, position);
    refresh();
  };

  function end(): void {
    const finished = session;
    if (!finished) return;
    session = null;
    finished.abort.abort();
    clearTimeout(finished.idleTimer);
    clearInterval(finished.blinkTimer);
    if (finished.pastePlainTimer !== null) clearTimeout(finished.pastePlainTimer);
    finished.textarea.remove();
    if (editor.keyboardTarget === finished.textarea) editor.keyboardTarget = null;
    editor.setTextEditing(null);

    // 什么都没写的文本框不留在文档里。用同一个合并键，
    // 这样"新建后直接离开"会和创建那一步互相抵消，不在撤销历史里留下痕迹
    const node = editor.store.get(finished.nodeId);
    if (node?.type === 'text' && node.text.length === 0) {
      editor.store.transact('remove empty text', (tx) => tx.remove(node.id), { mergeKey: finished.mergeKey });
    } else if (
      node?.type === 'text' &&
      finished.thawed &&
      !finished.changed &&
      !node.appearance &&
      textAppearanceBasis(node) === finished.thawed.appearance.basis
    ) {
      // 解冻了但什么都没改：换回原样。用同一个合并键，和解冻那一步互相抵消
      const { appearance, transform } = finished.thawed;
      editor.store.transact('restore text', (tx) => tx.update(node.id, { appearance, transform }), {
        mergeKey: finished.mergeKey,
      });
    }
    editor.store.sealHistory();
    editor.requestRender();
  }

  /**
   * 把按保真外观显示的文字换成正常排版，返回换之前的样子。
   * 先等需要的字体加载完，这样量出来的基线才准；然后把文本框沿自己的竖直方向挪一下，
   * 让新排版的第一行基线和原文件里的重合，文字看起来只是换了字体，不会上下跳。
   */
  const thaw = async (id: NodeId, mergeKey: string): Promise<Thawed | null> => {
    const before = editor.store.get(id);
    if (before?.type !== 'text' || !hasLiveAppearance(before)) return null;
    let timer = 0;
    await Promise.race([
      ensureTextFonts(editor.fonts, before),
      new Promise((resolve) => (timer = window.setTimeout(resolve, FONT_WAIT))),
    ]).catch(() => {});
    clearTimeout(timer);

    const node = editor.store.get(id);
    if (node?.type !== 'text' || !hasLiveAppearance(node) || !node.appearance) return null;
    const appearance = node.appearance;
    const baseline = editor.textLayouts.get(node).lines[0]?.baseline ?? appearance.baseline;
    // 竖排的文字按列排，第一列从文本框的右上角开始，不用按基线对齐
    const transform = node.vertical
      ? node.transform
      : multiply(node.transform, translation(0, appearance.baseline - baseline));
    editor.store.sealHistory();
    editor.store.transact('edit text', (tx) => tx.update(id, { appearance: undefined, transform }), { mergeKey });
    return { appearance, transform: node.transform };
  };

  /** 开始编辑一段已有的文字。world 是点击位置，光标放到离它最近的字符上；没有就放到末尾 */
  const open = (id: NodeId, world: Point | null, onReady?: (caret: number) => void): void => {
    const token = ++opening;
    const start = (mergeKey?: string, thawed: Thawed | null = null): void => {
      const node = editor.store.get(id);
      if (token !== opening || node?.type !== 'text') return;
      const caret = world ? offsetAt(node, world) : node.text.length;
      begin(id, caret, mergeKey, thawed);
      onReady?.(caret);
    };
    const node = editor.store.get(id);
    if (node?.type === 'text' && hasLiveAppearance(node)) {
      const mergeKey = editor.newMergeKey('type');
      void thaw(id, mergeKey).then((thawed) => start(mergeKey, thawed));
    } else {
      start();
    }
  };

  /** 新建一个空文本并进入编辑。box 为 null 时是点一下创建的自动宽度文本 */
  const create = (at: Point, box: Rect | null): void => {
    const { store } = editor;
    const style = editor.defaultTextStyle;
    const container = editor.containerAt(at);
    // 点一下创建时，让点击位置落在第一行的中线上，而不是文本框的左上角
    const rect: Rect = box ?? { x: at.x, y: at.y - (style.fontSize * style.lineHeight) / 2, w: 0, h: 0 };
    const origin = localOrigin(store, container.id, rect);
    const node = createNode('text', {
      parent: container.id,
      index: store.indexOnTop(container.id),
      seq: nextSeq(store, 'text'),
      transform: translation(origin.x, origin.y),
      size: [box ? Math.max(box.w, MIN_BOX_WIDTH) : 0, 0],
      text: '',
      style,
      align: 'left',
      sizing: box ? 'fixed' : 'auto',
      fill: solid(DEFAULT_TEXT_COLOR),
      // 新建的文字默认中英文之间自动加空隙；旧文件、打开 PDF 得到的文字不加，样子不变
      autoSpace: true,
    });
    const mergeKey = editor.newMergeKey('type');
    store.sealHistory();
    store.transact('create text', (tx) => tx.create(node), { mergeKey });
    begin(node.id, 0, mergeKey);
  };

  /** 把节点本地坐标里的矩形画到屏幕上（节点可能被旋转，所以按四个角画） */
  const tracePath = (ctx: CanvasRenderingContext2D, node: TextNode, rect: Rect): void => {
    const world = worldTransform(editor.store, node.id);
    const corner = (x: number, y: number): Point => {
      const [wx, wy] = applyToPoint(world, x, y);
      return editor.worldToScreen(wx, wy);
    };
    const a = corner(rect.x, rect.y);
    const b = corner(rect.x + rect.w, rect.y);
    const c = corner(rect.x + rect.w, rect.y + rect.h);
    const d = corner(rect.x, rect.y + rect.h);
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.lineTo(c.x, c.y);
    ctx.lineTo(d.x, d.y);
    ctx.closePath();
  };

  /** 一串本地坐标的点连成线（close 时闭合），用于光标和选区：竖排、沿路径时它们是斜的、弯的 */
  const tracePoints = (
    ctx: CanvasRenderingContext2D,
    node: TextNode,
    points: readonly { x: number; y: number }[],
    close: boolean,
  ): void => {
    const world = worldTransform(editor.store, node.id);
    ctx.beginPath();
    points.forEach((p, i) => {
      const [wx, wy] = applyToPoint(world, p.x, p.y);
      const s = editor.worldToScreen(wx, wy);
      if (i === 0) ctx.moveTo(s.x, s.y);
      else ctx.lineTo(s.x, s.y);
    });
    if (close) ctx.closePath();
  };

  /** 把输入框挪到光标所在的屏幕位置，输入法的候选窗才会出现在正确的地方 */
  const placeTextarea = (node: TextNode, caret: Rect, offset: number): void => {
    if (!session) return;
    const fontSize = (session.typing?.style ?? styleAtCaret(node, offset)).fontSize;
    const [wx, wy] = applyToPoint(worldTransform(editor.store, node.id), caret.x, caret.y);
    const screen = editor.worldToScreen(wx, wy);
    const zoom = editor.camera.zoom;
    const { style } = session.textarea;
    style.transform = `translate(${Math.round(screen.x)}px, ${Math.round(screen.y)}px)`;
    style.height = `${Math.max(1, caret.h * zoom)}px`;
    style.fontSize = `${Math.max(1, fontSize * zoom)}px`;
    style.lineHeight = `${Math.max(1, caret.h * zoom)}px`;
  };

  const tool: Tool = {
    id: 'text',
    cursor: 'text',

    onDeactivate() {
      pending = null;
      opening++;
      end();
    },

    onPointerDown(e: PointerInfo) {
      const node = nodeOf();
      if (session && node) {
        const local = toLocal(node, e.world);
        const layout = editor.textLayouts.get(node);
        const pad = 6 / editor.camera.zoom;
        // 竖排时文本框在原点左边（见排版的 TextLayout.left）
        const inside =
          local.x >= layout.left - pad &&
          local.x <= layout.left + layout.width + pad &&
          local.y >= layout.top - pad &&
          local.y <= layout.top + layout.height + pad;
        if (!inside) {
          // 点在文本外面：结束编辑。这一下点击不再做别的事
          end();
          editor.setTool('select');
          return;
        }
        session.clickedInside = true;
        const offset = editor.textLayouts.offsetAt(node, local.x, local.y);
        const triple =
          lastDoubleClick !== null &&
          performance.now() - lastDoubleClick.at < TRIPLE_CLICK_MS &&
          Math.hypot(e.x - lastDoubleClick.x, e.y - lastDoubleClick.y) < 6;
        lastDoubleClick = null;
        if (triple) {
          // 三击：选中这一段（两个换行之间）
          const text = node.text;
          const start = text.lastIndexOf('\n', Math.max(0, offset - 1)) + 1;
          const breakAt = text.indexOf('\n', offset);
          writeSelection(session.textarea, start, breakAt < 0 ? text.length : breakAt);
          session.dragAnchor = null;
          refresh();
          return;
        }
        const anchor = e.shift ? readSelection(session.textarea).anchor : offset;
        writeSelection(session.textarea, anchor, offset);
        session.dragAnchor = anchor;
        session.desiredX = null;
        sealTyping();
        refresh();
        return;
      }

      const hit = editor.pick(e.world).node;
      if (hit?.type === 'text') {
        open(hit.id, e.world, (caret) => {
          if (session) session.dragAnchor = caret;
        });
        return;
      }
      pending = { start: e.world, current: e.world, x: e.x, y: e.y, dragging: false };
    },

    onPointerMove(e: PointerInfo) {
      const node = nodeOf();
      if (session && node && session.dragAnchor !== null && e.down) {
        writeSelection(session.textarea, session.dragAnchor, offsetAt(node, e.world));
        refresh();
        return;
      }
      if (pending && e.down) {
        pending.current = e.world;
        if (Math.hypot(e.x - pending.x, e.y - pending.y) >= DRAG_THRESHOLD) pending.dragging = true;
        editor.requestRender();
      }
    },

    onCancel() {
      // 拖出文本框拖到一半取消：什么都不建；编辑中拖选文字时，已经选中的那段保留
      pending = null;
      if (session) session.dragAnchor = null;
      editor.requestRender();
    },

    onPointerUp() {
      if (session) {
        session.dragAnchor = null;
        session.textarea.focus({ preventScroll: true });
        return;
      }
      const drag = pending;
      pending = null;
      if (!drag) return;
      const box = drag.dragging ? rectFromPoints(drag.start.x, drag.start.y, drag.current.x, drag.current.y) : null;
      create(drag.start, box);
    },

    onDoubleClick(e: PointerInfo) {
      const node = nodeOf();
      if (!session || !node || !session.clickedInside) return;
      const word = editor.textLayouts.wordAt(node, offsetAt(node, e.world));
      writeSelection(session.textarea, word.start, word.end);
      lastDoubleClick = { at: performance.now(), x: e.x, y: e.y };
      refresh();
    },

    drawOverlay(ctx) {
      if (pending?.dragging) {
        const a = editor.worldToScreen(pending.start.x, pending.start.y);
        const b = editor.worldToScreen(pending.current.x, pending.current.y);
        const rect = rectFromPoints(a.x, a.y, b.x, b.y);
        ctx.save();
        ctx.strokeStyle = editor.theme.accent;
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(Math.round(rect.x) + 0.5, Math.round(rect.y) + 0.5, Math.round(rect.w), Math.round(rect.h));
        ctx.restore();
      }

      const current = session;
      if (!current) return;
      const node = nodeOf();
      const stillSelected = editor.selection.length === 1 && editor.selection[0] === current.nodeId;
      if (!node || !stillSelected) {
        // 节点被删掉了，或者用户在别处改了选择：退出编辑。不能在绘制过程中改状态，所以排到下一拍
        queueMicrotask(() => {
          if (session === current) end();
        });
        return;
      }

      const layouts = editor.textLayouts;
      const { anchor, focus } = readSelection(current.textarea);
      ctx.save();
      ctx.strokeStyle = editor.theme.accent;
      ctx.fillStyle = editor.theme.accent;

      ctx.globalAlpha = 0.28;
      for (const shape of layouts.selectionShapes(node, anchor, focus)) {
        tracePoints(ctx, node, shape, true);
        ctx.fill();
      }
      ctx.globalAlpha = 1;

      if (current.composing) {
        // 输入法组字中的文字加下划线，和系统输入框的习惯一致
        ctx.lineWidth = 1.5;
        for (const rect of layouts.selectionRects(node, current.composing.start, focus)) {
          tracePath(ctx, node, { x: rect.x, y: rect.y + rect.h - 2 / editor.camera.zoom, w: rect.w, h: 0 });
          ctx.stroke();
        }
      }

      const caret = layouts.caretRect(node, focus);
      if (anchor === focus && current.blinkOn && document.activeElement === current.textarea) {
        ctx.lineWidth = 1.5;
        tracePoints(ctx, node, layouts.caretShape(node, focus), false);
        ctx.stroke();
      }
      ctx.restore();
      placeTextarea(node, caret, focus);
    },
  };

  const editText: Command<{ id: NodeId; world?: Point }> = {
    id: 'text.edit',
    enabled: (_editor, args) => editor.store.get(args.id)?.type === 'text',
    run(_editor, args) {
      const node = editor.store.get(args.id);
      if (node?.type !== 'text') return;
      editor.setTool('text');
      open(node.id, args.world ?? null);
    },
  };

  const styleText: Command<{
    patch?: Partial<CharacterStyle>;
    /** 按每个字现在的值改一项数值，和 patch 二选一 */
    map?: StyleMap;
    mergeKey?: string;
    refocus?: boolean;
  }> = {
    id: 'text.style',
    enabled: () => session !== null || editor.selectedNodes().some((n) => n.type === 'text'),
    run(_editor, args) {
      const change = args.map ?? args.patch;
      if (change) applyStyle(change, args.mergeKey, args.refocus);
    },
  };

  const paragraphText: Command<{ patch: ParagraphOverride; mergeKey?: string; refocus?: boolean }> = {
    id: 'text.paragraph',
    enabled: () => session !== null || editor.selectedNodes().some((n) => n.type === 'text'),
    run(_editor, args) {
      applyParagraph(args.patch, args.mergeKey, args.refocus);
    },
  };

  const listText: Command<ListKind> = {
    id: 'text.list',
    enabled: () => session !== null || editor.selectedNodes().some((n) => n.type === 'text'),
    run(_editor, kind) {
      toggleList(kind);
    },
  };

  const levelText: Command<1 | -1> = {
    id: 'text.listLevel',
    enabled: () => {
      const current = currentParagraph();
      return current !== null && current.style.list !== null && !current.mixed.has('list');
    },
    run(_editor, delta) {
      shiftLevel(delta);
    },
  };

  /** 字号加大、减小（⇧⌘. / ⇧⌘,）：按常用字号的档位跳 */
  const fontStep: Command<1 | -1> = {
    id: 'text.fontStep',
    enabled: () => session !== null || editor.selectedNodes().some((n) => n.type === 'text'),
    run(_editor, direction) {
      const current = currentStyle();
      if (!current) return;
      applyStyle({ fontSize: steppedFontSize(current.style.fontSize, direction) }, undefined, true);
    },
  };

  const toggleText: Command<TextToggle> = {
    id: 'text.toggle',
    enabled: () => session !== null || editor.selectedNodes().some((n) => n.type === 'text'),
    run(_editor, key) {
      toggleStyle(key);
    },
  };

  /**
   * 横排、竖排互换（不给参数时切换）。固定宽度的文本把折行的宽度换成一列的长度（反过来也一样），
   * 文本框的左上角留在原处：竖排的原点在右上角（见 core 的 TextNode.vertical），所以换过去时把节点往右挪一个新的宽度
   */
  const orientText: Command<boolean | undefined> = {
    id: 'text.vertical',
    enabled: () => session !== null || editor.selectedNodes().some((n) => n.type === 'text'),
    run(_editor, vertical) {
      const editing = session ? nodeOf() : null;
      const nodes = editing ? [editing] : editor.selectedNodes().filter((n): n is TextNode => n.type === 'text');
      const target = vertical ?? !nodes.every((node) => node.vertical === true);
      const changing = nodes.filter((node) => (node.vertical === true) !== target);
      if (changing.length === 0) return;
      editor.store.transact(target ? 'text vertical' : 'text horizontal', (tx) => {
        for (const node of changing) {
          const before = editor.textLayouts.get(node);
          const patch: NodePatch = { vertical: target ? true : undefined };
          if (node.sizing === 'fixed') patch.size = [node.size[1], node.size[0]];
          const after = editor.textLayouts.get({ ...node, ...patch } as TextNode);
          patch.transform = multiply(node.transform, translation(before.left - after.left, 0));
          tx.update(node.id, patch);
        }
      });
      if (session) refresh();
    },
  };

  const pastePlain: Command<string | { waitNative?: boolean } | undefined> = {
    id: 'text.pastePlain',
    enabled: () => session !== null,
    run(_editor, args) {
      if (!session) return;
      if (typeof args === 'string') {
        insertPlainText(args);
        return;
      }
      if (args?.waitNative) {
        armPastePlain();
        return;
      }
      void pastePlainFromClipboard();
    },
  };

  editor.tools.register(tool);
  editor.commands.register(orientText);
  editor.commands.register(editText);
  editor.commands.register(pastePlain);
  editor.commands.register(fontStep);
  editor.commands.register(styleText);
  editor.commands.register(toggleText);
  editor.commands.register(paragraphText);
  editor.commands.register(listText);
  editor.commands.register(levelText);
}

/** 按每个字现在的值改一项数值样式 */
export interface StyleMap {
  key: NumericCharacterKey;
  next: (old: number) => number;
}

/** 可以一键开关的字符样式 */
export type TextToggle = 'bold' | 'italic' | 'underline' | 'strikethrough';

/** 编辑文字时开关样式的快捷键。没在编辑时由快捷键表里同样的绑定处理 */
const TOGGLE_KEYS: Record<string, TextToggle> = {
  b: 'bold',
  i: 'italic',
  u: 'underline',
  'shift+x': 'strikethrough',
};

/** 双击后多久之内再点一下算三击，毫秒 */
const TRIPLE_CLICK_MS = 450;

/** 编辑文字时也走快捷键表的命令 */
const EDITING_COMMANDS = new Set(['text.fontStep', 'text.paragraph', 'text.list']);

/** 常用字号的档位，和常见的设计软件差不多 */
const FONT_SIZE_STEPS = [
  6, 7, 8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 48, 56, 64, 72, 80, 96, 120, 144, 192, 240, 288,
];

/** 从 size 往大（1）或往小（-1）跳到下一个档位；超出档位时按 1.25 倍放大缩小 */
export function steppedFontSize(size: number, direction: 1 | -1): number {
  if (direction > 0) return FONT_SIZE_STEPS.find((s) => s > size + 0.01) ?? Math.round(size * 1.25);
  const smaller = [...FONT_SIZE_STEPS].reverse().find((s) => s < size - 0.01);
  return smaller ?? Math.max(1, Math.round(size / 1.25));
}
