// Packages view: the project's package files (npm, Go, Python), which
// packages have newer versions, and the command that updates each one.
import { api, qs, el, $, copy, toastError, fmtRelative, openExternal } from './util.js';
import { t, tn } from './i18n.js';

const SKIP = () => ({ private: t('private, not looked up'), local: t('local'), git: t('from git'), alias: t('alias'), catalog: t('not in the catalog') });
const KIND = () => ({ major: t('major'), minor: t('minor'), patch: t('patch'), unpinned: t('any version'), unknown: t('unknown'), none: t('up to date') });
const YEAR = 365 * 24 * 3600;

export class PackagesView {
  constructor(app) {
    this.app = app;
    this.body = $('#pk-body');
    this.files = [];
    this.checked = null;
    this.show_ = 'outdated';
    $('#pk-filter').addEventListener('input', () => this.render());
    $('#pk-refresh').onclick = () => this.check(true);
    for (const b of document.querySelectorAll('#pk-show button')) {
      b.onclick = () => { this.show_ = b.dataset.show; this.render(); };
    }
  }

  /** On opening a repository: show the tab only when it has package files. */
  async probe() {
    this.files = [];
    this.checked = null;
    this.badge();
    let d;
    try { d = await api('packages'); } catch { d = { files: [] }; }
    this.files = d.files;
    this.consent = d.consent;
    $('[data-tab=packages]').hidden = !this.files.length;
    if (!this.files.length && this.app.tab === 'packages') this.app.showTab('history');
    if (this.consent && this.files.length) this.check(false, { quiet: true });
    else this.render();
  }

  show() {
    this.render();
  }

  async check(fresh, { quiet = false } = {}) {
    if (this.busy) return;
    this.busy = true;
    $('#pk-refresh').disabled = true;
    if (!quiet || this.app.tab === 'packages') this.body.classList.add('loading');
    $('#pk-summary').textContent = t('Checking {n} package files…', { n: this.files.length });
    try {
      this.checked = await api('packages/check?' + qs({ fresh: fresh ? 1 : '' }));
      this.checked.at = Date.now() / 1000;
      this.files = this.checked.files;
    } catch (e) {
      if (!quiet) toastError(e);
    } finally {
      this.busy = false;
      $('#pk-refresh').disabled = false;
      this.body.classList.remove('loading');
    }
    this.badge();
    this.render();
  }

  /** The tab's badge: outdated packages, red when a major version is behind. */
  badge() {
    const b = $('#pk-count');
    const s = this.checked?.summary;
    b.hidden = !s?.outdated;
    if (!s) return;
    b.textContent = s.outdated;
    b.classList.toggle('warn', !!s.major);
    b.title = tn(s.outdated, '{n} package has a newer version', '{n} packages have a newer version');
  }

  render() {
    if (!this.consent) return this.renderIntro();
    const q = $('#pk-filter').value.trim().toLowerCase();
    for (const b of document.querySelectorAll('#pk-show button')) b.classList.toggle('active', b.dataset.show === this.show_);
    $('#pk-summary').replaceChildren(...this.summary());
    if (!this.checked) {
      this.body.replaceChildren(el('div', { class: 'empty', text: this.busy ? t('Looking up the newest versions…') : t('Not checked yet.') }));
      return;
    }
    const now = Date.now() / 1000;
    const sections = [];
    for (const f of this.files) {
      const rows = f.packages.filter((p) => (!q || p.name.toLowerCase().includes(q))
        && (this.show_ === 'all' || ['major', 'minor', 'patch'].includes(p.update)));
      const age = f.changed ? now - f.changed : 0;
      const safe = f.packages.filter((p) => p.command && p.update !== 'major');
      sections.push(el('section', { class: 'pk-file' },
        el('div', { class: 'pk-head' },
          el('strong', { text: f.path }),
          el('span', { class: 'chip-s', text: f.tool }),
          f.changed ? el('span', { class: 'muted' + (age > YEAR ? ' pk-old' : ''), title: age > YEAR ? t('Not changed for over a year') : '', text: t('changed {time}', { time: fmtRelative(f.changed) }) }) : null,
          el('div', { class: 'spacer' }),
          safe.length ? el('button', { class: 'small', title: t('Commands for all patch and minor updates'), onclick: () => copy(safe.map((p) => p.command).join('\n')) }, t('Copy safe updates')) : null),
        f.note ? el('div', { class: 'muted pk-note', text: f.note }) : null,
        rows.length ? el('table', { class: 'pk-table' }, el('tbody', null, ...rows.map((p) => this.row(p))))
          : el('div', { class: 'muted pk-note', text: this.show_ === 'all' ? t('No packages match.') : t('Everything is up to date.') })));
    }
    this.body.replaceChildren(...sections);
  }

