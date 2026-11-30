import { Check, Copy } from 'lucide-react';
import { useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import {
  cssColor,
  findColorStyle,
  rotationOf,
  worldTransform,
  type Color,
  type DocStore,
  type SceneNode,
} from '@shiba/core';
import { useEditor, useEditorState, useSelectedNodes } from '../editor/context';
import { CODE_LANGUAGES, codeLinesOf, selectionCode, variableDefinitionsFor, type CodeLanguage } from '../inspect';
import { displayName } from '../names';
import { toast } from '../ui/toast';

/** 一个对象用到的颜色：填充、描边、阴影，去掉重复的；链接了颜色样式的带上样式名 */
function colorsOf(store: DocStore, node: SceneNode): { color: Color; style?: string }[] {
  const out: { color: Color; style?: string }[] = [];
  const push = (c: Color | undefined | null, styleId?: string) => {
    if (!c || out.some((o) => cssColor(o.color) === cssColor(c))) return;
    const style = findColorStyle(store, styleId)?.name;
    out.push(style ? { color: c, style } : { color: c });
  };
  if ('fill' in node && node.fill?.type === 'solid') push(node.fill.color, node.fill.colorStyle);
  if ('fill' in node && node.fill?.type === 'gradient') node.fill.stops.forEach((s) => push(s.color));
  if ('stroke' in node && node.stroke) push(node.stroke.color, node.stroke.colorStyle);
  for (const e of node.effects ?? []) if ('color' in e) push(e.color);
  return out;
}

/** 复制一项，底部提示复制了什么 */
function copyText(text: string, t: TFunction): void {
  const shown = text.length > 48 ? `${text.slice(0, 48)}…` : text;
  navigator.clipboard
    .writeText(text)
    .then(() => toast(t('inspect.copiedValue', { value: shown })))
    .catch(() => toast(t('inspect.copyFailed'), 'error'));
}

/** 点一下就复制的一项（检查面板里的数值、颜色、CSS 的每一行） */
function CopyValue(props: {
  text: string;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}): ReactNode {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      className={`inspect-value${props.className ? ` ${props.className}` : ''}`}
      style={props.style}
      title={t('inspect.clickToCopy')}
      onClick={() => copyText(props.text, t)}
    >
      {props.children ?? props.text}
    </button>
  );
}

const round = (v: number) => Math.round(v * 100) / 100 || 0;

const LANGUAGE_KEY = 'shiba.inspectLanguage';

/** 上次选的写法（记在浏览器里） */
function savedLanguage(): CodeLanguage {
  try {
    const value = localStorage.getItem(LANGUAGE_KEY);
    return (CODE_LANGUAGES as readonly string[]).includes(value ?? '') ? (value as CodeLanguage) : 'css';
  } catch {
    return 'css';
  }
}

/**
 * 检查（只读，交付给开发看）：选中对象的尺寸、位置（相对所在画板）、旋转、颜色、文字，以及写成 CSS 的样子，一键复制。
 * 选中几个对象时按顺序列出每个的 CSS
 */
