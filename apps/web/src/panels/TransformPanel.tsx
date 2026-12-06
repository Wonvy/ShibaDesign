import { LayoutGrid, Link2, RotateCw } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { artboardOf, rotationOf, topLevelOnly } from '@shiba/core';
import {
  anchorCoords,
  captureOriginals,
  resizeAroundOrigin,
  resizeInWorld,
  scaleOrigin,
  scaleUniform,
  textBoxOf,
  translateNode,
} from '@shiba/editor';
import { openArrangeArtboardsDialog } from '../components/ArrangeArtboardsDialog';
import { IconButton, NumberField } from '../ui/controls';
import { ConstraintFields, constrainable } from './ConstraintFields';
import { ItemLayoutFields, inAutoLayout } from './LayoutFields';
import { CornerFields, roundable } from './CornerFields';
import { NumberVarPicker, canBindNumber } from './NumberVarPicker';
import { useEditorState } from '../editor/context';
import type { PanelProps } from './registry';

/** 翻转图标：一条虚线对称轴，两侧各一个三角形 */
function FlipIcon({ vertical }: { vertical?: boolean }): ReactNode {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={vertical ? { transform: 'rotate(90deg)' } : undefined}
    >
      <path d="M12 3v18" strokeDasharray="2 3" />
      <path d="M8 7 3 17h5z" />
      <path d="m16 7 5 10h-5z" />
    </svg>
  );
}

/** 把角度规整到 (-180, 180]，并去掉浮点误差带来的 -0 和 89.99999 */
function tidyAngle(radians: number): number {
  let degrees = Math.round(((radians * 180) / Math.PI) * 100) / 100;
  if (degrees <= -180) degrees += 360;
  return degrees === 0 ? 0 : degrees;
}

/**
 * 位置、大小与旋转。
 * 位置是选区外接矩形的左上角；画板里的对象相对所在画板计算，和幻灯片软件的习惯一致。
 * 只选一个对象时，宽高是对象自己的宽高（不受旋转影响，组件实例算上它的整体缩放）；多选时是整体外接矩形的宽高。
 * 修改宽/高时以九宫格选定的参考点为不动锚点；支持锁定宽高比联动缩放。
 */
