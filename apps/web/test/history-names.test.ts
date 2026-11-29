import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import en from '../src/i18n/locales/en.json';
import zh from '../src/i18n/locales/zh-CN.json';

/**
 * 撤销历史、编辑菜单里"撤销 移动"的名字来自事务的 label（见 history.ts），没翻译的只能显示通用的"修改"。
 * 这里扫一遍源码里写死的事务名，检查两个语言包的 history 下都有
 */

const ROOT = path.resolve(__dirname, '../../..');
const SOURCES = ['packages/core/src', 'packages/editor/src', 'apps/web/src'];
/** 事务名是第一个参数的函数：编辑器的、命令里的几个小工具，以及属性面板里转手给 updateSelection 的 update、set */
const CALLS = /\b(transact|updateSelection|applyDeltas|updateScope|update|set)\(\s*([^,()]*?(?:'[^']*'[^,()]*?)+),/g;
/** 面板里的 update、set 只在这几个文件里是"事务名 + 改法" */
const PANEL_HELPERS = new Set([
  'CornerFields.tsx',
  'LayoutFields.tsx',
  'ImagePanel.tsx',
  'PolygonPanel.tsx',
  'TextPanel.tsx',
]);
/**
 * 不是给人看的：载入文档、按住看原图（整个放弃，不进历史）、新建模板时搭幻灯片（随后清掉历史）；
 * 'add' 是钢笔工具里比较用的字，不是事务名
 */
const INTERNAL = new Set(['init', 'preview original', 'slide', 'footer instance', 'add']);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

function labels(): Set<string> {
  const out = new Set<string>();
  for (const file of SOURCES.flatMap((dir) => files(path.join(ROOT, dir)))) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(CALLS)) {
      const [, fn, arg] = match;
      if ((fn === 'update' || fn === 'set') && !PANEL_HELPERS.has(path.basename(file))) continue;
      for (const literal of arg!.matchAll(/'([a-z][a-z0-9 ]*)'/g)) out.add(literal[1]!);
    }
  }
  return out;
}

function has(strings: Record<string, unknown>, label: string): boolean {
  const history = strings.history as Record<string, unknown>;
  return typeof history[label.trim().replace(/\s+/g, '_')] === 'string';
}

describe('撤销历史的名字', () => {
  it('源码里写死的事务名在两个语言包里都有翻译', () => {
    const all = [...labels()].filter((label) => !INTERNAL.has(label));
    expect(all.length).toBeGreaterThan(100);
    expect(all.filter((label) => !has(zh.strings, label))).toEqual([]);
    expect(all.filter((label) => !has(en.strings, label))).toEqual([]);
  });
});
