// Editor: open, edit and save files in the work tree. A textarea sits on
// top of a highlighted copy of the same text; both use the same font and
// size, so the caret and selection line up with the colours.
import { api, qs, el, $, dialog, confirm, toast, toastError, showMenu, copy, isHTML, openInBrowser } from './util.js';
import { t, tn } from './i18n.js';
import { icon } from './icons.js';
import { langOf, langName, commentOf, highlight, escapeHTML } from './highlight.js';
import { isMarkdown, renderMarkdown } from './markdown.js';
import { isDataFile, looksLikeSpec, renderSpec } from './openapi.js';
import { isImage, isSVG, imageDialog, svgFromText } from './image.js';

const LINE_H = 19;
const TAB = 4;
const HIGHLIGHT_MAX = 400_000; // larger files are shown without colours

export class EditorView {
  constructor(app) {
    this.app = app;
    this.paths = null;     // files in the work tree
    this.open = new Map(); // path → buffer
    this.cur = null;       // the buffer on screen
    this.collapsed = new Set();
    this.expanded = new Set();

    this.ta = $('#ed-text');
    this.hl = $('#ed-hl');
    this.marks = $('#ed-marks');
    this.gutter = $('#ed-gutter');
    this.scroll = $('#ed-scroll');
    this.line = $('#ed-line');

    $('#ed-filter').addEventListener('input', () => this.renderTree());
    $('#ed-filter').addEventListener('keydown', (e) => this.filterKeys(e));
    $('#ed-new').onclick = () => this.newFile();
    $('#ed-reload').onclick = () => this.loadPaths(true);
    $('#ed-save').onclick = () => this.save();
    $('#ed-more').onclick = (e) => this.moreMenu(e.currentTarget);
    $('#ed-preview-btn').onclick = () => this.togglePreview();
    try { this.preview = localStorage.getItem('canopy-ed-preview') !== '0'; } catch { this.preview = true; }
    $('#ed-find-close').onclick = () => this.closeFind();
    $('#ed-find-input').addEventListener('input', () => this.find(0));
    $('#ed-find-input').addEventListener('keydown', (e) => this.findKeys(e));
    $('#ed-repl-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this.replace(e.ctrlKey || e.metaKey); } if (e.key === 'Escape') this.closeFind(); });
    $('#ed-case').onchange = () => this.find(0);
    $('#ed-find-next').onclick = () => this.find(1);
    $('#ed-find-prev').onclick = () => this.find(-1);
    $('#ed-repl').onclick = () => this.replace(false);
    $('#ed-repl-all').onclick = () => this.replace(true);

    this.ta.addEventListener('input', () => this.changed());
    // only the outer box scrolls; a scrolled text box would no longer sit on its colours
    this.ta.addEventListener('scroll', () => { this.ta.scrollLeft = 0; this.ta.scrollTop = 0; });
    this.ta.addEventListener('keydown', (e) => this.keys(e));
    for (const ev of ['click', 'keyup', 'select', 'focus']) this.ta.addEventListener(ev, () => this.caret());
    $('#view-editor').addEventListener('keydown', (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && k === 's') { e.preventDefault(); this.save(); }
      else if (mod && k === 'f' && this.cur) { e.preventDefault(); this.openFind(false); }
      else if (mod && k === 'h' && this.cur) { e.preventDefault(); this.openFind(true); }
      else if (mod && k === 'g' && this.cur) { e.preventDefault(); this.goToLine(); }
      else if (mod && e.shiftKey && k === 'v' && this.cur && !$('#ed-preview-btn').hidden) { e.preventDefault(); this.togglePreview(); }
      else if (mod && k === 'p' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); $('#ed-filter').focus(); $('#ed-filter').select(); }
    }, true);
    addEventListener('beforeunload', (e) => { if (this.dirty().length) e.preventDefault(); });
    addEventListener('focus', () => { if (this.app.tab === 'editor') this.checkDisk(); });
    this.measure();
    this.renderEmpty();
  }

  // ---------- files ----------

  async show() {
    if (!this.measured) this.measure();
    if (!this.paths) await this.loadPaths();
    else this.checkDisk();
    if (this.cur) this.ta.focus();
    else $('#ed-filter').focus();
  }

  async loadPaths(fresh) {
    try { this.paths = await api('files'); } catch (e) { this.paths = []; toastError(e); }
    this.renderTree();
    if (fresh) this.checkDisk();
  }

  /** Changed files, from the app's status: path → letter. */
  marksOf() {
    const m = new Map();
    for (const f of this.app.status || []) m.set(f.path, f.x === '?' ? 'U' : (f.y !== ' ' ? f.y : f.x));
    return m;
  }

  renderTree() {
    const box = $('#ed-tree');
    if (!this.paths) return;
    const q = $('#ed-filter').value.trim().toLowerCase();
    const st = this.marksOf();
    const fileRow = (p, label, depth, hint) => {
      const s = st.get(p);
      return el('li', {
        class: 'ed-f' + (this.cur?.path === p ? ' on' : '') + (s ? ' st-' + s : ''),
        style: `padding-left:${8 + depth * 14}px`, title: p,
        onclick: () => this.openFile(p),
        oncontextmenu: (e) => { e.preventDefault(); this.fileMenu(e, p); },
      }, el('span', { class: 'nm', text: label }), hint ? el('span', { class: 'muted', text: hint }) : null,
      this.open.get(p)?.dirty ? el('span', { class: 'ed-dot', title: t('Not saved') }) : null,
      s ? el('span', { class: 'ed-st', text: s }) : null);
    };
    if (q) {
      const words = q.split(/\s+/);
      this.hits = this.paths.filter((p) => words.every((w) => p.toLowerCase().includes(w)))
        .sort((a, b) => (a.toLowerCase().endsWith(q) ? -1 : 0) - (b.toLowerCase().endsWith(q) ? -1 : 0) || a.length - b.length).slice(0, 200);
      this.hi = Math.min(this.hi || 0, Math.max(0, this.hits.length - 1));
      box.replaceChildren(...this.hits.map((p, i) => {
        const parts = p.split('/');
        const name = parts.pop();
        const li = fileRow(p, name, 0, parts.join('/'));
        if (i === this.hi) li.classList.add('hi');
        return li;
      }));
      if (!this.hits.length) box.append(el('li', { class: 'muted ed-none', text: t('No matching file') }));
      return;
    }
    this.hits = null;
    // a folder tree; folders start closed except the open file's
    const root = { dirs: new Map(), files: [] };
    for (const p of this.paths) {
      const parts = p.split('/');
      let n = root;
      for (const d of parts.slice(0, -1)) {
        if (!n.dirs.has(d)) n.dirs.set(d, { dirs: new Map(), files: [] });
        n = n.dirs.get(d);
      }
      n.files.push(p);
    }
    const rows = [];
    const changedIn = (dir) => [...st.keys()].some((p) => p.startsWith(dir + '/'));
    const walk = (n, prefix, depth) => {
      for (const [name, d] of [...n.dirs].sort((a, b) => a[0].localeCompare(b[0]))) {
        const full = prefix + name;
        const isOpen = this.expanded.has(full) || (this.cur?.path.startsWith(full + '/') && !this.collapsed.has(full));
        rows.push(el('li', {
          class: 'ed-d' + (changedIn(full) ? ' has-st' : ''), style: `padding-left:${8 + depth * 14}px`, title: full,
          onclick: () => {
            if (isOpen) { this.expanded.delete(full); this.collapsed.add(full); } else { this.expanded.add(full); this.collapsed.delete(full); }
            this.renderTree();
          },
          oncontextmenu: (e) => { e.preventDefault(); showMenu(e.clientX, e.clientY, [{ label: t('New file here…'), action: () => this.newFile(full + '/') }, { label: t('Copy path'), action: () => copy(full) }]); },
        }, el('span', { class: 'ed-caret' + (isOpen ? ' open' : '') }), el('span', { class: 'nm', text: name })));
        if (isOpen) walk(d, full + '/', depth + 1);
      }
      for (const p of n.files) rows.push(fileRow(p, p.split('/').pop(), depth));
    };
    walk(root, '', 0);
    if (!rows.length) rows.push(el('li', { class: 'muted ed-none', text: t('No files') }));
    box.replaceChildren(...rows);
  }

  filterKeys(e) {
    if (!this.hits) { if (e.key === 'ArrowDown') { e.preventDefault(); $('#ed-tree li')?.click(); } return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      this.hi = Math.max(0, Math.min(this.hits.length - 1, (this.hi || 0) + (e.key === 'ArrowDown' ? 1 : -1)));
      this.renderTree();
      $('#ed-tree li.hi')?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && this.hits[this.hi || 0]) {
      e.preventDefault();
      const p = this.hits[this.hi || 0];
      e.target.value = '';
      this.hi = 0;
      this.openFile(p);
    } else if (e.key === 'Escape') {
      e.target.value = '';
      this.renderTree();
      if (this.cur) this.ta.focus();
    }
  }

  fileMenu(e, p) {
    showMenu(e.clientX, e.clientY, [
      { label: t('Open'), action: () => this.openFile(p) },
      { label: t('New file here…'), action: () => this.newFile(p.includes('/') ? p.slice(0, p.lastIndexOf('/') + 1) : '') },
      '-',
      this.marksOf().has(p) ? { label: t('Show changes'), action: () => this.app.showChanges(p) } : null,
      { label: t('Inspect file'), action: () => this.app.inspect(p) },
      { label: t('Copy path'), action: () => copy(p) },
    ]);
  }

  /** Open a file (from the tree, Changes, History or the search). */
  async openFile(path, line) {
    if (this.app.tab !== 'editor') this.app.showTab('editor');
    let b = this.open.get(path);
    if (!b) {
      let r;
      try { r = await api('file?' + qs({ path })); } catch (e) { return toastError(e); }
      if (r.binary && isImage(path)) return imageDialog('', path);
      if (r.binary) return toast(t('{path} is a binary file and can\'t be edited here.', { path }), 'error');
      if (r.tooLarge) return toast(t('{path} is too large to edit here.', { path }), 'error');
      if (r.missing) return toast(t('{path} is not in the working tree.', { path }), 'error');
      b = this.buffer(path, r);
      this.open.set(path, b);
    }
    this.switchTo(b);
    if (line) this.jumpTo(line);
  }

  buffer(path, r) {
    const crlf = /\r\n/.test(r.content);
    const text = crlf ? r.content.replace(/\r\n/g, '\n') : r.content;
    const lang = langOf(path);
    return { path, text, saved: text, version: r.version, crlf, lang, indent: indentOf(text, lang), sel: [0, 0], top: 0, left: 0, dirty: false, stale: false };
  }

  switchTo(b) {
    this.keep();
    this.cur = b;
    this.ta.value = b.text;
    this.ta.readOnly = false;
    $('#ed-doc').hidden = false;
    $('#ed-empty').hidden = true;
    $('.ed-bar').hidden = false;
    this.render();
    this.ta.setSelectionRange(b.sel[0], b.sel[1]);
    this.scroll.scrollTop = b.top;
    this.scroll.scrollLeft = b.left;
    this.ta.focus({ preventScroll: true });
    this.caret();
    this.renderTabs();
    this.renderTree();
    if ($('#ed-find').hidden === false) this.find(0, true);
  }

  /** Remember the caret and scroll of the buffer on screen. */
  keep() {
    const b = this.cur;
    if (!b) return;
    b.sel = [this.ta.selectionStart, this.ta.selectionEnd];
    b.top = this.scroll.scrollTop;
    b.left = this.scroll.scrollLeft;
  }

  renderTabs() {
    $('#ed-tabs').replaceChildren(...[...this.open.values()].map((b) => el('div', {
      class: 'ed-tab' + (b === this.cur ? ' on' : ''), title: b.path,
      onclick: () => this.switchTo(b),
      onauxclick: (e) => { if (e.button === 1) this.close(b); },
    }, el('span', { text: b.path.split('/').pop() }),
    b.dirty ? el('span', { class: 'ed-dot', title: t('Not saved') }) : null,
    el('button', { class: 'icon ed-x', title: t('Close'), onclick: (e) => { e.stopPropagation(); this.close(b); } }, iconNode('close', 12)))));
  }

  async close(b) {
    if (b.dirty && !(await confirm(t('Close without saving'), t('{name} has changes that are not saved.', { name: b.path }), t('Close without saving')))) return;
    const list = [...this.open.values()];
    const i = list.indexOf(b);
    this.open.delete(b.path);
    if (this.cur === b) {
      this.cur = null;
      const next = list[i + 1] || list[i - 1];
      if (next) this.switchTo(next);
      else this.renderEmpty();
    }
    this.renderTabs();
    this.renderTree();
  }

  renderEmpty() {
    $('#ed-doc').hidden = true;
    $('#ed-empty').hidden = false;
    $('.ed-bar').hidden = true;
    $('#ed-path').textContent = '';
    $('#ed-status').textContent = '';
    $('#ed-save').disabled = true;
    $('#ed-more').disabled = true;
    this.renderTabs();
  }

  // ---------- drawing ----------

  measure() {
    const probe = el('span', { class: 'ed-probe', text: 'M'.repeat(100) });
    $('#ed-code').append(probe);
    const w = probe.getBoundingClientRect().width / 100;
    probe.remove();
    this.cw = w || 7.5;
    this.measured = w > 0;
  }

  /** Draw the text: colours, line numbers, size. */
  render() {
    const b = this.cur;
    const text = this.ta.value;
    b.text = text;
    // the extra line keeps the last line's height when it is empty
    this.hl.innerHTML = (text.length > HIGHLIGHT_MAX ? escapeHTML(text) : highlight(text, b.lang)) + '\n ';
    const lines = countLines(text);
    if (lines !== this.lines) {
      this.lines = lines;
      let s = '';
      for (let i = 1; i <= lines; i++) s += i + '\n';
      this.gutter.textContent = s;
      this.gutter.style.width = `${String(lines).length + 2}ch`;
    }
    if (this.findState) this.drawMarks();
    $('#ed-path').replaceChildren(...crumbs(b.path));
    $('#ed-save').disabled = !b.dirty;
    $('#ed-more').disabled = false;
    $('#ed-stale').hidden = !b.stale;
    this.drawPreview();
  }

  /** Markdown files and API specs: the rendered page beside the text. */
  togglePreview() {
    this.preview = !this.preview;
    try { localStorage.setItem('canopy-ed-preview', this.preview ? '1' : '0'); } catch { /* ignore */ }
    this.drawPreview(true);
  }

  drawPreview(now) {
    const b = this.cur;
    const md = !!b && isMarkdown(b.path);
    const spec = !!b && isDataFile(b.path) && looksLikeSpec(this.ta.value);
    const svg = !!b && isSVG(b.path);
    const on = (md || spec || svg) && this.preview;
    $('#ed-preview-btn').hidden = !md && !spec && !svg;
    $('#ed-preview-btn').classList.toggle('on', on);
    $('#ed-preview').hidden = !on;
    if (b && isDataFile(b.path)) this.lint(b);
    if (!on) return;
    clearTimeout(this.previewTimer);
    const pv = $('#ed-preview');
    const draw = async () => {
      const top = pv.scrollTop;
      if (md) pv.replaceChildren(renderMarkdown(this.ta.value, { base: b.path, onLink: (p) => this.openFile(p) }));
      else if (svg) pv.replaceChildren(svgFromText(this.ta.value));
      else {
        let r;
        try { r = await api('spec', { text: this.ta.value }); } catch { return; }
        if (b !== this.cur) return;
        if (!r.doc) { if (!pv.childElementCount) pv.replaceChildren(el('div', { class: 'muted', text: r.error || '' })); return; }
        // keep the endpoints that were open
        const open = new Set([...pv.querySelectorAll('details.oa-op[open] > summary')].map((x) => x.textContent));
        renderSpec(pv, r.doc, r.kind);
        pv.querySelectorAll('details.oa-op > summary').forEach((x) => { if (open.has(x.textContent)) x.parentElement.open = true; });
      }
      pv.scrollTop = top;
    };
    if (now || !pv.childElementCount) draw();
    else this.previewTimer = setTimeout(draw, md ? 200 : 600);
  }

  /** YAML and JSON: the first syntax problem, in the status line. */
  lint(b) {
    clearTimeout(this.lintTimer);
    this.lintTimer = setTimeout(async () => {
      let r;
      try { r = await api('lint', { path: b.path, text: this.ta.value }); } catch { return; }
      if (b !== this.cur) return;
      b.lint = r.error ? r : null;
      this.caret();
    }, 400);
  }

  changed() {
    const b = this.cur;
    if (!b) return;
    this.render();
    const dirty = b.text !== b.saved;
    if (dirty !== b.dirty) {
      b.dirty = dirty;
      $('#ed-save').disabled = !dirty;
      this.renderTabs();
      this.renderTree();
    }
    this.caret();
  }

  /** The status line, the current-line bar, and keeping the caret in view. */
  caret() {
    const b = this.cur;
    if (!b) return;
    const pos = this.ta.selectionEnd;
    const v = this.ta.value;
    const before = v.lastIndexOf('\n', pos - 1) + 1;
    const lineNo = countLines(v.slice(0, pos));
    const col = visualCol(v.slice(before, pos));
    const sel = Math.abs(this.ta.selectionEnd - this.ta.selectionStart);
    this.line.style.top = `${(lineNo - 1) * LINE_H}px`;
    const parts = [t('Ln {line}, Col {col}', { line: lineNo, col: col + 1 })];
    if (sel) parts.push(tn(sel, '{n} selected', '{n} selected'));
    parts.push(b.indent === '\t' ? t('Tabs') : t('Spaces: {n}', { n: b.indent.length }), b.crlf ? 'CRLF' : 'LF', langName(b.lang));
    $('#ed-status').textContent = parts.join('   ');
    if (b.lint) {
      $('#ed-status').prepend(el('button', { class: 'ed-lint', title: b.lint.error, onclick: () => b.lint.line && this.jumpTo(b.lint.line) },
        b.lint.line ? t('Line {line}: {error}', { line: b.lint.line, error: b.lint.error }) : b.lint.error), '   ');
    }
    $('#ed-state').textContent = b.dirty ? t('Not saved') : '';
    // keep the caret visible: the textarea doesn't scroll, its parent does
    const y = (lineNo - 1) * LINE_H;
    const x = col * this.cw;
    const s = this.scroll;
    const gw = this.gutter.offsetWidth;
    if (y < s.scrollTop) s.scrollTop = y;
    else if (y + LINE_H * 2 > s.scrollTop + s.clientHeight) s.scrollTop = y + LINE_H * 2 - s.clientHeight;
    if (x < s.scrollLeft) s.scrollLeft = Math.max(0, x - 40);
    else if (x + gw + 40 > s.scrollLeft + s.clientWidth) s.scrollLeft = x + gw + 40 - s.clientWidth;
  }

  // ---------- editing keys ----------

  /** Replace [from, to) with text, keeping undo working. */
  insert(from, to, text, selStart, selEnd) {
    // insertText only edits the focused element; come back to the find bar after
    const back = document.activeElement !== this.ta && $('#ed-find').contains(document.activeElement) ? document.activeElement : null;
    this.ta.focus({ preventScroll: true });
    this.ta.setSelectionRange(from, to);
    if (!document.execCommand('insertText', false, text)) this.ta.setRangeText(text, from, to, 'end');
    if (selStart !== undefined) this.ta.setSelectionRange(selStart, selEnd ?? selStart);
    this.changed();
    back?.focus();
  }

  keys(e) {
    const b = this.cur;
    const ta = this.ta;
    const v = ta.value;
    const { selectionStart: s, selectionEnd: en } = ta;
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === 'Tab' && !mod && !e.altKey) {
      e.preventDefault();
      const ls = v.lastIndexOf('\n', s - 1) + 1;
      const multi = v.slice(s, en).includes('\n');
      if (!multi && !e.shiftKey) return this.insert(s, en, b.indent);
      // indent or outdent every selected line
      const end = en > s && v[en - 1] === '\n' ? en - 1 : en;
      const le = v.indexOf('\n', end) === -1 ? v.length : v.indexOf('\n', end);
      const lines = v.slice(ls, le).split('\n');
      const out = lines.map((l) => {
        if (!e.shiftKey) return l ? b.indent + l : l;
        if (l.startsWith('\t')) return l.slice(1);
        return l.replace(new RegExp(`^ {1,${b.indent === '\t' ? TAB : b.indent.length}}`), '');
      }).join('\n');
      return this.insert(ls, le, out, multi ? ls : Math.max(ls, s + (out.length - (le - ls))), ls + out.length);
    }
    if (e.key === 'Enter' && !mod && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      const ls = v.lastIndexOf('\n', s - 1) + 1;
      const lead = v.slice(ls, s).match(/^[ \t]*/)[0];
      const prev = v.slice(ls, s).trimEnd();
      const open = /[{[(]$/.test(prev) || (b.lang === 'py' && prev.endsWith(':')) || (b.lang === 'yaml' && prev.endsWith(':'));
      const close = /^[}\])]/.test(v.slice(en));
      if (open && close) {
        const ins = '\n' + lead + b.indent + '\n' + lead;
        return this.insert(s, en, ins, s + 1 + lead.length + b.indent.length);
      }
      return this.insert(s, en, '\n' + lead + (open ? b.indent : ''));
    }
    if (e.key === 'Backspace' && s === en && s > 0 && b.indent !== '\t' && !mod) {
      // remove a whole indent step in leading spaces
      const ls = v.lastIndexOf('\n', s - 1) + 1;
      const lead = v.slice(ls, s);
      if (lead.length && /^ +$/.test(lead)) {
        e.preventDefault();
        const n = ((lead.length - 1) % b.indent.length) + 1;
        return this.insert(s - n, s, '');
      }
    }
    if (mod && e.key === '/') {
      e.preventDefault();
      return this.toggleComment();
    }
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && !mod) {
      e.preventDefault();
      return this.moveLines(e.key === 'ArrowUp' ? -1 : 1);
    }
    if (mod && e.shiftKey && e.key.toLowerCase() === 'd') {
      e.preventDefault();
      const ls = v.lastIndexOf('\n', s - 1) + 1;
      const le = v.indexOf('\n', en) === -1 ? v.length : v.indexOf('\n', en);
      const block = v.slice(ls, le);
      return this.insert(le, le, '\n' + block, s + block.length + 1, en + block.length + 1);
    }
    if (e.key === 'Escape' && !$('#ed-find').hidden) this.closeFind();
  }

  toggleComment() {
    const c = commentOf(this.cur.lang);
    if (!c) return;
    const [open, close] = c;
    const v = this.ta.value;
    const s = this.ta.selectionStart;
    const en = this.ta.selectionEnd;
    const ls = v.lastIndexOf('\n', s - 1) + 1;
    const end = en > s && v[en - 1] === '\n' ? en - 1 : en;
    const le = v.indexOf('\n', end) === -1 ? v.length : v.indexOf('\n', end);
    const lines = v.slice(ls, le).split('\n');
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    const on = new RegExp(`^(\\s*)${esc(open)} ?(.*?)${close ? ' ?' + esc(close) : ''}$`);
    const all = lines.filter((l) => l.trim()).every((l) => on.test(l));
    const minLead = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^\s*/)[0].length));
    const out = lines.map((l) => {
      if (!l.trim()) return l;
      if (all) return l.replace(on, '$1$2');
      return l.slice(0, minLead) + open + ' ' + l.slice(minLead) + (close ? ' ' + close : '');
    }).join('\n');
    this.insert(ls, le, out, ls, ls + out.length);
  }

  moveLines(dir) {
    const v = this.ta.value;
    const s = this.ta.selectionStart;
    const en = this.ta.selectionEnd;
    const ls = v.lastIndexOf('\n', s - 1) + 1;
    const end = en > s && v[en - 1] === '\n' ? en - 1 : en;
    const le = v.indexOf('\n', end) === -1 ? v.length : v.indexOf('\n', end);
    const block = v.slice(ls, le);
    if (dir < 0) {
      if (ls === 0) return;
      const ps = v.lastIndexOf('\n', ls - 2) + 1;
      const prev = v.slice(ps, ls - 1);
      this.insert(ps, le, block + '\n' + prev, s - prev.length - 1, en - prev.length - 1);
    } else {
      if (le >= v.length) return;
      const ne = v.indexOf('\n', le + 1) === -1 ? v.length : v.indexOf('\n', le + 1);
      const next = v.slice(le + 1, ne);
      this.insert(ls, ne, next + '\n' + block, s + next.length + 1, en + next.length + 1);
    }
  }

  async goToLine() {
    const v = await dialog({ title: t('Go to line'), fields: [{ name: 'line', label: t('Line (1–{n})', { n: this.lines }) }], ok: t('Go') });
    const n = parseInt(v?.line, 10);
    if (n) this.jumpTo(n);
  }

  jumpTo(line) {
    const v = this.ta.value;
    let pos = 0;
    for (let i = 1; i < line && pos !== -1; i++) pos = v.indexOf('\n', pos) + 1 || -1;
    if (pos === -1) pos = v.length;
    this.ta.focus({ preventScroll: true });
    this.ta.setSelectionRange(pos, pos);
    this.scroll.scrollTop = Math.max(0, (line - 1) * LINE_H - this.scroll.clientHeight / 3);
    this.caret();
  }

  // ---------- find and replace ----------

  openFind(replace) {
    $('#ed-find').hidden = false;
    $('#ed-repl-row').hidden = !replace && $('#ed-repl-row').hidden;
    if (replace) $('#ed-repl-row').hidden = false;
    const sel = this.ta.value.slice(this.ta.selectionStart, this.ta.selectionEnd);
    const input = $('#ed-find-input');
    if (sel && !sel.includes('\n')) input.value = sel;
    input.focus();
    input.select();
    this.find(0, true);
  }

  closeFind() {
    $('#ed-find').hidden = true;
    this.findState = null;
    this.marks.textContent = '';
    this.ta.focus();
  }

  matches() {
    const q = $('#ed-find-input').value;
    if (!q) return [];
    const cs = $('#ed-case').checked;
    const hay = cs ? this.ta.value : this.ta.value.toLowerCase();
    const needle = cs ? q : q.toLowerCase();
    const out = [];
    for (let i = hay.indexOf(needle); i !== -1 && out.length < 10000; i = hay.indexOf(needle, i + needle.length)) out.push(i);
    return out;
  }

  /** Find: dir 0 = the first match from the caret, ±1 = next / previous. */
  find(dir, keepFocus) {
    if (!this.cur) return;
    const list = this.matches();
    const len = $('#ed-find-input').value.length;
    let i = -1;
    if (list.length) {
      const at = this.ta.selectionStart;
      const cur = this.findState?.list[this.findState.i];
      if (dir === 0) i = list.findIndex((p) => p >= (cur ?? at));
      else {
        const base = this.findState?.i ?? -1;
        i = (base + dir + list.length) % list.length;
      }
      if (i === -1) i = 0;
    }
    this.findState = { list, i, len };
    $('#ed-find-count').textContent = list.length ? t('{i} of {n}', { i: i + 1, n: list.length }) : $('#ed-find-input').value ? t('No results') : '';
    this.drawMarks();
    if (i >= 0) {
      const p = list[i];
      this.ta.setSelectionRange(p, p + len);
      this.caret();
      if (!keepFocus && document.activeElement !== $('#ed-find-input')) this.ta.focus();
    }
  }

  drawMarks() {
    const f = this.findState;
    const v = this.ta.value;
    if (!f || !f.list.length || v.length > HIGHLIGHT_MAX * 2) { this.marks.textContent = ''; return; }
    let out = '';
    let last = 0;
    f.list.forEach((p, k) => {
      out += escapeHTML(v.slice(last, p)) + `<mark${k === f.i ? ' class="on"' : ''}>${escapeHTML(v.slice(p, p + f.len))}</mark>`;
      last = p + f.len;
    });
    this.marks.innerHTML = out + escapeHTML(v.slice(last));
  }

  findKeys(e) {
    if (e.key === 'Enter') { e.preventDefault(); this.find(e.shiftKey ? -1 : 1, true); }
    else if (e.key === 'Escape') { e.preventDefault(); this.closeFind(); }
  }

  replace(all) {
    const f = this.findState;
    if (!f || !f.list.length) return;
    const r = $('#ed-repl-input').value;
    if (all) {
      const v = this.ta.value;
      let out = '';
      let last = 0;
      for (const p of f.list) { out += v.slice(last, p) + r; last = p + f.len; }
      out += v.slice(last);
      this.insert(0, v.length, out, 0);
      toast(tn(f.list.length, 'Replaced {n} match', 'Replaced {n} matches'));
      this.find(0, true);
      return;
    }
    const p = f.list[f.i];
    this.insert(p, p + f.len, r, p + r.length);
    this.findState = null;
    this.find(0, true);
  }

  // ---------- saving and changes on disk ----------

  dirty() { return [...this.open.values()].filter((b) => b.dirty); }

  async save(force = false) {
    if (this.saving) return;
    this.saving = true;
    try { await this.saveNow(force); } finally { this.saving = false; }
  }

  async saveNow(force) {
    const b = this.cur;
    if (!b || (!b.dirty && !force && !b.stale)) return;
    this.keep();
    const hadFocus = document.activeElement === this.ta;
    const content = b.crlf ? b.text.replace(/\n/g, '\r\n') : b.text;
    let r;
    try { r = await api('file', { path: b.path, content, version: b.version, force, create: !!b.isNew }); } catch (e) { return toastError(e); }
    if (r.changed) {
      const v = await dialog({
        title: t('Changed outside canopy'),
        text: r.missing ? t('{path} was deleted since you opened it.', { path: b.path }) : t('{path} changed on disk since you opened it.', { path: b.path }),
        ok: t('Overwrite'), danger: true,
        extra: r.missing ? [] : [{ label: t('Use the file on disk'), action: 'reload' }],
      });
      if (v?._action === 'ok') return this.saveNow(true);
      if (v?._action === 'reload') this.reload(b);
      return;
    }
    b.version = r.version;
    b.saved = b.text;
    b.dirty = false;
    b.stale = false;
    b.isNew = false;
    this.render();
    this.caret();
    this.renderTabs();
    $('#ed-state').textContent = t('Saved');
    if (!this.paths.includes(b.path)) this.paths = [...this.paths, b.path].sort();
    await this.app.refreshQuiet();
    this.renderTree();
    if (hadFocus && this.app.tab === 'editor' && !$('#dlg').open) this.ta.focus({ preventScroll: true });
  }

  /** Load the file from disk again, dropping changes. */
  async reload(b) {
    let r;
    try { r = await api('file?' + qs({ path: b.path })); } catch (e) { return toastError(e); }
    if (r.missing || r.binary || r.tooLarge) {
      b.stale = true;
      if (b === this.cur) this.render();
      return;
    }
    const nb = this.buffer(b.path, r);
    Object.assign(b, { text: nb.text, saved: nb.text, version: nb.version, crlf: nb.crlf, dirty: false, stale: false });
    if (b === this.cur) {
      const sel = [this.ta.selectionStart, this.ta.selectionEnd];
      const top = this.scroll.scrollTop;
      this.ta.value = b.text;
      this.ta.setSelectionRange(Math.min(sel[0], b.text.length), Math.min(sel[1], b.text.length));
      this.render();
      this.scroll.scrollTop = top;
      this.caret();
    }
    this.renderTabs();
  }

  /** After a checkout, pull or edit elsewhere: reload clean files, flag edited ones. */
  async checkDisk() {
    if (this.checking || !this.open.size) return;
    this.checking = true;
    try {
      for (const b of [...this.open.values()]) {
        if (b.isNew) continue;
        let r;
        try { r = await api('file?' + qs({ path: b.path })); } catch { continue; }
        if (r.version === b.version) continue;
        if (!b.dirty) await this.reload(b);
        else if (!b.stale) { b.stale = true; if (b === this.cur) this.render(); }
      }
    } finally { this.checking = false; }
    this.renderTree();
  }

  /** Before leaving the repository: true when it's fine to go. */
  async leave() {
    const d = this.dirty();
    if (!d.length) return true;
    return confirm(t('Discard unsaved changes'), tn(d.length, '{n} file in the editor is not saved.', '{n} files in the editor are not saved.'), t('Discard'));
  }

  async newFile(dir) {
    const base = dir ?? (this.cur?.path.includes('/') ? this.cur.path.slice(0, this.cur.path.lastIndexOf('/') + 1) : '');
    const v = await dialog({ title: t('New file'), fields: [{ name: 'path', label: t('Path in the repository'), value: base, placeholder: 'src/new-file.js' }], ok: t('Create') });
    const path = v?.path.trim().replace(/^\/+/, '');
    if (!path || path.endsWith('/')) return;
    if (this.paths?.includes(path)) return this.openFile(path);
    let r;
    try { r = await api('file', { path, content: '', create: true }); } catch (e) { return toastError(e); }
    const b = this.buffer(path, { content: '', version: r.version });
    this.open.set(path, b);
    this.paths = [...(this.paths || []), path].sort();
    this.switchTo(b);
    this.app.refreshQuiet();
  }

  moreMenu(button) {
    const b = this.cur;
    if (!b) return;
    const r = button.getBoundingClientRect();
    showMenu(r.left, r.bottom + 4, [
      { label: t('Find and replace'), hint: 'Ctrl+H', action: () => this.openFind(true) },
      { label: t('Go to line…'), hint: 'Ctrl+G', action: () => this.goToLine() },
      '-',
      { label: t('Revert to the saved file'), disabled: !b.dirty && !b.stale, action: () => this.reload(b) },
      this.marksOf().has(b.path) ? { label: t('Show changes'), action: () => this.app.showChanges(b.path) } : null,
      { label: t('Inspect file'), action: () => this.app.inspect(b.path) },
      isHTML(b.path) ? { label: t('Open in browser'), hint: b.dirty ? t('saves first') : '', action: async () => {
        if (b.dirty) { await this.save(); if (b.dirty) return; }
        openInBrowser(b.path);
      } } : null,
      { label: t('Copy path'), action: () => copy(b.path) },
      '-',
      { label: b.crlf ? t('Use LF line endings') : t('Use CRLF line endings'), action: () => { b.crlf = !b.crlf; b.dirty = true; this.render(); this.caret(); this.renderTabs(); } },
      { label: b.indent === '\t' ? t('Indent with spaces') : t('Indent with tabs'), action: () => { b.indent = b.indent === '\t' ? '  ' : '\t'; this.caret(); } },
    ]);
  }
}

