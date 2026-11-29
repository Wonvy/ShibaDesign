import { RotateCcw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { animationClicks, animationStep, textSegments, type NodeId, type SlideAnimation } from '@shiba/core';
import { slideLayerOf, type Editor } from '@shiba/editor';
import { runPlayer, settlePlayer, type PlayerHandle } from '@shiba/player';
import { useEditor } from '../editor/context';
import { compilePresentation, type CompiledPresentation } from './compile';

/**
 * 预览一条动画：弹一个框，用演示时的播放器只放这一页，先停在这条动画的前一步（前面进场的对象已经在、
 * 后面的还没出来），再播这一步——和演示时单击到这里看到的一样。和它同一次单击的动画一起播。
 * 这一页隐藏了（演示时跳过）也能预览。按 Esc、点背景、点关闭按钮关掉；点"重播"再播一遍
 */

interface Request {
  slideId: NodeId;
  animationId: string;
}

let current: Request | null = null;
const listeners = new Set<() => void>();

function publish(next: Request | null): void {
  current = next;
  for (const listener of [...listeners]) listener();
}

export function openAnimationPreview(slideId: NodeId, animationId: string): void {
  publish({ slideId, animationId });
}

/** 一条动画占几次单击：按段落、每段单击一次的文本动画占段数次，见 core 的 animationClicks */
export function clicksOf(editor: Editor, animation: SlideAnimation): number {
  const target = editor.store.get(animation.target);
  const paragraphs = target?.type === 'text' ? textSegments(target.text, 'paragraph').length : 0;
  return animationClicks(animation, paragraphs);
}

/** 这条动画在播放器里从第几步开始；排不进去（对象不在这一页、看不见）时 null */
export function previewStep(editor: Editor, slideId: NodeId, animationId: string): number | null {
  const slide = editor.store.get(slideId);
  if (slide?.type !== 'artboard') return null;
  return animationStep(
    slide.deck?.animations ?? [],
    animationId,
    (animation) => {
      const target = editor.store.get(animation.target);
      return !!target && target.visible && slideLayerOf(editor.store, animation.target)?.layer.id === animation.target;
    },
    (animation) => clicksOf(editor, animation),
  );
}

/** 挂在 App 里：有预览请求时显示预览框 */
export function AnimationPreviewHost(): ReactNode {
  const request = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
  const close = useCallback(() => publish(null), []);
  if (!request) return null;
  return <AnimationPreview key={`${request.slideId}:${request.animationId}`} request={request} onClose={close} />;
}

function AnimationPreview({ request, onClose }: { request: Request; onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const stageRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<PlayerHandle | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'empty'>('loading');
  const step = previewStep(editor, request.slideId, request.animationId);
  const slide = editor.store.get(request.slideId);
  const size = slide?.type === 'artboard' ? slide.size : ([16, 9] as const);

  /** 回到这一页开头，停在前一步，再播这一步 */
  const play = useCallback((handle: PlayerHandle, at: number): void => {
    handle.goTo(0);
    // 第 0 步进页面时自动播；后面的步先停在前一步，再前进一下
    if (at > 0) {
      settlePlayer(handle, 0, at - 1);
      handle.next();
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let handle: PlayerHandle | null = null;
    let compiled: CompiledPresentation | null = null;
    void compilePresentation(editor, 'preview', '', { slides: [request.slideId] }).then((result) => {
      compiled = result;
      if (cancelled || !stageRef.current) {
        result.dispose();
        return;
      }
      if (result.data.slides.length === 0 || step === null) {
        setStatus('empty');
        return;
      }
      handle = runPlayer(stageRef.current, result.data, { startSlide: 0, onExit: onClose });
      handleRef.current = handle;
      play(handle, step);
      setStatus('ready');
    });
    return () => {
      cancelled = true;
      handle?.destroy();
      handleRef.current = null;
      compiled?.dispose();
    };
    // 只在打开时编译一次；文档在预览期间改了也不重来
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 按键只属于预览框：Esc 关掉，其余的不传给编辑器（播放器自己的方向键、空格照常）
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
      event.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return (
    <div
      className="dialog-backdrop anim-preview-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="anim-preview" role="dialog" aria-modal="true" aria-label={t('animation.previewTitle')}>
        <div className="anim-preview-bar">
          <span className="anim-preview-title">{t('animation.previewTitle')}</span>
          <button
            type="button"
            className="icon-btn"
            title={t('animation.replay')}
            aria-label={t('animation.replay')}
            disabled={status !== 'ready'}
            onClick={() => {
              if (handleRef.current && step !== null) play(handleRef.current, step);
            }}
          >
            <RotateCcw size={14} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t('animation.closePreview')}
            aria-label={t('animation.closePreview')}
            onClick={onClose}
          >
            <X size={14} />
          </button>
        </div>
        <div className="anim-preview-stage" style={{ aspectRatio: `${size[0]} / ${size[1]}` }}>
          <div ref={stageRef} className="presenter-stage" />
          {status !== 'ready' && (
            <div className="presenter-message">
              {t(status === 'loading' ? 'present.loading' : 'animation.previewEmpty')}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
