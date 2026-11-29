import { RotateCcw, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { animationClicks, animationStep, textSegments, type NodeId, type SlideAnimation } from '@shiba/core';
import { isAnimationTarget, textAnimationSplittable, type Editor } from '@shiba/editor';
import { runPlayer, settlePlayer, type PlayerHandle, type PlayerState } from '@shiba/player';
import { useEditor } from '../editor/context';
import { compilePresentation, type CompiledPresentation } from './compile';

/**
 * 预览一条动画：用演示时的播放器只放这一页，先停在这条动画的前一步（前面进场的对象已经在、
 * 后面的还没出来），再播这一步——和演示时单击到这里看到的一样。和它同一次单击的动画一起播。
 * 每段单击一次的文本动画占好几步：播完一段停一会儿自动接下一段，把整条动画放完。
 * 这一页在画布上看得见（至少一半在画布里、够大）时直接盖在画布上这一页的位置播，像在画布上动起来一样；
 * 看不见时弹一个框放。这一页隐藏了（演示时跳过）也能预览。按 Esc、点别处、点关闭按钮关掉；点"重播"再播一遍
 */

/** 画布上的幻灯片小于这个宽度（屏幕像素）时不在画布上预览，弹框放 */
const MIN_CANVAS_PREVIEW = 160;

/** 这一页在屏幕上的位置（画布上直接预览用）：看不见一半、太小时返回 null */
function canvasPlacement(
  editor: Editor,
  slideId: NodeId,
): { host: DOMRect; x: number; y: number; w: number; h: number } | null {
  const hostEl = document.querySelector('.canvas-host');
  const node = editor.store.get(slideId);
  if (!hostEl || !node || !node.visible) return null;
  const host = hostEl.getBoundingClientRect();
  const b = editor.geometry.worldBounds(node);
  const p0 = editor.worldToScreen(b.x, b.y);
  const p1 = editor.worldToScreen(b.x + b.w, b.y + b.h);
  const rect = { x: host.left + p0.x, y: host.top + p0.y, w: p1.x - p0.x, h: p1.y - p0.y };
  if (rect.w < MIN_CANVAS_PREVIEW || rect.h <= 0) return null;
  const visibleW = Math.max(0, Math.min(rect.x + rect.w, host.right) - Math.max(rect.x, host.left));
  const visibleH = Math.max(0, Math.min(rect.y + rect.h, host.bottom) - Math.max(rect.y, host.top));
  if (visibleW * visibleH < rect.w * rect.h * 0.5) return null;
  return { host, ...rect };
}

/** 每段单击一次的动画：一段播完以后停这么久再接下一段 */
const NEXT_PARAGRAPH_PAUSE = 400;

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

/**
 * 一条动画占几次单击：按段落、每段单击一次的文本动画占段数次，见 core 的 animationClicks。
 * 文字拆不开（按原文件字形显示的、太长的）时整体播放，只占一次。animations 是这一页的动画列表
 */
export function clicksOf(editor: Editor, animation: SlideAnimation, animations: readonly SlideAnimation[]): number {
  const target = editor.store.get(animation.target);
  const split = target?.type === 'text' && textAnimationSplittable(editor, target, animations);
  const paragraphs = split ? textSegments(target.text, 'paragraph').length : 0;
  return animationClicks(animation, paragraphs);
}

/** 这条动画在播放器里从第几步开始；排不进去（对象不在这一页、看不见）时 null */
export function previewStep(editor: Editor, slideId: NodeId, animationId: string): number | null {
  const slide = editor.store.get(slideId);
  if (slide?.type !== 'artboard') return null;
  const animations = slide.deck?.animations ?? [];
  return animationStep(
    animations,
    animationId,
    (animation) => {
      const target = editor.store.get(animation.target);
      return !!target && target.visible && isAnimationTarget(editor.store, animation.target);
    },
    (animation) => clicksOf(editor, animation, animations),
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
  // 这条动画占几次单击：每段单击一次的占段数次，预览时自动一段段接着播到最后一段
  const [clicks] = useState(() => {
    const animations = slide?.type === 'artboard' ? (slide.deck?.animations ?? []) : [];
    const animation = animations.find((a) => a.id === request.animationId);
    return animation ? clicksOf(editor, animation, animations) : 1;
  });
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 打开时看一次这一页在不在画布上（预览期间相机不动）
  const [placement] = useState(() => canvasPlacement(editor, request.slideId));

  /** 播完一段、停下来以后自动前进到下一段，直到这条动画的最后一段；中途手动单击过就按手动的来 */
  const onChange = useCallback(
    (state: PlayerState): void => {
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = null;
      if (step === null || state.busy || state.step < step || state.step >= step + clicks - 1) return;
      const at = state.step;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        const handle = handleRef.current;
        if (handle && handle.state().step === at && !handle.state().busy) handle.next();
      }, NEXT_PARAGRAPH_PAUSE);
    },
    [step, clicks],
  );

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
      handle = runPlayer(stageRef.current, result.data, {
        startSlide: 0,
        counter: false,
        // 预览一条动画时不放背景音乐、旁白
        muted: true,
        onExit: onClose,
        onChange,
      });
      handleRef.current = handle;
      play(handle, step);
      setStatus('ready');
    });
    return () => {
      cancelled = true;
      if (timerRef.current) clearTimeout(timerRef.current);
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

  const replay = (): void => {
    if (handleRef.current && step !== null) play(handleRef.current, step);
  };
  const buttons = (
    <>
      <button
        type="button"
        className="icon-btn"
        title={t('animation.replay')}
        aria-label={t('animation.replay')}
        disabled={status !== 'ready'}
        onClick={replay}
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
    </>
  );
  const message = status !== 'ready' && (
    <div className="presenter-message">{t(status === 'loading' ? 'present.loading' : 'animation.previewEmpty')}</div>
  );

  if (placement) {
    // 画布上直接播：一层透明的盖在画布上（点它关掉），舞台摆在这一页的位置，按画布的范围裁
    const { host } = placement;
    return (
      <div
        className="anim-canvas-preview"
        style={{ left: host.left, top: host.top, width: host.width, height: host.height }}
        onPointerDown={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        <div
          className="anim-canvas-stage"
          role="dialog"
          aria-label={t('animation.previewTitle')}
          style={{
            left: placement.x - host.left,
            top: placement.y - host.top,
            width: placement.w,
            height: placement.h,
          }}
        >
          <div ref={stageRef} className="presenter-stage" />
          {message}
        </div>
        <div
          className="anim-canvas-bar"
          style={{
            left: Math.max(8, Math.min(placement.x - host.left, host.width - 160)),
            top: Math.max(8, placement.y - host.top - 36),
          }}
        >
          <span className="anim-preview-title">{t('animation.previewTitle')}</span>
          {buttons}
        </div>
      </div>
    );
  }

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
          {buttons}
        </div>
        <div className="anim-preview-stage" style={{ aspectRatio: `${size[0]} / ${size[1]}` }}>
          <div ref={stageRef} className="presenter-stage" />
          {message}
        </div>
      </div>
    </div>
  );
}
