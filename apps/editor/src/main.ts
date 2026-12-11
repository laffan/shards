/**
 * The editor's entry point: the Tauri backend inside the app, the in-memory
 * stand-in in a plain browser.
 */
import { App } from './app';
import { mockBackend } from './backend/mock';
import { inTauri, tauriBackend } from './backend/tauri';
import { hydrateIcons } from './ui/icons';
import { installTooltips } from './ui/tooltip';

hydrateIcons();
installTooltips();

const backend = inTauri() ? tauriBackend() : mockBackend();
const app = new App(backend);
app
  .start()
  .then(() => {
    document.documentElement.dataset.ready = 'true';
  })
  .catch((e) => {
    console.error(e);
    document.documentElement.dataset.ready = 'error';
    const line = document.getElementById('statusline');
    if (line) line.textContent = e instanceof Error ? e.message : String(e);
  });
// For the Playwright checks.
Object.assign(window, { shardsEditor: app });
