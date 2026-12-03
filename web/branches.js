// Branches tab: a branch map drawn against one base branch, worktrees, and
// a panel with the commits and actions of the selected branch or tag.
import { api, qs, el, $, run, confirm, dialog, toast, toastError, fmtRelative, avatar, showMenu, copy, openExternal } from './util.js';
import { icon } from './icons.js';
import { laneColor } from './graph.js';
import { predict, predictionChip } from './merge.js';
import { t, tn } from './i18n.js';

const ROW = 82;        // px per lane; a card is about 70px tall
const CARD_W = 340;
const PAGE = 40;       // lanes drawn at first; "Show more" adds this many

function iconEl(name, size = 14) {
  const s = el('span', { class: 'ic' });
  s.innerHTML = icon(name, size);
  return s;
}

const FILTERS = [
  ['local', t('Local branches'), true],
  ['remote', t('Remote branches'), false],
  ['tags', t('Tags'), true],
  ['merged', t('Merged'), false],
  ['worktrees', t('Only in worktrees'), false],
];

export class BranchesView {
  constructor(app) {
    this.app = app;
    this.root = $('#view-branches');
    this.mapEl = $('#bm-map');
    this.panel = $('#bm-panel');
    this.wtEl = $('#bm-worktrees');
    this.data = null;
    this.base = '';
    this.selected = null;
    this.filters = {};
    try { this.filters = JSON.parse(localStorage.getItem('canopy-bm-filters') || '{}'); } catch { /* defaults */ }
    for (const [k, , def] of FILTERS) if (this.filters[k] === undefined) this.filters[k] = def;

    const chips = $('#bm-chips');
    for (const [k, label] of FILTERS) {
      const b = el('button', { class: 'chip' + (this.filters[k] ? ' on' : ''), onclick: () => {
        this.filters[k] = !this.filters[k];
        b.classList.toggle('on', this.filters[k]);
        try { localStorage.setItem('canopy-bm-filters', JSON.stringify(this.filters)); } catch { /* ignore */ }
        this.draw();
      } }, label);
      chips.append(b);
    }
    this.limit = PAGE;
    $('#bm-filter').addEventListener('input', () => { this.limit = PAGE; this.draw(); });
    const sort = $('#bm-sort');
    try { sort.value = localStorage.getItem('canopy-bm-sort') || 'date'; } catch { /* ignore */ }
    sort.addEventListener('change', () => {
      try { localStorage.setItem('canopy-bm-sort', sort.value); } catch { /* ignore */ }
      this.limit = PAGE;
      this.draw();
    });
    $('#bm-base').addEventListener('change', (e) => { this.base = e.target.value; this.load(); });
    $('#bm-add-wt').onclick = () => this.addWorktree();
    new ResizeObserver(() => { if (this.root.classList.contains('active')) this.draw(); }).observe(this.mapEl);
  }

  async load() {
    const token = (this.token = {});
    let d;
    try {
      d = await api('branchmap?' + qs({ base: this.base }));
    } catch (e) {
      this.mapEl.replaceChildren(el('div', { class: 'empty', text: e.message }));
      return;
    }
    if (token !== this.token) return;
    this.data = d;
    this.base = d.base;
    const sel = $('#bm-base');
    const names = d.items.filter((i) => i.type !== 'tag').map((i) => i.short);
    sel.replaceChildren(...names.map((n) => el('option', { value: n, text: n })));
    sel.value = d.base;
    this.drawWorktrees();
    this.draw();
    if (this.selected) {
      const again = d.items.find((i) => i.name === this.selected);
      if (again) this.showPanel(again); else this.clearPanel();
    } else this.clearPanel();
  }

  // ---------- worktrees ----------

