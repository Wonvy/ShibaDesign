import {
  activeModeOf,
  addModePatch,
  aliasKey,
  createId,
  readNumberTarget,
  removeModePatch,
  switchModePatch,
  variableModes,
  type NumberTarget,
  type NumberVariable,
  type PageNode,
} from '@shiba/core';
import type { Editor } from '../editor';
import type { Command } from './command';

/**
 * 变量和模式（数据和同步见 core 的 variables.ts）。颜色变量就是颜色样式，这里只管模式、数字变量和绑定。
 * 名字由界面传进来（内核不产生给人看的文字）
 */

function pageOf(editor: Editor): PageNode | null {
  const root = editor.store.root;
  return root.type === 'page' ? root : null;
}

function updatePage(editor: Editor, label: string, patch: Partial<PageNode> | null): void {
  const page = pageOf(editor);
  if (!page || !patch) return;
  editor.store.transact(label, (tx) => tx.update(page.id, patch));
  editor.store.sealHistory();
}

/**
 * 加一个模式。文档还没有模式时，现在这一套记成 baseName 这个模式（比如"亮色"），新模式（"暗色"）排在后面；
 * 每个颜色样式、数字变量在新模式下先取现在的值。当前模式不变
 */
export const addVariableMode: Command<{ name: string; baseName?: string }> = {
  id: 'variables.addMode',
  enabled: (editor) => pageOf(editor) !== null,
  run(editor, { name, baseName }) {
    const page = pageOf(editor);
    if (!page) return;
    const base = variableModes(page).length === 0 && baseName ? { id: createId(), name: baseName } : undefined;
    updatePage(editor, 'add variable mode', addModePatch(page, { id: createId(), name }, base));
  },
};

/** 切换模式：整份设计里链接颜色样式、绑定数字变量的对象都换成这个模式的值 */
export const setVariableMode: Command<string> = {
  id: 'variables.setMode',
  enabled: (editor, id) => !!id && variableModes(pageOf(editor) ?? undefined).some((m) => m.id === id),
  run(editor, id) {
    const page = pageOf(editor);
    if (page) updatePage(editor, 'switch variable mode', switchModePatch(page, id));
  },
};

export const renameVariableMode: Command<{ id: string; name: string }> = {
  id: 'variables.renameMode',
  enabled: (editor, args) => variableModes(pageOf(editor) ?? undefined).some((m) => m.id === args?.id),
  run(editor, { id, name }) {
    const page = pageOf(editor);
    const trimmed = name.trim();
    if (!page || !trimmed) return;
    updatePage(editor, 'rename variable mode', {
      variableModes: variableModes(page).map((m) => (m.id === id ? { ...m, name: trimmed } : m)),
    });
  },
};

/** 删掉一个模式（至少留一个；删的是当前模式时先切到留下的第一个） */
export const removeVariableMode: Command<string> = {
  id: 'variables.removeMode',
  enabled: (editor, id) => {
    const modes = variableModes(pageOf(editor) ?? undefined);
    return modes.length > 1 && modes.some((m) => m.id === id);
  },
  run(editor, id) {
    const page = pageOf(editor);
    if (page) updatePage(editor, 'remove variable mode', removeModePatch(page, id));
  },
};

/** 加一个数字变量；有模式时每个模式先取同一个值。返回新变量的 id 的事不管，界面按名字找 */
export const addNumberVariable: Command<{ name: string; value: number }> = {
  id: 'variables.addNumber',
  enabled: (editor) => pageOf(editor) !== null,
  run(editor, { name, value }) {
    const page = pageOf(editor);
    if (!page) return;
    const modes = variableModes(page);
    const variable: NumberVariable = {
      id: createId(),
      name,
      value,
      ...(modes.length > 0 ? { values: Object.fromEntries(modes.map((m) => [m.id, value])) } : {}),
    };
    updatePage(editor, 'add number variable', { numberVariables: [...(page.numberVariables ?? []), variable] });
  },
};

/** 改数字变量的名字、值（值是当前模式的，整理器记成这个模式的值，绑定它的对象跟着变） */
export const updateNumberVariable: Command<{ id: string; name?: string; value?: number; mergeKey?: string }> = {
  id: 'variables.updateNumber',
  enabled: (editor, args) => !!pageOf(editor)?.numberVariables?.some((v) => v.id === args?.id),
  run(editor, { id, name, value, mergeKey }) {
    const page = pageOf(editor);
    if (!page?.numberVariables) return;
    const trimmed = name?.trim();
    editor.store.transact(
      'edit number variable',
      (tx) =>
        tx.update(page.id, {
          numberVariables: page.numberVariables!.map((v) =>
            v.id === id
              ? {
                  ...v,
                  ...(trimmed ? { name: trimmed } : {}),
                  ...(value !== undefined && Number.isFinite(value) ? { value } : {}),
                }
              : v,
          ),
        }),
      mergeKey ? { mergeKey } : undefined,
    );
    if (!mergeKey) editor.store.sealHistory();
  },
};

