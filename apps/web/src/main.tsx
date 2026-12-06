import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initI18n } from './i18n';
import { registerBuiltinDockPanels } from './dock/panels';
import { registerBuiltinPanels } from './panels';
import { registerOffline } from './offline';
import { desktopBridge } from './desktop/bridge';
import { installGlobalErrorLogging } from './logger';
import { initTheme } from './theme';
import { installOverflowTitles } from './ui/overflow-title';
import './styles.css';

const desktop = desktopBridge();
if (desktop) document.documentElement.dataset.desktop = desktop.platform;
installGlobalErrorLogging();
initTheme();
registerOffline();
installOverflowTitles();
registerBuiltinPanels();
registerBuiltinDockPanels();

void initI18n().then(() => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});
