import {
  composeCode,
  cssText,
  cssVariableDefinitions,
  cssVariableNames,
  cssVariablesUsed,
  nativeVariableDefinitions,
  nativeVariablesUsed,
  nodeCss,
  swiftUICode,
  topLevelOnly,
  type CssContext,
  type CssDeclaration,
  type SceneNode,
} from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { i18n } from './i18n';
import { displayName } from './names';

/** 写代码用的上下文：宽高按画出来的（自动宽度的文字按排版出来的宽度），在自动布局里时带上方向 */
function contextOf(editor: Editor, node: SceneNode): CssContext {
  const bounds = editor.geometry.localBounds(node);
  const parent = node.parent ? editor.store.get(node.parent) : undefined;
  const parentLayout = parent?.type === 'frame' && parent.layout ? parent.layout.direction : null;
  const root = editor.store.root;
  const variables = cssVariableNames(root.type === 'page' ? root : undefined);
  return { width: bounds.w, height: bounds.h, parentLayout, variables };
}

/**
 * 一段代码里用到的变量的定义：CSS 是 :root 和每个模式，SwiftUI、Compose 是一个 Tokens（别的模式写在注释里）；
 * 没用到变量时是空字符串
 */
export function variableDefinitionsFor(editor: Editor, code: string, language: CodeLanguage = 'css'): string {
  const root = editor.store.root;
  const page = root.type === 'page' ? root : undefined;
  const names = cssVariableNames(page);
  return language === 'css'
    ? cssVariableDefinitions(page, names, cssVariablesUsed(code))
    : nativeVariableDefinitions(page, names, nativeVariablesUsed(code), language);
}

/** 后面接上用到的变量的定义，没用到变量时原样返回 */
function withVariables(editor: Editor, code: string, language: CodeLanguage = 'css'): string {
  const definitions = variableDefinitionsFor(editor, code, language);
  return definitions ? `${code}\n\n${definitions}` : code;
}

/** 一个对象的 CSS：在自动布局里时带上 flex 的写法 */
export function cssOf(editor: Editor, node: SceneNode): CssDeclaration[] {
  return nodeCss(node, contextOf(editor, node));
}

/** 检查面板能切换的几种写法 */
export const CODE_LANGUAGES = ['css', 'swiftui', 'compose'] as const;
export type CodeLanguage = (typeof CODE_LANGUAGES)[number];

/** 一个对象写成某种代码，一行一条（CSS 每行是一条属性） */
export function codeLinesOf(editor: Editor, node: SceneNode, language: CodeLanguage): string[] {
  if (language === 'css') return cssOf(editor, node).map((d) => cssText([d]));
  const context = contextOf(editor, node);
  return language === 'swiftui' ? swiftUICode(node, context) : composeCode(node, context);
}

/** 选中的几个对象写成某种代码：一个对象就是它的代码；几个对象时每个前面一行注释写它的名字 */
export function selectionCode(editor: Editor, language: CodeLanguage): string {
  if (language === 'css') return selectionCss(editor);
  const t = i18n.t.bind(i18n);
  const nodes = topLevelOnly(editor.store, editor.selection)
    .map((id) => editor.store.get(id))
    .filter((n): n is SceneNode => !!n);
  if (nodes.length === 1) return withVariables(editor, codeLinesOf(editor, nodes[0]!, language).join('\n'), language);
  return withVariables(
    editor,
    nodes
      .map((node) => `// ${displayName(node, t, editor.store)}\n${codeLinesOf(editor, node, language).join('\n')}`)
      .join('\n\n'),
    language,
  );
}

/**
 * 选中的对象写成一段 CSS：一个对象就是一串属性；几个对象时每个前面一行注释写它的名字。
 * 用到了颜色样式、数字变量的，最后接上这些变量的定义
 */
export function selectionCss(editor: Editor): string {
  const t = i18n.t.bind(i18n);
  const nodes = topLevelOnly(editor.store, editor.selection)
    .map((id) => editor.store.get(id))
    .filter((n): n is SceneNode => !!n);
  if (nodes.length === 1) return withVariables(editor, cssText(cssOf(editor, nodes[0]!)));
  return withVariables(
    editor,
    nodes.map((node) => `/* ${displayName(node, t, editor.store)} */\n${cssText(cssOf(editor, node))}`).join('\n\n'),
  );
}