  drawWorktrees() {
    const wts = this.data.worktrees || [];
    this.wtEl.replaceChildren();
    if (wts.length <= 1 && !wts.some((w) => w.prunable)) {
      this.wtEl.append(el('div', { class: 'wt-hint muted' }, iconEl('folder'),
        t('One working folder. Add a worktree to work on another branch side by side.')));
      return;
    }
    for (const w of wts) {
      const name = w.path.split(/[\\/]/).pop();
      const badges = [
        w.current ? el('span', { class: 'tag-badge cur', text: t('open here') }) : null,
        w.main ? el('span', { class: 'tag-badge', text: t('main folder') }) : null,
        w.locked ? el('span', { class: 'tag-badge warn', title: w.locked, text: t('locked') }) : null,
        w.prunable ? el('span', { class: 'tag-badge bad', title: w.prunable, text: t('missing') }) : null,
      ];
      const card = el('div', { class: 'wt-card' + (w.current ? ' current' : ''), title: w.path,
        oncontextmenu: (e) => { e.preventDefault(); this.worktreeMenu(e.clientX, e.clientY, w); } },
        el('div', { class: 'wt-top' }, iconEl('folder'), el('strong', { text: name }), ...badges.filter(Boolean)),
        el('div', { class: 'wt-branch' }, iconEl('branch', 12),
          w.branch ? el('a', { onclick: () => this.selectByName('refs/heads/' + w.branch), text: w.branch })
            : el('span', { class: 'muted', text: w.bare ? t('bare') : t('detached at {hash}', { hash: w.head.slice(0, 8) }) })),
        el('div', { class: 'wt-path muted', text: w.path }),
        el('div', { class: 'wt-actions' },
          !w.current && !w.prunable ? el('button', { class: 'small primary', onclick: () => this.app.switchRepo(w.path) }, t('Open')) : null,
          el('button', { class: 'small', onclick: (e) => { const r = e.target.getBoundingClientRect(); this.worktreeMenu(r.left, r.bottom + 4, w); } }, '⋯')));
      this.wtEl.append(card);
    }
  }

  worktreeMenu(x, y, w) {
    const wt = (action, extra = {}, ok) => run(() => api('worktree', { action, path: w.path, ...extra }), { ok }).then(() => this.app.refreshAll());
    showMenu(x, y, [
      { header: w.path },
      { label: t('Open in canopy'), disabled: w.current || !!w.prunable, action: () => this.app.switchRepo(w.path) },
      w.branch ? { label: t('Show branch {branch}', { branch: w.branch }), action: () => this.selectByName('refs/heads/' + w.branch) } : null,
      { label: t('Copy folder path'), action: () => copy(w.path) },
      '-',
      w.locked
        ? { label: t('Unlock'), action: () => wt('unlock', {}, t('Unlocked')) }
        : { label: t('Lock…'), disabled: w.main, action: async () => {
          const v = await dialog({ title: t('Lock worktree'), text: t('Locked worktrees are never pruned, e.g. on a removable drive.'), fields: [{ name: 'reason', label: t('Reason (optional)') }], ok: t('Lock') });
          if (v) wt('lock', { reason: v.reason }, t('Locked'));
        } },
      w.prunable ? { label: t('Prune missing worktrees'), action: () => wt('prune', {}, t('Pruned')) } : null,
      { label: t('Remove worktree…'), danger: true, disabled: w.main || w.current, action: async () => {
        const v = await dialog({
          title: t('Remove worktree'),
          text: w.branch ? t('Delete the folder {path}? The branch {branch} itself is kept.', { path: w.path, branch: w.branch })
            : t('Delete the folder {path}? The branch itself is kept.', { path: w.path }),
          fields: [{ name: 'force', type: 'checkbox', label: t('Remove even with uncommitted changes or a lock') }],
          ok: t('Remove'), danger: true,
        });
        if (v) wt('remove', { force: v.force }, t('Removed worktree'));
      } },
    ]);
  }