export function InspectPanel(): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const nodes = useSelectedNodes();
  useEditorState((s) => s.docVersion);
  const [copied, setCopied] = useState(false);
  const [language, setLanguage] = useState<CodeLanguage>(savedLanguage);
  if (nodes.length === 0) return <p className="empty-note dock-empty">{t('inspect.empty')}</p>;

  const chooseLanguage = (next: CodeLanguage): void => {
    setLanguage(next);
    try {
      localStorage.setItem(LANGUAGE_KEY, next);
    } catch {
      // 隐私模式下存不了
    }
  };
  const copy = (): void => {
    void navigator.clipboard.writeText(selectionCode(editor, language)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };
  const copyButton = (
    <button type="button" className="text-btn inspect-copy" onClick={copy}>
      {copied ? <Check size={14} /> : <Copy size={14} />}
      {t(copied ? 'inspect.copied' : 'inspect.copyCode')}
    </button>
  );
  const languageSwitch = (
    <div className="segmented segmented-small" role="radiogroup" aria-label={t('inspect.language')}>
      {CODE_LANGUAGES.map((lang) => (
        <button
          key={lang}
          type="button"
          role="radio"
          aria-checked={language === lang}
          className={language === lang ? 'is-active' : ''}
          onClick={() => chooseLanguage(lang)}
        >
          {t(`inspect.lang_${lang}`)}
        </button>
      ))}
    </div>
  );

  if (nodes.length > 1) {
    return (
      <div className="inspect">
        <p className="panel-hint">{t('inspect.many', { count: nodes.length })}</p>
        <div className="inspect-head">
          {languageSwitch}
          {copyButton}
        </div>
        <pre className="inspect-code">{selectionCode(editor, language)}</pre>
      </div>
    );
  }

  const node = nodes[0]!;
  const world = worldTransform(editor.store, node.id);
  const bounds = editor.geometry.worldBounds(node);
  const board = editor.store.get(editor.store.get(node.parent ?? '')?.type === 'artboard' ? node.parent! : '');
  const origin = board ? editor.geometry.worldBounds(board) : { x: 0, y: 0 };
  const local = editor.geometry.localBounds(node);
  const degrees = round((rotationOf(world) * 180) / Math.PI);
  const colors = colorsOf(editor.store, node);
  const code = codeLinesOf(editor, node, language);
  // 用到了颜色样式、数字变量的：下面列出这些变量的定义（每个模式一段）
  const definitions = variableDefinitionsFor(editor, code.join('\n'), language);
  const size = { w: round(local.w), h: round(local.h) };
  const position = { x: round(bounds.x - origin.x), y: round(bounds.y - origin.y) };

  return (
    <div className="inspect">
      <div className="inspect-name">{displayName(node, t, editor.store)}</div>
      <dl className="inspect-list">
        <dt>{t('inspect.size')}</dt>
        <dd>
          {/* 宽、高分开点：开发要的多半是其中一个数 */}
          <CopyValue text={String(size.w)} /> × <CopyValue text={String(size.h)} />
        </dd>
        <dt>{t('inspect.position')}</dt>
        <dd>
          <CopyValue text={String(position.x)} />, <CopyValue text={String(position.y)} />
        </dd>
        {degrees !== 0 && (
          <>
            <dt>{t('inspect.rotation')}</dt>
            <dd>
              <CopyValue text={`${degrees}°`} />
            </dd>
          </>
        )}
        {colors.length > 0 && (
          <>
            <dt>{t('inspect.colors')}</dt>
            <dd className="inspect-colors">
              {colors.map(({ color, style }) => (
                <CopyValue key={cssColor(color)} text={cssColor(color)} className="inspect-color">
                  <span className="inspect-swatch" style={{ background: cssColor(color) }} />
                  <span>{cssColor(color)}</span>
                  {style && <span className="inspect-style">{style}</span>}
                </CopyValue>
              ))}
            </dd>
          </>
        )}
        {node.type === 'text' && (
          <>
            <dt>{t('inspect.typography')}</dt>
            <dd>
              <CopyValue text={node.style.fontFamily.latin} /> / <CopyValue text={node.style.fontFamily.cjk} /> ·{' '}
              <CopyValue text={`${round(node.style.fontSize)}px`} /> ·{' '}
              <CopyValue text={String(node.style.fontWeight)} />
            </dd>
          </>
        )}
      </dl>
      <div className="inspect-head">
        {languageSwitch}
        {copyButton}
      </div>
      {/* 代码的每一行也能点一下单独复制（去掉行首的缩进） */}
      <pre className="inspect-code">
        {code.map((line, i) => {
          // 行首的缩进换成左边距，折行的部分再多缩两格：长行折下来时还对得齐，不会把缩进的空格单独折成一行
          const indent = line.length - line.trimStart().length;
          return (
            <CopyValue
              key={i}
              text={line.trim()}
              className="inspect-line"
              style={{ paddingLeft: `calc(${indent + 2}ch + 3px)`, textIndent: '-2ch' }}
            >
              {line.trim() || ' '}
            </CopyValue>
          );
        })}
      </pre>
      {definitions && (
        <>
          <p className="panel-hint">{t(language === 'css' ? 'inspect.variables' : 'inspect.variablesNative')}</p>
          <pre className="inspect-code">{definitions}</pre>
        </>
      )}
    </div>
  );
}
