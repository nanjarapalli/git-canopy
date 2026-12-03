// History view: commit graph (virtual list), find, commit details and diff.
import { api, qs, el, $, fmtDate, fmtDateLong, fmtRelative, avatar, openExternal, showMenu, run, confirm, copy, toast, toastError, isHTML, openInBrowser } from './util.js';
import { GraphLayout, rowSVG, ROW_H } from './graph.js';
import { parseDiff, renderDiff, diffModeToggle } from './diffview.js';
import { renderTree, renderFile, renderBlame } from './browse.js';
import { t, tn } from './i18n.js';
import { isMarkdown, previewDialog } from './markdown.js';
import { isDataFile, specDialog } from './openapi.js';

export const WORKTREE = '__worktree__';
export const INDEX = '__index__';
const PAGE = 1500;

export class HistoryView {
  constructor(app) {
    this.app = app;
    this.list = $('#commit-list');
    this.spacer = this.list.querySelector('.vspacer');
    this.commits = [];
    this.byHash = new Map();
    this.children = new Map();
    this.layout = new GraphLayout();
    this.selected = null;
    this.done = true; // nothing to page in until the first reload
    this.loading = false;
    this.matches = [];
    this.matchPos = -1;
    this.gen = 0;
    this.filesMode = 'changed';
    this.treeOpen = new Set();

    this.list.addEventListener('scroll', () => this.schedule());
    new ResizeObserver(() => this.schedule()).observe(this.list);
    this.list.addEventListener('keydown', (e) => this.onKey(e));
    this.list.addEventListener('mousedown', (e) => {
      const row = e.target.closest('.crow');
      if (row && e.button === 0) this.select(row.dataset.h);
    });
    this.list.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('.crow');
      if (!row) return;
      e.preventDefault();
      const ref = e.target.closest('.ref');
      if (ref) return this.refMenu(e, ref.dataset.name);
      this.select(row.dataset.h);
      this.commitMenu(e, row.dataset.h);
    });

    $('#opt-all').addEventListener('change', () => this.reload());
    const pf = $('#path-filter');
    pf.addEventListener('change', () => this.reload());
    pf.addEventListener('search', () => this.reload());

    const find = $('#find');
    find.addEventListener('input', () => this.computeMatches());
    find.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); this.findStep(e.shiftKey ? -1 : 1); }
      if (e.key === 'Escape') { find.value = ''; this.computeMatches(); this.list.focus(); }
    });
    $('#find-next').onclick = () => this.findStep(1);
    $('#find-prev').onclick = () => this.findStep(-1);
  }

  // ---------- loading ----------

  async reload() {
    const gen = ++this.gen;
    this.loading = true;
    const keep = this.selected;
    let rows;
    try {
      rows = await api('log?' + qs({ all: $('#opt-all').checked ? 1 : 0, path: $('#path-filter').value.trim(), limit: PAGE }));
    } catch (e) {
      this.loading = false;
      return toastError(e);
    }
    if (gen !== this.gen) return;
    this.commits = [];
    this.byHash.clear();
    this.children.clear();
    this.layout = new GraphLayout();
    this.done = rows.length < PAGE;
    this.addPseudo();
    this.append(rows);
    this.loading = false;
    this.computeMatches(false);
    const target = keep && this.byHash.has(keep) ? keep
      : this.app.info.head && this.byHash.has(this.app.info.head) ? this.app.info.head
      : this.commits[0]?.h;
    this.selected = null;
    if (target) this.select(target, { scroll: !keep || keep !== target });
    else this.showEmpty();
    this.render();
  }

  addPseudo() {
    if ($('#path-filter').value.trim()) return;
    const st = this.app.status || [];
    const unstaged = st.filter((f) => f.y !== ' ' || f.x === '?').length;
    const staged = st.filter((f) => f.x !== ' ' && f.x !== '?').length;
    const head = this.app.info.head;
    const base = head ? [head] : [];
    const pseudo = [];
    if (unstaged) pseudo.push({ h: WORKTREE, p: staged ? [INDEX] : base, s: tn(unstaged, 'Uncommitted changes, not staged ({n} file)', 'Uncommitted changes, not staged ({n} files)'), pseudo: true });
    if (staged) pseudo.push({ h: INDEX, p: base, s: tn(staged, 'Staged changes, not committed ({n} file)', 'Staged changes, not committed ({n} files)'), pseudo: true });
    this.append(pseudo);
  }

  append(rows) {
    for (const c of rows) {
      if (this.byHash.has(c.h)) continue;
      c.i = this.commits.length;
      c.row = this.layout.add(c);
      this.commits.push(c);
      this.byHash.set(c.h, c);
      for (const p of c.p) {
        if (!this.children.has(p)) this.children.set(p, []);
        this.children.get(p).push(c.h);
      }
    }
    this.spacer.style.height = (this.commits.length * ROW_H + (this.done ? 0 : ROW_H)) + 'px';
  }

  async loadMore() {
    if (this.loading || this.done) return;
    this.loading = true;
    const gen = this.gen;
    const real = this.commits.filter((c) => !c.pseudo).length;
    try {
      const rows = await api('log?' + qs({ all: $('#opt-all').checked ? 1 : 0, path: $('#path-filter').value.trim(), limit: PAGE, skip: real }));
      if (gen !== this.gen) return;
      this.done = rows.length < PAGE;
      this.append(rows);
      this.computeMatches(false);
      this.render();
    } catch (e) {
      toastError(e);
    } finally {
      this.loading = false;
    }
  }

  // ---------- rendering ----------

  schedule() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.render(); });
  }

  render() {
    const top = this.list.scrollTop;
    const h = this.list.clientHeight;
    const first = Math.max(0, Math.floor(top / ROW_H) - 10);
    const last = Math.min(this.commits.length, Math.ceil((top + h) / ROW_H) + 10);
    const refs = this.app.refsByHash;
    const head = this.app.info.head;
    const branch = this.app.info.branch;
    const matchSet = this.matchSet || new Set();
    const frag = document.createDocumentFragment();
    let lanes = 1; // same graph width for all visible rows keeps subjects aligned
    for (let i = first; i < last; i++) lanes = Math.max(lanes, this.commits[i].row.width);
    for (let i = first; i < last; i++) {
      const c = this.commits[i];
      const row = el('div', {
        class: 'crow' + (c.h === this.selected ? ' selected' : '') + (matchSet.has(c.h) ? ' match' : ''),
        style: `top:${i * ROW_H}px`,
        dataset: { h: c.h },
      });
      row.innerHTML = rowSVG(c.row, c, { isHead: c.h === head, pseudo: c.pseudo, lanes });
      const subj = el('span', { class: 'subj' + (c.pseudo ? ' pseudo' : ''), title: c.s });
      if (!branch && c.h === head) subj.append(el('span', { class: 'ref detached', text: 'HEAD', title: t('Detached HEAD') }));
      for (const r of refs.get(c.h) || []) {
        const current = r.type === 'head' && r.short === branch;
        subj.append(el('span', {
          class: `ref ${r.type}${current ? ' current' : ''}`,
          title: `${r.name}${r.track ? ' ' + r.track : ''}`,
          dataset: { name: r.name },
          text: (r.type === 'tag' ? '◆ ' : '') + r.short,
        }));
      }
      subj.append(c.s);
      row.append(subj);
      if (!c.pseudo) {
        row.append(
          el('span', { class: 'who', title: `${c.an} <${c.ae}>` }, avatar(c.an, c.ae), el('span', { text: c.an })),
          el('span', { class: 'date', title: fmtDate(c.at), text: fmtRelative(c.at) }),
          el('span', { class: 'sha', text: c.h.slice(0, 8) }));
      }
      frag.append(row);
    }
    if (!this.done) {
      frag.append(el('div', { class: 'load-more', style: `top:${this.commits.length * ROW_H}px`, text: t('Loading more commits…') }));
      if (last >= this.commits.length - 20) this.loadMore();
    }
    this.list.replaceChildren(this.spacer, frag);
  }

  scrollTo(i) {
    const top = i * ROW_H;
    const h = this.list.clientHeight;
    if (top < this.list.scrollTop) this.list.scrollTop = top;
    else if (top + ROW_H > this.list.scrollTop + h) this.list.scrollTop = top - h + ROW_H * 2;
  }

  // ---------- selection & keyboard ----------

  select(h, { scroll = true } = {}) {
    if (!this.byHash.has(h)) return;
    const changed = this.selected !== h;
    this.selected = h;
    if (scroll) this.scrollTo(this.byHash.get(h).i);
    this.render();
    if (changed) this.showDetail(h);
  }

  /** Scroll to the current commit (HEAD) and select it. */
  async goHead() {
    const h = this.app.info.head;
    if (!h) { toast(t('No current commit yet.')); return; }
    await this.jump(h);
    const c = this.byHash.get(h);
    if (c) this.list.scrollTop = Math.max(0, c.i * ROW_H - this.list.clientHeight / 2 + ROW_H);
    this.list.focus();
  }

  async jump(h) {
    // a parent may not be loaded yet: keep loading pages until it is
    while (!this.byHash.has(h) && !this.done) {
      await this.loadMore();
      if (this.loading) await new Promise((r) => setTimeout(r, 50));
    }
    if (this.byHash.has(h)) this.select(h);
    else toastError(new Error(t('Commit {hash} is not in the current view', { hash: h.slice(0, 8) })));
  }

  onKey(e) {
    const c = this.byHash.get(this.selected);
    const i = c ? c.i : -1;
    const page = Math.max(1, Math.floor(this.list.clientHeight / ROW_H) - 1);
    const go = (j) => { e.preventDefault(); const x = this.commits[Math.max(0, Math.min(this.commits.length - 1, j))]; if (x) this.select(x.h); };
    switch (e.key) {
      case 'ArrowDown': case 'j': return go(i + 1);
      case 'ArrowUp': case 'k': return go(i - 1);
      case 'PageDown': return go(i + page);
      case 'PageUp': return go(i - page);
      case 'Home': return go(0);
      case 'End': return go(this.commits.length - 1);
      case 'h': case 'H': e.preventDefault(); e.stopPropagation(); return this.goHead();
      case '/': e.preventDefault(); $('#find').focus(); return;
      case 'n': return this.findStep(1);
      case 'N': return this.findStep(-1);
    }
  }

  // ---------- find ----------

  computeMatches(jump = true) {
    const q = $('#find').value.trim().toLowerCase();
    this.matches = [];
    if (q) {
      for (const c of this.commits) {
        if (c.pseudo) continue;
        if (c.h.startsWith(q) || c.s.toLowerCase().includes(q) || c.an.toLowerCase().includes(q) || c.ae.toLowerCase().includes(q)) this.matches.push(c.h);
      }
    }
    this.matchSet = new Set(this.matches);
    const cur = this.byHash.get(this.selected);
    this.matchPos = -1;
    if (jump && this.matches.length) {
      const next = this.matches.findIndex((h) => this.byHash.get(h).i >= (cur ? cur.i : 0));
      this.matchPos = next === -1 ? 0 : next;
      this.select(this.matches[this.matchPos]);
    } else {
      this.matchPos = this.matches.indexOf(this.selected);
      this.render();
    }
    this.findStatus(q);
  }

  findStep(dir) {
    if (!this.matches.length) return;
    const cur = this.byHash.get(this.selected)?.i ?? -1;
    let pos;
    if (dir > 0) pos = this.matches.findIndex((h) => this.byHash.get(h).i > cur);
    else pos = this.matches.findLastIndex((h) => this.byHash.get(h).i < cur);
    if (pos === -1) pos = dir > 0 ? 0 : this.matches.length - 1;
    this.matchPos = pos;
    this.select(this.matches[pos]);
    this.findStatus($('#find').value.trim());
  }

  findStatus(q) {
    $('#find-status').textContent = !q ? '' : this.matches.length
      ? `${this.matchPos + 1 || '–'} / ${this.matches.length}${this.done ? '' : '+'}`
      : t('no match');
  }

  // ---------- details ----------

  showEmpty() {
    $('#detail-main').replaceChildren(el('div', { class: 'empty', text: t('No commits yet. Stage files in Changes and commit.') }));
    $('#detail-files').replaceChildren();
  }

  async showDetail(h) {
    const token = (this.detailToken = {});
    this.fileView = null;
    const main = $('#detail-main');
    const files = $('#detail-files');
    const c = this.byHash.get(h);
    try {
      if (c.pseudo) {
        const staged = h === INDEX;
        const d = await api('wtdiff?' + qs({ staged: staged ? 1 : 0 }));
        if (token !== this.detailToken) return;
        const parsed = parseDiff(d.diff);
        const untracked = staged ? [] : (this.app.status || []).filter((f) => f.x === '?');
        const headEl = el('div', { class: 'commit-head' },
          el('div', { class: 'commit-msg' }, el('span', { class: 'title', text: c.s })),
          el('p', { class: 'muted' }, untracked.length ? tn(untracked.length, '{n} untracked file not shown.', '{n} untracked files not shown.') + ' ' : '',
            el('a', { onclick: () => this.app.showTab('changes') }, t('Open in Changes →'))));
        this.renderDetail(main, files, headEl, parsed, d.truncated,
          parsed.map((f) => ({ path: f.path, oldPath: f.oldPath, status: f.status })), h);
        return;
      }
      const [info, d] = await Promise.all([api('commit?' + qs({ h })), api('commit/diff?' + qs({ h }))]);
      if (token !== this.detailToken) return;
      const link = (x) => el('a', { title: x, onclick: () => this.jump(x) }, x.slice(0, 10));
      const kids = (this.children.get(h) || []).filter((k) => !this.byHash.get(k)?.pseudo);
      const [title, ...body] = info.message.split('\n');
      const refs = this.app.refsByHash.get(h) || [];
      const tr = (k, ...v) => el('tr', null, el('td', { text: k }), el('td', null, ...v));
      const headEl = el('div', { class: 'commit-head' },
        el('table', null,
          tr(t('Commit'), el('span', { class: 'sha', text: info.hash }), ' ', el('a', { title: t('Copy the full hash'), onclick: () => copy(info.hash) }, t('copy'))),
          tr(t('Author'), `${info.author} <${info.authorEmail}>`, el('span', { class: 'muted' }, '  ', fmtDateLong(info.authorDate))),
          info.committer !== info.author || info.commitDate !== info.authorDate
            ? tr(t('Committer'), `${info.committer} <${info.committerEmail}>`, el('span', { class: 'muted' }, '  ', fmtDateLong(info.commitDate))) : null,
          info.parents.length ? tr(info.parents.length > 1 ? t('Parents') : t('Parent'), ...info.parents.flatMap((p) => [link(p), ' '])) : null,
          kids.length ? tr(kids.length > 1 ? t('Children') : t('Child'), ...kids.flatMap((k) => [link(k), ' '])) : null,
          refs.length ? tr(t('Refs'), refs.map((r) => r.short).join(', ')) : null,
          this.app.web()?.commit ? tr(t('Online'), el('a', { onclick: () => openExternal(this.app.web().commit(info.hash)) }, t('Open on {site}', { site: this.app.web().name }))) : null),
        el('div', { class: 'commit-msg' }, el('span', { class: 'title', text: title }), body.length ? '\n' + body.join('\n') : ''),
        info.parents.length > 1 ? el('p', { class: 'muted', text: t('Merge commit: the diff is against the first parent.') }) : null);
      this.renderDetail(main, files, headEl, parseDiff(d.diff), d.truncated, info.files, h);
    } catch (e) {
      if (token === this.detailToken) main.replaceChildren(el('div', { class: 'empty', text: e.message }));
    }
  }

  renderDetail(main, filesEl, headEl, parsed, truncated, fileList, h) {
    this.cur = { h, headEl, parsed, truncated, fileList };
    this.renderCommitMain();
    this.renderFilesPane();
  }

  // The commit header and its diff in the main detail pane.
  renderCommitMain(scrollToPath) {
    const { headEl, parsed, truncated } = this.cur;
    const main = $('#detail-main');
    main.replaceChildren(headEl);
    main.append(el('div', { class: 'diff-tools' }, diffModeToggle(() => {
      const top = main.scrollTop;
      this.renderCommitMain();
      main.scrollTop = top;
    })));
    const wrap = el('div');
    main.append(wrap);
    const h = this.cur.h;
    const revs = h === WORKTREE ? { old: ':', new: '' } : h === INDEX ? { old: 'HEAD', new: ':' } : { old: h + '^', new: h };
    renderDiff(wrap, parsed, { emptyText: t('No file changes.'), preview: h, onLink: (p) => this.showFile(h, p, 'file'), revs: () => revs });
    if (truncated) main.append(el('div', { class: 'diff-note', text: t('The diff is too large and was cut off.') }));
    main.scrollTop = 0;
    this.diffWrap = wrap;
    if (scrollToPath) this.scrollDiffTo(scrollToPath);
  }

  scrollDiffTo(path) {
    const main = $('#detail-main');
    if (!this.diffWrap?.isConnected) this.renderCommitMain();
    const target = [...this.diffWrap.querySelectorAll('.dfile')].find((d) => d.dataset.path === path);
    if (target) main.scrollTop = target.offsetTop - this.cur.headEl.offsetTop;
  }

  // Right pane: the files the commit changed, or every file in it.
  renderFilesPane() {
    const { h, fileList } = this.cur;
    const filesEl = $('#detail-files');
    const real = h && !this.byHash.get(h)?.pseudo;
    const mode = real ? this.filesMode : 'changed';
    const tab = (m, label) => el('button', {
      class: 'small' + (mode === m ? ' on' : ''),
      disabled: m === 'tree' && !real,
      onclick: () => { this.filesMode = m; this.renderFilesPane(); },
    }, label);
    const head = el('div', { class: 'files-head seg' },
      tab('changed', t('Changed ({n})', { n: fileList.length })), tab('tree', t('All files')));
    filesEl.replaceChildren(head);
    if (mode === 'tree') return this.renderTreePane(filesEl, h);

    const ul = el('ul', { class: 'flist' });
    for (const f of fileList) {
      const parts = f.path.split('/');
      const name = parts.pop();
      const exists = f.status !== 'D';
      const li = el('li', {
        title: f.oldPath && f.oldPath !== f.path ? `${f.oldPath} → ${f.path}` : f.path,
        onclick: () => {
          ul.querySelectorAll('.selected').forEach((x) => x.classList.remove('selected'));
          li.classList.add('selected');
          this.scrollDiffTo(f.path);
        },
        oncontextmenu: (e) => {
          e.preventDefault();
          showMenu(e.clientX, e.clientY, [
            { label: t('Inspect file'), action: () => this.app.inspect(f.path, real ? h : undefined) },
            { label: t('Edit file'), action: () => this.app.edit(f.path) },
            isHTML(f.path) ? { label: t('Open in browser'), hint: t('file on disk'), action: () => openInBrowser(f.path) } : null,
            real && exists && isMarkdown(f.path) ? { label: t('Preview'), action: () => previewDialog(f.path, h, (p) => this.showFile(h, p, 'file')) } : null,
            real && exists && isDataFile(f.path) ? { label: t('API'), hint: t('OpenAPI / Swagger'), action: () => specDialog({ path: f.path, oldPath: f.oldPath, oldRev: f.status === 'A' ? null : h + '^', newRev: h }) } : null,
            real ? { label: t('View file at this commit'), disabled: !exists, action: () => this.showFile(h, f.path, 'file') } : null,
            real ? { label: t('Blame at this commit'), disabled: !exists, action: () => this.showFile(h, f.path, 'blame') } : null,
            { label: t('Show history of this file'), action: () => { $('#path-filter').value = f.path; this.reload(); } },
            '-',
            { label: t('Copy path'), action: () => copy(f.path) },
          ]);
        },
      },
      el('span', { class: 'st st-' + f.status, text: f.status }),
      el('span', { class: 'fname' }, el('bdi', null, parts.length ? el('span', { class: 'muted', text: parts.join('/') + '/' }) : '', name)),
      f.binary ? el('span', { class: 'nums muted', text: t('bin') })
        : f.add !== undefined ? el('span', { class: 'nums' }, el('span', { class: 'a', text: '+' + f.add }), el('span', { class: 'd', text: '−' + f.del })) : null);
      ul.append(li);
    }
    filesEl.append(ul);
  }

  async renderTreePane(filesEl, h) {
    const box = el('div', null, el('div', { class: 'empty', text: t('Loading files…') }));
    filesEl.append(box);
    try {
      if (this.treeCache?.h !== h) this.treeCache = { h, paths: await api('tree?' + qs({ h })) };
    } catch (e) {
      box.replaceChildren(el('div', { class: 'empty', text: e.message }));
      return;
    }
    if (this.cur?.h !== h) return;
    box.replaceChildren();
    renderTree(box, this.treeCache.paths, {
      open: this.treeOpen,
      selected: this.fileView?.h === h ? this.fileView.path : undefined,
      onFile: (path) => this.showFile(h, path, this.fileView?.mode || 'file'),
    });
  }

  // Content or blame of one file at a commit, in the main detail pane.
  async showFile(h, path, mode) {
    this.fileView = { h, path, mode };
    const main = $('#detail-main');
    const token = (this.detailToken = {});
    const btn = (m, label) => el('button', { class: 'small' + (mode === m ? ' on' : ''), onclick: () => this.showFile(h, path, m) }, label);
    const changed = this.cur?.fileList?.some((f) => f.path === path);
    const head = el('div', { class: 'dfile-head fileview-head' },
      el('button', { class: 'small', title: t('Back to the commit'), onclick: () => { this.fileView = null; this.renderCommitMain(changed ? path : undefined); } }, t('← Commit')),
      el('span', { class: 'path', title: path, text: path }),
      el('span', { class: 'muted sha', text: h.slice(0, 8) }),
      el('span', { class: 'seg' }, btn('file', t('Content')), btn('blame', t('Blame'))),
      el('button', { class: 'small', onclick: () => this.app.fileHistory(path) }, t('History')),
      el('button', { class: 'small', onclick: () => this.app.inspect(path, h) }, t('Inspect')));
    const body = el('div', null, el('div', { class: 'empty', text: mode === 'blame' ? t('Running git blame…') : t('Loading…') }));
    main.replaceChildren(head, body);
    main.scrollTop = 0;
    try {
      if (mode === 'blame') {
        const data = await api('blame?' + qs({ h, path }));
        if (token !== this.detailToken) return;
        body.replaceChildren();
        renderBlame(body, data, { onCommit: (c) => this.jump(c) });
      } else {
        const blob = await api('blob?' + qs({ h, path }));
        if (token !== this.detailToken) return;
        body.replaceChildren();
        renderFile(body, blob, { path, rev: h, onLink: (p) => this.showFile(h, p, 'file') });
      }
    } catch (e) {
      if (token === this.detailToken) body.replaceChildren(el('div', { class: 'empty', text: e.message }));
    }
  }

  // ---------- menus ----------

  commitMenu(e, h) {
    const c = this.byHash.get(h);
    if (c.pseudo) {
      showMenu(e.clientX, e.clientY, [{ label: t('Open in Changes'), action: () => this.app.showTab('changes') }]);
      return;
    }
    const short = h.slice(0, 8);
    const branch = this.app.info.branch;
    const isHead = h === this.app.info.head;
    const op = (opName, extra = {}, ok) => run(() => api('commitop', { op: opName, rev: h, ...extra }), { ok }).then(() => this.app.refreshAll());
    showMenu(e.clientX, e.clientY, [
      { header: short + ' ' + c.s.slice(0, 40) },
      { label: t('Create branch here…'), action: () => this.app.createBranch(h) },
      { label: t('Create tag here…'), action: () => this.app.createTag(h) },
      { label: t('Check out this commit (detached)'), disabled: isHead, action: () => this.app.checkout(h, { detach: true }) },
      isHead ? { label: t('Amend this commit…'), action: () => this.app.amendLast() } : null,
      '-',
      { label: t('Cherry-pick onto {branch}', { branch: branch || 'HEAD' }), disabled: isHead, action: async () => {
        if (await confirm(t('Cherry-pick'), t('Apply {hash} "{subject}" on top of {branch}?', { hash: short, subject: c.s, branch: branch || 'HEAD' }), t('Cherry-pick'), false)) op('cherry-pick', {}, t('Cherry-picked {hash}', { hash: short }));
      } },
      { label: t('Revert this commit'), action: async () => {
        if (await confirm(t('Revert'), t('Create a new commit that undoes {hash} "{subject}"?', { hash: short, subject: c.s }), t('Revert'), false)) op('revert', {}, t('Reverted {hash}', { hash: short }));
      } },
      { label: t('Reset {branch} to here…', { branch: branch || 'HEAD' }), disabled: isHead, action: () => this.app.resetTo(h) },
      '-',
      { label: t('Copy commit hash'), action: () => copy(h) },
      { label: t('Copy subject'), action: () => copy(c.s) },
    ]);
  }

  refMenu(e, name) {
    const r = this.app.refs.find((x) => x.name === name);
    if (!r) return;
    const branch = this.app.info.branch;
    const items = [{ header: r.short }];
    if (r.type === 'head') {
      items.push(
        { label: t('Check out'), disabled: r.short === branch, action: () => this.app.checkout(r.short) },
        { label: t('Merge into {branch}', { branch: branch || 'HEAD' }), disabled: r.short === branch, action: () => this.app.mergeOrRebase('merge', r.short) },
        { label: t('Rebase {branch} onto this', { branch: branch || 'HEAD' }), disabled: r.short === branch, action: () => this.app.mergeOrRebase('rebase', r.short) },
        '-',
        { label: t('Delete branch…'), danger: true, disabled: r.short === branch, action: () => this.app.deleteBranch(r) });
    } else if (r.type === 'remote') {
      items.push(
        { label: t('Check out as local branch'), action: () => this.app.checkoutRemote(r) },
        { label: t('Merge into {branch}', { branch: branch || 'HEAD' }), action: () => this.app.mergeOrRebase('merge', r.short) },
        { label: t('Rebase {branch} onto this', { branch: branch || 'HEAD' }), action: () => this.app.mergeOrRebase('rebase', r.short) },
        '-',
        { label: t('Delete on the remote…'), danger: true, action: () => this.app.deleteBranch(r) });
    } else {
      items.push(
        { label: t('Check out (detached)'), action: () => this.app.checkout(r.short, { detach: true }) },
        { label: t('Delete tag…'), danger: true, action: async () => {
          if (await confirm(t('Delete tag'), t('Delete the local tag {tag}?', { tag: r.short }), t('Delete'))) {
            await run(() => api('tag/delete', { name: r.short }), { ok: t('Deleted tag {tag}', { tag: r.short }) });
            this.app.refreshAll();
          }
        } });
    }
    items.push('-', { label: t('Copy name'), action: () => copy(r.short) });
    showMenu(e.clientX, e.clientY, items);
  }
}
