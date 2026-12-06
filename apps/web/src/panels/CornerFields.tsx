import { Scan, SlidersHorizontal } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  CORNER_STYLES,
  canRoundAnchor,
  hasBoxCorners,
  rectCornerRadii,
  type FrameNode,
  type NodePatch,
  type PathNode,
  type PolygonNode,
  type RectNode,
  type SceneNode,
} from '@shiba/core';
import type { Editor } from '@shiba/editor';
import { IconButton, NumberField } from '../ui/controls';
import { NumberVarPicker } from './NumberVarPicker';

type Rounded = RectNode | FrameNode | PathNode | PolygonNode;

const isRounded = (n: SceneNode): n is Rounded => hasBoxCorners(n) || n.type === 'path' || n.type === 'polygon';

/** 能改圆角的：矩形、画框、多边形，和带尖角锚点的路径 */
export function roundable(nodes: readonly SceneNode[]): Rounded[] | null {
  const list = nodes.filter(
    (n): n is Rounded =>
      hasBoxCorners(n) ||
      n.type === 'polygon' ||
      (n.type === 'path' && n.subpaths.some((s) => s.anchors.some((_, i) => canRoundAnchor(s, i)))),
  );
  return list.length === nodes.length && list.length > 0 ? list : null;
}

/** 一个对象现在的圆角半径（路径取第一个能圆的锚点） */
function radiusOf(node: Rounded): number {
  if (hasBoxCorners(node) || node.type === 'polygon') return node.cornerRadius;
  for (const s of node.subpaths) {
    const i = s.anchors.findIndex((_, k) => canRoundAnchor(s, k));
    if (i >= 0) return s.anchors[i]!.radius ?? 0;
  }
  return 0;
}

/** 按各自的半径改（多选时拖标签）：四个角分开的矩形、画框每个角各按各的改 */
function radiusPatchBy(node: Rounded, next: (old: number) => number): NodePatch {
  if (hasBoxCorners(node) && node.cornerRadii) {
    const [a, b, c, d] = rectCornerRadii(node);
    return { cornerRadii: [next(a), next(b), next(c), next(d)] };
  }
  return radiusPatch(node, next(radiusOf(node)));
}

function radiusPatch(node: Rounded, radius: number): NodePatch {
  if (hasBoxCorners(node)) return { cornerRadius: radius, cornerRadii: undefined };
  if (node.type === 'polygon') return { cornerRadius: radius };
  return {
    subpaths: node.subpaths.map((s) => ({
      closed: s.closed,
      anchors: s.anchors.map((a, i) => {
        if (!canRoundAnchor(s, i)) return a;
        const { radius: _old, ...rest } = a;
        return radius > 0 ? { ...rest, radius } : rest;
      }),
    })),
  };
}

const CORNER_LABELS = ['prop.cornerTopLeft', 'prop.cornerTopRight', 'prop.cornerBottomRight', 'prop.cornerBottomLeft'];

/** 圆角样式图示（圆角 / 反向圆角 / 倒角），参考 Illustrator 边角类型图标 */
function CornerStyleIcon({ style }: { style: (typeof CORNER_STYLES)[number] }): ReactNode {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {style === 'round' && <path d="M3.5 13V8.5a5 5 0 0 1 5-5H13" />}
      {style === 'inverted' && <path d="M3.5 13V9a4.5 4.5 0 0 0 5.5-5.5H13" />}
      {style === 'chamfer' && <path d="M3.5 13V8.5l5-5H13" />}
    </svg>
  );
}

/**
 * 圆角：一个半径（几个对象不一样时显示空白），"四个角分开"展开成四个框（只对矩形和画框），样式三选一，平滑度。
 * 画布上的圆角控件见 editor 的 corner-handles.ts
 */