  async addWorktree(branch) {
    const taken = new Set((this.data?.worktrees || []).map((w) => w.branch).filter(Boolean));
    const free = (this.data?.items || []).filter((i) => i.type === 'head' && !taken.has(i.short)).map((i) => i.short);
    const choose = el('select', null,
      el('option', { value: '', text: t('— new branch —') }),
      ...free.map((b) => el('option', { value: b, text: b })));
    choose.value = branch && free.includes(branch) ? branch : (free[0] || '');
    const newName = el('input', { type: 'text', placeholder: 'feature/my-change', spellcheck: 'false' });
    const start = el('input', { type: 'text', value: this.base, spellcheck: 'false' });
    const path = el('input', { type: 'text', placeholder: t('Default: a folder next to this repository'), spellcheck: 'false' });
    const newRow = el('div', { class: 'opts-sub' },
      el('label', { class: 'field' }, el('span', { text: t('New branch') }), newName),
      el('label', { class: 'field' }, el('span', { text: t('Start from') }), start));
    const sync = () => { newRow.hidden = choose.value !== ''; };
    choose.onchange = sync;
    sync();
    const body = el('div', { class: 'opts' },
      el('p', { class: 'muted', text: t("Another folder with its own branch, sharing this repository's history.") }),
      el('label', { class: 'field' }, el('span', { text: t('Branch') }), choose),
      newRow,
      el('label', { class: 'field' }, el('span', { text: t('Folder') }), path));
    const v = await dialog({ title: t('Add worktree'), body, ok: t('Add worktree') });
    if (!v) return;
    const req = { action: 'add', path: path.value.trim() };
    if (choose.value) req.branch = choose.value;
    else { req.newBranch = newName.value.trim(); req.start = start.value.trim(); }
    const res = await run(() => api('worktree', req), { quiet: true });
    if (!res) return;
    const open = await dialog({ title: t('Worktree added'), text: t('Created {path}.', { path: res.path }), ok: t('Open it in canopy'), cancel: t('Stay here') });
    if (open) this.app.switchRepo(res.path);
    else this.app.refreshAll();
  }

  // ---------- map ----------

  visible() {
    const f = this.filters;
    const q = $('#bm-filter').value.trim().toLowerCase();
    const items = this.data.items.filter((i) => i.short !== this.base);
    const locals = new Set(items.filter((i) => i.type === 'head').map((i) => i.upstream).filter(Boolean));
    return items.filter((i) => {
      if (q && !i.short.toLowerCase().includes(q)) return false;
      if (f.worktrees && !i.worktree) return false;
      if (i.type === 'head' && !f.local) return false;
      if (i.type === 'remote') {
        if (!f.remote) return false;
        if (f.local && locals.has(i.short)) return false; // shown on its local branch's card
        if (i.short === `origin/${this.base}` || i.short.endsWith('/' + this.base)) return false;
      }
      if (i.type === 'tag' && !f.tags) return false;
      if (i.ahead === 0 && i.type !== 'tag' && !f.merged) return false;
      return true;
    });
  }

