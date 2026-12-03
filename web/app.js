// App shell: top bar, tabs, branches, stash, remotes and refresh.
import { api, qs, el, $, run, dialog, confirm, menuBelow, popoverBelow, hideMenu, fmtRelative, toast, toastError, initSplitters, fmtDate, eventsURL, versionText, embedded, hostTheme } from './util.js';
import { HistoryView } from './history.js';
import { ChangesView } from './changes.js';
import { BranchesView } from './branches.js';
import { InsightsView } from './insights.js';
import { InspectView } from './inspect.js';
import { Updater } from './updater.js';
import { parseDiff, renderDiff } from './diffview.js';
import { showPicker } from './picker.js';
import { hydrateIcons, icon } from './icons.js';
import { openPalette } from './palette.js';
import { t, tn, lang, LANGUAGES, setLanguage, chosenLanguage, keys } from './i18n.js';
import { openCleanup } from './cleanup.js';
import { mergeDialog, rebasePlanner, rebaseBranchDialog } from './merge.js';
import { suggestMessage } from './commitmsg.js';
import { PackagesView } from './packages.js';
import { EditorView } from './editor.js';
import { CompareView } from './compare.js';
import { remotesDialog, webLinks, openWeb } from './remotes.js';

// last part of a folder path, for Windows and Unix paths
const folderName = (p) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop();
const REMOTE_DEFAULTS = { remote: '', prune: true, pruneTags: false, tags: false, mode: '', autostash: false };

const THEMES = ['system', 'light', 'dark'];
const themeName = (th) => ({ system: t('System'), light: t('Light'), dark: t('Dark') }[th] || th);

/** Put a node where {name} is in a translated text. */
function withNode(text, name, node) {
  const i = text.indexOf(`{${name}}`);
  return i < 0 ? [text] : [text.slice(0, i), node, text.slice(i + name.length + 2)];
}

