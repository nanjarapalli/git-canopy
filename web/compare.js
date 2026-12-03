// Compare tab: what one branch would bring into another (base...ref). The
// file list loads first; each file's diff only when it is selected.
import { api, qs, el, $, toastError } from './util.js';
import { parseDiff, renderDiff, diffModeToggle } from './diffview.js';
import { t, tn, lang } from './i18n.js';

const fmtN = (n) => n.toLocaleString(lang);

export class CompareView {
  constructor(app) {
    this.app = app;
    this.ref = '';
    this.base = '';
    this.files = [];
    this.sel = null;
    this.list = $('#cmp-files');
    this.diffEl = $('#cmp-diff');
    $('#cmp-ref').addEventListener('change', (e) => this.open(e.target.value, this.base));
    $('#cmp-base').addEventListener('change', (e) => this.open(this.ref, e.target.value));
    $('#cmp-swap').onclick = () => this.open(this.base, this.ref);
    $('#cmp-reload').onclick = () => this.open(this.ref, this.base);
    this.list.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const i = this.files.indexOf(this.sel);
      const next = this.files[Math.max(0, Math.min(this.files.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (next) this.select(next);
    });
  }

  // ref and base are branch names (or any revision)
  async open(ref, base) {
    $('[data-tab=compare]').hidden = false;
    if (this.app.tab !== 'compare') this.app.showTab('compare');
    this.ref = ref;
    this.base = base;
    this.fillSelects();
    const token = (this.token = {});
    this.list.replaceChildren(el('li', { class: 'muted', text: t('Loading…') }));
    this.diffEl.replaceChildren();
    $('#cmp-summary').textContent = '';
    let d;
    try { d = await api('compare?' + qs({ base, ref, files: 1 })); } catch (e) {
      if (token === this.token) this.list.replaceChildren(el('li', { class: 'muted', text: e.message }));
      return;
    }
    if (token !== this.token) return;
    this.files = d.files;
    this.mergeBase = d.mergeBase;
    const add = d.files.reduce((n, f) => n + Math.max(0, f.add), 0);
    const del = d.files.reduce((n, f) => n + f.del, 0);
    $('#cmp-summary').textContent = [
      tn(d.ahead || 0, '{n} commit to bring in', '{n} commits to bring in'),
      d.behind ? tn(d.behind, '{n} commit behind', '{n} commits behind') : '',
      tn(d.files.length, '{n} file', '{n} files') + (d.files.length ? ` · +${fmtN(add)} −${fmtN(del)}` : ''),
    ].filter(Boolean).join(' · ');
    this.renderList();
    const keep = this.sel && this.files.find((f) => f.path === this.sel.path);
    if (keep || this.files[0]) this.select(keep || this.files[0]);
    else this.diffEl.replaceChildren(el('div', { class: 'empty', text: t('No differences: {name} adds nothing to {base}.', { name: ref, base }) }));
  }

  fillSelects() {
    const refs = this.app.refs || [];
    const names = [...refs.filter((r) => r.type === 'head'), ...refs.filter((r) => r.type === 'remote' && !r.short.endsWith('/HEAD'))].map((r) => r.short);
    for (const [id, value] of [['#cmp-ref', this.ref], ['#cmp-base', this.base]]) {
      const s = $(id);
      const opts = names.includes(value) ? names : [value, ...names];
      s.replaceChildren(...opts.map((n) => el('option', { value: n, text: n })));
      s.value = value;
    }
  }

  renderList() {
    this.list.replaceChildren();
    for (const f of this.files) {
      const parts = f.path.split('/');
      const name = parts.pop();
      f.li = el('li', {
        class: f === this.sel ? 'selected' : '',
        title: f.oldPath ? `${f.oldPath} → ${f.path}` : f.path,
        onclick: () => this.select(f),
      },
      el('span', { class: 'st st-' + f.status, text: f.status }),
      el('span', { class: 'fname' }, el('bdi', null, parts.length ? el('span', { class: 'muted', text: parts.join('/') + '/' }) : '', name)),
      el('span', { class: 'cmp-n' }, f.add < 0 ? t('binary') : [el('span', { class: 'add', text: '+' + fmtN(f.add) }), ' ', el('span', { class: 'del', text: '−' + fmtN(f.del) })]));
      this.list.append(f.li);
    }
    if (!this.files.length) this.list.append(el('li', { class: 'muted', text: t('No changes') }));
  }

  async select(f) {
    if (this.sel?.li) this.sel.li.classList.remove('selected');
    this.sel = f;
    f.li?.classList.add('selected');
    f.li?.scrollIntoView({ block: 'nearest' });
    const token = (this.fileToken = {});
    let d;
    try { d = await api('compare?' + qs({ base: this.base, ref: this.ref, path: f.path, old: f.oldPath || '' })); } catch (e) { return toastError(e); }
    if (token !== this.fileToken) return;
    renderDiff(this.diffEl, parseDiff(d.diff), {
      emptyText: t('No text changes (renamed only, or binary).'),
      preview: this.ref,
      revs: () => ({ old: this.mergeBase || this.base, new: this.ref }),
      fileHeader: () => [diffModeToggle(() => this.select(f))],
    });
    if (d.truncated) this.diffEl.append(el('div', { class: 'diff-note', text: t('The diff is too large and was cut off.') }));
  }
}