// ---------- helpers ----------

function countLines(s) {
  let n = 1;
  for (let i = s.indexOf('\n'); i !== -1; i = s.indexOf('\n', i + 1)) n++;
  return n;
}

function visualCol(s) {
  let c = 0;
  for (const ch of s) c = ch === '\t' ? c + TAB - (c % TAB) : c + 1;
  return c;
}

/** The file's indent: a tab, or the smallest step of leading spaces. */
function indentOf(text, lang) {
  let tabs = 0;
  let spaces = 0;
  const steps = new Map();
  for (const l of text.split('\n', 2000)) {
    if (l.startsWith('\t')) tabs++;
    else {
      const n = l.match(/^ */)[0].length;
      if (n && l.trim()) { spaces++; steps.set(n, (steps.get(n) || 0) + 1); }
    }
  }
  if (tabs > spaces) return '\t';
  if (!spaces) return lang === 'go' || lang === 'make' ? '\t' : lang === 'py' ? '    ' : '  ';
  for (const n of [2, 4, 3, 8]) if (steps.has(n)) return ' '.repeat(n);
  return '  ';
}

function crumbs(path) {
  const parts = path.split('/');
  const name = parts.pop();
  return [...parts.flatMap((p) => [el('span', { class: 'muted', text: p }), el('span', { class: 'muted sep', text: '/' })]), el('strong', { text: name })];
}

function iconNode(name, size) {
  const s = el('span', { class: 'ico-wrap' });
  s.innerHTML = icon(name, size);
  return s;
}
