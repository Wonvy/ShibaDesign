import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import pkg from '../../package.json';
import appIconUrl from '../assets/app-icon.png';
import { desktopBridge } from '../desktop/bridge';
import { formatBytes } from '../export-helpers';
import { persistState, requestPersist, type PersistState } from '../storage/persist';
import { openOverlay } from './overlays';

const REPOSITORY = 'https://github.com/Wonvy/ShibaDesign';

const STORAGE_TEXT: Record<PersistState, string> = {
  persisted: 'about.storagePersisted',
  transient: 'about.storageTransient',
  unsupported: 'about.storageUnsupported',
};

/** 这个网站在浏览器里占了多少空间（草稿、模板、缓存的程序文件）；浏览器不给时是 null */
async function storageUsage(): Promise<number | null> {
  try {
    const estimate = await navigator.storage?.estimate?.();
    return typeof estimate?.usage === 'number' ? estimate.usage : null;
  } catch {
    return null;
  }
}

/**
 * 帮助菜单的"关于"：名字、版本、一句话介绍、作者和仓库地址，以及本地草稿会不会被浏览器清掉（可以在这里申请保留，
 * 见 storage/persist.ts）。按 Esc、点背景、点"好"关掉。
 * 桌面版里（macOS 系统菜单的"关于"也是打开这个）介绍和草稿那两句不说"浏览器""网站"，多一行"更新"：
 * 自动检查的开关和"现在检查"（见 desktop/updates.ts）
 */
export function AboutDialog(): ReactNode {
  const { t } = useTranslation();
  const bridge = desktopBridge();
  const desktop = bridge !== null;
  /** 桌面版的自动检查更新开着没有；还没问到、不是桌面版、这一份不检查更新时是 null */
  const [autoCheck, setAutoCheck] = useState<boolean | null>(null);
  const [prerelease, setPrerelease] = useState(false);
  const close = (): void => openOverlay(null);
  const [persist, setPersist] = useState<PersistState | null>(null);
  const [usage, setUsage] = useState<number | null>(null);
  const [denied, setDenied] = useState(false);
  useEffect(() => {
    let alive = true;
    void persistState().then((value) => alive && setPersist(value));
    void storageUsage().then((value) => alive && setUsage(value));
    void bridge?.getUpdateState().then((state) => {
      if (!alive) return;
      setAutoCheck(state.supported ? state.autoCheck : null);
      setPrerelease(state.prerelease);
    });
    return () => {
      alive = false;
    };
  }, []);
  const ask = async (): Promise<void> => {
    const granted = await requestPersist();
    setDenied(!granted);
    setPersist(await persistState());
  };
  const toggleAutoCheck = (on: boolean): void => {
    bridge?.setAutoCheckUpdates(on);
    setAutoCheck(on);
  };
  const togglePrerelease = (on: boolean): void => {
    bridge?.setPrereleaseUpdates(on);
    setPrerelease(on);
  };
  return (
    <div
      className="dialog-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div
        className="dialog about"
        role="dialog"
        aria-modal="true"
        aria-label={t('about.title')}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === 'Escape') close();
        }}
      >
        <div className="about-header">
          <img className="about-icon" src={appIconUrl} alt="" aria-hidden="true" draggable={false} />
          <h2 className="dialog-title about-name">ShibaDesign</h2>
        </div>
        <p className="about-version">{t('about.version', { version: pkg.version })}</p>
        <p>{t(desktop ? 'desktop.tagline' : 'about.tagline')}</p>
        <dl className="about-facts">
          <dt>{t('about.author')}</dt>
          <dd>Wonvy</dd>
          <dt>{t('about.repository')}</dt>
          <dd>
            <a href={REPOSITORY} target="_blank" rel="noopener noreferrer">
              {REPOSITORY.replace('https://', '')}
            </a>
          </dd>
          <dt>{t('about.engine')}</dt>
          <dd>{t('about.engineValue')}</dd>
          <dt>{t('about.storage')}</dt>
          <dd className="about-storage">
            <span>
              {persist
                ? t(desktop && persist === 'persisted' ? 'desktop.storagePersisted' : STORAGE_TEXT[persist])
                : '…'}
              {usage !== null &&
                ` · ${t(desktop ? 'desktop.storageUsed' : 'about.storageUsed', { size: formatBytes(usage) })}`}
            </span>
            {persist === 'transient' && (
              <button type="button" className="text-btn text-btn-small" onClick={() => void ask()}>
                {t('about.storageRequest')}
              </button>
            )}
            {denied && persist !== 'persisted' && <span className="dialog-hint">{t('about.storageDenied')}</span>}
          </dd>
          {bridge && autoCheck !== null && (
            <>
              <dt>{t('desktop.updates')}</dt>
              <dd className="about-storage">
                <span className="about-update-row">
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={autoCheck}
                      onChange={(event) => toggleAutoCheck(event.currentTarget.checked)}
                    />
                    {t('desktop.updateAuto')}
                  </label>
                  <button type="button" className="text-btn text-btn-small" onClick={() => bridge.checkForUpdates()}>
                    {t('desktop.updateCheckNow')}
                  </button>
                </span>
                <label className="check-row" title={t('desktop.updatePrereleaseHint')}>
                  <input
                    type="checkbox"
                    checked={prerelease}
                    onChange={(event) => togglePrerelease(event.currentTarget.checked)}
                  />
                  {t('desktop.updatePrerelease')}
                </label>
                {bridge.platform === 'darwin' && <span className="dialog-hint">{t('desktop.updateManual')}</span>}
              </dd>
            </>
          )}
        </dl>
        <div className="dialog-actions">
          <button type="button" className="text-btn is-primary" autoFocus onClick={close}>
            {t('about.ok')}
          </button>
        </div>
      </div>
    </div>
  );
}
