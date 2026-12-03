// Inspect tab: everything about one file. Who changed it, when, in which
// commit, branch and tag; each version's change, content and blame;
// compare any two versions; history of selected lines.
import { api, qs, el, $, run, confirm, toast, toastError, copy, fmtDate, fmtDateLong, fmtRelative, avatar, openExternal } from './util.js';
import { parseDiff, renderDiff } from './diffview.js';
import { renderFile, renderBlame } from './browse.js';
import { t, tn, lang } from './i18n.js';

const STATUS = { A: t('created'), M: t('changed'), D: t('deleted'), R: t('renamed'), C: t('copied'), T: t('type changed') };
const fmtN = (n) => (n || 0).toLocaleString(lang);
// A translated sentence with elements in it: {name} parts become nodes[name].
const rich = (s, nodes) => s.split(/(\{\w+\})/).map((p) => { const m = /^\{(\w+)\}$/.exec(p); return m && m[1] in nodes ? nodes[m[1]] : p; });

export class InspectView {
  constructor(app) {
    this.app = app;
    this.path = '';
    this.commits = [];
    this.sel = null;       // selected change
    this.view = 'change';  // change | file | blame | compare
    this.lines = null;     // {start, end, ref, list} when showing line history
    this.filters = { ref: 'HEAD', follow: true, merges: false, author: '', since: '', until: '', grep: '', pickaxe: '', regex: false };
    this.files = null;

    this.input = $('#in-file');
    this.suggest = $('#in-suggest');
    this.input.addEventListener('input', () => this.showSuggestions());
    this.input.addEventListener('focus', () => this.showSuggestions());
    this.input.addEventListener('keydown', (e) => this.suggestKeys(e));
    this.input.addEventListener('blur', () => setTimeout(() => { this.suggest.hidden = true; }, 150));
    $('#in-filters-btn').onclick = () => { $('#in-filters').hidden = !$('#in-filters').hidden; $('#in-filters-btn').classList.toggle('on', !$('#in-filters').hidden); };
    this.bindFilters();
    $('#in-list').addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const list = this.lines ? this.lines.list : this.commits;
      const i = list.findIndex((c) => c.h === this.sel?.h);
      const next = list[Math.max(0, Math.min(list.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (next) this.select(next);
    });
  }

  // ---------- file picker ----------

  async loadFiles() {
    const head = this.app.info.head;
    if (!head) return [];
    if (this.files?.head !== head) {
      try { this.files = { head, paths: await api('tree?' + qs({ h: head })) }; } catch { this.files = { head, paths: [] }; }
    }
    return this.files.paths;
  }

  async showSuggestions() {
    const paths = await this.loadFiles();
    const q = this.input.value.trim().toLowerCase();
    let hits = paths;
    if (q) {
      const words = q.split(/\s+/);
      hits = paths.filter((p) => words.every((w) => p.toLowerCase().includes(w)))
        .sort((a, b) => (a.toLowerCase().endsWith(q) ? -1 : 0) - (b.toLowerCase().endsWith(q) ? -1 : 0) || a.length - b.length);
    }
    this.hits = hits.slice(0, 40);
    this.hi = 0;
    this.suggest.replaceChildren(...this.hits.map((p, i) => {
      const parts = p.split('/');
      const name = parts.pop();
      return el('li', { class: i === 0 ? 'on' : '', onmousedown: (e) => { e.preventDefault(); this.open(p); } },
        el('span', { class: 'nm', text: name }), el('span', { class: 'muted', text: parts.join('/') }));
    }));
    if (!this.hits.length) this.suggest.append(el('li', { class: 'muted', text: paths.length ? t('No matching file') : t('No files') }));
    this.suggest.hidden = false;
  }

  suggestKeys(e) {
    if (this.suggest.hidden || !this.hits?.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      this.hi = Math.max(0, Math.min(this.hits.length - 1, this.hi + (e.key === 'ArrowDown' ? 1 : -1)));
      [...this.suggest.children].forEach((li, i) => li.classList.toggle('on', i === this.hi));
      this.suggest.children[this.hi]?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter') {
      e.preventDefault();
      this.open(this.hits[this.hi]);
    } else if (e.key === 'Escape') {
      this.suggest.hidden = true;
    }
  }

  // ---------- filters ----------

  bindFilters() {
    const f = this.filters;
    const ids = { author: 'in-author', since: 'in-since', until: 'in-until', grep: 'in-grep', pickaxe: 'in-pickaxe' };
    let timer = 0;
    const later = () => { clearTimeout(timer); timer = setTimeout(() => this.reload(), 350); };
    for (const [k, id] of Object.entries(ids)) $('#' + id).addEventListener('input', (e) => { f[k] = e.target.value; later(); });
    for (const [k, id] of [['follow', 'in-follow'], ['merges', 'in-merges'], ['regex', 'in-regex']]) {
      $('#' + id).checked = f[k];
      $('#' + id).addEventListener('change', (e) => { f[k] = e.target.checked; this.reload(); });
    }
    $('#in-ref').addEventListener('change', (e) => { f.ref = e.target.value; this.reload(); });
    $('#in-clear').onclick = () => {
      Object.assign(f, { author: '', since: '', until: '', grep: '', pickaxe: '', regex: false, merges: false, follow: true });
      for (const id of Object.values(ids)) $('#' + id).value = '';
      $('#in-regex').checked = false; $('#in-merges').checked = false; $('#in-follow').checked = true;
      this.reload();
    };
  }

  renderRefSelect() {
    const sel = $('#in-ref');
    const cur = this.filters.ref;
    const refs = this.app.refs || [];
    sel.replaceChildren(
      el('option', { value: 'HEAD', text: this.app.info.branch ? t('Current branch ({branch})', { branch: this.app.info.branch }) : t('Current branch') }),
      el('option', { value: 'all', text: t('All branches and tags') }),
      el('optgroup', { label: t('Branches') }, ...refs.filter((r) => r.type === 'head').map((r) => el('option', { value: r.short, text: r.short }))),
      el('optgroup', { label: t('Remote branches') }, ...refs.filter((r) => r.type === 'remote').map((r) => el('option', { value: r.short, text: r.short }))),
      el('optgroup', { label: t('Tags') }, ...refs.filter((r) => r.type === 'tag').map((r) => el('option', { value: r.short, text: r.short }))));
    sel.value = [...sel.querySelectorAll('option')].some((o) => o.value === cur) ? cur : 'HEAD';
  }

  activeFilters() {
    const f = this.filters;
    return [f.ref !== 'HEAD' && (f.ref === 'all' ? t('all branches') : f.ref), f.author && t('author “{name}”', { name: f.author }), f.since && t('since {date}', { date: f.since }),
      f.until && t('until {date}', { date: f.until }), f.grep && t('message “{text}”', { text: f.grep }),
      f.pickaxe && (f.regex ? t('code matching “{text}”', { text: f.pickaxe }) : t('code containing “{text}”', { text: f.pickaxe })),
      !f.follow && t('renames not followed'), f.merges && t('with merges')].filter(Boolean);
  }

  // ---------- loading ----------

  /** Show a file; optionally select one commit of its history. */
  async open(path, h) {
    this.suggest.hidden = true;
    this.path = path;
    this.input.value = path;
    this.lines = null;
    this.want = h;
    try { localStorage.setItem('canopy-inspect', path); } catch { /* ignore */ }
    await this.reload();
  }

  async show() {
    this.renderRefSelect();
    if (!this.path) {
      let last = '';
      try { last = localStorage.getItem('canopy-inspect') || ''; } catch { /* ignore */ }
      const paths = await this.loadFiles();
      if (last && paths.includes(last)) return this.open(last);
      this.renderEmpty();
    }
  }

  renderEmpty() {
    $('#in-summary').replaceChildren();
    $('#in-list').replaceChildren(el('div', { class: 'empty' }, el('strong', { text: t('Inspect a file') }),
      el('span', { class: 'muted', text: t('Type a file name above to see who changed it, when, and why.') })));
    $('#in-detail').replaceChildren();
  }

  async reload() {
    if (!this.path) return this.renderEmpty();
    const f = this.filters;
    const token = (this.token = {});
    $('#in-list').replaceChildren(el('div', { class: 'empty', text: t('Reading history…') }));
    let d;
    try {
      d = await api('filelog?' + qs({
        path: this.path, ref: f.ref, follow: f.follow ? 1 : 0, merges: f.merges ? 1 : 0,
        author: f.author, since: f.since, until: f.until, grep: f.grep, pickaxe: f.pickaxe, regex: f.regex ? 1 : 0,
      }));
    } catch (e) {
      if (token === this.token) $('#in-list').replaceChildren(el('div', { class: 'empty', text: e.message }));
      return;
    }
    if (token !== this.token) return;
    this.commits = d.commits;
    this.truncated = d.truncated;
    this.renderSummary();
    this.renderList();
    const pick = this.commits.find((c) => c.h === this.want) || this.commits[0];
    this.want = null;
    if (pick) this.select(pick); else $('#in-detail').replaceChildren(el('div', { class: 'empty', text: t('No changes match.') }));
  }

  renderSummary() {
    const cs = this.commits;
    const box = $('#in-summary');
    const filters = this.activeFilters();
    if (!cs.length) {
      box.replaceChildren(el('div', { class: 'in-sum-title' }, el('strong', { text: this.path })),
        el('div', { class: 'muted', text: filters.length ? t('No changes with {filters}.', { filters: filters.join(', ') }) : t('This file has no history here.') }));
      return;
    }
    const by = new Map();
    for (const c of cs) {
      const k = c.ae.toLowerCase();
      const a = by.get(k) || { name: c.an, email: c.ae, n: 0 };
      a.n++;
      by.set(k, a);
    }
    const authors = [...by.values()].sort((a, b) => b.n - a.n);
    const first = cs[cs.length - 1], last = cs[0];
    const adds = cs.reduce((s, c) => s + c.add, 0), dels = cs.reduce((s, c) => s + c.del, 0);
    const created = first.status === 'A' && !this.truncated;
    box.replaceChildren(...[
      el('div', { class: 'in-sum-title' }, el('strong', { title: this.path, text: this.path.split('/').pop() }), el('span', { class: 'muted', text: this.path })),
      el('div', { class: 'in-stats' },
        stat(fmtN(cs.length) + (this.truncated ? '+' : ''), tn(cs.length, 'change', 'changes')),
        stat(fmtN(authors.length), tn(authors.length, 'author', 'authors')),
        stat(`+${fmtN(adds)} −${fmtN(dels)}`, t('lines')),
        stat(fmtRelative(last.at), t('last change'))),
      el('div', { class: 'in-facts' },
        created ? el('div', null, ...rich(t('Created {when} by {name} in {hash}', { name: first.an }), { when: el('b', { text: fmtRelative(first.at) }), hash: this.hashLink(first.h) }))
          : el('div', { class: 'muted', text: t('Oldest change shown: {date}', { date: fmtDate(first.at).slice(0, 10) }) }),
        el('div', null, ...rich(t('Last changed {when} by {name} in {hash}', { name: last.an }), { when: el('b', { text: fmtRelative(last.at) }), hash: this.hashLink(last.h) }))),
      el('div', { class: 'in-authors' }, ...authors.slice(0, 5).map((a) => el('span', { class: 'in-author', title: `${a.name} <${a.email}>`, onclick: () => { $('#in-author').value = a.name; this.filters.author = a.name; $('#in-filters').hidden = false; this.reload(); } },
        avatar(a.name, a.email), a.name.split(' ')[0], el('span', { class: 'muted', text: ` ${Math.round((a.n / cs.length) * 100)}%` })))),
      filters.length ? el('div', { class: 'in-filtered' }, t('Filtered: {filters}', { filters: filters.join(' · ') })) : null,
    ].filter(Boolean));
  }

  hashLink(h) {
    return el('a', { class: 'sha', onclick: () => { const c = this.commits.find((x) => x.h === h); if (c) this.select(c); } }, h.slice(0, 8));
  }

  renderList() {
    const list = $('#in-list');
    list.replaceChildren();
    if (this.lines) {
      list.append(el('div', { class: 'in-lines-banner' },
        el('span', null, ...rich(tn(this.lines.list.length, 'History of lines {range} ({n} change)', 'History of lines {range} ({n} changes)'), { range: el('b', { text: `${this.lines.start}–${this.lines.end}` }) })),
        el('button', { class: 'small', onclick: () => { this.lines = null; this.renderList(); if (this.commits[0]) this.select(this.commits[0]); } }, t('Back to file history'))));
    }
    const rows = this.lines ? this.lines.list : this.commits;
    for (const c of rows) {
      const refs = (this.app.refsByHash.get(c.h) || []).slice(0, 3);
      const st = c.status || 'M';
      list.append(el('div', {
        class: 'in-row' + (this.sel?.h === c.h ? ' selected' : ''),
        dataset: { h: c.h },
        onclick: () => this.select(c),
      },
      avatar(c.an, c.ae),
      el('div', { class: 'in-row-main' },
        el('div', { class: 'in-row-subj' }, ...refs.map((r) => el('span', { class: `ref ${r.type}`, text: r.short })), el('span', { class: 'subj', text: c.s })),
        el('div', { class: 'in-row-meta' },
          el('span', { text: c.an }),
          el('span', { class: 'muted', title: fmtDateLong(c.at), text: fmtRelative(c.at) }),
          el('span', { class: 'sha muted', text: c.h.slice(0, 7) }),
          !this.lines && st !== 'M' ? el('span', { class: `in-st st-${st}`, text: st === 'R' ? t('renamed from {name}', { name: c.oldPath?.split('/').pop() }) : STATUS[st] || st }) : null,
          !this.lines && !c.binary ? el('span', { class: 'nums' }, el('span', { class: 'a', text: '+' + c.add }), el('span', { class: 'd', text: '−' + c.del })) : null))));
    }
    if (this.truncated && !this.lines) list.append(el('div', { class: 'muted in-more', text: t('Older changes not shown. Narrow the filters to go further back.') }));
  }

  // ---------- selected change ----------

  select(c) {
    this.sel = c;
    $('#in-list').querySelectorAll('.in-row').forEach((r) => r.classList.toggle('selected', r.dataset.h === c.h));
    $('#in-list').querySelector('.in-row.selected')?.scrollIntoView({ block: 'nearest' });
    this.renderDetail();
  }

  async renderDetail() {
    const c = this.sel;
    const box = $('#in-detail');
    const token = (this.detailToken = {});
    const path = c.path || this.path;
    const exists = c.status !== 'D';
    const web = this.app.web();
    const where = el('div', { class: 'in-where muted', text: t('Looking up branches and tags…') });
    const msg = el('div', { class: 'commit-msg' }, el('span', { class: 'title', text: c.s }));
    const tr = (k, ...v) => el('tr', null, el('td', { text: k }), el('td', null, ...v));
    const head = el('div', { class: 'commit-head in-head' },
      msg,
      el('table', null,
        tr(t('Commit'), el('span', { class: 'sha', text: c.h }), ' ', el('a', { onclick: () => copy(c.h) }, t('copy'))),
        tr(t('Author'), avatar(c.an, c.ae), ` ${c.an} <${c.ae}>`, el('span', { class: 'muted' }, '  ', fmtDateLong(c.at))),
        c.cn && (c.cn !== c.an || c.ct !== c.at) ? tr(t('Committer'), `${c.cn}`, el('span', { class: 'muted' }, '  ', fmtDateLong(c.ct))) : null,
        !this.lines ? tr(t('Change'), `${STATUS[c.status] || STATUS.M}`, c.oldPath ? ' ' + t('from {path}', { path: c.oldPath }) : '', c.binary ? ' ' + t('(binary)') : ` · +${c.add} −${c.del}`, path !== this.path ? el('span', { class: 'muted', text: '  ' + t('(named {path} here)', { path }) }) : null) : null,
        tr(t('Where'), where)),
      el('div', { class: 'in-actions' },
        el('button', { class: 'small', onclick: () => { this.app.showTab('history'); this.app.history.jump(c.h); } }, t('Show in History')),
        web?.file && exists ? el('button', { class: 'small', onclick: () => openExternal(web.file(c.h, path)) }, t('Open on {site}', { site: web.name })) : null,
        web?.file && exists ? el('button', { class: 'small', onclick: () => copy(web.file(c.h, path)) }, t('Copy permalink')) : null,
        el('button', { class: 'small', onclick: () => copy(`${c.h.slice(0, 10)} ${c.s}`) }, t('Copy reference')),
        exists ? el('button', { class: 'small danger', onclick: () => this.restore(c, path) }, t('Restore this version…')) : null));
    const tabs = el('div', { class: 'seg-ctl in-tabs' });
    const views = [['change', this.lines ? t('Lines changed') : t('Change')], ['file', t('File at this version')], ['blame', t('Blame')], ['compare', t('Compare')]];
    for (const [v, label] of views) {
      tabs.append(el('button', { class: this.view === v ? 'on' : '', disabled: !exists && (v === 'file' || v === 'blame'), onclick: () => { this.view = v; this.renderDetail(); } }, label));
    }
    const body = el('div', { class: 'in-body' }, el('div', { class: 'empty', text: t('Loading…') }));
    box.replaceChildren(head, el('div', { class: 'in-tabbar' }, tabs), body);
    box.scrollTop = 0;

    // full message and where the commit is
    api('commit?' + qs({ h: c.h })).then((info) => {
      if (token !== this.detailToken) return;
      const [, ...rest] = info.message.split('\n');
      if (rest.join('').trim()) msg.append('\n' + rest.join('\n').replace(/^\n+/, ''));
    }).catch(() => {});
    api('contains?' + qs({ h: c.h })).then((w) => {
      if (token !== this.detailToken) return;
      const chips = (list, cls, max = 8) => list.slice(0, max).map((n) => el('span', { class: `ref ${cls}`, text: n }));
      where.className = 'in-where';
      where.replaceChildren(...[
        w.firstTag ? el('span', { class: 'in-released' }, ...rich(t('First released in {tag}'), { tag: el('b', { text: w.firstTag }) })) : el('span', { class: 'muted', text: t('Not in any tag yet') }),
        w.branches.length ? el('div', null, el('span', { class: 'muted', text: t('Branches:') + ' ' }), ...chips(w.branches, 'head'), w.branches.length > 8 ? ` +${w.branches.length - 8}` : '') : el('div', { class: 'muted', text: t('Not on any local branch') }),
        w.remotes.length ? el('div', null, el('span', { class: 'muted', text: t('Remote:') + ' ' }), ...chips(w.remotes, 'remote', 6), w.remotes.length > 6 ? ` +${w.remotes.length - 6}` : '') : null,
        w.tags.length ? el('div', null, el('span', { class: 'muted', text: t('Tags:') + ' ' }), ...chips(w.tags, 'tag', 8), w.tags.length > 8 ? ` +${w.tags.length - 8}` : '') : null,
      ].filter(Boolean));
    }).catch(() => { where.textContent = '–'; });

    try {
      if (this.view === 'change') {
        const diff = this.lines ? { diff: c.diff } : await api('commit/diff?' + qs({ h: c.h, path, old: c.oldPath || '' }));
        if (token !== this.detailToken) return;
        body.replaceChildren();
        renderDiff(body, parseDiff(diff.diff), { emptyText: t('No text changes (renamed only, or binary).'), preview: c.h, onLink: (p) => this.open(p, c.h), revs: () => ({ old: c.h + '^', new: c.h }) });
      } else if (this.view === 'file') {
        const blob = await api('blob?' + qs({ h: c.h, path }));
        if (token !== this.detailToken) return;
        body.replaceChildren(el('div', { class: 'in-hint muted', text: t('Click a line number, then Shift+click another, to see the history of those lines.') }));
        renderFile(body, blob, { path, rev: c.h, onLink: (p) => this.open(p, c.h) });
        this.lineSelect(body, c, path);
      } else if (this.view === 'blame') {
        const data = await api('blame?' + qs({ h: c.h, path }));
        if (token !== this.detailToken) return;
        body.replaceChildren();
        renderBlame(body, data, { onCommit: (h) => { const hit = this.commits.find((x) => x.h === h); if (hit) { this.view = 'change'; this.select(hit); } else { this.app.showTab('history'); this.app.history.jump(h); } } });
      } else {
        this.renderCompare(body, c, path, token);
      }
    } catch (e) {
      if (token === this.detailToken) body.replaceChildren(el('div', { class: 'empty', text: e.message }));
    }
  }

  renderCompare(body, c, path, token) {
    const others = this.commits.filter((x) => x.h !== c.h && x.status !== 'D');
    const idx = this.commits.findIndex((x) => x.h === c.h);
    const prev = this.commits.slice(idx + 1).find((x) => x.status !== 'D');
    const sel = el('select', null,
      el('option', { value: 'WORKTREE', text: t('Working copy (your files now)') }),
      ...others.map((x) => el('option', { value: x.h, text: `${x.h.slice(0, 7)} · ${fmtDate(x.at).slice(0, 10)} · ${x.s.slice(0, 60)}` })));
    sel.value = this.compareWith && (this.compareWith === 'WORKTREE' || others.some((x) => x.h === this.compareWith)) ? this.compareWith : (prev?.h || 'WORKTREE');
    const out = el('div');
    const draw = async () => {
      this.compareWith = sel.value;
      out.replaceChildren(el('div', { class: 'empty', text: t('Comparing…') }));
      const other = this.commits.find((x) => x.h === sel.value);
      // older version on the left
      let q;
      if (sel.value === 'WORKTREE') q = { a: c.h, b: 'WORKTREE', path: this.path, pathA: path };
      else if (other.at <= c.at) q = { a: other.h, b: c.h, path, pathA: other.path };
      else q = { a: c.h, b: other.h, path: other.path, pathA: path };
      try {
        const d = await api('compare2?' + qs(q));
        if (token !== this.detailToken) return;
        out.replaceChildren();
        renderDiff(out, parseDiff(d.diff), { emptyText: t('The two versions are the same.') });
      } catch (e) { out.replaceChildren(el('div', { class: 'empty', text: e.message })); }
    };
    sel.onchange = draw;
    body.replaceChildren(el('div', { class: 'in-compare-bar' }, el('span', { class: 'muted', text: t('This version ({hash}) compared with', { hash: c.h.slice(0, 7) }) }), sel), out);
    draw();
  }

  // pick a range of lines in the file view, then show their history
  lineSelect(body, c, path) {
    const rows = [...body.querySelectorAll('.filev .dl')];
    let start = null, end = null;
    const bar = el('div', { class: 'in-linebar', hidden: true });
    body.prepend(bar);
    const paint = () => {
      rows.forEach((r, i) => r.classList.toggle('picked-line', start !== null && i + 1 >= start && i + 1 <= (end ?? start)));
      if (start === null) { bar.hidden = true; return; }
      const a = start, b = end ?? start;
      bar.hidden = false;
      bar.replaceChildren(el('span', null, ...rich(t('Lines {range}'), { range: el('b', { text: a === b ? `${a}` : `${a}–${b}` }) })),
        el('button', { class: 'small primary', onclick: () => this.lineHistory(path, a, b, c.h) }, t('History of these lines')),
        el('button', { class: 'small', onclick: () => { start = end = null; paint(); } }, t('Clear')));
    };
    rows.forEach((r, i) => {
      const ln = r.querySelector('.ln');
      ln.classList.add('pick');
      ln.addEventListener('click', (e) => {
        const n = i + 1;
        if (e.shiftKey && start !== null) { end = n; if (end < start) [start, end] = [end, start]; } else { start = n; end = null; }
        paint();
      });
    });
  }

  async lineHistory(path, start, end, ref) {
    try {
      const list = await api('linelog?' + qs({ path, start, end, ref }));
      this.lines = { start, end, ref, list };
      this.view = 'change';
      this.renderList();
      if (list[0]) this.select(list[0]);
    } catch (e) { toastError(e); }
  }

  async restore(c, path) {
    if (!(await confirm(t('Restore this version'), t('Replace {path} in your working copy with the version from {hash} ({date})? Unsaved changes to it are lost.', { path: this.path, hash: c.h.slice(0, 7), date: fmtDate(c.at).slice(0, 10) }), t('Restore')))) return;
    const res = await run(() => api('restorefile', { h: c.h, path: this.path, from: path }), { quiet: true });
    if (res) toast(t('Restored {path} from {hash}. Review it in Changes.', { path: this.path, hash: c.h.slice(0, 7) }));
    this.app.refreshStatus();
  }
}

function stat(value, label) {
  return el('div', { class: 'in-stat' }, el('b', { text: value }), el('span', { class: 'muted', text: label }));
}
