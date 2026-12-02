// Changes view: unstaged and staged files, a diff where hunks or single
// lines can be staged, unstaged or discarded, and the commit box.
import { api, qs, el, $, showMenu, run, confirm, copy, toastError, toast } from './util.js';
import { parseDiff, renderDiff, diffModeToggle } from './diffview.js';
import { renderBlame } from './browse.js';
import { renderResolver } from './resolver.js';
import { icon } from './icons.js';

const CONFLICT = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

export function splitStatus(status) {
  const unstaged = [];
  const staged = [];
  for (const f of status) {
    const xy = f.x + f.y;
    if (CONFLICT.has(xy)) { unstaged.push({ ...f, side: 'unstaged', code: 'U', conflict: true }); continue; }
    if (f.x === '?') { unstaged.push({ ...f, side: 'unstaged', code: '?', untracked: true }); continue; }
    if (f.x === '!') continue;
    if (f.x !== ' ') staged.push({ ...f, side: 'staged', code: f.x });
    if (f.y !== ' ') unstaged.push({ ...f, side: 'unstaged', code: f.y, oldPath: undefined });
  }
  const byPath = (a, b) => a.path.localeCompare(b.path);
  return { unstaged: unstaged.sort(byPath), staged: staged.sort(byPath) };
}

const DRAFT_KEY = 'canopy-draft';