  summary() {
    const s = this.checked?.summary;
    if (!s) return [el('span', { class: 'muted', text: tn(this.files.length, '{n} package file', '{n} package files') })];
    const state = s.major ? ['warn', t('Outdated')] : s.outdated ? ['ok-muted', t('Updates available')] : ['ok', t('Up to date')];
    const parts = [tn(s.checked || 0, '{n} package checked', '{n} packages checked')];
    if (s.outdated) parts.push(tn(s.outdated, '{n} outdated', '{n} outdated'));
    for (const k of ['major', 'minor', 'patch']) if (s[k]) parts.push(`${s[k]} ${KIND()[k]}`);
    if (s.skipped) parts.push(tn(s.skipped, '{n} skipped', '{n} skipped'));
    return [el('span', { class: `pred ${state[0]}` }, el('span', { class: 'pred-dot' }), state[1]),
      el('span', { class: 'muted', text: parts.join(' · ') })];
  }

  row(p) {
    const kind = p.skip ? null : p.error ? 'unknown' : p.update;
    return el('tr', { class: kind ? 'u-' + kind : 'skipped' },
      el('td', { class: 'pk-name' },
        el('a', { href: p.url || '#', text: p.name, onclick: (e) => { e.preventDefault(); if (p.url) openExternal(p.url); } }),
        p.dev ? el('span', { class: 'chip-s', text: t('dev') }) : null,
        p.catalog ? el('span', { class: 'chip-s', title: t('The version is set in pnpm-workspace.yaml'), text: p.catalog === 'default' ? 'catalog' : 'catalog: ' + p.catalog }) : null),
      el('td', { class: 'pk-ver', title: p.spec, text: p.current || p.spec || '—' }),
      el('td', { class: 'pk-arrow', text: p.latest && (p.command || p.edit) ? '→' : '' }),
      el('td', { class: 'pk-ver', text: p.command || p.edit ? p.latest : '' }),
      el('td', null, p.skip ? el('span', { class: 'muted', text: SKIP()[p.skip] || p.skip })
        : p.error ? el('span', { class: 'muted', title: p.error, text: t('not found') })
        : el('span', { class: 'chip-s u-' + p.update, text: KIND()[p.update] || p.update })),
      el('td', { class: 'pk-cmd' }, p.command ? el('button', { class: 'small', title: p.command, onclick: () => copy(p.command) }, t('Copy command'))
        : p.edit && p.update !== 'none' && !p.error ? this.editButton(p) : null));
  }

  /** A catalog version lives in pnpm-workspace.yaml: open it at that line. */
  editButton(p) {
    const [file, line] = [p.edit.slice(0, p.edit.lastIndexOf(':')), Number(p.edit.slice(p.edit.lastIndexOf(':') + 1))];
    const spec = (p.spec.match(/^[\^~>=<]*/)?.[0] || '') + p.latest;
    return el('button', {
      class: 'small',
      title: t('Change it to {spec} in {file}, line {line}', { spec: `${p.name}: ${spec}`, file, line }),
      onclick: () => { copy(spec); this.app.edit(file, line); },
    }, t('Edit catalog'));
  }

  renderIntro() {
    const names = this.files.map((f) => f.path);
    $('#pk-summary').replaceChildren(el('span', { class: 'muted', text: tn(this.files.length, '{n} package file', '{n} package files') }));
    this.body.replaceChildren(el('div', { class: 'pk-intro' },
      el('h3', { text: t('Check your packages for newer versions') }),
      el('p', { text: t('Found: {files}', { files: names.slice(0, 6).join(', ') + (names.length > 6 ? ' …' : '') }) }),
      el('p', { class: 'muted', text: t('canopy sends only package names to npm, the Go module proxy and PyPI. Private and local packages are never looked up.') }),
      el('button', { class: 'primary', onclick: async () => {
        try { await api('packages/settings', { consent: true }); } catch (e) { return toastError(e); }
        this.consent = true;
        this.check(false);
      } }, t('Check for updates'))));
  }
}
