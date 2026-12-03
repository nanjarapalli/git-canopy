// Updates: an "Update to x.y.z" button when a newer release exists; one
// click downloads, verifies, swaps the program and reloads the page.
import { api, el, $, dialog, toast, toastError, openExternal, embedded, hostUpdates } from './util.js';
import { t } from './i18n.js';
import { renderMarkdown } from './markdown.js';

const KEY = 'canopy-autoupdate';

export class Updater {
  constructor(app) {
    this.app = app;
    this.info = null;
    $('#update-btn').onclick = () => this.offer();
  }

  get auto() {
    try { return localStorage.getItem(KEY) !== '0'; } catch { return true; }
  }

  set auto(on) {
    try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* ignore */ }
    toast(on ? t('canopy checks for updates when it starts.') : t('Automatic update checks are off.'));
  }

  /** Ask the server for the latest release. quiet: no message unless newer. */
  async check({ force = false, quiet = true } = {}) {
    if (embedded && hostUpdates === 'editor') { // the extension store updates canopy
      if (!quiet) toast(t('Your editor keeps canopy up to date.'));
      return;
    }
    let r;
    try { r = await api('update/check' + (force ? '?force=1' : '')); } catch (e) { if (!quiet) toastError(e); return; }
    this.info = r;
    const btn = $('#update-btn');
    btn.hidden = !r.newer;
    btn.querySelector('span').textContent = t('Update to {version}', { version: r.latest });
    btn.title = t('canopy {latest} is available (you have {current})', { latest: r.latest, current: r.current });
    if (quiet) return;
    if (r.error) toast(r.error, 'error');
    else if (r.newer) this.offer();
    else toast(r.reason || t('canopy {version} is the newest version.', { version: r.current }));
  }

  async offer() {
    const r = this.info;
    if (!r?.newer) return this.check({ force: true, quiet: false });
    const can = r.canUpdate || r.managed;
    const notes = el('div', { class: 'upd-notes' }, renderMarkdown((r.notes || t('No release notes.')).trim()));
    const v = await dialog({
      title: t('Update to canopy {version}', { version: r.latest }),
      text: can ? t('You have {version}. The download is checked against its SHA256 checksum before anything changes.', { version: r.current })
        : t('You have {version}.', { version: r.current }) + (r.reason ? ' ' + r.reason : ''),
      body: notes,
      ok: can ? t('Update now') : null,
      cancel: t('Later'),
      extra: r.page ? [{ label: t('Release page'), action: 'page' }] : [],
    });
    if (!v) return;
    if (v._action === 'page') return openExternal(r.page);
    if (r.managed) {
      if (embedded && window.parent !== window) {
        window.parent.postMessage({ type: 'canopy-update' }, '*');
        toast(t('VS Code is updating canopy…'));
      } else toast(t('Update canopy through its editor extension.'));
      return;
    }
    this.apply(r.latest);
  }

  async apply(target) {
    const text = el('div', { class: 'upd-text', text: t('Downloading canopy {version} and checking it…', { version: target }) });
    const overlay = el('div', { id: 'upd-overlay' }, el('div', { class: 'upd-card' }, el('div', { class: 'upd-spin' }), text));
    document.body.append(overlay);
    this.app.updating = true;
    let res;
    try {
      res = await api('update/apply', {});
    } catch (e) {
      overlay.remove();
      this.app.updating = false;
      toastError(e);
      return;
    }
    if (res && res.restart === false) {
      text.textContent = t('Updated to canopy {version}. Close this tab and open canopy again to continue.', { version: target });
      overlay.querySelector('.upd-spin')?.remove();
      return;
    }
    text.textContent = t('Restarting canopy {version}…', { version: target });
    const until = Date.now() + 45000;
    const poll = async () => {
      try {
        const info = await api('info');
        if (info.version === target) { location.reload(); return; }
      } catch (e) {
        // the new program is up but uses a new key (versions before
        // one-click updates): it needs a fresh start from the user
        if (/token/i.test(e.message)) {
          text.textContent = t('Updated to canopy {version}. Close this tab and open canopy again to continue.', { version: target });
          overlay.querySelector('.upd-spin')?.remove();
          return;
        }
      }
      if (Date.now() > until) {
        text.textContent = t('canopy didn’t come back. Start it again; the update is installed.');
        return;
      }
      setTimeout(poll, 600);
    };
    setTimeout(poll, 800);
  }
}