  draw() {
    if (!this.data) return;
    const all = this.visible();
    const order = {
      date: (a, b) => b.date - a.date,
      name: (a, b) => a.short.localeCompare(b.short, undefined, { numeric: true }),
      ahead: (a, b) => b.ahead - a.ahead || b.date - a.date,
      behind: (a, b) => b.behind - a.behind || b.date - a.date,
    }[$('#bm-sort').value] || ((a, b) => b.date - a.date);
    const allLanes = all.filter((i) => i.ahead > 0 || (!i.known && i.type !== 'tag')).sort(order);
    const lanes = allLanes.slice(0, this.limit);
    const more = allLanes.length - lanes.length;
    const onTrunk = all.filter((i) => i.ahead === 0 && i.known).sort((a, b) => a.behind - b.behind);
    const hiddenMerged = this.filters.merged ? 0
      : this.data.items.filter((i) => i.type === 'head' && i.ahead === 0 && i.short !== this.base).length;
    const baseItem = this.data.items.find((i) => i.short === this.base && i.type !== 'tag');

    // Horizontal scale: commit counts are compressed (linear up to 8, then
    // logarithmic) and stretched to the width that is free for the graph.
    const units = (n) => (n <= 0 ? 0 : n <= 8 ? n : 8 + Math.log2(n / 8) * 2.5);
    const maxB = Math.max(4, ...all.map((i) => units(i.behind)));
    const maxA = Math.max(2, ...lanes.map((i) => units(i.ahead)));
    const free = Math.max(320, this.mapEl.clientWidth - CARD_W - 60);
    const u = Math.max(18, Math.min(60, (free - 150) / (maxB + maxA + 1)));
    const PAD = 90; // room for tag labels left of the oldest fork
    const XB = PAD + maxB * u;
    const forkX = (i) => XB - units(i.behind) * u;
    const tipX = (i) => forkX(i) + 16 + Math.max(1, units(i.ahead)) * u;
    const width = Math.max(free, XB + (maxA + 1) * u + 80);

    // trunk row is taller to hold the tag and merged labels above the line
    const levels = [];
    const placed = onTrunk.map((m) => {
      const x = XB - units(m.behind) * u;
      const w = m.short.length * 6.6 + 24;
      let level = 0;
      while ((levels[level] || []).some((r) => x < r.end + 6 && x - w > r.start - w - 6 && Math.abs(r.x - x) < w + 6)) level++;
      (levels[level] ||= []).push({ x, start: x - w, end: x });
      return { m, x, w, level };
    });
    const TOP = 30 + Math.max(1, levels.length) * 20;
    const ty = TOP + 14;
    const firstRow = ty + 44;
    const laneY = (i) => firstRow + i * ROW + ROW / 2;
    const height = firstRow + lanes.length * ROW + 16;

    const svg = [];
    const trunk = 'var(--fg-2)';
    svg.push(`<path d="M12 ${ty}H${XB}" stroke="${trunk}" stroke-width="3" stroke-linecap="round" opacity=".45"/>`);
    for (let k = 1; k <= 12 && XB - k * u > 14; k++) svg.push(`<circle cx="${XB - k * u}" cy="${ty}" r="2.2" fill="${trunk}" opacity=".45"/>`);
    svg.push(`<circle class="bm-tip" data-name="${escapeXML(baseItem?.name || '')}" cx="${XB}" cy="${ty}" r="8" fill="var(--bg)" stroke="${trunk}" stroke-width="3"/>`);
    svg.push(`<text class="bm-now" x="${XB + 14}" y="${ty + 4}">${escapeXML(t('{base} · newest', { base: this.base }))}</text>`);
    for (const { m, x, w, level } of placed) {
      const y = ty - 22 - level * 20;
      const isTag = m.type === 'tag';
      svg.push(`<path d="M${x} ${ty - 5}V${y + 8}" stroke="var(--border)" stroke-width="1"/>`);
      svg.push(`<g class="bm-mark ${isTag ? 'tag' : 'merged'}" data-name="${escapeXML(m.name)}"><title>${escapeXML(isTag ? t('{name} (tag) · {n} behind {base}', { name: m.short, n: m.behind, base: this.base }) : t('{name} (merged branch) · {n} behind {base}', { name: m.short, n: m.behind, base: this.base }))}</title>` +
        `<rect x="${x - w + 6}" y="${y - 9}" width="${w}" height="18" rx="9"/><text x="${x - w + 16}" y="${y + 4}">${isTag ? '◆' : '✓'} ${escapeXML(m.short)}</text></g>`);
      svg.push(`<circle cx="${x}" cy="${ty}" r="4.5" fill="var(--bg)" stroke="${isTag ? 'var(--ref-tag)' : 'var(--accent)'}" stroke-width="2.2"/>`);
    }
    lanes.forEach((it, i) => {
      const y = laneY(i);
      const fx = forkX(it), tx = tipX(it);
      const color = laneColor(i + 1);
      const dash = it.type === 'remote' ? ' stroke-dasharray="7 5"' : '';
      const name = escapeXML(it.name);
      svg.push(`<g class="bm-lane" data-name="${name}"><title>${escapeXML(t('{name}: {ahead} ahead, {behind} behind {base}', { name: it.short, ahead: it.ahead, behind: it.behind, base: this.base }))}</title>` +
        `<path d="M${fx} ${ty}C${fx} ${y} ${fx} ${y} ${fx + 16} ${y}H${tx}" stroke="${color}" stroke-width="3" fill="none"${dash}/>` +
        `<path d="M${fx} ${ty}C${fx} ${y} ${fx} ${y} ${fx + 16} ${y}H${tx}" stroke="transparent" stroke-width="14" fill="none"/></g>`);
      svg.push(`<circle cx="${fx}" cy="${ty}" r="4.5" fill="${color}"/>`);
      const dots = Math.min(it.ahead, 8);
      for (let k = 1; k < dots; k++) svg.push(`<circle cx="${fx + 16 + (tx - fx - 16) * (k / dots)}" cy="${y}" r="3.4" fill="${color}"/>`);
      svg.push(`<circle class="bm-tip" data-name="${name}" cx="${tx}" cy="${y}" r="8" fill="var(--bg)" stroke="${color}" stroke-width="3"/>`);
      svg.push(`<text class="bm-count" x="${tx + 14}" y="${y + 4}">+${it.ahead}</text>`);
      it._color = color;
    });

    const svgEl = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svgEl.setAttribute('width', width);
    svgEl.setAttribute('height', height);
    svgEl.innerHTML = svg.join('');

    const cards = el('div', { class: 'bm-cards', style: `height:${height}px` });
    if (baseItem) cards.append(this.card(baseItem, ty - 35, 'var(--fg-2)', true));
    lanes.forEach((it, i) => cards.append(this.card(it, laneY(i) - 35, it._color)));
    const graph = el('div', { class: 'bm-graph' }, el('div', { style: `width:${width}px;height:${height}px;position:relative` }, svgEl));

    const notes = [];
    if (hiddenMerged) notes.push(tn(hiddenMerged, '{n} merged branch hidden', '{n} merged branches hidden'));
    if (!lanes.length && !onTrunk.length) notes.push(t('Nothing to show with these filters.'));
    this.mapEl.replaceChildren(
      el('div', { class: 'bm-legend muted' },
        t('Against {base}, newest on the right. Longer line = more commits not in {base}. Flags are tags and merged branches.', { base: this.base }),
        notes.length ? el('div', { class: 'bm-note', text: notes.join(' · ') }) : null),
      el('div', { class: 'bm-rows' }, cards, graph),
      more > 0 ? el('div', { class: 'bm-more' },
        el('span', { class: 'muted', text: t('Showing {n} of {total} branches.', { n: lanes.length, total: allLanes.length }) + ' ' }),
        el('button', { class: 'small', onclick: () => { this.limit += PAGE; this.draw(); } }, tn(Math.min(more, PAGE), 'Show {n} more', 'Show {n} more')),
        more > PAGE ? el('button', { class: 'small', onclick: () => { this.limit = Infinity; this.draw(); } }, t('Show all')) : null) : null);

    const find = (e) => e.target.closest('[data-name]');
    this.mapEl.onclick = (e) => { const hit = find(e); if (hit?.dataset.name) this.selectByName(hit.dataset.name); };
    this.mapEl.oncontextmenu = (e) => {
      const hit = find(e);
      const it = hit && this.data.items.find((x) => x.name === hit.dataset.name);
      if (!it) return;
      e.preventDefault();
      this.actionsMenu(e.clientX, e.clientY, it);
    };
    this.mapEl.onmouseover = (e) => {
      const n = find(e)?.dataset.name;
      if (n === this.hover) return;
      this.hover = n;
      this.mapEl.querySelectorAll('.hl').forEach((x) => x.classList.remove('hl'));
      if (n) this.mapEl.querySelectorAll(`[data-name="${CSS.escape(n)}"]`).forEach((x) => x.classList.add('hl'));
    };
    graph.scrollLeft = graph.scrollWidth;
    this.predictCards(lanes);
  }

