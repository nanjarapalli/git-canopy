// Insights tab: repository metrics as a dashboard of cards.
// One series colour (blue) and its sequential ramp; text stays in text
// colours; every mark has a tooltip; activity also has a table view.
import { api, qs, el, $, fmtDate, fmtRelative, avatar } from './util.js';
import { fmtSize } from './cleanup.js';
import { t, tn, lang } from './i18n.js';

const RANGES = [['0', t('All time')], ['365', t('Last year')], ['90', tn(90, '{n} day', '{n} days')], ['30', tn(30, '{n} day', '{n} days')]];
const SCOPES = [['all', t('All branches')], ['head', t('Current branch')]];
// weekday names in the UI language, Monday first (1 Jan 2024 was a Monday)
const weekdays = (weekday) => [0, 1, 2, 3, 4, 5, 6].map((d) => new Date(Date.UTC(2024, 0, 1 + d)).toLocaleString(lang, { weekday, timeZone: 'UTC' }));
const DAYS = weekdays('short');
const DAY_NAMES = weekdays('long');
const fmtN = (n) => n.toLocaleString(lang);

const tip = el('div', { class: 'viz-tip', hidden: true });
document.body.append(tip);
function showTip(e, html) {
  tip.innerHTML = html;
  tip.hidden = false;
  const r = tip.getBoundingClientRect();
  let x = e.clientX + 14, y = e.clientY + 14;
  if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 14;
  if (y + r.height > innerHeight - 8) y = e.clientY - r.height - 14;
  tip.style.left = x + 'px';
  tip.style.top = y + 'px';
}
const hideTip = () => { tip.hidden = true; };
const esc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));

/** A round upper bound and tick step for an axis. */
function niceScale(max) {
  if (max <= 4) return { top: Math.max(1, max), step: 1 };
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  return { top: Math.ceil(max / step) * step, step };
}
const compact = (n) => (n >= 10000 ? `${+(n / 1000).toFixed(1)}K` : fmtN(n));

function segmented(options, value, onChange) {
  const wrap = el('div', { class: 'seg-ctl' });
  for (const [v, label] of options) {
    wrap.append(el('button', { class: v === value ? 'on' : '', onclick: () => onChange(v) }, label));
  }
  return wrap;
}

export class InsightsView {
  constructor(app) {
    this.app = app;
    this.root = $('#view-insights');
    this.body = $('#ins-body');
    this.days = '365';
    this.scope = 'all';
    this.data = null;
    this.key = '';
    this.tableView = false;
    new ResizeObserver(() => { if (this.root.classList.contains('active') && this.data) this.render(); }).observe(this.body);
  }

  invalidate() { this.key = ''; }

  async load(force = false) {
    const key = `${this.days}|${this.scope}|${this.app.info.root}`;
    this.renderControls();
    if (!force && key === this.key && this.data) return this.render();
    this.key = key;
    const token = (this.token = {});
    if (!this.data) this.body.replaceChildren(el('div', { class: 'empty', text: t('Counting commits…') }));
    else this.body.classList.add('loading');
    try {
      const d = await api('insights?' + qs({ days: this.days === '0' ? '' : this.days, scope: this.scope }));
      if (token !== this.token) return;
      this.data = d;
      this.render();
    } catch (e) {
      this.body.replaceChildren(el('div', { class: 'empty', text: e.message }));
    } finally {
      this.body.classList.remove('loading');
    }
  }

  renderControls() {
    $('#ins-controls').replaceChildren(
      segmented(RANGES, this.days, (v) => { this.days = v; this.load(); }),
      segmented(SCOPES, this.scope, (v) => { this.scope = v; this.load(); }));
  }

