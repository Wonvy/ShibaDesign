import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import pkg from '../../package.json';
import { openOverlay } from './overlays';

const REPOSITORY = 'https://github.com/Wonvy/ShibaDesign';

/** 帮助菜单的"关于"：名字、版本、一句话介绍、作者和仓库地址。按 Esc、点背景、点"好"关掉 */
export function AboutDialog(): ReactNode {
  const { t } = useTranslation();
  const close = (): void => openOverlay(null);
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
        <h2 className="dialog-title about-name">ShibaDesign</h2>
        <p className="about-version">{t('about.version', { version: pkg.version })}</p>
        <p>{t('about.tagline')}</p>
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