export function TransformPanel({ editor, nodes }: PanelProps): ReactNode {
  const { t } = useTranslation();
  const { store } = editor;
  // 用缩放工具（K）时：画框里的东西整体缩放还是按约束变
  const tool = useEditorState((st) => st.tool);
  const viewMode = useEditorState((st) => st.viewMode);
  const byConstraints = useEditorState((st) => st.view.scaleByConstraints);
  const transformOrigin = useEditorState((st) => st.view.transformOrigin);
  const [lockAspect, setLockAspect] = useState(false);
  const bounds = editor.selectionBounds();
  const frame = editor.selectionFrame();
  if (!bounds || !frame) return null;

  const { single } = frame;
  const first = nodes[0]!;
  const board = first.type === 'artboard' ? null : artboardOf(store, first.id);
  const origin = board ? editor.geometry.worldBounds(board) : { x: 0, y: 0 };
  const ids = topLevelOnly(store, editor.selection);
  // 只选一个对象时按它在画布上的实际大小显示：组件实例整体缩放过（缩放写在变换矩阵里），本地的宽高要乘上缩放
  const scaleX = single ? Math.hypot(single.world[0], single.world[1]) || 1 : 1;
  const scaleY = single ? Math.hypot(single.world[2], single.world[3]) || 1 : 1;
  const width = single ? single.box.w * scaleX : bounds.w;
  const height = single ? single.box.h * scaleY : bounds.h;
  const angle = single ? tidyAngle(rotationOf(single.world)) : 0;

  const moveBy = (dx: number, dy: number): void => {
    store.transact('move', (tx) => ids.forEach((id) => translateNode(tx, store, id, dx, dy)));
    store.sealHistory();
  };

  const resizeTo = (w: number, h: number): void => {
    const originals = captureOriginals(store, ids, textBoxOf(editor.textLayouts));
    const { x: ax, y: ay } = anchorCoords(transformOrigin);
    store.transact('resize', (tx) => {
      if (single) {
        resizeAroundOrigin(tx, store, originals, single.id, single.box, w / scaleX, h / scaleY, transformOrigin);
      } else {
        resizeInWorld(tx, store, originals, ids, bounds, {
          x: bounds.x + (bounds.w - w) * ax,
          y: bounds.y + (bounds.h - h) * ay,
          w,
          h,
        });
      }
    });
    store.sealHistory();
  };

  const commitWidth = (nextW: number): void => {
    if (tool === 'scale') {
      scaleTo(nextW / width);
      return;
    }
    const nextH = lockAspect && width > 0 && height > 0 ? Math.max(1, (nextW * height) / width) : height;
    resizeTo(nextW, nextH);
  };

  const commitHeight = (nextH: number): void => {
    if (tool === 'scale') {
      scaleTo(nextH / height);
      return;
    }
    const nextW = lockAspect && width > 0 && height > 0 ? Math.max(1, (nextH * width) / height) : width;
    resizeTo(nextW, nextH);
  };

  const scaleTo = (k: number): void => {
    if (!Number.isFinite(k) || k <= 0 || Math.abs(k - 1) < 1e-9) return;
    const targetIds = ids.filter((id) => !store.get(id)?.locked);
    if (targetIds.length === 0) return;
    const originals = captureOriginals(store, targetIds, textBoxOf(editor.textLayouts));
    const pivot = scaleOrigin(editor) ?? { x: bounds.x, y: bounds.y };
    store.transact('scale', (tx) => scaleUniform(tx, store, originals, targetIds, bounds, pivot, k, byConstraints));
    store.sealHistory();
  };

  const corners = roundable(nodes);
  const canLockAspect = width > 0 && height > 0 && !(first.type === 'text' && tool !== 'scale');

  const transformActions = (
    <div className="button-row transform-actions">
      <IconButton title={t('transform.rotate90')} onClick={() => editor.commands.run('arrange.rotate', 90)}>
        <RotateCw size={16} />
      </IconButton>
      <IconButton title={t('transform.flipH')} onClick={() => editor.commands.run('arrange.flip', 'horizontal')}>
        <FlipIcon />
      </IconButton>
      <IconButton title={t('transform.flipV')} onClick={() => editor.commands.run('arrange.flip', 'vertical')}>
        <FlipIcon vertical />
      </IconButton>
    </div>
  );

  return (
    <>
      <div className="transform-grid">
        <NumberField
          label={t('prop.x')}
          value={bounds.x - origin.x}
          onCommit={(v) => moveBy(v - (bounds.x - origin.x), 0)}
        />
        <span className="transform-mid-spacer" aria-hidden="true" />
        <NumberField
          label={t('prop.y')}
          value={bounds.y - origin.y}
          onCommit={(v) => moveBy(0, v - (bounds.y - origin.y))}
        />
        <NumberField label={t('prop.width')} value={width} min={1} disabled={width === 0} onCommit={commitWidth} />
        <button
          type="button"
          className={`transform-lock-btn${lockAspect ? ' is-active' : ''}`}
          title={t(lockAspect ? 'transform.unlockAspect' : 'transform.lockAspect')}
          aria-label={t(lockAspect ? 'transform.unlockAspect' : 'transform.lockAspect')}
          aria-pressed={lockAspect}
          disabled={!canLockAspect}
          onClick={() => setLockAspect((v) => !v)}
        >
          <Link2 size={13} />
        </button>
        <NumberField
          label={t('prop.height')}
          value={height}
          min={1}
          disabled={height === 0 || (first.type === 'text' && tool !== 'scale')}
          onCommit={commitHeight}
        />
        {frame.rotatable && single && (
          <>
            <NumberField
              label={t('prop.rotation')}
              value={angle}
              suffix="°"
              onCommit={(v) => editor.commands.run('arrange.rotate', v - angle)}
            />
            <span className="transform-mid-spacer" aria-hidden="true" />
            {transformActions}
          </>
        )}
      </div>
      {(canBindNumber(editor, nodes, 'width') || canBindNumber(editor, nodes, 'height')) && (
        // 宽、高绑数字变量（文档里有数字变量时才有这一行）
        <div className="prop-row">
          <span className="prop-label">{t('variables.size')}</span>
          <div className="prop-controls">
            <NumberVarPicker editor={editor} nodes={nodes} target="width" label={t('prop.width')} />
            <NumberVarPicker editor={editor} nodes={nodes} target="height" label={t('prop.height')} />
          </div>
        </div>
      )}
      {tool === 'scale' && (
        // 用缩放工具时：输入比例等比缩放（中心是选区中心，或者 Alt 单击定下的点），每次按现在的大小算
        <div className="field-grid">
          <NumberField
            label={t('transform.scaleBy')}
            value={100}
            min={1}
            suffix="%"
            onCommit={(v) => {
              if (v !== 100) editor.commands.run('arrange.scale', v);
            }}
          />
        </div>
      )}
      {tool === 'scale' && nodes.some((n) => n.type === 'frame' || n.type === 'artboard') && (
        <div className="appearance">
          <div className="prop-row">
            <span className="prop-label">{t('transform.scaleContent')}</span>
            <div className="prop-controls">
              <div className="segmented segmented-small" role="radiogroup" aria-label={t('transform.scaleContent')}>
                {[false, true].map((on) => (
                  <button
                    key={String(on)}
                    type="button"
                    role="radio"
                    aria-checked={byConstraints === on}
                    className={byConstraints === on ? 'is-active' : ''}
                    onClick={() => {
                      if (byConstraints !== on) editor.commands.run('view.toggle', 'scaleByConstraints');
                    }}
                  >
                    {t(on ? 'transform.scaleByConstraints' : 'transform.scaleWhole')}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
      {corners && <CornerFields editor={editor} nodes={corners} />}
      {inAutoLayout(editor, nodes) && <ItemLayoutFields editor={editor} nodes={nodes} />}
      {/* 自动布局里的东西不按约束放（不参与排列的除外） */}
      {constrainable(editor, nodes) && (!inAutoLayout(editor, nodes) || nodes.every((n) => n.layoutIgnore)) && (
        <ConstraintFields editor={editor} nodes={nodes} />
      )}
      {frame.rotatable && !single && transformActions}
      {viewMode === 'canvas' &&
        nodes.every((n) => n.type === 'artboard') &&
        editor.commands.canRun('artboard.arrange') && (
          <div className="panel-action-row">
            <button type="button" className="text-btn text-btn-small" onClick={() => openArrangeArtboardsDialog(true)}>
              <LayoutGrid size={14} />
              {t('menu.arrangeArtboards')}
            </button>
          </div>
        )}
    </>
  );
}