  render() {
    const d = this.data;
    const s = d.summary;
    if (!s.commits) {
      this.body.replaceChildren(el('div', { class: 'empty', text: t('No commits in this range.') }));
      return;
    }
    const spanDays = Math.max(1, Math.round((s.last - s.first) / 86400));
    const tiles = el('div', { class: 'ins-tiles' },
      tile(t('Commits'), fmtN(s.commits), s.merges ? tn(s.merges, '{n} merge', '{n} merges', { n: fmtN(s.merges) }) : t('no merges')),
      tile(t('Contributors'), fmtN(s.authors), s.authors === 1 ? t('one person') : t('top: {name}', { name: d.authors[0]?.name || '' })),
      tile(t('Active days'), fmtN(s.activeDays), tn(spanDays, 'over {n} day', 'over {n} days')),
      tile(t('Last commit'), fmtRelative(s.last), t('first {date}', { date: fmtDate(s.first).slice(0, 10) })),
      tile(t('Branches · tags'), `${fmtN(s.branches)} · ${fmtN(s.tags)}`, t('local branches, all tags')),
      tile(t('Repository size'), fmtSize(s.size), tn(d.files.files, '{n} file at HEAD', '{n} files at HEAD', { n: fmtN(d.files.files) })));

    const activity = card(t('Commit activity'), d.unit === 'month' ? t('Commits per month') : t('Commits per week'),
      el('button', { class: 'small', onclick: () => { this.tableView = !this.tableView; this.render(); } }, this.tableView ? t('Chart') : t('Table')));
    const heat = card(t('When work happens'), t("By weekday and hour, author's local time"));
    const people = card(t('Top contributors'), tn(s.authors, '{n} person', '{n} people', { n: fmtN(s.authors) }));
    const hot = card(t('Most changed files'), t('Latest {n} commits · click to inspect', { n: fmtN(Math.min(s.commits, 3000)) }));
    const types = card(t('File types'), tn(d.files.files, '{n} file · {size} at HEAD', '{n} files · {size} at HEAD', { n: fmtN(d.files.files), size: fmtSize(d.files.bytes) }));

    this.body.replaceChildren(tiles, el('div', { class: 'ins-grid' },
      activity.node, heat.node, people.node, hot.node, types.node));
    activity.node.classList.add('wide');

    if (this.tableView) activityTable(activity.body, d);
    else activityChart(activity.body, d);
    heatmap(heat.body, d.heatmap);
    contributors(people.body, d.authors, s.commits);
    hotspotList(hot.body, d.hotspots, (p) => this.app.inspect(p));
    fileTypes(types.body, d.files);
  }
}

function tile(label, value, sub) {
  return el('div', { class: 'ins-tile' },
    el('div', { class: 'ins-label', text: label }),
    el('div', { class: 'ins-value', text: value }),
    el('div', { class: 'ins-sub', text: sub }));
}

function card(title, subtitle, action) {
  const body = el('div', { class: 'ins-card-body' });
  const node = el('section', { class: 'ins-card' },
    el('header', null, el('div', null, el('h3', { text: title }), el('p', { text: subtitle })), action || null),
    body);
  return { node, body };
}

// ---------- commit activity: columns ----------

function activityChart(box, d) {
  const data = d.activity;
  const W = Math.max(320, box.clientWidth || box.parentElement.clientWidth - 32);
  const H = 220, L = 44, R = 8, T = 10, B = 26;
  const pw = W - L - R, ph = H - T - B;
  const max = Math.max(...data.map((b) => b.n));
  const { top, step } = niceScale(max);
  const slot = pw / data.length;
  const bw = Math.max(1, Math.min(24, slot - 2));
  const y = (v) => T + ph - (v / top) * ph;
  const parts = [];
  for (let v = 0; v <= top; v += step) {
    parts.push(`<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/>`,
      `<text x="${L - 8}" y="${y(v) + 4}" class="tick" text-anchor="end">${compact(v)}</text>`);
  }
  // x labels: first bucket of a month (weekly) or of a year (monthly), spaced out
  const minGap = 64;
  let lastX = -Infinity;
  data.forEach((b, i) => {
    const dt = new Date(b.t * 1000);
    const prev = i ? new Date(data[i - 1].t * 1000) : null;
    const isMonthly = d.unit === 'month';
    const boundary = !prev || (isMonthly ? dt.getUTCFullYear() !== prev.getUTCFullYear() : dt.getUTCMonth() !== prev.getUTCMonth());
    const x = L + i * slot + slot / 2;
    if (boundary && x - lastX >= minGap) {
      lastX = x;
      const label = isMonthly ? String(dt.getUTCFullYear())
        : dt.toLocaleString(lang, { month: 'short', timeZone: 'UTC' }) + (dt.getUTCMonth() === 0 || i === 0 ? ` ${dt.getUTCFullYear()}` : '');
      parts.push(`<text x="${x}" y="${H - 8}" class="tick" text-anchor="middle">${label}</text>`);
    }
  });
  data.forEach((b, i) => {
    const x = L + i * slot + (slot - bw) / 2;
    if (b.n) {
      const h = Math.max(1, (b.n / top) * ph), yt = T + ph - h, r = Math.min(4, bw / 2, h);
      parts.push(`<path class="bar" d="M${x} ${T + ph}V${yt + r}Q${x} ${yt} ${x + r} ${yt}H${x + bw - r}Q${x + bw} ${yt} ${x + bw} ${yt + r}V${T + ph}Z"/>`);
    }
    parts.push(`<rect class="hit" data-i="${i}" x="${L + i * slot}" y="${T}" width="${slot}" height="${ph}"/>`);
  });
  parts.push(`<line x1="${L}" x2="${W - R}" y1="${T + ph}" y2="${T + ph}" class="axis"/>`);
  const svg = svgEl(W, H, parts.join(''));
  svg.addEventListener('mousemove', (e) => {
    const i = e.target.dataset?.i;
    svg.querySelectorAll('.hit.on').forEach((h) => h.classList.remove('on'));
    if (i === undefined) return hideTip();
    e.target.classList.add('on');
    const b = data[+i];
    const from = new Date(b.t * 1000);
    const label = d.unit === 'month'
      ? from.toLocaleString(lang, { month: 'long', year: 'numeric', timeZone: 'UTC' })
      : t('Week of {date}', { date: from.toLocaleString(lang, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) });
    showTip(e, `<div class="tt-title">${label}</div><div>${tn(b.n, '{n} commit', '{n} commits', { n: `<b>${fmtN(b.n)}</b>` })}</div>`);
  });
  svg.addEventListener('mouseleave', () => { hideTip(); svg.querySelectorAll('.hit.on').forEach((h) => h.classList.remove('on')); });
  box.append(svg);
}

