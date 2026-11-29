import { Columns2, MonitorUp, NotebookText, Smartphone, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { runPlayer, type PlayerHandle, type PlayerState } from '@shiba/player';
import { useEditor } from '../editor/context';
import { toast } from '../ui/toast';
import { compilePresentation, type CompiledPresentation } from './compile';
import { openPresenterWindow } from './popup';
import { PresenterView } from './PresenterView';

/** Window Management API 里用到的部分（TypeScript 自带的类型里还没有） */
interface ScreenLike {
  availLeft: number;
  availTop: number;
  availWidth: number;
  availHeight: number;
}
interface ScreenDetailsLike {
  screens: ScreenLike[];
  currentScreen: ScreenLike;
}

/** 按手机的大小看时的几种机型：网页里的宽高（CSS 像素，竖着拿） */
const DEVICES = [
  { id: 'iphone', name: 'iPhone 15', width: 393, height: 852 },
  { id: 'iphone-se', name: 'iPhone SE', width: 375, height: 667 },
  { id: 'android', name: 'Pixel 8', width: 412, height: 915 },
  { id: 'ipad-mini', name: 'iPad mini', width: 744, height: 1133 },
] as const;
const DEVICE_KEY = 'shiba.presentDevice';

function savedDevice(): string | null {
  try {
    const id = localStorage.getItem(DEVICE_KEY);
    return DEVICES.some((d) => d.id === id) ? id : null;
  } catch {
    return null;
  }
}

/** 机型的屏幕放进窗口要缩小多少（上下留出按钮的地方），不放大 */
function deviceScale(device: { width: number; height: number }): number {
  return Math.min(1, (window.innerWidth - 80) / device.width, (window.innerHeight - 120) / device.height);
}

/**
 * 演示模式：盖住整个窗口，用 HTML5 播放器播放当前文档。
 * 这里用的播放器和导出的网页里是同一个，所以在这里看到的就是导出后的效果。
 * 右上角可以打开演讲者视图：一个单独的窗口，显示当前页、下一页、备注和计时，两边同步翻页（见 PresenterView.tsx）
 */
export function Presenter(props: { startSlide: number; onClose: () => void }): ReactNode {
  const editor = useEditor();
  const { t } = useTranslation();
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<PlayerHandle | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'empty'>('loading');
  const [compiled, setCompiled] = useState<CompiledPresentation | null>(null);
  const [playerState, setPlayerState] = useState<PlayerState | null>(null);
  const [popup, setPopup] = useState<{ win: Window; container: HTMLElement } | null>(null);
  /** 在这个窗口里看演讲者视图（对着一块屏幕练习用）：盖在观众的画面上面，观众的播放器照常在下面走 */
  const [inline, setInline] = useState(false);
  // 放演讲者视图的容器：用回调存进 state，容器挂上以后再渲染一次把视图放进去
  const [inlineHost, setInlineHost] = useState<HTMLDivElement | null>(null);
  /** 演示开始的时刻，演讲者视图的计时从这里算起 */
  const [startedAt] = useState(() => Date.now());
  /**
   * 按手机的大小看：舞台变成那个机型的屏幕大小（播放器按它缩放幻灯片），屏幕太大时整体缩小放进窗口。
   * 做手机原型时看真实的大小；记在浏览器里
   */
  const [deviceId, setDeviceId] = useState<string | null>(savedDevice);
  const device = DEVICES.find((d) => d.id === deviceId) ?? null;
  const [scale, setScale] = useState(() => (device ? deviceScale(device) : 1));
  useEffect(() => {
    try {
      if (deviceId) localStorage.setItem(DEVICE_KEY, deviceId);
      else localStorage.removeItem(DEVICE_KEY);
    } catch {
      // 存不了就只在这次有效
    }
    if (!device) return;
    const resize = (): void => setScale(deviceScale(device));
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [deviceId, device]);
  const { startSlide, onClose } = props;

  useEffect(() => {
    let cancelled = false;
    let handle: PlayerHandle | null = null;
    let result: CompiledPresentation | null = null;
    const root = rootRef.current;

    // 演示期间的按键只属于播放器：拦在这里，不让它们传到编辑器的快捷键（否则按 Delete 会删掉画布上的东西）
    const swallow = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose();
      event.stopPropagation();
    };
    root?.addEventListener('keydown', swallow);
    root?.focus();

    void compilePresentation(editor, 'preview', '').then((compiledResult) => {
      if (cancelled || !stageRef.current) {
        compiledResult.dispose();
        return;
      }
      result = compiledResult;
      setCompiled(compiledResult);
      if (compiledResult.data.slides.length === 0) {
        setStatus('empty');
        return;
      }
      handle = runPlayer(stageRef.current, compiledResult.data, {
        startSlide,
        onExit: onClose,
        onChange: setPlayerState,
      });
      handleRef.current = handle;
      setPlayerState(handle.state());
      setStatus('ready');
    });

    return () => {
      cancelled = true;
      root?.removeEventListener('keydown', swallow);
      handle?.destroy();
      handleRef.current = null;
      result?.dispose();
    };
  }, [editor, startSlide, onClose]);

  // 演讲者视图的窗口：用户自己关掉时收起；演示结束时一起关掉
  useEffect(() => {
    if (!popup) return;
    const { win } = popup;
    const closed = (): void => setPopup((current) => (current?.win === win ? null : current));
    win.addEventListener('pagehide', closed);
    return () => win.removeEventListener('pagehide', closed);
  }, [popup]);
  useEffect(() => () => popup?.win.close(), [popup]);

  const openPresenterView = (): void => {
    if (popup && !popup.win.closed) {
      popup.win.focus();
      return;
    }
    const opened = openPresenterWindow(t('presenterView.title'));
    if (!opened) {
      toast(t('presenterView.blocked'), 'error');
      return;
    }
    setPopup(opened);
  };

  /**
   * 放到另一块屏幕：观众的画面全屏放到另一块屏幕上（Chromium 的 Window Management API），
   * 开着的演讲者视图窗口挪到原来这块屏幕上。第一次要用户允许"管理窗口"；只有一块屏幕时提示一下
   */
  const moveToOtherScreen = async (): Promise<void> => {
    const host = window as Window & { getScreenDetails?: () => Promise<ScreenDetailsLike> };
    if (!host.getScreenDetails || !rootRef.current) return;
    try {
      const details = await host.getScreenDetails();
      const other = details.screens.find((screen) => screen !== details.currentScreen);
      if (!other) {
        toast(t('present.oneScreen'));
        return;
      }
      await rootRef.current.requestFullscreen({ screen: other } as FullscreenOptions);
      const here = details.currentScreen;
      if (popup && !popup.win.closed) {
        popup.win.moveTo(here.availLeft, here.availTop);
        popup.win.resizeTo(here.availWidth, here.availHeight);
      }
    } catch (error) {
      console.warn('[shiba] 放不到另一块屏幕', error);
      toast(t('present.screenFailed'), 'error');
    }
  };
  const canUseScreens = typeof (window as { getScreenDetails?: unknown }).getScreenDetails === 'function';

  /** 演讲者视图里翻页：交给观众看的这个播放器，之后两边都按它的状态走 */
  const next = useCallback(() => handleRef.current?.next(), []);
  const previous = useCallback(() => handleRef.current?.previous(), []);
  const goTo = useCallback((slide: number) => handleRef.current?.goTo(slide), []);

  return (
    <div className="presenter" ref={rootRef} tabIndex={-1}>
      <div
        className={device ? 'presenter-stage is-device' : 'presenter-stage'}
        ref={stageRef}
        style={
          device
            ? { width: device.width, height: device.height, transform: `translate(-50%, -50%) scale(${scale})` }
            : undefined
        }
      />
      {status !== 'ready' && <div className="presenter-message">{t(`present.${status}`)}</div>}
      <div className="presenter-actions">
        {device && (
          <select
            className="presenter-select"
            aria-label={t('present.deviceModel')}
            value={device.id}
            onChange={(event) => setDeviceId(event.target.value)}
          >
            {DEVICES.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} · {d.width}×{d.height}
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          className={device ? 'presenter-button is-active' : 'presenter-button'}
          title={t('present.device')}
          aria-label={t('present.device')}
          aria-pressed={!!device}
          onClick={() => setDeviceId(device ? null : DEVICES[0].id)}
        >
          <Smartphone size={18} />
        </button>
        {status === 'ready' && canUseScreens && (
          <button
            type="button"
            className="presenter-button"
            title={t('present.otherScreen')}
            aria-label={t('present.otherScreen')}
            onClick={() => void moveToOtherScreen()}
          >
            <MonitorUp size={18} />
          </button>
        )}
        {status === 'ready' && (
          <button
            type="button"
            className="presenter-button"
            title={t('presenterView.inline')}
            aria-label={t('presenterView.inline')}
            onClick={() => setInline(true)}
          >
            <Columns2 size={18} />
          </button>
        )}
        {status === 'ready' && (
          <button
            type="button"
            className="presenter-button"
            title={t('presenterView.open')}
            aria-label={t('presenterView.open')}
            onClick={openPresenterView}
          >
            <NotebookText size={18} />
          </button>
        )}
        <button
          type="button"
          className="presenter-button"
          title={t('present.close')}
          aria-label={t('present.close')}
          onClick={onClose}
        >
          <X size={18} />
        </button>
      </div>
      {inline && <div className="presenter-inline presenter-view-root" ref={setInlineHost} />}
      {inline &&
        compiled &&
        playerState &&
        inlineHost &&
        createPortal(
          <PresenterView
            win={window}
            data={compiled.data}
            slideIds={compiled.slideIds}
            state={playerState}
            startedAt={startedAt}
            onNext={next}
            onPrevious={previous}
            onGoTo={goTo}
            onExit={onClose}
            onHide={() => setInline(false)}
          />,
          inlineHost,
        )}
      {popup &&
        compiled &&
        playerState &&
        createPortal(
          <PresenterView
            win={popup.win}
            data={compiled.data}
            slideIds={compiled.slideIds}
            state={playerState}
            startedAt={startedAt}
            onNext={next}
            onPrevious={previous}
            onGoTo={goTo}
            onExit={onClose}
          />,
          popup.container,
        )}
    </div>
  );
}