export function CornerFields({ editor, nodes }: { editor: Editor; nodes: Rounded[] }): ReactNode {
  const { t } = useTranslation();
  const { store } = editor;
  const rects = nodes.filter((n): n is RectNode | FrameNode => hasBoxCorners(n));
  const separate = rects.length > 0 && rects.some((r) => r.cornerRadii);
  const [expanded, setExpanded] = useState(separate);
  const first = nodes[0]!;
  const radii = rects.length === 1 ? rectCornerRadii(rects[0]!) : null;
  const mixed = nodes.some((n) => radiusOf(n) !== radiusOf(first)) || separate;
  const style = first.cornerStyle ?? 'round';
  const styleMixed = nodes.some((n) => (n.cornerStyle ?? 'round') !== style);
  const smoothing = Math.round((first.cornerSmoothing ?? 0) * 100);
  const hasAdvanced = style !== 'round' || styleMixed || smoothing > 0;
  const [showAdvanced, setShowAdvanced] = useState(hasAdvanced);

  const update = (label: string, patch: (node: Rounded) => NodePatch | null): void => {
    editor.updateSelection(label, (node) => (isRounded(node) ? patch(node) : null));
    store.sealHistory();
  };

  return (
    <div className="corner-fields">
      <div className="corner-row">
        <NumberField
          label={t('prop.radius')}
          value={radiusOf(first)}
          mixed={mixed}
          min={0}
          onCommit={(v) => update('radius', (node) => radiusPatch(node, v))}
          onCommitBy={(next) => update('radius', (node) => radiusPatchBy(node, next))}
        />
        <span className="transform-mid-spacer" aria-hidden="true" />
        <div className="corner-row-actions">
          {rects.length === nodes.length && (
            <IconButton
              title={t('prop.cornersSeparate')}
              active={expanded}
              onClick={() => setExpanded((open) => !open)}
            >
              <Scan size={15} />
            </IconButton>
          )}
          <IconButton
            title={t('prop.cornerMore')}
            active={showAdvanced}
            className={hasAdvanced && !showAdvanced ? 'has-dot' : undefined}
            onClick={() => setShowAdvanced((open) => !open)}
          >
            <SlidersHorizontal size={15} />
          </IconButton>
          <NumberVarPicker editor={editor} nodes={nodes} target="cornerRadius" />
        </div>
      </div>
      {expanded && radii && (
        <div className="corner-grid">
          {radii.map((value, index) => (
            <NumberField
              key={CORNER_LABELS[index]}
              label={t(CORNER_LABELS[index]!)}
              value={value}
              min={0}
              onCommit={(v) =>
                update('radius', (node) => {
                  if (!hasBoxCorners(node)) return null;
                  const next = rectCornerRadii(node);
                  next[index] = v;
                  return next.every((r) => r === next[0])
                    ? { cornerRadius: next[0], cornerRadii: undefined }
                    : { cornerRadii: next };
                })
              }
            />
          ))}
        </div>
      )}
      {showAdvanced && (
        <div className="corner-advanced-row">
          <div
            className="segmented segmented-small segmented-icons corner-style-seg"
            role="radiogroup"
            aria-label={t('prop.cornerStyle')}
          >
            {CORNER_STYLES.map((s) => (
              <button
                key={s}
                type="button"
                role="radio"
                aria-checked={!styleMixed && style === s}
                aria-label={t(`prop.corner_${s}`)}
                title={t(`prop.corner_${s}`)}
                className={!styleMixed && style === s ? 'is-active' : ''}
                onClick={() => update('corner style', () => ({ cornerStyle: s === 'round' ? undefined : s }))}
              >
                <CornerStyleIcon style={s} />
              </button>
            ))}
          </div>
          <span className="corner-smooth-field">
            <NumberField
              label={t('prop.cornerSmoothing')}
              value={smoothing}
              min={0}
              max={100}
              suffix="%"
              onCommit={(v) =>
                update('corner smoothing', () => ({ cornerSmoothing: v > 0 ? Math.min(100, v) / 100 : undefined }))
              }
            />
          </span>
        </div>
      )}
    </div>
  );
}
