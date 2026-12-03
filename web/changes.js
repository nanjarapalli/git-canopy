// Changes view: unstaged and staged files, a diff where hunks or single
// lines can be staged, unstaged or discarded, and the commit box.
import { api, qs, el, $, showMenu, run, confirm, copy, toastError, toast, isHTML, openInBrowser } from './util.js';
import { parseDiff, renderDiff, diffModeToggle } from './diffview.js';
import { renderBlame } from './browse.js';
import { isMarkdown, previewDialog } from './markdown.js';
import { isDataFile, specDialog } from './openapi.js';
import { renderResolver } from './resolver.js';
import { icon } from './icons.js';
import { t, tn } from './i18n.js';
import { messageMenu } from './commitmsg.js';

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
    $('#unstage-all').onclick = () => this.act(() => api('unstage', { paths: ['.'], amend: this.amending() }));
    $('#commit-btn').onclick = () => this.commit();
    this.msg.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); this.commit(); }
    });
    try { this.msg.value = sessionStorage.getItem(DRAFT_KEY) || ''; } catch { /* ignore */ }
    this.msg.addEventListener('input', () => {
      try { sessionStorage.setItem(DRAFT_KEY, this.msg.value); } catch { /* ignore */ }
      this.updateCommitButton();
    });
    $('#amend').addEventListener('change', (e) => this.onAmend(e.target.checked));
    $('#msg-btn').onclick = () => messageMenu($('#msg-btn'), this);
    for (const side of ['unstaged', 'staged']) {
      $(`#${side}-list`).addEventListener('keydown', (e) => this.onKey(e, side));
    }
  }

  // Called by the app whenever the status was reloaded. While amending, the
  // staged list also holds the last commit's files, so it is loaded here.
  update(status) {
    if (!this.amending()) return this.show(status);
    const token = (this.amendToken = {});
    api('status?amend=1')
      .then((st) => { if (token === this.amendToken && this.amending()) this.show(st); })
      .catch(toastError);
  }

  amending() { return $('#amend').checked; }

  show(status) {
    this.amendToken = null;
    this.lists = splitStatus(status);
    this.renderList('unstaged');
    this.renderList('staged');
    $('#unstaged-count').textContent = this.lists.unstaged.length ? `(${this.lists.unstaged.length})` : '';
    $('#staged-count').textContent = this.lists.staged.length ? `(${this.lists.staged.length})` : '';
    $('#stage-all').disabled = !this.lists.unstaged.length;
    $('#unstage-all').disabled = !this.lists.staged.length;
    this.updateCommitButton();

    // keep the selection on the same files where possible
    if (this.picked) {
      const still = [...this.picked.paths].filter((p) => this.find(this.picked.side, p));
      if (still.length > 1) return this.pick(this.picked.side, still);
      this.picked = null;
    }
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
      const empty = el('div', { class: 'empty' }, el('strong', { text: t('Nothing to commit') }), el('span', { class: 'muted', text: t('The working tree is clean.') }));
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
      const isSel = this.picked ? this.picked.side === side && this.picked.paths.has(f.path)
        : this.sel && this.sel.side === side && this.sel.path === f.path;
      const li = el('li', {
        class: isSel ? 'selected' : '',
        title: f.oldPath ? `${f.oldPath} → ${f.path}` : f.path,
        onclick: (e) => this.click(f, e),
        ondblclick: (e) => { if (!e.ctrlKey && !e.metaKey && !e.shiftKey) this.toggleStage(f); },
        oncontextmenu: (e) => {
          e.preventDefault();
          if (this.picked?.side === side && this.picked.paths.has(f.path)) return this.pickedMenu(e);
          this.select(f);
          this.fileMenu(e, f);
        },
      },
      el('span', { class: 'st st-' + (f.code === '?' ? '\\?' : f.code), text: f.code }),
      el('span', { class: 'fname' }, el('bdi', null, parts.length ? el('span', { class: 'muted', text: parts.join('/') + '/' }) : '', name)),
      f.conflict ? el('span', { class: 'conflict', text: t('conflict') }) : null,
      el('button', {
        class: 'act small',
        title: side === 'staged' ? t('Unstage') : f.conflict ? t('Mark as resolved') : t('Stage'),
        onclick: (e) => { e.stopPropagation(); if (this.picked?.side === side && this.picked.paths.has(f.path)) this.stagePicked(); else this.toggleStage(f); },
      }, side === 'staged' ? '−' : '+'));
      ul.append(li);
    }
    if (!this.lists[side].length) ul.append(el('li', { class: 'muted', style: 'cursor:default', text: side === 'staged' ? t('Nothing staged') : t('No changes') }));
  }

  onKey(e, side) {
    const list = this.lists[side];
    if (!list.length) return;
    const i = this.sel && this.sel.side === side ? list.findIndex((f) => f.path === this.sel.path) : -1;
    if (e.key === 'a' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      this.pick(side, list.map((f) => f.path));
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const j = Math.max(0, Math.min(list.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
      if (e.shiftKey) this.click(list[j], { shiftKey: true }, list[this.anchorIndex(side, i)]);
      else this.select(list[j]);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (this.picked?.side === side) this.stagePicked();
      else if (i >= 0) this.toggleStage(list[i]);
    }
  }

  // ---------- several files ----------

  // Ctrl/Cmd+click adds or removes a file, Shift+click picks a range;
  // a plain click selects one file again.
  click(f, e, from) {
    const list = this.lists[f.side];
    if (e.shiftKey) {
      const a = from || list.find((x) => x.path === this.anchor?.path && f.side === this.anchor?.side) || list.find((x) => x.path === this.sel?.path && f.side === this.sel?.side) || f;
      const [i, j] = [list.indexOf(a), list.indexOf(f)].sort((x, y) => x - y);
      this.anchor = { side: f.side, path: a.path };
      this.sel = { side: f.side, path: f.path };
      return this.pick(f.side, list.slice(i, j + 1).map((x) => x.path));
    }
    if (e.ctrlKey || e.metaKey) {
      const paths = this.picked?.side === f.side ? new Set(this.picked.paths)
        : new Set(this.sel?.side === f.side ? [this.sel.path] : []);
      if (paths.has(f.path)) paths.delete(f.path); else paths.add(f.path);
      this.anchor = { side: f.side, path: f.path };
      return this.pick(f.side, [...paths]);
    }
    this.anchor = { side: f.side, path: f.path };
    this.select(f);
  }

  anchorIndex(side, i) {
    const list = this.lists[side];
    const a = this.anchor?.side === side ? list.findIndex((x) => x.path === this.anchor.path) : -1;
    return a >= 0 ? a : Math.max(0, i);
  }

  pick(side, paths) {
    const files = this.lists[side].filter((f) => paths.includes(f.path));
    if (files.length < 2) {
      this.picked = null;
      if (files[0]) return this.select(files[0]);
      return;
    }
    this.picked = { side, paths: new Set(files.map((f) => f.path)) };
    this.token = {};
    this.renderList('unstaged');
    this.renderList('staged');
    const staged = side === 'staged';
    const tracked = files.filter((f) => !f.untracked);
    this.diffEl.replaceChildren(el('div', { class: 'picked' },
      el('h3', { text: tn(files.length, '{n} file selected', '{n} files selected') }),
      el('div', { class: 'row' },
        el('button', { class: 'primary', onclick: () => this.stagePicked() }, staged ? t('Unstage') : t('Stage')),
        staged ? null : el('button', { class: 'danger', onclick: () => this.discardPicked() }, tracked.length === files.length ? t('Discard changes…') : t('Discard or delete…'))),
      el('p', { class: 'muted', text: t('Ctrl+click adds or removes a file, Shift+click picks a range, Ctrl+A picks all.') }),
      el('ul', { class: 'picked-list' }, ...files.map((f) => el('li', null, el('span', { class: 'st st-' + (f.code === '?' ? '\\?' : f.code), text: f.code }), ' ', f.path)))));
  }

  pickedFiles() {
    const p = this.picked;
    return p ? this.lists[p.side].filter((f) => p.paths.has(f.path)) : [];
  }

  pickedMenu(e) {
    const staged = this.picked.side === 'staged';
    const n = this.picked.paths.size;
    showMenu(e.clientX, e.clientY, [
      { header: tn(n, '{n} file selected', '{n} files selected') },
      { label: staged ? t('Unstage') : t('Stage'), action: () => this.stagePicked() },
      staged ? null : { label: t('Discard or delete…'), danger: true, action: () => this.discardPicked() },
      { label: t('Copy paths'), action: () => copy(this.pickedFiles().map((f) => f.path).join('\n')) },
    ]);
  }

  async stagePicked() {
    const files = this.pickedFiles();
    if (!files.length) return;
    const staged = this.picked.side === 'staged';
    const paths = files.flatMap((f) => (f.oldPath && staged ? [f.path, f.oldPath] : [f.path]));
    this.picked = null;
    if (staged) await this.act(() => api('unstage', { paths, amend: this.amending() }));
    else await this.act(() => api('stage', { paths }));
  }

  async discardPicked() {
    const files = this.pickedFiles();
    if (!files.length || this.picked.side !== 'unstaged') return;
    const untracked = files.filter((f) => f.untracked).map((f) => f.path);
    const paths = files.filter((f) => !f.untracked && !f.conflict).map((f) => f.path);
    const text = [
      paths.length ? tn(paths.length, 'Discard the changes in {n} file.', 'Discard the changes in {n} files.') : '',
      untracked.length ? tn(untracked.length, 'Delete {n} untracked file.', 'Delete {n} untracked files.') : '',
      t("This can't be undone."),
    ].filter(Boolean).join(' ');
    if (!(await confirm(t('Discard changes'), text, t('Discard')))) return;
    this.picked = null;
    await this.act(() => api('discard', { paths, untracked }));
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
    btn.textContent = amend ? t('Amend last commit')
      : merging && !staged ? t('Commit merge')
      : all ? t('Stage all & commit ({n})', { n: this.lists.unstaged.length })
      : tn(staged, 'Commit {n} file to {branch}', 'Commit {n} files to {branch}', { branch });
    this.stageAllFirst = !!all;

    const summary = this.msg.value.split('\n')[0];
    const meta = $('#msg-meta');
    meta.textContent = summary ? t('Summary {n}/72', { n: summary.length }) : t('Write a short summary on the first line');
    meta.classList.toggle('long', summary.length > 72);
  }

  // ---------- diff ----------

  async select(f, { keepScroll = false } = {}) {
    this.picked = null;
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
        amend: this.amending() ? 1 : 0,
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
      revs: () => (staged ? { old: this.amending() ? 'HEAD^' : 'HEAD', new: ':' } : { old: ':', new: '' }),
      emptyText: f.conflict ? t('Conflict without text changes. Resolve it, then mark it as resolved.') : t('No text changes (mode change or empty file).'),
      fileHeader: () => this.fileButtons(f),
      preview: '',
      onLink: (p) => this.app.edit(p),
      interactive: lineOps ? {
        actions: (file, hunk, lines) => {
          const n = lines?.length;
          const out = [];
          if (staged) out.push({ label: lines ? tn(n, 'Unstage {n} line', 'Unstage {n} lines') : t('Unstage hunk'), run: () => this.applyPart('unstage', f, file, hunk, lines) });
          else {
            out.push({ label: lines ? tn(n, 'Stage {n} line', 'Stage {n} lines') : t('Stage hunk'), run: () => this.applyPart('stage', f, file, hunk, lines) });
            if (!f.untracked) out.push({ label: lines ? tn(n, 'Discard {n} line', 'Discard {n} lines') : t('Discard hunk'), danger: true, run: () => this.applyPart('discard', f, file, hunk, lines) });
          }
          return out;
        },
      } : null,
    });
    if (d.truncated) this.diffEl.append(el('div', { class: 'diff-note', text: t('The diff is too large and was cut off.') }));
    if (f.conflict && files.length) this.diffEl.prepend(el('div', { class: 'diff-note', text: t('This file has merge conflicts. Edit it to resolve them, then click “Mark resolved”.') }));
    this.diffEl.scrollTop = scroll;
  }

  fileButtons(f) {
    const layout = diffModeToggle(() => this.select(f, { keepScroll: true }));
    return [layout, ...this.fileActions(f)];
  }

  fileActions(f) {
    if (f.side === 'staged') return [el('button', { class: 'small', onclick: () => this.toggleStage(f) }, t('Unstage file'))];
    if (f.conflict) return [el('button', { class: 'small primary', onclick: () => this.toggleStage(f) }, t('Mark resolved'))];
    return [
      el('button', { class: 'small', onclick: () => this.toggleStage(f) }, t('Stage file')),
      el('button', { class: 'small danger', onclick: () => this.discardFile(f) }, f.untracked ? t('Delete file') : t('Discard file')),
    ];
  }

  async applyPart(mode, f, file, hunk, lines) {
    if (mode === 'discard') {
      const text = lines
        ? tn(lines.length, "Discard the selected line in {path}? This can't be undone.", "Discard the {n} selected lines in {path}? This can't be undone.", { path: f.path })
        : t("Discard this hunk in {path}? This can't be undone.", { path: f.path });
      if (!(await confirm(t('Discard changes'), text, t('Discard')))) return;
    }
    await this.act(() => api('apply', {
      path: f.path,
      oldPath: f.side === 'staged' ? f.oldPath || '' : '',
      mode,
      untracked: !!f.untracked,
      hunk,
      hunkHeader: file.hunks[hunk].header,
      lines,
      amend: this.amending(),
    }));
  }

  // ---------- file actions ----------

  async toggleStage(f) {
    const paths = f.oldPath && f.side === 'staged' ? [f.path, f.oldPath] : [f.path];
    if (f.side === 'staged') await this.act(() => api('unstage', { paths, amend: this.amending() }));
    else await this.act(() => api('stage', { paths }));
  }

  async discardFile(f) {
    const text = f.untracked
      ? t("Delete the untracked file {path}? This can't be undone.", { path: f.path })
      : t("Discard all unstaged changes in {path}? This can't be undone.", { path: f.path });
    if (!(await confirm(f.untracked ? t('Delete file') : t('Discard changes'), text, f.untracked ? t('Delete') : t('Discard')))) return;
    await this.act(() => api('discard', f.untracked ? { untracked: [f.path] } : { paths: [f.path] }));
  }

  fileMenu(e, f) {
    const staged = f.side === 'staged';
    showMenu(e.clientX, e.clientY, [
      staged ? { label: t('Unstage'), action: () => this.toggleStage(f) }
        : { label: f.conflict ? t('Mark as resolved') : t('Stage'), action: () => this.toggleStage(f) },
      !staged ? { label: f.untracked ? t('Delete file…') : t('Discard changes…'), danger: true, action: () => this.discardFile(f) } : null,
      '-',
      f.code !== 'D' ? { label: t('Edit file'), action: () => this.app.edit(f.path) } : null,
      f.code !== 'D' && isHTML(f.path) ? { label: t('Open in browser'), action: () => openInBrowser(f.path) } : null,
      f.code !== 'D' && isMarkdown(f.path) ? { label: t('Preview'), action: () => previewDialog(f.path, '', (p) => this.app.edit(p)) } : null,
      f.code !== 'D' && isDataFile(f.path) ? { label: t('API'), hint: t('OpenAPI / Swagger'), action: () => specDialog({ path: f.path, oldPath: f.oldPath, oldRev: f.untracked || f.code === 'A' ? null : staged ? 'HEAD' : ':', newRev: staged ? ':' : '' }) } : null,
      !f.untracked && f.code !== 'A' ? { label: t('Inspect file'), action: () => this.app.inspect(f.path) } : null,
      !f.untracked && f.code !== 'A' ? { label: t('Blame'), action: () => this.blame(f) } : null,
      !f.untracked ? { label: t('Show history of this file'), action: () => this.app.fileHistory(f.path) } : null,
      { label: t('Copy path'), action: () => copy(f.path) },
    ]);
  }

  // Blame of the working tree file; uncommitted lines are marked.
  async blame(f) {
    const token = (this.token = {});
    const head = el('div', { class: 'dfile-head fileview-head' },
      el('button', { class: 'small', onclick: () => this.select(f) }, t('← Diff')),
      el('span', { class: 'path', title: f.path, text: f.path }),
      el('span', { class: 'muted', text: t('blame of the working tree file') }));
    const body = el('div', null, el('div', { class: 'empty', text: t('Running git blame…') }));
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

  /** Put a message in the box, as if typed. */
  setMessage(text) {
    // through the editing commands, so Ctrl+Z brings the old text back
    this.msg.focus();
    this.msg.select();
    if (!document.execCommand('insertText', false, text) || this.msg.value !== text) this.msg.value = text;
    this.msg.dispatchEvent(new Event('input'));
    this.msg.focus();
    const end = text.indexOf('\n');
    this.msg.setSelectionRange(end < 0 ? text.length : end, end < 0 ? text.length : end);
  }

  // Amend: fill in the last message (an empty box only), say which commit
  // changes and warn when it is already pushed. Unticking puts back what
  // was there if the message wasn't edited.
  async onAmend(on) {
    const note = $('#amend-note');
    if (!on) {
      if (this.amendFill !== undefined && this.msg.value === this.amendFill) this.setMessage('');
      this.amendFill = undefined;
      note.hidden = true;
      this.update(this.app.status);
      return;
    }
    let m;
    try { m = await api('messages'); } catch (err) { return toastError(err); }
    const last = m.messages[0];
    if (!last) { $('#amend').checked = false; return toast(t('No commits yet'), 'error'); }
    if (!this.msg.value.trim()) { this.setMessage(last.message); this.amendFill = last.message; }
    note.replaceChildren(
      el('span', { text: t('Amending {sha} {subject}', { sha: last.hash, subject: last.message.split('\n')[0] }) }),
      m.pushed ? el('span', { class: 'warn', text: ' · ' + t('Already pushed: you will need to force-push') }) : '');
    note.hidden = false;
    this.update(this.app.status);
  }

  async commit() {
    const btn = $('#commit-btn');
    if (btn.disabled) return;
    const amend = $('#amend').checked;
    if (this.stageAllFirst && !(await run(() => api('stage', { paths: ['.'] }), { quiet: true }))) return;
    const res = await run(() => api('commit', { message: this.msg.value, amend, signoff: $('#signoff').checked }), { quiet: true });
    if (!res) return;
    toast(amend ? t('Amended the last commit') : t('Committed: {summary}', { summary: this.msg.value.split('\n')[0] }));
    this.msg.value = '';
    try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
    $('#amend').checked = false;
    this.amendFill = undefined;
    $('#amend-note').hidden = true;
    await this.app.refreshAll();
  }
}