function activityTable(box, d) {
  const rows = [...d.activity].reverse().filter((b) => b.n);
  box.append(el('div', { class: 'ins-table-wrap' }, el('table', { class: 'ins-table' },
    el('thead', null, el('tr', null, el('th', { text: d.unit === 'month' ? t('Month') : t('Week starting') }), el('th', { class: 'num', text: t('Commits') }))),
    el('tbody', null, ...rows.map((b) => el('tr', null,
      el('td', { text: new Date(b.t * 1000).toISOString().slice(0, d.unit === 'month' ? 7 : 10) }),
      el('td', { class: 'num', text: fmtN(b.n) })))))));
}

// ---------- weekday × hour heatmap ----------

function heatmap(box, m) {
  const max = Math.max(1, ...m.flat());
  const W = Math.max(300, box.clientWidth || 480);
  const L = 36, T = 4;
  const cell = Math.max(8, Math.min(26, Math.floor((W - L) / 24) - 2));
  const g = 2;
  const parts = [];
  m.forEach((row, d) => {
    parts.push(`<text x="${L - 8}" y="${T + d * (cell + g) + cell / 2 + 4}" class="tick" text-anchor="end">${DAYS[d]}</text>`);
    row.forEach((v, h) => {
      const step = v ? Math.min(7, Math.ceil((v / max) * 7)) : 0;
      parts.push(`<rect class="cell s${step}" data-d="${d}" data-h="${h}" x="${L + h * (cell + g)}" y="${T + d * (cell + g)}" width="${cell}" height="${cell}" rx="3"/>`);
    });
  });
  const by = T + 7 * (cell + g) + 14;
  for (const h of [0, 3, 6, 9, 12, 15, 18, 21]) parts.push(`<text x="${L + h * (cell + g) + cell / 2}" y="${by}" class="tick" text-anchor="middle">${String(h).padStart(2, '0')}</text>`);
  const svg = svgEl(L + 24 * (cell + g), by + 4, parts.join(''));
  svg.addEventListener('mousemove', (e) => {
    const c = e.target;
    if (!c.classList?.contains('cell')) return hideTip();
    const d = +c.dataset.d, h = +c.dataset.h, v = m[d][h];
    showTip(e, `<div class="tt-title">${DAY_NAMES[d]}, ${String(h).padStart(2, '0')}:00–${String(h + 1).padStart(2, '0')}:00</div><div>${tn(v, '{n} commit', '{n} commits', { n: `<b>${fmtN(v)}</b>` })}</div>`);
  });
  svg.addEventListener('mouseleave', hideTip);
  const legend = el('div', { class: 'ins-legend' }, el('span', { text: t('Fewer') }),
    ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => el('span', { class: `sw s${i}` })), el('span', { text: t('More') }));
  // busiest slot, as a sentence
  let best = [0, 0];
  m.forEach((row, d) => row.forEach((v, h) => { if (v > m[best[0]][best[1]]) best = [d, h]; }));
  box.append(svg, el('div', { class: 'ins-foot' }, legend,
    el('span', { class: 'muted', text: t('Busiest: {day} around {hour}', { day: DAY_NAMES[best[0]], hour: String(best[1]).padStart(2, '0') + ':00' }) })));
}

// ---------- contributors: horizontal bars ----------