  // Merge prediction chips on the cards, one git call at a time.
  async predictCards(lanes) {
    const cur = this.app.info.branch;
    if (!cur) return;
    const run = (this.predRun = {});
    this.predCache ||= new Map();
    for (const it of lanes.filter((i) => i.type !== 'tag' && i.short !== cur).slice(0, 25)) {
      const key = `${this.app.info.head}|${it.hash}`;
      let p = this.predCache.get(key);
      if (!p) {
        p = await predict(it.hash);
        this.predCache.set(key, p);
      }
      if (run !== this.predRun) return;
      const card = this.mapEl.querySelector(`.bm-card[data-name="${CSS.escape(it.name)}"]`);
      if (!card) continue;
      let chips = card.querySelector('.bm-chips');
      if (!chips) { chips = el('div', { class: 'bm-chips' }); card.querySelector('.bm-name').after(chips); }
      const chip = predictionChip(p);
      chip.title = t('Merge into {branch}: {detail}', { branch: cur, detail: chip.title });
      chips.prepend(chip);
    }
  }

  card(it, top, color, isBase = false) {
    const cur = it.type === 'head' && it.short === this.app.info.branch;
    const chips = [];
    if (!isBase && it.known) {
      if (it.ahead) chips.push(el('span', { class: 'chip-s ahead', title: tn(it.ahead, '{n} commit not in {base}', '{n} commits not in {base}', { base: this.base }), text: tn(it.ahead, '↑{n} ahead', '↑{n} ahead') }));
      if (it.behind) chips.push(el('span', { class: 'chip-s behind', title: tn(it.behind, '{n} commit in {base} not here', '{n} commits in {base} not here', { base: this.base }), text: tn(it.behind, '↓{n} behind', '↓{n} behind') }));
    }
    if (it.upstream) {
      const trk = it.track === '[gone]' ? t('gone') : (it.track || '').replace(/[[\]]/g, '').replace('ahead ', '↑').replace('behind ', '↓').replace(', ', ' ') || t('in sync');
      chips.push(el('span', { class: 'chip-s sync' + (it.track === '[gone]' ? ' bad' : ''), title: t('Tracks {upstream}', { upstream: it.upstream }), text: `${it.upstream.split('/')[0]} ${trk}` }));
    } else if (it.type === 'head') {
      chips.push(el('span', { class: 'chip-s', title: t('Not pushed: no upstream branch'), text: t('local only') }));
    }
    if (it.worktree && !cur) {
      const c = el('span', { class: 'chip-s wt', title: t('Checked out in {path}', { path: it.worktree }) }, iconEl('folder', 11), it.worktree.split(/[\\/]/).pop());
      chips.push(c);
    }
    const kind = it.type === 'tag' ? 'tag' : it.type === 'remote' ? 'fetch' : 'branch';
    return el('div', {
      class: 'bm-card' + (this.selected === it.name ? ' selected' : '') + (isBase ? ' base' : '') + (it.type === 'remote' ? ' remote' : ''),
      style: `top:${top}px;--lane:${color}`,
      dataset: { name: it.name },
    },
    el('div', { class: 'bm-name' }, iconEl(kind), el('span', { class: 'nm', text: it.short }),
      isBase ? el('span', { class: 'tag-badge', text: t('base') }) : null,
      cur ? el('span', { class: 'tag-badge cur', text: t('checked out') }) : null),
    chips.length ? el('div', { class: 'bm-chips' }, ...chips) : null,
    el('div', { class: 'bm-sub' }, avatar(it.author, it.email), el('span', { class: 'subj', text: it.subject }), el('span', { class: 'muted when', text: fmtRelative(it.date) })));
  }