export class ChangesView {
  constructor(app) {
    this.app = app;
    this.sel = null; // {side, path}
    this.lists = { unstaged: [], staged: [] };
    this.diffEl = $('#wt-diff');
    this.msg = $('#commit-msg');

    $('#stage-all').onclick = () => this.act(() => api('stage', { paths: ['.'] }));
    $('#unstage-all').onclick = () => this.act(() => api('unstage', { paths: ['.'] }));
    $('#commit-btn').onclick = () => this.commit();
    this.msg.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); this.commit(); }
    });
    try { this.msg.value = sessionStorage.getItem(DRAFT_KEY) || ''; } catch { /* ignore */ }
    this.msg.addEventListener('input', () => {
      try { sessionStorage.setItem(DRAFT_KEY, this.msg.value); } catch { /* ignore */ }
      this.updateCommitButton();
    });
    $('#amend').addEventListener('change', async (e) => {
      if (e.target.checked && !this.msg.value.trim()) {
        try { this.msg.value = (await api('lastmessage')).message; } catch (err) { toastError(err); }
      }
      this.updateCommitButton();
    });
    for (const side of ['unstaged', 'staged']) {
      $(`#${side}-list`).addEventListener('keydown', (e) => this.onKey(e, side));
    }
  }

  // Called by the app whenever the status was reloaded.
  update(status) {
    this.lists = splitStatus(status);
    this.renderList('unstaged');
    this.renderList('staged');
    $('#unstaged-count').textContent = this.lists.unstaged.length ? `(${this.lists.unstaged.length})` : '';
    $('#staged-count').textContent = this.lists.staged.length ? `(${this.lists.staged.length})` : '';
    $('#stage-all').disabled = !this.lists.unstaged.length;
    $('#unstage-all').disabled = !this.lists.staged.length;
    this.updateCommitButton();

    // keep the selection on the same file where possible
    const s = this.sel;
    if (s) {
      const same = this.find(s.side, s.path);
      const other = this.find(s.side === 'staged' ? 'unstaged' : 'staged', s.path);
      if (same) return this.select(same, { keepScroll: true });
      if (other) return this.select(other);
    }
    const first = this.lists.unstaged[0] || this.lists.staged[0];
    if (first) this.select(first);
    else {
      this.sel = null;
      const empty = el('div', { class: 'empty' }, el('strong', { text: 'Nothing to commit' }), el('span', { class: 'muted', text: 'The working tree is clean.' }));
      empty.insertAdjacentHTML('afterbegin', icon('check', 40));
      this.diffEl.replaceChildren(empty);
    }
  }

  find(side, path) { return this.lists[side].find((f) => f.path === path); }

  renderList(side) {
    const ul = $(`#${side}-list`);
    ul.replaceChildren();
    for (const f of this.lists[side]) {
      const parts = f.path.split('/');
      const name = parts.pop();
      const isSel = this.sel && this.sel.side === side && this.sel.path === f.path;
      const li = el('li', {
        class: isSel ? 'selected' : '',
        title: f.oldPath ? `${f.oldPath} → ${f.path}` : f.path,
        onclick: () => this.select(f),
        ondblclick: () => this.toggleStage(f),
        oncontextmenu: (e) => { e.preventDefault(); this.select(f); this.fileMenu(e, f); },
      },
      el('span', { class: 'st st-' + (f.code === '?' ? '\\?' : f.code), text: f.code }),
      el('span', { class: 'fname' }, el('bdi', null, parts.length ? el('span', { class: 'muted', text: parts.join('/') + '/' }) : '', name)),
      f.conflict ? el('span', { class: 'conflict', text: 'conflict' }) : null,
      el('button', {
        class: 'act small',
        title: side === 'staged' ? 'Unstage' : f.conflict ? 'Mark as resolved' : 'Stage',
        onclick: (e) => { e.stopPropagation(); this.toggleStage(f); },
      }, side === 'staged' ? '−' : '+'));
      ul.append(li);
    }
    if (!this.lists[side].length) ul.append(el('li', { class: 'muted', style: 'cursor:default', text: side === 'staged' ? 'Nothing staged' : 'No changes' }));
  }

  onKey(e, side) {
    const list = this.lists[side];
    if (!list.length) return;
    const i = this.sel && this.sel.side === side ? list.findIndex((f) => f.path === this.sel.path) : -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const j = Math.max(0, Math.min(list.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
      this.select(list[j]);
    } else if ((e.key === 'Enter' || e.key === ' ') && i >= 0) {
      e.preventDefault();
      this.toggleStage(list[i]);
    }
  }

  // The button says what will happen: how many files, which branch, and
  // whether everything gets staged first because nothing is staged yet.
  updateCommitButton() {
    const amend = $('#amend').checked;
    const merging = this.app.info.state === 'merge';
    const staged = this.lists.staged.length;
    const all = !staged && !amend && !merging && this.lists.unstaged.length;
    const branch = this.app.info.branch || 'HEAD';
    const btn = $('#commit-btn');
    btn.disabled = !this.msg.value.trim() || (!staged && !amend && !merging && !all);
    btn.textContent = amend ? 'Amend last commit'
      : merging && !staged ? 'Commit merge'
      : all ? `Stage all & commit (${this.lists.unstaged.length})`
      : `Commit ${staged} file${staged === 1 ? '' : 's'} to ${branch}`;
    this.stageAllFirst = !!all;

    const summary = this.msg.value.split('\n')[0];
    const meta = $('#msg-meta');
    meta.textContent = summary ? `Summary ${summary.length}/72` : 'Write a short summary on the first line';
    meta.classList.toggle('long', summary.length > 72);
  }

  // ---------- diff ----------

  async select(f, { keepScroll = false } = {}) {
    this.sel = { side: f.side, path: f.path };
    this.renderList('unstaged');
    this.renderList('staged');
    const scroll = keepScroll ? this.diffEl.scrollTop : 0;
    const token = (this.token = {});
    if (f.conflict && !f.untracked) {
      if (!keepScroll || !this.diffEl.querySelector('.rv-head')) renderResolver(this.diffEl, f.path, () => this.app.refreshStatus());
      return;
    }
    let d;
    try {
      d = await api('diff?' + qs({
        path: f.path,
        old: f.side === 'staged' ? f.oldPath : '',
        staged: f.side === 'staged' ? 1 : 0,
        untracked: f.untracked ? 1 : 0,
      }));
    } catch (e) {
      if (token === this.token) this.diffEl.replaceChildren(el('div', { class: 'empty', text: e.message }));
      return;
    }
    if (token !== this.token) return;
    const files = parseDiff(d.diff);
    const staged = f.side === 'staged';
    const lineOps = !f.conflict && !files.some((x) => x.binary);
    renderDiff(this.diffEl, files, {
      emptyText: f.conflict ? 'Conflict without text changes. Resolve it, then mark it as resolved.' : 'No text changes (mode change or empty file).',
      fileHeader: () => this.fileButtons(f),
      interactive: lineOps ? {
        actions: (file, hunk, lines) => {
          const what = lines ? `${lines.length} line${lines.length > 1 ? 's' : ''}` : 'hunk';
          const out = [];
          if (staged) out.push({ label: `Unstage ${what}`, run: () => this.applyPart('unstage', f, file, hunk, lines) });
          else {
            out.push({ label: `Stage ${what}`, run: () => this.applyPart('stage', f, file, hunk, lines) });
            if (!f.untracked) out.push({ label: `Discard ${what}`, danger: true, run: () => this.applyPart('discard', f, file, hunk, lines) });
          }
          return out;
        },
      } : null,
    });
    if (d.truncated) this.diffEl.append(el('div', { class: 'diff-note', text: 'The diff is too large and was cut off.' }));
    if (f.conflict && files.length) this.diffEl.prepend(el('div', { class: 'diff-note', text: 'This file has merge conflicts. Edit it to resolve them, then click “Mark resolved”.' }));
    this.diffEl.scrollTop = scroll;
  }

  fileButtons(f) {
    const layout = diffModeToggle(() => this.select(f, { keepScroll: true }));
    return [layout, ...this.fileActions(f)];
  }

  fileActions(f) {
    if (f.side === 'staged') return [el('button', { class: 'small', onclick: () => this.toggleStage(f) }, 'Unstage file')];
    if (f.conflict) return [el('button', { class: 'small primary', onclick: () => this.toggleStage(f) }, 'Mark resolved')];
    return [
      el('button', { class: 'small', onclick: () => this.toggleStage(f) }, 'Stage file'),
      el('button', { class: 'small danger', onclick: () => this.discardFile(f) }, f.untracked ? 'Delete file' : 'Discard file'),
    ];
  }

  async applyPart(mode, f, file, hunk, lines) {
    if (mode === 'discard') {
      const what = lines ? `the ${lines.length} selected line(s)` : 'this hunk';
      if (!(await confirm('Discard changes', `Discard ${what} in ${f.path}? This can't be undone.`, 'Discard'))) return;
    }
    await this.act(() => api('apply', {
      path: f.path,
      oldPath: f.side === 'staged' ? f.oldPath || '' : '',
      mode,
      untracked: !!f.untracked,
      hunk,
      hunkHeader: file.hunks[hunk].header,
      lines,
    }));
  }

  // ---------- file actions ----------

  async toggleStage(f) {
    const paths = f.oldPath && f.side === 'staged' ? [f.path, f.oldPath] : [f.path];
    if (f.side === 'staged') await this.act(() => api('unstage', { paths }));
    else await this.act(() => api('stage', { paths }));
  }

  async discardFile(f) {
    const text = f.untracked
      ? `Delete the untracked file ${f.path}? This can't be undone.`
      : `Discard all unstaged changes in ${f.path}? This can't be undone.`;
    if (!(await confirm(f.untracked ? 'Delete file' : 'Discard changes', text, f.untracked ? 'Delete' : 'Discard'))) return;
    await this.act(() => api('discard', f.untracked ? { untracked: [f.path] } : { paths: [f.path] }));
  }

  fileMenu(e, f) {
    const staged = f.side === 'staged';
    showMenu(e.clientX, e.clientY, [
      staged ? { label: 'Unstage', action: () => this.toggleStage(f) }
        : { label: f.conflict ? 'Mark as resolved' : 'Stage', action: () => this.toggleStage(f) },
      !staged ? { label: f.untracked ? 'Delete file…' : 'Discard changes…', danger: true, action: () => this.discardFile(f) } : null,
      '-',
      !f.untracked && f.code !== 'A' ? { label: 'Inspect file', action: () => this.app.inspect(f.path) } : null,
      !f.untracked && f.code !== 'A' ? { label: 'Blame', action: () => this.blame(f) } : null,
      !f.untracked ? { label: 'Show history of this file', action: () => this.app.fileHistory(f.path) } : null,
      { label: 'Copy path', action: () => copy(f.path) },
    ]);
  }

  // Blame of the working tree file; uncommitted lines are marked.
  async blame(f) {
    const token = (this.token = {});
    const head = el('div', { class: 'dfile-head fileview-head' },
      el('button', { class: 'small', onclick: () => this.select(f) }, '← Diff'),
      el('span', { class: 'path', title: f.path, text: f.path }),
      el('span', { class: 'muted', text: 'blame of the working tree file' }));
    const body = el('div', null, el('div', { class: 'empty', text: 'Running git blame…' }));
    this.diffEl.replaceChildren(head, body);
    try {
      const data = await api('blame?' + qs({ path: f.path }));
      if (token !== this.token) return;
      body.replaceChildren();
      renderBlame(body, data, { onCommit: (c) => { this.app.showTab('history'); this.app.history.jump(c); } });
    } catch (e) {
      if (token === this.token) body.replaceChildren(el('div', { class: 'empty', text: e.message }));
    }
  }

  async act(fn) {
    await run(fn);
    await this.app.refreshStatus();
  }

  async commit() {
    const btn = $('#commit-btn');
    if (btn.disabled) return;
    const amend = $('#amend').checked;
    if (this.stageAllFirst && !(await run(() => api('stage', { paths: ['.'] }), { quiet: true }))) return;
    const res = await run(() => api('commit', { message: this.msg.value, amend, signoff: $('#signoff').checked }), { quiet: true });
    if (!res) return;
    toast(amend ? 'Amended the last commit' : 'Committed: ' + this.msg.value.split('\n')[0]);
    this.msg.value = '';
    try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
    $('#amend').checked = false;
    await this.app.refreshAll();
  }
}
