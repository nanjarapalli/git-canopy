// Start-up: load the language first, so every module can translate.
import { loadLanguage, translatePage } from './i18n.js';

await loadLanguage();
translatePage();
await import('./app.js');
const { fitTopbar } = await import('./topbar.js');
fitTopbar();