/** 删掉数字变量：绑定它的对象断开（值留着） */
export const removeNumberVariable: Command<string> = {
  id: 'variables.removeNumber',
  enabled: (editor, id) => !!pageOf(editor)?.numberVariables?.some((v) => v.id === id),
  run(editor, id) {
    const page = pageOf(editor);
    if (!page?.numberVariables) return;
    const rest = page.numberVariables.filter((v) => v.id !== id);
    updatePage(editor, 'remove number variable', { numberVariables: rest.length > 0 ? rest : undefined });
  },
};

/** 选中的对象里有这一项的，把它绑到数字变量上（variableId 为 null 时解绑，值留着） */
export const bindNumberVariable: Command<{ target: NumberTarget; variableId: string | null }> = {
  id: 'variables.bind',
  enabled: (editor, args) =>
    !!args && editor.selectedNodes().some((n) => readNumberTarget(n, args.target) !== null && !n.locked),
  run(editor, { target, variableId }) {
    if (variableId && !pageOf(editor)?.numberVariables?.some((v) => v.id === variableId)) return;
    editor.updateSelection('bind number variable', (node) => {
      if (readNumberTarget(node, target) === null || node.locked) return null;
      const next = { ...node.numberVars };
      if (variableId) next[target] = variableId;
      else delete next[target];
      return { numberVars: Object.keys(next).length > 0 ? next : undefined };
    });
    editor.store.sealHistory();
  },
};

/** 当前模式（界面显示用） */
export function currentMode(editor: Editor): string | null {
  return activeModeOf(pageOf(editor) ?? undefined);
}

/**
 * 选中的画板、画框单独用某个变量模式（modeId 为 null 时跟着外面：画框跟着所在的画板、画框，画板跟着文档的当前模式）：
 * 里面链接颜色样式、绑定数字变量的对象按这个模式取值（整理器做，见 core 的 variables.ts）
 */
export const setBoardVariableMode: Command<{ modeId: string | null }> = {
  id: 'variables.setBoardMode',
  enabled: (editor, args) =>
    editor.selectedNodes().some((n) => n.type === 'artboard' || n.type === 'frame') &&
    (args?.modeId === null || variableModes(pageOf(editor) ?? undefined).some((m) => m.id === args?.modeId)),
  run(editor, { modeId }) {
    editor.updateSelection('board variable mode', (node) =>
      node.type === 'artboard' || node.type === 'frame' ? { variableMode: modeId ?? undefined } : null,
    );
    editor.store.sealHistory();
  },
};

/**
 * 颜色样式在当前模式下引用另一个颜色样式（targetId 为 null 时不再引用，颜色留着）。不能引用自己
 */
export const setColorAlias: Command<{ id: string; targetId: string | null }> = {
  id: 'style.color.alias',
  enabled: (editor, args) => {
    const styles = pageOf(editor)?.colorStyles ?? [];
    return (
      !!args &&
      args.id !== args.targetId &&
      styles.some((s) => s.id === args.id) &&
      (args.targetId === null || styles.some((s) => s.id === args.targetId))
    );
  },
  run(editor, { id, targetId }) {
    const page = pageOf(editor);
    if (!page?.colorStyles || id === targetId) return;
    const key = aliasKey(page, activeModeOf(page));
    const colorStyles = page.colorStyles.map((style) => {
      if (style.id !== id) return style;
      const aliases = { ...style.aliases };
      if (targetId) aliases[key] = targetId;
      else delete aliases[key];
      const next = { ...style };
      if (Object.keys(aliases).length > 0) next.aliases = aliases;
      else delete next.aliases;
      return next;
    });
    updatePage(editor, 'color alias', { colorStyles });
  },
};

/**
 * 数字变量在当前模式下引用另一个数字变量（targetId 为 null 时不再引用，值留着）：比如"大间距"引用"基础单位"。
 * 不能引用自己；引用绕回来时（a 引用 b、b 又引用 a）按各自存的值算，见 core 的 resolveNumberAliases
 */
export const setNumberAlias: Command<{ id: string; targetId: string | null }> = {
  id: 'variables.number.alias',
  enabled: (editor, args) => {
    const variables = pageOf(editor)?.numberVariables ?? [];
    return (
      !!args &&
      args.id !== args.targetId &&
      variables.some((v) => v.id === args.id) &&
      (args.targetId === null || variables.some((v) => v.id === args.targetId))
    );
  },
  run(editor, { id, targetId }) {
    const page = pageOf(editor);
    if (!page?.numberVariables || id === targetId) return;
    const key = aliasKey(page, activeModeOf(page));
    const numberVariables = page.numberVariables.map((variable) => {
      if (variable.id !== id) return variable;
      const aliases = { ...variable.aliases };
      if (targetId) aliases[key] = targetId;
      else delete aliases[key];
      const next = { ...variable };
      if (Object.keys(aliases).length > 0) next.aliases = aliases;
      else delete next.aliases;
      return next;
    });
    updatePage(editor, 'number alias', { numberVariables });
  },
};