  selectByName(name) {
    const it = this.data?.items.find((x) => x.name === name);
    if (!it) return;
    this.selected = name;
    this.mapEl.querySelectorAll('.bm-card').forEach((c) => c.classList.toggle('selected', c.dataset.name === name));
    this.mapEl.querySelector(`.bm-card[data-name="${CSS.escape(name)}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
    this.showPanel(it);
  }

  // ---------- side panel ----------

  clearPanel() {
    this.selected = null;
    this.panel.replaceChildren(el('div', { class: 'empty' }, iconEl('branch', 36),
      el('strong', { text: t('Pick a branch or tag') }),
      el('span', { class: 'muted', text: t('Click a card or line for its commits and actions.') })));
  }

  async showPanel(it) {
    const token = (this.panelToken = {});
    const base = this.base;
    const head = el('div', { class: 'bp-head' },
      el('div', { class: 'bp-title' }, iconEl(it.type === 'tag' ? 'tag' : 'branch', 16), el('strong', { text: it.short })),
      el('div', { class: 'muted bp-kind', text: { head: t('Local branch'), remote: t('Remote branch'), tag: t('Tag') }[it.type] + (it.worktree ? ' · ' + t('checked out in {path}', { path: it.worktree }) : '') }),
      it.known && it.short !== base ? el('div', { class: 'bp-ab' },
        el('div', null, el('b', { text: it.ahead }), el('span', { text: ' ' + tn(it.ahead, 'commit not in {base}', 'commits not in {base}', { base }) })),
        el('div', null, el('b', { text: it.behind }), el('span', { text: ' ' + tn(it.behind, 'commit in {base} missing here', 'commits in {base} missing here', { base }) }))) : null);
    const actions = el('div', { class: 'bp-actions' }, ...this.actions(it).filter((a) => a && !a.header && a !== '-').slice(0, 6).map((a) =>
      el('button', { class: 'small' + (a.primary ? ' primary' : '') + (a.danger ? ' danger' : ''), disabled: a.disabled, onclick: a.action }, a.label)),
    el('button', { class: 'small', title: t('More actions'), onclick: (e) => { const r = e.target.getBoundingClientRect(); this.actionsMenu(r.left, r.bottom + 4, it); } }, t('More ⋯')));
    const list = el('div', { class: 'bp-commits' }, el('div', { class: 'muted', text: t('Loading commits…') }));
    const cur = this.app.info.branch;
    const predRow = it.type !== 'tag' && it.short !== cur && cur ? el('div', { class: 'bp-pred muted' }, t('Into {branch}:', { branch: cur }) + ' ', el('span', { text: t('checking…') })) : null;
    if (predRow) head.append(predRow);
    this.panel.replaceChildren(head, actions, list);
    if (predRow) predict(it.hash).then((p) => { if (token === this.panelToken) predRow.lastChild.replaceWith(predictionChip(p, { long: true })); });
    if (it.type === 'head' && it.known && it.behind && it.short !== base) {
      const rbRow = el('div', { class: 'bp-pred muted' }, t('Rebase onto {base}:', { base }) + ' ', el('span', { text: t('checking…') }));
      head.append(rbRow);
      api('rebase/check?' + qs({ branch: it.short, onto: base })).then((c) => {
        if (token !== this.panelToken) return;
        const ok = c.state === 'clean';
        const label = ok ? t('No conflicts') : c.state === 'conflicts' ? tn(c.files.length, 'Conflict in {n} file', 'Conflicts in {n} files') : t("Can't rebase here");
        rbRow.lastChild.replaceWith(el('span', { class: `pred ${ok ? 'ok' : 'warn'}`, title: c.files?.join(', ') || '' }, el('span', { class: 'pred-dot' }), label),
          ok && !it.worktree || ok && it.short === cur ? el('button', { class: 'small', style: 'margin-left:8px', onclick: () => this.app.rebaseBranch(it.short, base) }, t('Rebase')) : '');
      }).catch(() => rbRow.remove());
    }
    if (it.short === base || !it.ahead) {
      list.replaceChildren(el('div', { class: 'bp-sec', text: it.short === base ? t('This is the base branch.') : t('Everything on {name} is already in {base}.', { name: it.short, base }) }));
      return;
    }
    try {
      const rows = await api('range?' + qs({ base, ref: it.hash, limit: 200 }));
      if (token !== this.panelToken) return;
      list.replaceChildren(el('div', { class: 'bp-sec', text: t('Commits on {name} not in {base} ({n})', { name: it.short, base, n: it.ahead }) }),
        ...rows.map((c) => el('div', { class: 'bp-commit', title: `${c.h}\n${c.an}`, onclick: () => { this.app.showTab('history'); this.app.history.jump(c.h); } },
          avatar(c.an, c.ae), el('span', { class: 'subj', text: c.s }), el('span', { class: 'muted', text: fmtRelative(c.at) }))),
        ...(it.ahead > rows.length ? [el('div', { class: 'muted bp-more', text: tn(it.ahead - rows.length, 'and {n} more', 'and {n} more') })] : []));
    } catch (e) {
      list.replaceChildren(el('div', { class: 'muted', text: e.message }));
    }
  }

  // ---------- actions ----------

  actions(it) {
    const app = this.app;
    const current = app.info.branch;
    const isCur = it.type === 'head' && it.short === current;
    const elsewhere = it.type === 'head' && it.worktree && !isCur;
    const into = current || 'HEAD';
    const showHistory = { label: t('Show in History'), action: () => { app.showTab('history'); app.history.jump(it.hash); } };
    const compare = { label: t('Compare with {base}', { base: this.base }), disabled: it.short === this.base, action: () => this.compareDialog(it) };
    if (it.type === 'head') {
      return [
        elsewhere ? { label: t('Open its worktree'), primary: true, action: () => app.switchRepo(it.worktree) }
          : { label: t('Check out'), primary: true, disabled: isCur, action: () => app.checkout(it.short) },
        { label: t('Rebase onto {base}…', { base: this.base }), disabled: !!elsewhere || it.short === this.base || (it.known && !it.behind), action: () => app.rebaseBranch(it.short, this.base) },
        { label: t('Merge into {branch}', { branch: into }), disabled: isCur, action: () => app.mergeOrRebase('merge', it.short) },
        compare,
        { label: it.upstream ? t('Push') : t('Push (publish)'), action: () => this.push(it.short, 'branch') },
        showHistory,
        '-',
        { label: t('Rebase {branch} onto {onto}', { branch: into, onto: it.short }), disabled: isCur, action: () => app.mergeOrRebase('rebase', it.short) },
        !it.worktree ? { label: t('Add worktree for this branch…'), action: () => this.addWorktree(it.short) } : null,
        { label: t('New branch from here…'), action: () => app.createBranch(it.hash) },
        ...this.webActions(it.upstream ? it.upstream.split('/').slice(1).join('/') : null),
        { label: t('Copy name'), action: () => copy(it.short) },
        '-',
        { label: t('Delete branch…'), danger: true, disabled: isCur || !!it.worktree, action: () => app.deleteBranch({ ...it, type: 'head' }) },
      ];
    }
    if (it.type === 'remote') {
      return [
        { label: t('Check out as local branch'), primary: true, action: () => app.checkoutRemote(it) },
        { label: t('Merge into {branch}', { branch: into }), action: () => app.mergeOrRebase('merge', it.short) },
        compare,
        showHistory,
        '-',
        { label: t('Rebase {branch} onto {onto}', { branch: into, onto: it.short }), action: () => app.mergeOrRebase('rebase', it.short) },
        ...this.webActions(it.short.split('/').slice(1).join('/')),
        { label: t('Copy name'), action: () => copy(it.short) },
        '-',
        { label: t('Delete on the remote…'), danger: true, action: () => app.deleteBranch(it) },
      ];
    }
    return [
      { label: t('Check out (detached)'), primary: true, action: () => app.checkout(it.short, { detach: true }) },
      compare,
      { label: t('Push tag'), action: () => this.push(it.short, 'tag') },
      showHistory,
      '-',
      { label: t('New branch from this tag…'), action: () => app.createBranch(it.hash) },
      { label: t('Copy name'), action: () => copy(it.short) },
      '-',
      { label: t('Delete tag…'), danger: true, action: async () => {
        if (await confirm(t('Delete tag'), t('Delete the local tag {name}?', { name: it.short }), t('Delete'))) {
          await run(() => api('tag/delete', { name: it.short }), { ok: t('Deleted tag {name}', { name: it.short }) });
          app.refreshAll();
        }
      } },
      { label: t('Delete tag on the remote…'), danger: true, action: async () => {
        if (await confirm(t('Delete remote tag'), t('Delete the tag {name} on the remote? Others lose it too.', { name: it.short }), t('Delete'))) this.push(it.short, 'delete-tag');
      } },
    ];
  }

  // "Open on GitHub" and "Create pull request" for a branch on the server
  webActions(branch) {
    const w = this.app.web();
    if (!w || !branch) return [];
    return [
      w.branch ? { label: t('Open on {site}', { site: w.name }), action: () => openExternal(w.branch(branch)) } : null,
      w.request && branch !== this.base ? { label: t('Create {request}', { request: w.requestName }), action: () => openExternal(w.request(branch, this.base)) } : null,
    ].filter(Boolean);
  }

  actionsMenu(x, y, it) {
    showMenu(x, y, [{ header: it.short }, ...this.actions(it)]);
  }

  async push(ref, kind) {
    const res = await run(() => api('pushref', { ref, kind }), { quiet: true });
    if (res) toast(`${res.command}${res.output ? '\n\n' + res.output : ''}`);
    this.app.refreshAll();
  }

  compareDialog(it) { this.app.compare.open(it.short, this.base); }
}

function escapeXML(s) {
  return s.replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
}
