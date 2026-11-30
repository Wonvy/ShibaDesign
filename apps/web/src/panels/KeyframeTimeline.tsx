import { Clapperboard } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { tracksOf, type KeyframeTracks, type NodeId, type SlideAnimation } from '@shiba/core';
import { expressionContextOf, patchAnimation, positionInSpan, writeTracks } from '@shiba/editor';
import { showPanel } from '../dock/store';
import { layerNamesOf } from './ExpressionField';
import { useEditor, useEditorState } from '../editor/context';
import {
  FULL_TRACK,
  KeyEditor,
  TrackRows,
  restColorsFor,
  tidyColorTracks,
  trackPropertiesFor,
  type KeySelection,
} from './KeyframeTracks';

/**
 * 属性栏动画列表里展开一条"关键帧"动画时的轨道（#52、#199）：每个属性一行，横向是这条动画的时长，菱形是关键帧。
 * 双击轨道加一帧（值按那里现在的样子），拖菱形改时刻，选中一个在下面改值、缓动和曲线。
 * 整页所有对象排在一起看、拖时间在画布上记关键帧在时间轴面板里（TimelinePanel）
 */
export function KeyframeTimeline(props: { slideId: NodeId; animation: SlideAnimation }): ReactNode {
  const { slideId, animation } = props;
  const editor = useEditor();
  const { t } = useTranslation();
  useEditorState((s) => s.animationTime);
  const tracks = tracksOf(animation);
  const [selected, setSelected] = useState<KeySelection | null>(null);
  const change = (next: KeyframeTracks): void => {
    writeTracks(editor, slideId, animation.id, next);
    editor.store.sealHistory();
  };
  const span = editor.animationScene()?.timeline.spans.get(animation.id);
  const time = editor.animationTime;
  const playhead = span && time?.slideId === slideId ? positionInSpan(span, time.time) : null;
  const slide = editor.store.get(slideId);
  const context = slide?.type === 'artboard' ? expressionContextOf(editor, slide, animation) : undefined;
  const target = editor.store.get(animation.target);
  const setColors = (next: Parameters<typeof tidyColorTracks>[0]): void =>
    patchAnimation(editor, slideId, animation.id, { colorTracks: tidyColorTracks(next) });
  return (
    <div className="keyframes">
      <TrackRows
        tracks={tracks}
        map={FULL_TRACK}
        selected={selected}
        onSelect={setSelected}
        onChange={change}
        playhead={playhead}
        duration={animation.duration}
        expressions={animation.expressions}
        onExpressions={(expressions) =>
          patchAnimation(editor, slideId, animation.id, {
            expressions: Object.keys(expressions).length > 0 ? expressions : undefined,
          })
        }
        context={context}
        layerNames={layerNamesOf(editor, slideId)}
        properties={trackPropertiesFor(target)}
        colorTracks={animation.colorTracks}
        onColorTracks={setColors}
        restColors={restColorsFor(target)}
      />
      <div className="kf-scale" aria-hidden="true">
        <span>0s</span>
        <span>{Math.round((animation.duration / 1000) * 100) / 100}s</span>
      </div>
      <KeyEditor
        tracks={tracks}
        selected={selected}
        duration={animation.duration}
        onSelect={setSelected}
        onChange={change}
        colorTracks={animation.colorTracks}
        onColorTracks={setColors}
      />
      <p className="menu-hint">{t('keyframes.hint')}</p>
      <button type="button" className="text-btn action-btn kf-open" onClick={() => showPanel('timeline')}>
        <Clapperboard size={13} />
        {t('keyframes.openTimeline')}
      </button>
    </div>
  );
}
