// App shell: top bar, tabs, branches, stash, remotes and refresh.
import { api, qs, el, $, run, dialog, confirm, menuBelow, toast, toastError, initSplitters, fmtDate, eventsURL, versionText, embedded, hostTheme } from './util.js';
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
import { openCleanup } from './cleanup.js';
import { mergeDialog, rebasePlanner } from './merge.js';
import { remotesDialog, webLinks, openWeb } from './remotes.js';

const REMOTE_DEFAULTS = { remote: '', prune: true, pruneTags: false, tags: false, mode: '', autostash: false };

const THEMES = ['system', 'light', 'dark'];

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
      else if (e.key === '?' && !typing && !mod) { e.preventDefault(); this.shortcuts(); }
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
          el('strong', { text: 'canopy has stopped. ' }),
          ...(embedded ? ['Close this tab and open canopy again from Source Control.']
            : ['Start it again (double-click git-canopy, or run ', el('code', { text: 'git canopy' }), ') to continue.'])));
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
    this.tab = name;
  }

  /** Open the file inspector on a file, optionally at one commit. */
  inspect(path, h) {
    this.showTab('inspect');
    this.inspector.open(path, h);
  }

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
      if (JSON.stringify(this.status) !== before) this.changes.update(this.status);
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
    $('#repo-btn').title = `${i.path || i.root}\nSwitch repository (Ctrl+O)`;
    $('.brand').title = versionText(i);
    this.renderTracking();
    this.renderRemoteTitles();
    $('#branch-name').textContent = i.branch || (i.head ? `detached at ${i.head.slice(0, 8)}` : 'no commits');
    const n = this.status.length;
    const badge = $('#changes-count');
    badge.hidden = !n;
    badge.textContent = n;
    const hasRemote = (i.remotes || []).length > 0;
    document.querySelectorAll('[data-remote]').forEach((b) => (b.disabled = !hasRemote));

    const banner = $('#state-banner');
    if (!i.state) { banner.hidden = true; return; }
    const label = { merge: 'Merge in progress', rebase: 'Rebase in progress', 'cherry-pick': 'Cherry-pick in progress', revert: 'Revert in progress' }[i.state];
    const conflicts = this.status.filter((f) => ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(f.x + f.y)).length;
    const seq = (action) => run(() => api('sequencer', { op: i.state, action }), { ok: `${label}: ${action}` }).then(() => this.refreshAll());
    banner.replaceChildren(...[
      el('span', { text: `${label}.` }),
      el('span', { class: 'muted', text: conflicts ? `${conflicts} file(s) in conflict. Resolve them in Changes, then continue.` : 'No conflicts left.' }),
      el('div', { class: 'spacer' }),
      el('button', { class: 'primary', disabled: conflicts > 0, onclick: () => seq('continue') }, i.state === 'merge' ? 'Commit merge' : 'Continue'),
      i.state === 'rebase' ? el('button', { onclick: () => seq('skip') }, 'Skip commit') : null,
      el('button', { class: 'danger', onclick: async () => { if (await confirm('Abort', `Abort the ${i.state} and go back to where you started?`, 'Abort')) seq('abort'); } }, 'Abort'),
    ].filter(Boolean));
    banner.hidden = false;
  }

  async repoMenu() {
    let recent = [];
    try { recent = await api('recent'); } catch { /* none */ }
    const others = recent.filter((r) => r.path.replace(/\\/g, '/') !== this.info.root);
    menuBelow($('#repo-btn'), [
      { header: this.info.path || this.info.root },
      { label: 'Open another repository…', hint: 'Ctrl+O', action: () => this.openRepoDialog() },
      { label: 'Open from a URL…', action: () => showPicker({ cancellable: true, focusUrl: true, version: versionText(this.info) }) },
      { label: 'Remotes…', action: () => remotesDialog(this) },
      this.web() ? { label: `Open on ${this.web().name}`, action: () => openWeb(this.web().repo) } : null,
      this.info.cached ? { label: 'Delete this cached copy', danger: true, action: async () => {
        if (await confirm('Delete cached copy', 'Delete the local copy that was cloned from the URL? You can open the URL again any time.', 'Delete')) {
          await run(() => api('clone/drop', {}), { ok: 'Deleted' });
          location.reload();
        }
      } } : null,
      others.length ? '-' : null,
      others.length ? { header: 'Recent repositories' } : null,
      ...others.map((r) => ({ label: r.name, hint: r.path, action: () => this.switchRepo(r.path) })),
      '-',
      { header: versionText(this.info) },
      { label: 'Check for updates', action: () => this.updater.check({ force: true, quiet: false }) },
      { label: `Check automatically: ${this.updater.auto ? 'on' : 'off'}`, action: () => { this.updater.auto = !this.updater.auto; } },
    ]);
  }

  openRepoDialog() { showPicker({ cancellable: !this.info.noRepo, version: versionText(this.info) }); }

  /** Web links of the main remote (origin, or the first with a web page). */
  web() {
    const list = this.remotes || [];
    return webLinks(list.find((r) => r.name === 'origin' && r.web) || list.find((r) => r.web));
  }

  async switchRepo(path) {
    try { await api('open', { path }); location.reload(); } catch (e) { toastError(e); }
  }

  // Ahead/behind of the current branch, from "[ahead 1, behind 2]".
  renderTracking() {
    const cur = this.refs.find((r) => r.type === 'head' && r.short === this.info.branch);
    const t = cur?.track || '';
    const ahead = +(/ahead (\d+)/.exec(t)?.[1] || 0);
    const behind = +(/behind (\d+)/.exec(t)?.[1] || 0);
    $('#track').textContent = cur?.upstream ? (t === '[gone]' ? 'upstream gone' : [ahead && `↑${ahead}`, behind && `↓${behind}`].filter(Boolean).join(' ')) : '';
    $('#track').title = cur?.upstream ? `Tracks ${cur.upstream}` : 'No upstream branch';
    const set = (id, n, what) => {
      const b = $(id);
      b.hidden = !n;
      b.textContent = n;
      b.parentElement.title = n ? `${n} commit${n > 1 ? 's' : ''} to ${what}` : (b.parentElement.dataset.base || `${what[0].toUpperCase()}${what.slice(1)} the current branch`);
    };
    set('#ahead', ahead, 'push');
    set('#behind', behind, 'pull');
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
    document.querySelector('[data-remote=fetch]').title = `Fetch: ${this.fetchLabel()}`;
    document.querySelector('[data-remote=pull]').dataset.base = `Pull: git pull${o.mode ? ' --' + (o.mode === 'merge' ? 'no-rebase' : o.mode) : ''}${o.autostash ? ' --autostash' : ''}`;
  }

  async remoteOptions() {
    const o = this.remoteOpts();
    const remotes = this.info.remotes || [];
    const select = el('select', null,
      el('option', { value: '', text: 'All remotes (--all)' }),
      ...remotes.map((r) => el('option', { value: r, text: r })));
    select.value = remotes.includes(o.remote) ? o.remote : '';
    const box = (checked, label, hint) => {
      const i = el('input', { type: 'checkbox', checked });
      return [i, el('label', { class: 'check opt' }, i, el('span', null, label, el('span', { class: 'muted', text: '  ' + hint })))];
    };
    const [prune, pruneEl] = box(o.prune, 'Prune', '-p: remove remote branches deleted on the server');
    const [pruneTags, pruneTagsEl] = box(o.pruneTags, 'Prune tags', '-P: remove local tags that are gone on the remote');
    const [tags, tagsEl] = box(o.tags, 'All tags', '--tags: fetch every tag');
    const mode = el('select', null,
      el('option', { value: '', text: 'Git default (pull.rebase setting)' }),
      el('option', { value: 'merge', text: 'Merge (--no-rebase)' }),
      el('option', { value: 'rebase', text: 'Rebase (--rebase)' }),
      el('option', { value: 'ff-only', text: 'Fast-forward only (--ff-only)' }));
    mode.value = o.mode;
    const [autostash, autostashEl] = box(o.autostash, 'Autostash', '--autostash: stash local changes around the pull');
    const preview = el('code', { class: 'cmd-preview' });
    const values = () => ({ remote: select.value, prune: prune.checked, pruneTags: pruneTags.checked, tags: tags.checked, mode: mode.value, autostash: autostash.checked });
    const update = () => {
      const v = values();
      preview.textContent = ['git fetch', v.remote || '--all', (v.prune || v.pruneTags) && '-p', v.pruneTags && '-P', v.tags && '--tags'].filter(Boolean).join(' ')
        + '\n' + ['git pull', v.mode && (v.mode === 'merge' ? '--no-rebase' : '--' + v.mode), v.autostash && '--autostash'].filter(Boolean).join(' ');
    };
    const body = el('div', { class: 'opts', oninput: update, onchange: update },
      el('h4', { text: 'Fetch' }),
      el('label', { class: 'field' }, el('span', { text: 'From' }), select),
      pruneEl, pruneTagsEl, tagsEl,
      el('h4', { text: 'Pull' }),
      el('label', { class: 'field' }, el('span', { text: 'How to combine' }), mode),
      autostashEl,
      el('h4', { text: 'Commands' }),
      preview);
    update();
    const v = await dialog({
      title: 'Fetch and pull options', body, ok: 'Save', cancel: 'Cancel',
      extra: [{ label: 'Remotes…', action: 'remotes' }, { label: 'Save and fetch', action: 'fetch' }],
    });
    if (!v) return;
    if (v._action === 'remotes') return remotesDialog(this);
    try { localStorage.setItem('canopy-remote', JSON.stringify(values())); } catch { /* ignore */ }
    this.renderRemoteTitles();
    if (v._action === 'fetch') this.remote('fetch');
    else toast('Saved. Fetch now runs: ' + this.fetchLabel());
  }

  // ---------- theme ----------

  savedTheme() {
    try { return localStorage.getItem('canopy-theme') || 'system'; } catch { return 'system'; }
  }

  applyTheme(t) {
    if (t === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = t;
    const b = $('#theme-btn');
    b.innerHTML = icon({ system: 'auto', light: 'sun', dark: 'moon' }[t], 16);
    b.title = `Theme: ${t} (click to change)`;
    this.theme = t;
  }

  cycleTheme() {
    const t = THEMES[(THEMES.indexOf(this.theme) + 1) % THEMES.length];
    try { localStorage.setItem('canopy-theme', t); } catch { /* ignore */ }
    this.applyTheme(t);
    this.history.render(); // graph colours follow the theme
  }

  // ---------- palette & shortcuts ----------

  palette(initial = '') {
    const branch = this.info.branch;
    const act = (label, ico, hint, runFn) => ({ group: 'Actions', icon: ico, label, hint, run: runFn });
    const items = [
      act('Go to History', 'history', 'Alt+1', () => this.showTab('history')),
      act('Go to Changes', 'changes', 'Alt+2', () => this.showTab('changes')),
      act('Go to Branches and worktrees', 'branch', 'Alt+3', () => this.showTab('branches')),
      act('Go to Insights: repository metrics', 'chart', 'Alt+4', () => this.showTab('insights')),
      act('Inspect a file: who changed it, when and why', 'inspect', 'Alt+5', () => { this.showTab('inspect'); setTimeout(() => $('#in-file').focus(), 50); }),
      act('Add worktree…', 'folder', '', () => { this.showTab('branches'); this.branches.addWorktree(); }),
      act('Commit staged changes', 'commit', 'Ctrl+Enter', () => { this.showTab('changes'); $('#commit-msg').focus(); }),
      act('Fetch', 'fetch', this.fetchLabel(), () => this.remote('fetch')),
      act('Fetch and pull options…', 'sliders', '', () => this.remoteOptions()),
      act('Clean up: prune, delete merged branches, purge…', 'broom', '', () => openCleanup(this)),
      act('Pull', 'pull', '', () => this.remote('pull')),
      act('Push', 'push', '', () => this.remote('push')),
      act('New branch…', 'branch', '', () => this.createBranch('HEAD')),
      act('Rebase current branch…', 'branch', '', () => rebasePlanner(this, this.branches.base || 'main')),
      act('Switch branch…', 'branch', 'Ctrl+B', () => this.branchPalette()),
      act('Stash changes…', 'stash', '', () => this.stashPush()),
      act('Show stashes', 'stash', '', () => this.stashMenu()),
      act('Open repository…', 'open', 'Ctrl+O', () => this.openRepoDialog()),
      act('Open repository from a URL…', 'fetch', '', () => showPicker({ cancellable: true, focusUrl: true, version: versionText(this.info) })),
      act('Remotes…', 'fetch', '', () => remotesDialog(this)),
      act('Refresh', 'refresh', 'F5', () => this.refreshAll()),
      act('Change theme', 'auto', this.theme, () => this.cycleTheme()),
      act('Keyboard shortcuts', 'keyboard', '?', () => this.shortcuts()),
      act('Check for updates', 'pull', '', () => this.updater.check({ force: true, quiet: false })),
    ];
    for (const r of this.refs.filter((x) => x.type === 'head' && x.short !== branch)) {
      items.push({ group: 'Branches', icon: 'branch', label: `Switch to ${r.short}`, hint: r.track || '', run: () => this.checkout(r.short) });
    }
    for (const r of this.refs.filter((x) => x.type === 'remote')) {
      items.push({ group: 'Remote branches', icon: 'branch', label: `Check out ${r.short}`, searchOnly: true, run: () => this.checkoutRemote(r) });
    }
    for (const r of this.recentCache || []) {
      if (r.path.replace(/\\/g, '/') === this.info.root) continue;
      items.push({ group: 'Repositories', icon: 'repo', label: `Open ${r.name}`, hint: r.path, run: () => this.switchRepo(r.path) });
    }
    for (const p of this.inspector.files?.paths || []) {
      items.push({ group: 'Files', icon: 'inspect', label: `Inspect ${p}`, searchOnly: true, run: () => this.inspect(p) });
    }
    this.inspector.loadFiles();
    for (const c of this.history.commits.slice(0, 5000)) {
      if (c.pseudo) continue;
      items.push({ group: 'Commits', icon: 'commit', label: c.s, hint: `${c.h.slice(0, 8)} · ${c.an}`, searchOnly: true, run: () => { this.showTab('history'); this.history.jump(c.h); } });
    }
    openPalette(() => items, { initial });
    api('recent').then((r) => { this.recentCache = r; }).catch(() => {});
  }

  branchPalette() {
    const branch = this.info.branch;
    const items = [{ group: 'Branches', icon: 'plus', label: 'New branch…', run: () => this.createBranch('HEAD') }];
    for (const r of this.refs.filter((x) => x.type === 'head')) {
      items.push({ group: 'Branches', icon: r.short === branch ? 'check' : 'branch', label: r.short, hint: r.short === branch ? 'current' : r.track || '', run: () => r.short !== branch && this.checkout(r.short) });
    }
    for (const r of this.refs.filter((x) => x.type === 'remote')) {
      items.push({ group: 'Remote branches', icon: 'branch', label: r.short, run: () => this.checkoutRemote(r) });
    }
    openPalette(() => items, { placeholder: 'Switch to branch…' });
  }

  shortcuts() {
    const row = (k, d) => [el('kbd', { text: k }), el('span', { text: d })];
    const body = el('div', { class: 'keys', style: 'padding:12px 14px' },
      el('h4', { text: 'Everywhere' }),
      ...row('Ctrl K', 'Search actions, branches, repositories and commits'),
      ...row('Ctrl O', 'Open another repository'),
      ...row('Ctrl B', 'Switch branch'),
      ...row('Alt 1 – 5', 'History · Changes · Branches · Insights · Inspect'),
      ...row('F5', 'Refresh'),
      ...row('?', 'This list'),
      el('h4', { text: 'History' }),
      ...row('↑ ↓  or  j k', 'Previous / next commit'),
      ...row('/', 'Find a commit'),
      ...row('n / N', 'Next / previous match'),
      ...row('Right-click', 'Commit or branch actions'),
      el('h4', { text: 'Changes' }),
      ...row('Enter / double-click', 'Stage or unstage the file'),
      ...row('Click, drag, Shift+click', 'Pick lines in the diff'),
      ...row('Ctrl Enter', 'Commit'));
    dialog({ title: 'Keyboard shortcuts', body, ok: 'Close', cancel: null });
  }

  // ---------- branches ----------

  branchMenu() {
    const branch = this.info.branch;
    const heads = this.refs.filter((r) => r.type === 'head');
    const remotes = this.refs.filter((r) => r.type === 'remote');
    const items = [
      { label: 'New branch…', action: () => this.createBranch('HEAD') },
      '-',
      { header: 'Local branches' },
      ...heads.map((r) => ({
        label: (r.short === branch ? '✓ ' : '   ') + r.short,
        hint: r.track || '',
        disabled: r.short === branch,
        action: () => this.checkout(r.short),
      })),
    ];
    if (remotes.length) {
      items.push('-', { header: 'Remote branches' });
      for (const r of remotes) items.push({ label: '   ' + r.short, action: () => this.checkoutRemote(r) });
    }
    menuBelow($('#branch-btn'), items);
  }

  async checkout(ref, { detach = false } = {}) {
    const res = await run(() => api('checkout', { ref, detach }), { ok: `Checked out ${ref}`, quiet: true });
    if (res) this.refreshAll();
  }

  async checkoutRemote(r) {
    const local = r.short.split('/').slice(1).join('/');
    const existing = this.refs.find((x) => x.type === 'head' && x.short === local);
    if (existing) {
      toast(`A local branch ${local} already exists; checking it out.`);
      return this.checkout(local);
    }
    const res = await run(() => api('checkout', { ref: r.short, track: local }), { ok: `Created ${local} tracking ${r.short}`, quiet: true });
    if (res) this.refreshAll();
  }

  async createBranch(at) {
    const v = await dialog({
      title: 'New branch',
      text: at === 'HEAD' ? `Start from ${this.info.branch || 'HEAD'}.` : `Start at commit ${at.slice(0, 10)}.`,
      fields: [
        { name: 'name', label: 'Branch name', placeholder: 'feature/my-change' },
        { name: 'checkout', type: 'checkbox', label: 'Check it out', value: true },
      ],
      ok: 'Create',
    });
    if (!v || !v.name.trim()) return;
    const res = await run(() => api('branch/create', { name: v.name.trim(), at, checkout: v.checkout }), { ok: `Created branch ${v.name.trim()}` });
    if (res) this.refreshAll();
  }

  async deleteBranch(r) {
    if (r.type === 'remote') {
      if (!(await confirm('Delete remote branch', `Delete ${r.short} on the remote server? Other people lose access to it too.`, 'Delete'))) return;
      const res = await run(() => api('branch/delete', { name: r.short, remote: true }), { ok: `Deleted ${r.short}` });
      if (res) this.refreshAll();
      return;
    }
    const v = await dialog({
      title: 'Delete branch',
      text: `Delete the local branch ${r.short}?`,
      fields: [{ name: 'force', type: 'checkbox', label: 'Delete even if it is not merged (commits may be lost)' }],
      ok: 'Delete', danger: true,
    });
    if (!v) return;
    const res = await run(() => api('branch/delete', { name: r.short, force: v.force }), { ok: `Deleted ${r.short}` });
    if (res) this.refreshAll();
  }

  async createTag(at) {
    const v = await dialog({
      title: 'New tag',
      text: `Tag commit ${at.slice(0, 10)}.`,
      fields: [
        { name: 'name', label: 'Tag name', placeholder: 'v1.2.0' },
        { name: 'message', type: 'textarea', label: 'Message (optional, makes an annotated tag)' },
      ],
      ok: 'Create',
    });
    if (!v || !v.name.trim()) return;
    const res = await run(() => api('tag/create', { name: v.name.trim(), at, message: v.message }), { ok: `Created tag ${v.name.trim()}` });
    if (res) this.refreshAll();
  }

  async resetTo(h) {
    const v = await dialog({
      title: `Reset ${this.info.branch || 'HEAD'} to ${h.slice(0, 10)}`,
      text: 'Soft: keep changes staged. Mixed: keep them unstaged. Hard: discard them.',
      ok: null, cancel: 'Cancel',
      extra: [
        { label: 'Soft', action: 'soft' },
        { label: 'Mixed', action: 'mixed' },
        { label: 'Hard', action: 'hard', danger: true },
      ],
    });
    if (!v) return;
    if (v._action === 'hard' && !(await confirm('Hard reset', 'All uncommitted changes will be lost. Continue?', 'Reset hard'))) return;
    const res = await run(() => api('commitop', { op: 'reset', rev: h, mode: v._action }), { ok: `Reset (${v._action}) to ${h.slice(0, 8)}`, quiet: true });
    if (res) this.refreshAll();
  }

  mergeOrRebase(op, ref) {
    return op === 'merge' ? mergeDialog(this, ref) : rebasePlanner(this, ref);
  }

  // ---------- stash ----------

  async stashMenu() {
    let list = [];
    try { list = await api('stashes'); } catch (e) { return toastError(e); }
    const items = [
      { label: 'Stash changes…', disabled: !this.status.length, action: () => this.stashPush() },
      '-',
      { header: list.length ? 'Stashes' : 'No stashes' },
      ...list.map((s) => ({ label: s.message, hint: fmtDate(s.date), action: () => this.stashOpen(s) })),
    ];
    menuBelow($('#stash-btn'), items);
  }

  async stashPush() {
    const v = await dialog({
      title: 'Stash changes',
      fields: [
        { name: 'message', label: 'Message (optional)' },
        { name: 'includeUntracked', type: 'checkbox', label: 'Include untracked files', value: true },
        { name: 'keepIndex', type: 'checkbox', label: 'Keep staged changes in place' },
      ],
      ok: 'Stash',
    });
    if (!v) return;
    const res = await run(() => api('stash', { action: 'push', message: v.message, includeUntracked: v.includeUntracked, keepIndex: v.keepIndex }), { ok: 'Stashed', quiet: true });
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
      ok: 'Pop', cancel: 'Close',
      extra: [
        { label: 'Drop', action: 'drop', danger: true },
        { label: 'Apply', action: 'apply' },
      ],
    });
    if (!v) return;
    const action = v._action === 'ok' ? 'pop' : v._action;
    if (action === 'drop' && !(await confirm('Drop stash', `Delete ${s.ref} "${s.message}"? This can't be undone.`, 'Drop'))) return;
    const res = await run(() => api('stash', { action, ref: s.ref }), { ok: { pop: 'Popped', apply: 'Applied', drop: 'Dropped' }[action] + ' ' + s.ref });
    if (res) this.refreshAll();
  }

  // ---------- remotes ----------

  async remote(op) {
    const btn = document.querySelector(`[data-remote=${op}]`);
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.add('running');
    const slow = setTimeout(() => toast(`git ${op} is still running. A sign-in window may be waiting behind the browser.`, 'info', 8000), 8000);
    try {
      const o = this.remoteOpts();
      const res = await run(() => api('remote', { op, ...o }), { quiet: true });
      if (res) toast(`${{ fetch: 'Fetched', pull: 'Pulled', push: 'Pushed' }[op]}: ${res.command}${res.output ? '\n\n' + res.output : ''}`);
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