class App {
  constructor() {
    this.info = {};
    this.refs = [];
    this.refsByHash = new Map();
    this.status = [];
    this.history = new HistoryView(this);
    this.changes = new ChangesView(this);
    this.branches = new BranchesView(this);
    this.insights = new InsightsView(this);
    this.packages = new PackagesView(this);
    this.compare = new CompareView(this);
    this.editor = new EditorView(this);
    this.inspector = new InspectView(this);
    this.updater = new Updater(this);
    setTimeout(() => { if (this.updater.auto) this.updater.check(); }, 1500);
    this.sig = '';

    document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => this.showTab(b.dataset.tab)));
    $('#refresh-btn').onclick = () => this.refreshAll();
    hydrateIcons();
    this.applyTheme(embedded && hostTheme ? hostTheme : this.savedTheme());
    // the editor tells us when its theme changes
    addEventListener('message', (e) => {
      if (e.source === window.parent && e.data?.type === 'canopy-theme') {
        this.applyTheme(e.data.theme);
        this.history.render();
      }
    });
    $('#branch-btn').onclick = () => this.branchMenu();
    $('#repo-btn').onclick = () => this.repoMenu();
    $('#palette-btn').onclick = () => this.palette();
    $('#theme-btn').onclick = () => this.cycleTheme();
    $('#help-btn').onclick = () => this.shortcuts();
    $('#remote-opts').onclick = () => this.remoteOptions();
    $('#cleanup-btn').onclick = () => openCleanup(this);
    $('#stash-btn').onclick = () => this.stashMenu();
    $('#go-head').onclick = () => this.goHead();
    document.querySelectorAll('[data-remote]').forEach((b) => (b.onclick = () => this.remote(b.dataset.remote)));

    addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName);
      const k = e.key.toLowerCase();
      if (e.key === 'F5' || (mod && k === 'r')) { e.preventDefault(); this.refreshAll(); }
      else if (mod && (k === 'k' || (k === 'p' && !e.shiftKey))) { e.preventDefault(); this.palette(); }
      else if (mod && k === 'o') { e.preventDefault(); this.openRepoDialog(); }
      else if (mod && k === 'b') { e.preventDefault(); this.branchPalette(); }
      else if (e.altKey && e.key === '1') this.showTab('history');
      else if (e.altKey && e.key === '2') this.showTab('changes');
      else if (e.altKey && e.key === '3') this.showTab('branches');
      else if (e.altKey && e.key === '4') this.showTab('insights');
      else if (e.altKey && e.key === '5') this.showTab('inspect');
      else if (e.altKey && e.key === '6' && !$('[data-tab=packages]').hidden) this.showTab('packages');
      else if (e.altKey && e.key === '8' && !$('[data-tab=compare]').hidden) this.showTab('compare');
      else if (e.altKey && e.key === '7') this.showTab('editor');
      else if (mod && k === 's' && this.tab === 'editor' && !e.defaultPrevented) { e.preventDefault(); this.editor.save(); }
      else if (e.key === '?' && !typing && !mod) { e.preventDefault(); this.shortcuts(); }
      else if (k === 'h' && !typing && !mod && !e.altKey && !document.querySelector('#dlg[open]')) { e.preventDefault(); this.goHead(); }
    });
    // pick up changes made outside canopy
    addEventListener('focus', () => this.refreshQuiet());
    setInterval(() => { if (document.visibilityState === 'visible' && document.hasFocus()) this.refreshQuiet(); }, 8000);
    initSplitters();
    this.connect();
  }

  // The open event stream tells the server this tab is alive; the server
  // stops shortly after the last tab closes. If the server is gone, say so.
  connect() {
    const es = new EventSource(eventsURL());
    let lostTimer = 0;
    es.addEventListener('hello', () => {
      clearTimeout(lostTimer);
      if (this.lost) { this.lost = false; $('#lost-banner')?.remove(); this.refreshAll(); }
    });
    es.onerror = () => {
      clearTimeout(lostTimer);
      lostTimer = setTimeout(() => {
        if (es.readyState === EventSource.OPEN || this.lost || this.updating) return;
        this.lost = true;
        document.body.append(el('div', { id: 'lost-banner' },
          el('strong', { text: t('canopy has stopped.') + ' ' }),
          ...(embedded ? [t('Close this tab and open canopy again from the canopy icon in the Activity Bar.')]
            : withNode(t('Start it again (double-click git-canopy, or run {cmd}) to continue.'), 'cmd', el('code', { text: 'git canopy' })))));
      }, 3000);
    };
  }

  showTab(name) {
    document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    if (name === 'history') { this.history.render(); this.history.list.focus(); }
    if (name === 'branches') this.branches.load();
    if (name === 'insights') this.insights.load();
    if (name === 'inspect') this.inspector.show();
    if (name === 'packages') this.packages.show();
    this.tab = name;
    if (name === 'editor') this.editor.show();
  }

  /** Open the file inspector on a file, optionally at one commit. */
  inspect(path, h) {
    this.showTab('inspect');
    this.inspector.open(path, h);
  }

  /** Changes with this file selected. */
  showChanges(path) {
    this.showTab('changes');
    const f = this.changes.find('unstaged', path) || this.changes.find('staged', path);
    if (f) this.changes.select(f);
  }

  /** The editor on a file, optionally at a line. */
  edit(path, line) { this.editor.openFile(path, line); }

  fileHistory(path) {
    $('#path-filter').value = path;
    this.showTab('history');
    this.history.reload();
  }

  // ---------- loading ----------

  // Returns whether the history needs a reload, or null when no repository
  // is open (the picker is shown instead).
  async loadMeta() {
    const first = await api('info');
    if (first.noRepo) {
      this.info = first;
      document.title = 'canopy';
      if (!$('#picker')) showPicker({ version: versionText(first) });
      return null;
    }
    const [info, refs, status] = await Promise.all([api('info'), api('refs'), api('status')]);
    this.info = info;
    this.refs = refs;
    this.refsByHash = new Map();
    const order = { head: 0, remote: 1, tag: 2 };
    for (const r of [...refs].sort((a, b) => order[a.type] - order[b.type] || a.short.localeCompare(b.short))) {
      if (!this.refsByHash.has(r.hash)) this.refsByHash.set(r.hash, []);
      this.refsByHash.get(r.hash).push(r);
    }
    this.status = status;
    api('remotes').then((r) => { this.remotes = r; }).catch(() => { this.remotes = []; });
    this.renderTop();
    // a signature of everything the history depends on
    const unstaged = status.some((f) => f.y !== ' ' || f.x === '?');
    const staged = status.some((f) => f.x !== ' ' && f.x !== '?');
    const sig = JSON.stringify([info.head, info.branch, refs.map((r) => r.name + r.hash), unstaged, staged]);
    const changed = sig !== this.sig;
    this.sig = sig;
    return changed;
  }

  async refreshAll() {
    try {
      if ((await this.loadMeta()) === null) return;
      this.changes.update(this.status);
      if (this.tab === 'branches') this.branches.load();
      this.insights.invalidate();
      this.editor.paths = null;
      if (this.tab === 'editor') this.editor.show();
      if (this.tab === 'insights') this.insights.load();
      await this.history.reload();
    } catch (e) { toastError(e); }
  }

  async refreshStatus() {
    try {
      const changed = await this.loadMeta();
      if (changed === null) return;
      this.changes.update(this.status);
      if (changed) await this.history.reload();
    } catch (e) { toastError(e); }
  }

  async refreshQuiet() {
    if (this.refreshing || document.body.classList.contains('busy') || $('#dlg').open) return;
    this.refreshing = true;
    try {
      if (this.info.noRepo) return;
      const before = JSON.stringify(this.status);
      const changed = await this.loadMeta();
      if (changed === null) return;
      if (JSON.stringify(this.status) !== before) {
        this.changes.update(this.status);
        if (this.tab === 'editor') { this.editor.renderTree(); this.editor.checkDisk(); }
      }
      if (changed) {
        if (this.tab === 'branches') this.branches.load();
        await this.history.reload();
      }
    } catch { /* server gone; the next action shows the error */ }
    finally { this.refreshing = false; }
  }

  renderTop() {
    const i = this.info;
    document.title = `${i.name} — canopy`;
    $('#repo-name').textContent = i.name;
    $('#repo-name').title = i.root;
    if (i.root !== this.pkgRoot) { this.pkgRoot = i.root; this.packages.probe(); this.editor.paths = null; }
    $('#repo-btn').title = `${i.path || i.root}\n${t('Switch repository (Ctrl+O)')}`;
    $('.brand').title = versionText(i);
    this.renderTracking();
    this.renderRemoteTitles();
    $('#branch-name').textContent = i.branch || (i.head ? t('detached at {hash}', { hash: i.head.slice(0, 8) }) : t('no commits'));
    const n = this.status.length;
    const badge = $('#changes-count');
    badge.hidden = !n;
    badge.textContent = n;
    const hasRemote = (i.remotes || []).length > 0;
    document.querySelectorAll('[data-remote]').forEach((b) => (b.disabled = !hasRemote));

    const banner = $('#state-banner');
    if (!i.state) { banner.hidden = true; return; }
    const label = { merge: t('Merge in progress'), rebase: t('Rebase in progress'), 'cherry-pick': t('Cherry-pick in progress'), revert: t('Revert in progress') }[i.state];
    const actionName = { continue: t('Continue'), skip: t('Skip commit'), abort: t('Abort') };
    const abortText = { merge: t('Abort the merge and go back to where you started?'), rebase: t('Abort the rebase and go back to where you started?'), 'cherry-pick': t('Abort the cherry-pick and go back to where you started?'), revert: t('Abort the revert and go back to where you started?') }[i.state];
    const conflicts = this.status.filter((f) => ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(f.x + f.y)).length;
    const seq = (action) => run(() => api('sequencer', { op: i.state, action }), { ok: t('{state}: {action}', { state: label, action: actionName[action] }) }).then(() => this.refreshAll());
    banner.replaceChildren(...[
      el('span', { text: `${label}.` }),
      el('span', { class: 'muted', text: conflicts ? tn(conflicts, '{n} file in conflict. Resolve it in Changes, then continue.', '{n} files in conflict. Resolve them in Changes, then continue.') : t('No conflicts left.') }),
      el('div', { class: 'spacer' }),
      el('button', { class: 'primary', disabled: conflicts > 0, onclick: () => seq('continue') }, i.state === 'merge' ? t('Commit merge') : t('Continue')),
      i.state === 'rebase' ? el('button', { onclick: () => seq('skip') }, t('Skip commit')) : null,
      el('button', { class: 'danger', onclick: async () => { if (await confirm(t('Abort'), abortText, t('Abort'))) seq('abort'); } }, t('Abort')),
    ].filter(Boolean));
    banner.hidden = false;
  }

  async repoMenu() {
    let recent = [];
    try { recent = await api('recent'); } catch { /* none */ }
    const others = recent.filter((r) => r.path.replace(/\\/g, '/') !== this.info.root);
    menuBelow($('#repo-btn'), [
      { header: this.info.path || this.info.root },
      { label: t('Open another repository…'), hint: keys('Ctrl+O'), action: () => this.openRepoDialog() },
      { label: t('Open from a URL…'), action: () => showPicker({ cancellable: true, focusUrl: true, version: versionText(this.info) }) },
      { label: t('Remotes…'), action: () => remotesDialog(this) },
      this.web() ? { label: t('Open on {site}', { site: this.web().name }), action: () => openWeb(this.web().repo) } : null,
      this.info.cached ? { label: t('Delete this cached copy'), danger: true, action: async () => {
        if (await confirm(t('Delete cached copy'), t('Delete the local copy that was cloned from the URL? You can open the URL again any time.'), t('Delete'))) {
          await run(() => api('clone/drop', {}), { ok: t('Deleted') });
          location.reload();
        }
      } } : null,
      others.length ? '-' : null,
      others.length ? { header: t('Recent repositories') } : null,
      ...others.map((r) => ({ label: r.name, hint: r.path, action: () => this.switchRepo(r.path) })),
      '-',
      { header: versionText(this.info) },
      { label: t('Check for updates'), action: () => this.updater.check({ force: true, quiet: false }) },
      { label: this.updater.auto ? t('Check automatically: on') : t('Check automatically: off'), action: () => { this.updater.auto = !this.updater.auto; } },
      { label: t('Language'), hint: chosenLanguage() ? LANGUAGES[lang] : `${t('Automatic')} · ${LANGUAGES[lang]}`, action: () => this.languageMenu() },
    ]);
  }

  /** Pick the language of canopy; the page reloads in it. */
  languageMenu() {
    const chosen = chosenLanguage();
    const mark = (on, text) => (on ? '✓ ' : '   ') + text;
    menuBelow($('#repo-btn'), [
      { header: t('Language') },
      { label: mark(!chosen, t('Automatic')), hint: t('Browser or editor language'), action: () => setLanguage('') },
      '-',
      ...Object.entries(LANGUAGES).map(([code, name]) => ({ label: mark(chosen === code, name), action: () => setLanguage(code) })),
    ]);
  }

  openRepoDialog() { showPicker({ cancellable: !this.info.noRepo, version: versionText(this.info) }); }

  /** Web links of the main remote (origin, or the first with a web page). */
  web() {
    const list = this.remotes || [];
    return webLinks(list.find((r) => r.name === 'origin' && r.web) || list.find((r) => r.web));
  }

  async switchRepo(path) {
    if (!(await this.editor.leave())) return;
    try { await api('open', { path }); this.editor.open.clear(); location.reload(); } catch (e) { toastError(e); }
  }

  // Ahead/behind of the current branch, from "[ahead 1, behind 2]".
  renderTracking() {
    const cur = this.refs.find((r) => r.type === 'head' && r.short === this.info.branch);
    const tr = cur?.track || '';
    const ahead = +(/ahead (\d+)/.exec(tr)?.[1] || 0);
    const behind = +(/behind (\d+)/.exec(tr)?.[1] || 0);
    $('#track').textContent = cur?.upstream ? (tr === '[gone]' ? t('upstream gone') : [ahead && `↑${ahead}`, behind && `↓${behind}`].filter(Boolean).join(' ')) : '';
    $('#track').title = cur?.upstream ? t('Tracks {upstream}', { upstream: cur.upstream }) : t('No upstream branch');
    const set = (id, n, title, fallback) => {
      const b = $(id);
      b.hidden = !n;
      b.textContent = n;
      b.parentElement.title = n ? title : (b.parentElement.dataset.base || fallback);
    };
    set('#ahead', ahead, tn(ahead, '{n} commit to push', '{n} commits to push'), t('Push the current branch'));
    set('#behind', behind, tn(behind, '{n} commit to pull', '{n} commits to pull'), t('Pull the current branch'));
  }

  // ---------- fetch & pull options ----------

  remoteOpts() {
    try { return { ...REMOTE_DEFAULTS, ...JSON.parse(localStorage.getItem('canopy-remote') || '{}') }; } catch { return { ...REMOTE_DEFAULTS }; }
  }

  fetchLabel() {
    const o = this.remoteOpts();
    return ['git fetch', o.remote || '--all', (o.prune || o.pruneTags) && '-p', o.pruneTags && '-P', o.tags && '--tags'].filter(Boolean).join(' ');
  }

  renderRemoteTitles() {
    const o = this.remoteOpts();
    document.querySelector('[data-remote=fetch]').title = t('Fetch: {command}', { command: this.fetchLabel() });
    document.querySelector('[data-remote=pull]').dataset.base = t('Pull: {command}', { command: `git pull${o.mode ? ' --' + (o.mode === 'merge' ? 'no-rebase' : o.mode) : ''}${o.autostash ? ' --autostash' : ''}` });
  }

  async remoteOptions() {
    const o = this.remoteOpts();
    const remotes = this.info.remotes || [];
    const select = el('select', null,
      el('option', { value: '', text: t('All remotes (--all)') }),
      ...remotes.map((r) => el('option', { value: r, text: r })));
    select.value = remotes.includes(o.remote) ? o.remote : '';
    const box = (checked, label, hint) => {
      const i = el('input', { type: 'checkbox', checked });
      return [i, el('label', { class: 'check opt' }, i, el('span', null, label, el('span', { class: 'muted', text: '  ' + hint })))];
    };
    const [prune, pruneEl] = box(o.prune, t('Prune'), t('-p: remove remote branches deleted on the server'));
    const [pruneTags, pruneTagsEl] = box(o.pruneTags, t('Prune tags'), t('-P: remove local tags that are gone on the remote'));
    const [tags, tagsEl] = box(o.tags, t('All tags'), t('--tags: fetch every tag'));
    const mode = el('select', null,
      el('option', { value: '', text: t('Git default (pull.rebase setting)') }),
      el('option', { value: 'merge', text: t('Merge (--no-rebase)') }),
      el('option', { value: 'rebase', text: t('Rebase (--rebase)') }),
      el('option', { value: 'ff-only', text: t('Fast-forward only (--ff-only)') }));
    mode.value = o.mode;
    const [autostash, autostashEl] = box(o.autostash, t('Autostash'), t('--autostash: stash local changes around the pull'));
    const preview = el('code', { class: 'cmd-preview' });
    const values = () => ({ remote: select.value, prune: prune.checked, pruneTags: pruneTags.checked, tags: tags.checked, mode: mode.value, autostash: autostash.checked });
    const update = () => {
      const v = values();
      preview.textContent = ['git fetch', v.remote || '--all', (v.prune || v.pruneTags) && '-p', v.pruneTags && '-P', v.tags && '--tags'].filter(Boolean).join(' ')
        + '\n' + ['git pull', v.mode && (v.mode === 'merge' ? '--no-rebase' : '--' + v.mode), v.autostash && '--autostash'].filter(Boolean).join(' ');
    };
    const body = el('div', { class: 'opts', oninput: update, onchange: update },
      el('h4', { text: t('Fetch') }),
      el('label', { class: 'field' }, el('span', { text: t('Fetch from') }), select),
      pruneEl, pruneTagsEl, tagsEl,
      el('h4', { text: t('Pull') }),
      el('label', { class: 'field' }, el('span', { text: t('How to combine') }), mode),
      autostashEl,
      el('h4', { text: t('Commands') }),
      preview);
    update();
    const v = await dialog({
      title: t('Fetch and pull options'), body, ok: t('Save'), cancel: t('Cancel'),
      extra: [{ label: t('Remotes…'), action: 'remotes' }, { label: t('Save and fetch'), action: 'fetch' }],
    });
    if (!v) return;
    if (v._action === 'remotes') return remotesDialog(this);
    try { localStorage.setItem('canopy-remote', JSON.stringify(values())); } catch { /* ignore */ }
    this.renderRemoteTitles();
    if (v._action === 'fetch') this.remote('fetch');
    else toast(t('Saved. Fetch now runs: {command}', { command: this.fetchLabel() }));
  }

  // Push asks where to: the remote and the branch there, filled in from
  // the upstream (or the same name), so Enter pushes as usual.
  async pushDialog() {
    const branch = this.info.branch || '';
    const head = this.refs.find((r) => r.type === 'head' && r.short === branch);
    const remotes = this.info.remotes || [];
    if (!remotes.length) return {};
    let remote = remotes.includes('origin') ? 'origin' : remotes[0];
    let to = branch;
    const up = head?.upstream || '';
    const upRemote = remotes.find((r) => up.startsWith(r + '/'));
    if (upRemote) { remote = upRemote; to = up.slice(upRemote.length + 1); }

    const select = el('select', null, ...remotes.map((r) => el('option', { value: r, text: r })));
    select.value = remote;
    const list = el('datalist', { id: 'push-branches' });
    const input = el('input', { type: 'text', value: to, list: 'push-branches', spellcheck: 'false', required: true });
    const box = (checked, label) => { const i = el('input', { type: 'checkbox', checked }); return [i, el('label', { class: 'check opt' }, i, el('span', { text: label }))]; };
    const [track, trackEl] = box(!up, t('Track it (-u): later pushes and pulls use this branch'));
    const [force, forceEl] = box(false, t('Overwrite if it moved (--force-with-lease)'));
    const preview = el('code', { class: 'cmd-preview' });
    const update = () => {
      const r = select.value;
      list.replaceChildren(...this.refs.filter((x) => x.type === 'remote' && x.short.startsWith(r + '/'))
        .map((x) => el('option', { value: x.short.slice(r.length + 1) })));
      preview.textContent = ['git push', track.checked && '-u', force.checked && '--force-with-lease', r, 'HEAD:' + (input.value.trim() || '…')].filter(Boolean).join(' ');
    };
    const body = el('div', { class: 'opts', oninput: update, onchange: update },
      el('label', { class: 'field' }, el('span', { text: t('Remote') }), select),
      el('label', { class: 'field' }, el('span', { text: t('Branch there') }), input, list),
      trackEl, forceEl, preview);
    update();
    setTimeout(() => { input.focus(); input.select(); });
    const v = await dialog({ title: branch ? t('Push {branch}', { branch }) : t('Push'), body, ok: t('Push') });
    if (!v || !input.value.trim()) return null;
    return { remote: select.value, to: input.value.trim(), track: track.checked, force: force.checked };
  }

  // ---------- theme ----------

  savedTheme() {
    try { return localStorage.getItem('canopy-theme') || 'system'; } catch { return 'system'; }
  }

  applyTheme(th) {
    if (th === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = th;
    const b = $('#theme-btn');
    b.innerHTML = icon({ system: 'auto', light: 'sun', dark: 'moon' }[th], 16);
    b.title = t('Theme: {name} (click to change)', { name: themeName(th) });
    this.theme = th;
  }

  cycleTheme() {
    const th = THEMES[(THEMES.indexOf(this.theme) + 1) % THEMES.length];
    try { localStorage.setItem('canopy-theme', th); } catch { /* ignore */ }
    this.applyTheme(th);
    this.history.render(); // graph colours follow the theme
  }

  // ---------- palette & shortcuts ----------

  palette(initial = '') {
    const branch = this.info.branch;
    const act = (label, ico, hint, runFn) => ({ group: t('Actions'), icon: ico, label, hint, run: runFn });
    const items = [
      act(t('Go to History'), 'history', 'Alt+1', () => this.showTab('history')),
      act(t('Go to Changes'), 'changes', 'Alt+2', () => this.showTab('changes')),
      act(t('Go to Branches and worktrees'), 'branch', 'Alt+3', () => this.showTab('branches')),
      act(t('Go to Insights: repository metrics'), 'chart', 'Alt+4', () => this.showTab('insights')),
      ...($('[data-tab=packages]').hidden ? [] : [act(t('Go to Packages: newer versions'), 'package', 'Alt+6', () => this.showTab('packages'))]),
      act(t('Edit a file'), 'edit', 'Alt+7', () => { this.showTab('editor'); setTimeout(() => $('#ed-filter').focus(), 50); }),
      act(t('Inspect a file: who changed it, when and why'), 'inspect', 'Alt+5', () => { this.showTab('inspect'); setTimeout(() => $('#in-file').focus(), 50); }),
      act(t('Add worktree…'), 'folder', '', () => { this.showTab('branches'); this.branches.addWorktree(); }),
      act(t('Commit staged changes'), 'commit', keys('Ctrl+Enter'), () => { this.showTab('changes'); $('#commit-msg').focus(); }),
      act(t('Amend last commit'), 'commit', '', () => this.amendLast()),
      act(t('Commit message templates…'), 'commit', '', () => { this.showTab('changes'); $('#msg-btn').click(); }),
      act(t('Suggest a commit message with AI'), 'commit', '', () => { this.showTab('changes'); suggestMessage(this.changes); }),
      act(t('Fetch'), 'fetch', this.fetchLabel(), () => this.remote('fetch')),
      act(t('Fetch and pull options…'), 'sliders', '', () => this.remoteOptions()),
      act(t('Clean up: prune, delete merged branches, purge…'), 'broom', '', () => openCleanup(this)),
      act(t('Pull'), 'pull', '', () => this.remote('pull')),
      act(t('Push'), 'push', '', () => this.remote('push')),
      act(t('New branch…'), 'branch', '', () => this.createBranch('HEAD')),
      act(t('Rebase current branch…'), 'branch', '', () => rebasePlanner(this, this.branches.base || 'main')),
      act(t('Rebase if no conflicts…'), 'branch', '', () => this.rebaseBranch(branch, this.branches.base || 'main')),
      act(t('Switch branch…'), 'branch', keys('Ctrl+B'), () => this.branchPalette()),
      act(t('Go to the current commit'), 'target', 'H', () => this.goHead()),
      act(t('Stash changes…'), 'stash', '', () => this.stashPush()),
      act(t('Show stashes'), 'stash', '', () => this.stashMenu()),
      act(t('Open repository…'), 'open', keys('Ctrl+O'), () => this.openRepoDialog()),
      act(t('Open repository from a URL…'), 'fetch', '', () => showPicker({ cancellable: true, focusUrl: true, version: versionText(this.info) })),
      act(t('Remotes…'), 'fetch', '', () => remotesDialog(this)),
      act(t('Refresh'), 'refresh', 'F5', () => this.refreshAll()),
      act(t('Change theme'), 'auto', themeName(this.theme), () => this.cycleTheme()),
      act(t('Language…'), 'chevron', LANGUAGES[lang], () => this.languageMenu()),
      act(t('Keyboard shortcuts'), 'keyboard', '?', () => this.shortcuts()),
      act(t('Check for updates'), 'pull', '', () => this.updater.check({ force: true, quiet: false })),
    ];
    for (const r of this.refs.filter((x) => x.type === 'head' && x.short !== branch)) {
      items.push({ group: t('Branches'), icon: 'branch', label: t('Switch to {branch}', { branch: r.short }), hint: r.track || '', run: () => this.checkout(r.short) });
    }
    for (const r of this.refs.filter((x) => x.type === 'remote')) {
      items.push({ group: t('Remote branches'), icon: 'branch', label: t('Check out {branch}', { branch: r.short }), searchOnly: true, run: () => this.checkoutRemote(r) });
    }
    for (const r of this.recentCache || []) {
      if (r.path.replace(/\\/g, '/') === this.info.root) continue;
      items.push({ group: t('Repositories'), icon: 'repo', label: t('Open {name}', { name: r.name }), hint: r.path, run: () => this.switchRepo(r.path) });
    }
    for (const p of this.inspector.files?.paths || []) {
      items.push({ group: t('Files'), icon: 'inspect', label: t('Inspect {path}', { path: p }), searchOnly: true, run: () => this.inspect(p) });
    }
    this.inspector.loadFiles();
    for (const c of this.history.commits.slice(0, 5000)) {
      if (c.pseudo) continue;
      items.push({ group: t('Commits'), icon: 'commit', label: c.s, hint: `${c.h.slice(0, 8)} · ${c.an}`, searchOnly: true, run: () => { this.showTab('history'); this.history.jump(c.h); } });
    }
    openPalette(() => items, { initial });
    api('recent').then((r) => { this.recentCache = r; }).catch(() => {});
  }

  branchPalette() {
    const branch = this.info.branch;
    const items = [{ group: t('Branches'), icon: 'plus', label: t('New branch…'), run: () => this.createBranch('HEAD') }];
    for (const r of this.refs.filter((x) => x.type === 'head' && !x.worktree)) {
      items.push({ group: t('Branches'), icon: r.short === branch ? 'check' : 'branch', label: r.short, hint: r.short === branch ? t('current') : r.track || '', run: () => r.short !== branch && this.checkout(r.short) });
    }
    for (const r of this.refs.filter((x) => x.type === 'head' && x.worktree)) {
      items.push({ group: t('Worktrees'), icon: 'folder', label: r.short, hint: folderName(r.worktree), run: () => this.openWorktree(r) });
    }
    for (const r of this.refs.filter((x) => x.type === 'remote')) {
      items.push({ group: t('Remote branches'), icon: 'branch', label: r.short, run: () => this.checkoutRemote(r) });
    }
    openPalette(() => items, { placeholder: t('Switch to branch…') });
  }

  /** History, scrolled to the commit you are on. */
  goHead() {
    this.showTab('history');
    this.history.goHead();
  }

  shortcuts() {
    const row = (k, d) => [el('kbd', { text: k }), el('span', { text: d })];
    const body = el('div', { class: 'keys', style: 'padding:12px 14px' },
      el('h4', { text: t('Everywhere') }),
      ...row(keys('Ctrl K'), t('Search actions, branches, repositories and commits')),
      ...row(keys('Ctrl O'), t('Open another repository')),
      ...row(keys('Ctrl B'), t('Switch branch')),
      ...row('Alt 1 – 8', t('History · Changes · Branches · Insights · Inspect · Packages · Editor · Compare')),
      ...row('F5', t('Refresh')),
      ...row('?', t('This list')),
      el('h4', { text: t('History') }),
      ...row(t('↑ ↓  or  j k'), t('Previous / next commit')),
      ...row('H', t('Go to the current commit')),
      ...row('/', t('Find a commit')),
      ...row('n / N', t('Next / previous match')),
      ...row(t('Right-click'), t('Commit or branch actions')),
      el('h4', { text: t('Changes') }),
      ...row(t('Enter / double-click'), t('Stage or unstage the file')),
      ...row(t('Click, drag, Shift+click'), t('Pick lines in the diff')),
      ...row(keys('Ctrl Enter'), t('Commit')),
      el('h4', { text: t('Editor') }),
      ...row(keys('Ctrl S'), t('Save')),
      ...row(keys('Ctrl P'), t('Go to file')),
      ...row(keys('Ctrl F') + ' / ' + keys('Ctrl H'), t('Find / replace')),
      ...row(keys('Ctrl G'), t('Go to line')),
      ...row(keys('Ctrl /'), t('Comment lines')),
      ...row(t('Alt ↑ ↓'), t('Move lines')),
      ...row(keys('Ctrl Shift D'), t('Duplicate lines')),
      ...row(t('Tab / Shift+Tab'), t('Indent / outdent')));
    dialog({ title: t('Keyboard shortcuts'), body, ok: t('Close'), cancel: null });
  }

  // ---------- branches ----------

  // The branch button: find a branch by name, sorted by newest commit or
  // by name, then check it out (Enter or click).
  branchMenu() {
    const branch = this.info.branch;
    let sort = 'recent';
    try { sort = localStorage.getItem('canopy-branch-sort') || 'recent'; } catch { /* ignore */ }
    const find = el('input', { type: 'search', class: 'bp-find', placeholder: t('Find a branch…'), spellcheck: 'false' });
    const seg = el('span', { class: 'seg-ctl mini' });
    const list = el('div', { class: 'bp-list' });
    let rows = [];
    let active = 0;
    const setActive = (i) => {
      rows[active]?.el.classList.remove('on');
      active = Math.max(0, Math.min(rows.length - 1, i));
      rows[active]?.el.classList.add('on');
      rows[active]?.el.scrollIntoView({ block: 'nearest' });
    };
    const pick = (r) => { hideMenu(); r.run(); };
    const draw = () => {
      const q = find.value.trim().toLowerCase();
      const order = sort === 'name'
        ? (a, b) => a.short.localeCompare(b.short, undefined, { numeric: true })
        : (a, b) => (b.date || 0) - (a.date || 0) || a.short.localeCompare(b.short);
      const match = (r) => !q || r.short.toLowerCase().includes(q);
      const groups = [
        [t('Local branches'), this.refs.filter((r) => r.type === 'head' && !r.worktree), (r) => () => r.short !== branch && this.checkout(r.short)],
        [t('In other worktrees'), this.refs.filter((r) => r.type === 'head' && r.worktree), (r) => () => this.openWorktree(r)],
        [t('Remote branches'), this.refs.filter((r) => r.type === 'remote'), (r) => () => this.checkoutRemote(r)],
      ];
      list.replaceChildren();
      rows = [];
      for (const [title, refs, run] of groups) {
        const shown = refs.filter(match).sort(order);
        if (!shown.length) continue;
        list.append(el('div', { class: 'mh', text: `${title} (${shown.length})` }));
        for (const r of shown) {
          const row = { run: run(r) };
          const hint = r.worktree ? folderName(r.worktree) : sort === 'recent' && r.date ? fmtRelative(r.date) : r.track || '';
          row.el = el('div', { class: 'mi' + (r.short === branch && r.type === 'head' ? ' current' : ''), onclick: () => pick(row), onmousemove: () => setActive(rows.indexOf(row)) },
            el('span', { text: (r.short === branch && r.type === 'head' ? '✓ ' : '') + r.short }),
            hint ? el('span', { class: 'hint', text: hint }) : null);
          rows.push(row);
          list.append(row.el);
        }
      }
      if (!rows.length) list.append(el('div', { class: 'mh', text: t('No branch matches') }));
      active = 0;
      setActive(0);
    };
    for (const [k, label] of [['recent', t('Recent')], ['name', t('Name')]]) {
      seg.append(el('button', { class: sort === k ? 'on' : '', onclick: (e) => {
        sort = k;
        try { localStorage.setItem('canopy-branch-sort', k); } catch { /* ignore */ }
        seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === e.currentTarget));
        draw();
        find.focus();
      } }, label));
    }
    find.addEventListener('input', draw);
    find.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setActive(active + (e.key === 'ArrowDown' ? 1 : -1)); }
      else if (e.key === 'Enter' && rows[active]) { e.preventDefault(); pick(rows[active]); }
    });
    const box = el('div', { class: 'bp' },
      el('div', { class: 'bp-top' }, find, seg),
      el('div', { class: 'mi', onclick: () => { hideMenu(); this.createBranch('HEAD'); } }, el('span', { text: t('New branch…') })),
      el('div', { class: 'sep' }),
      list);
    draw();
    popoverBelow($('#branch-btn'), box);
    find.focus();
  }

  /** A branch checked out in another worktree: open that folder instead. */
  async openWorktree(r) {
    const ok = await confirm(t('{branch} is checked out in another worktree', { branch: r.short }),
      t('Open the worktree in {path}?', { path: r.worktree }), t('Open worktree'), false);
    if (ok) this.switchRepo(r.worktree);
  }

  async checkout(ref, { detach = false } = {}) {
    const res = await run(() => api('checkout', { ref, detach }), { ok: t('Checked out {ref}', { ref }), quiet: true });
    if (res) this.refreshAll();
  }

  async checkoutRemote(r) {
    const local = r.short.split('/').slice(1).join('/');
    const existing = this.refs.find((x) => x.type === 'head' && x.short === local);
    if (existing) {
      toast(t('A local branch {branch} already exists; checking it out.', { branch: local }));
      return this.checkout(local);
    }
    const res = await run(() => api('checkout', { ref: r.short, track: local }), { ok: t('Created {branch} tracking {remote}', { branch: local, remote: r.short }), quiet: true });
    if (res) this.refreshAll();
  }

  async createBranch(at) {
    const v = await dialog({
      title: t('New branch'),
      text: at === 'HEAD' ? t('Start from {branch}.', { branch: this.info.branch || 'HEAD' }) : t('Start at commit {hash}.', { hash: at.slice(0, 10) }),
      fields: [
        { name: 'name', label: t('Branch name'), placeholder: 'feature/my-change' },
        { name: 'checkout', type: 'checkbox', label: t('Check it out'), value: true },
      ],
      ok: t('Create'),
    });
    if (!v || !v.name.trim()) return;
    const res = await run(() => api('branch/create', { name: v.name.trim(), at, checkout: v.checkout }), { ok: t('Created branch {name}', { name: v.name.trim() }) });
    if (res) this.refreshAll();
  }

  async deleteBranch(r) {
    if (r.type === 'remote') {
      if (!(await confirm(t('Delete remote branch'), t('Delete {branch} on the remote server? Other people lose access to it too.', { branch: r.short }), t('Delete')))) return;
      const res = await run(() => api('branch/delete', { name: r.short, remote: true }), { ok: t('Deleted {branch}', { branch: r.short }) });
      if (res) this.refreshAll();
      return;
    }
    const v = await dialog({
      title: t('Delete branch'),
      text: t('Delete the local branch {branch}?', { branch: r.short }),
      fields: [{ name: 'force', type: 'checkbox', label: t('Delete even if it is not merged (commits may be lost)') }],
      ok: t('Delete'), danger: true,
    });
    if (!v) return;
    const res = await run(() => api('branch/delete', { name: r.short, force: v.force }), { ok: t('Deleted {branch}', { branch: r.short }) });
    if (res) this.refreshAll();
  }

  async createTag(at) {
    const v = await dialog({
      title: t('New tag'),
      text: t('Tag commit {hash}.', { hash: at.slice(0, 10) }),
      fields: [
        { name: 'name', label: t('Tag name'), placeholder: 'v1.2.0' },
        { name: 'message', type: 'textarea', label: t('Message (optional, makes an annotated tag)') },
      ],
      ok: t('Create'),
    });
    if (!v || !v.name.trim()) return;
    const res = await run(() => api('tag/create', { name: v.name.trim(), at, message: v.message }), { ok: t('Created tag {name}', { name: v.name.trim() }) });
    if (res) this.refreshAll();
  }

  async resetTo(h) {
    const v = await dialog({
      title: t('Reset {branch} to {hash}', { branch: this.info.branch || 'HEAD', hash: h.slice(0, 10) }),
      text: t('Soft: keep changes staged. Mixed: keep them unstaged. Hard: discard them.'),
      ok: null, cancel: t('Cancel'),
      extra: [
        { label: t('Soft'), action: 'soft' },
        { label: t('Mixed'), action: 'mixed' },
        { label: t('Hard'), action: 'hard', danger: true },
      ],
    });
    if (!v) return;
    if (v._action === 'hard' && !(await confirm(t('Hard reset'), t('All uncommitted changes will be lost. Continue?'), t('Reset hard')))) return;
    const mode = { soft: t('Soft'), mixed: t('Mixed'), hard: t('Hard') }[v._action];
    const res = await run(() => api('commitop', { op: 'reset', rev: h, mode: v._action }), { ok: t('Reset ({mode}) to {hash}', { mode, hash: h.slice(0, 8) }), quiet: true });
    if (res) this.refreshAll();
  }

  /** Open Changes with Amend ticked. */
  amendLast() {
    this.showTab('changes');
    const box = $('#amend');
    if (!box.checked) { box.checked = true; box.dispatchEvent(new Event('change')); }
    $('#commit-msg').focus();
  }

  /** Rebase a branch, checked out or not, only when nothing conflicts. */
  rebaseBranch(branch, onto) {
    if (!branch) return toast(t('Check out a branch first.'), 'error');
    return rebaseBranchDialog(this, branch, onto);
  }

  mergeOrRebase(op, ref) {
    return op === 'merge' ? mergeDialog(this, ref) : rebasePlanner(this, ref);
  }

  // ---------- stash ----------

  async stashMenu() {
    let list = [];
    try { list = await api('stashes'); } catch (e) { return toastError(e); }
    const items = [
      { label: t('Stash changes…'), disabled: !this.status.length, action: () => this.stashPush() },
      '-',
      { header: list.length ? t('Stashes') : t('No stashes') },
      ...list.map((s) => ({ label: s.message, hint: fmtDate(s.date), action: () => this.stashOpen(s) })),
    ];
    menuBelow($('#stash-btn'), items);
  }

  async stashPush() {
    const v = await dialog({
      title: t('Stash changes'),
      fields: [
        { name: 'message', label: t('Message (optional)') },
        { name: 'includeUntracked', type: 'checkbox', label: t('Include untracked files'), value: true },
        { name: 'keepIndex', type: 'checkbox', label: t('Keep staged changes in place') },
      ],
      ok: t('Stash'),
    });
    if (!v) return;
    const res = await run(() => api('stash', { action: 'push', message: v.message, includeUntracked: v.includeUntracked, keepIndex: v.keepIndex }), { ok: t('Stashed'), quiet: true });
    if (res) this.refreshAll();
  }

  async stashOpen(s) {
    let d;
    try { d = await api('stash/diff?' + qs({ ref: s.ref })); } catch (e) { return toastError(e); }
    const body = el('div', { style: 'min-width:600px' });
    renderDiff(body, parseDiff(d.diff));
    const v = await dialog({
      title: `${s.ref}: ${s.message}`,
      body,
      ok: t('Pop'), cancel: t('Close'),
      extra: [
        { label: t('Drop'), action: 'drop', danger: true },
        { label: t('Apply'), action: 'apply' },
      ],
    });
    if (!v) return;
    const action = v._action === 'ok' ? 'pop' : v._action;
    if (action === 'drop' && !(await confirm(t('Drop stash'), t("Delete {ref} “{message}”? This can't be undone.", { ref: s.ref, message: s.message }), t('Drop')))) return;
    const done = { pop: t('Popped {ref}'), apply: t('Applied {ref}'), drop: t('Dropped {ref}') }[action];
    const res = await run(() => api('stash', { action, ref: s.ref }), { ok: done.replace('{ref}', s.ref) });
    if (res) this.refreshAll();
  }

  // ---------- remotes ----------

  async remote(op) {
    const btn = document.querySelector(`[data-remote=${op}]`);
    if (btn.disabled) return;
    let extra = {};
    if (op === 'push') {
      extra = await this.pushDialog();
      if (!extra) return;
    }
    btn.disabled = true;
    btn.classList.add('running');
    const slow = setTimeout(() => toast(t('git {op} is still running. A sign-in window may be waiting behind the browser.', { op }), 'info', 8000), 8000);
    try {
      const o = this.remoteOpts();
      const res = await run(() => api('remote', { op, ...o, ...extra }), { quiet: true });
      if (res) toast({ fetch: t('Fetched: {command}'), pull: t('Pulled: {command}'), push: t('Pushed: {command}') }[op].replace('{command}', res.command) + (res.output ? '\n\n' + res.output : ''));
    } finally {
      clearTimeout(slow);
      btn.disabled = false;
      btn.classList.remove('running');
    }
    this.refreshAll();
  }
}

const app = new App();
window.canopy = app;
app.refreshAll();
