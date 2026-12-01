import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { desktopBridge, type DesktopWindowState } from '../desktop/bridge';

/**
 * Windows 桌面版右上角的窗口控制按钮（最小化、最大化/向下还原、关闭）。
 * 主进程在 Windows 上隐藏系统默认标题栏（titleBarStyle: 'hidden'），由这里配合顶栏的自绘区域接管；
 * 浏览器、macOS（系统自带红绿灯）、Linux（保留系统标题栏）以及全屏模式下不渲染。
 */
export function WindowControls(): ReactNode {
  const bridge = desktopBridge();
  const isWin = bridge?.platform === 'win32';
  const { t } = useTranslation();
  const [state, setState] = useState<DesktopWindowState>({ maximized: false, fullScreen: false });

  useEffect(() => {
    if (!isWin) return;
    let cancelled = false;
    void bridge.getWindowState().then((next) => {
      if (!cancelled) setState(next);
    });
    const off = bridge.onWindowState((next) => {
      if (!cancelled) setState(next);
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [bridge, isWin]);

  if (!isWin || state.fullScreen) return null;

  const maxLabel = state.maximized ? t('desktop.restore') : t('desktop.maximize');

  return (
    <div className="window-controls" data-maximized={state.maximized ? 'true' : 'false'}>
      <button
        type="button"
        className="window-ctrl window-ctrl-minimize"
        title={t('desktop.minimize')}
        aria-label={t('desktop.minimize')}
        onClick={() => bridge.minimizeWindow()}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <line x1="0" y1="5.5" x2="10" y2="5.5" stroke="currentColor" strokeWidth="1" shapeRendering="crispEdges" />
        </svg>
      </button>
      <button
        type="button"
        className="window-ctrl window-ctrl-maximize"
        title={maxLabel}
        aria-label={maxLabel}
        onClick={() => bridge.toggleMaximizeWindow()}
      >
        {state.maximized ? (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <path d="M2.5 2.5V0.5H9.5V7.5H7.5" stroke="currentColor" strokeWidth="1" shapeRendering="crispEdges" />
            <rect
              x="0.5"
              y="2.5"
              width="7"
              height="7"
              stroke="currentColor"
              strokeWidth="1"
              shapeRendering="crispEdges"
            />
          </svg>
        ) : (
          <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
            <rect
              x="0.5"
              y="0.5"
              width="9"
              height="9"
              stroke="currentColor"
              strokeWidth="1"
              shapeRendering="crispEdges"
            />
          </svg>
        )}
      </button>
      <button
        type="button"
        className="window-ctrl window-ctrl-close"
        title={t('desktop.closeWindow')}
        aria-label={t('desktop.closeWindow')}
        onClick={() => bridge.closeWindow()}
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
          <path d="M1 1L9 9M9 1L1 9" stroke="currentColor" strokeWidth="1.1" strokeLinecap="butt" />
        </svg>
      </button>
    </div>
  );
}