function contributors(box, authors, total) {
  const top = authors.slice(0, 10);
  const max = Math.max(1, ...top.map((a) => a.commits));
  const list = el('div', { class: 'ins-bars' });
  for (const a of top) {
    const row = el('div', { class: 'ins-bar-row' },
      avatar(a.name, a.email),
      el('div', { class: 'ins-bar-main' },
        el('div', { class: 'ins-bar-label' }, el('span', { class: 'nm', text: a.name }),
          el('span', { class: 'val', text: `${fmtN(a.commits)} · ${Math.round((a.commits / total) * 100)}%` })),
        el('div', { class: 'ins-track' }, el('div', { class: 'ins-fill', style: `width:${(a.commits / max) * 100}%` }))));
    row.addEventListener('mousemove', (e) => showTip(e,
      `<div class="tt-title">${esc(a.name)}</div><div class="muted">${esc(a.email)}</div><div>${tn(a.commits, '{n} commit', '{n} commits', { n: `<b>${fmtN(a.commits)}</b>` })}</div><div>${fmtDate(a.first).slice(0, 10)} → ${fmtDate(a.last).slice(0, 10)}</div>`));
    row.addEventListener('mouseleave', hideTip);
    list.append(row);
  }
  box.append(list);
  if (authors.length > top.length) box.append(el('div', { class: 'ins-more muted', text: t('and {n} more', { n: authors.length - top.length }) }));
}

// ---------- most changed files ----------

function hotspotList(box, list, open) {
  if (!list.length) { box.append(el('div', { class: 'muted', text: t('No file changes in this range.') })); return; }
  const max = Math.max(...list.map((h) => h.commits));
  const wrap = el('div', { class: 'ins-bars' });
  for (const h of list) {
    const parts = h.path.split('/');
    const name = parts.pop();
    const row = el('div', { class: 'ins-bar-row file', onclick: () => open(h.path) },
      el('div', { class: 'ins-bar-main' },
        el('div', { class: 'ins-bar-label' },
          el('span', { class: 'nm' }, parts.length ? el('span', { class: 'muted', text: parts.join('/') + '/' }) : '', name),
          el('span', { class: 'val', text: tn(h.commits, '{n} commit', '{n} commits', { n: fmtN(h.commits) }) })),
        el('div', { class: 'ins-track' }, el('div', { class: 'ins-fill', style: `width:${(h.commits / max) * 100}%` }))),
      el('span', { class: 'ins-meta', text: tn(h.authors, '{n} person', '{n} people') + ` · ${fmtRelative(h.last)}` }));
    row.addEventListener('mousemove', (e) => showTip(e,
      `<div class="tt-title">${esc(h.path)}</div><div>${tn(h.commits, '{n} commit', '{n} commits', { n: `<b>${fmtN(h.commits)}</b>` })} · ${tn(h.authors, '{n} person', '{n} people')}</div><div>${t('last changed {when}', { when: fmtRelative(h.last) })}</div>`));
    row.addEventListener('mouseleave', hideTip);
    wrap.append(row);
  }
  box.append(wrap);
}

// ---------- file types ----------

function fileTypes(box, f) {
  const max = Math.max(1, ...f.types.map((x) => x.bytes));
  const wrap = el('div', { class: 'ins-bars' });
  for (const x of f.types) {
    const row = el('div', { class: 'ins-bar-row' },
      el('div', { class: 'ins-bar-main' },
        el('div', { class: 'ins-bar-label' }, el('span', { class: 'nm mono', text: x.ext }),
          el('span', { class: 'val', text: `${fmtSize(x.bytes)} · ` + tn(x.files, '{n} file', '{n} files', { n: fmtN(x.files) }) })),
        el('div', { class: 'ins-track' }, el('div', { class: 'ins-fill', style: `width:${(x.bytes / max) * 100}%` }))));
    row.addEventListener('mousemove', (e) => showTip(e,
      `<div class="tt-title">${esc(x.ext)}</div><div>${t('{size}, {pct}% of the size', { size: `<b>${fmtSize(x.bytes)}</b>`, pct: Math.round((x.bytes / Math.max(1, f.bytes)) * 100) })}</div><div>${tn(x.files, '{n} file', '{n} files', { n: fmtN(x.files) })}</div>`));
    row.addEventListener('mouseleave', hideTip);
    wrap.append(row);
  }
  box.append(wrap);
}

function svgEl(w, h, inner) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('width', w);
  s.setAttribute('height', h);
  s.setAttribute('class', 'ins-svg');
  s.innerHTML = inner;
  return s;
}
