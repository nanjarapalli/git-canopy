// Command palette: one search box for actions, branches, repositories and
// commits. Items: {group, icon, label, hint, run}.
import { el, $ } from './util.js';
import { icon } from './icons.js';
import { t } from './i18n.js';

/** Score how well query matches text as an in-order subsequence; -1 if not. */
function score(query, text) {
  const q = query.toLowerCase();
  const tx = text.toLowerCase();
  if (!q) return 0;
  const at = tx.indexOf(q);
  if (at >= 0) return 1000 - at; // whole substring wins, earlier is better
  let ti = 0, s = 0, run = 0;
  for (const ch of q) {
    const i = tx.indexOf(ch, ti);
    if (i < 0) return -1;
    run = i === ti ? run + 1 : 0;
    s += 1 + run * 2 - (i - ti) * 0.1;
    ti = i + 1;
  }
  return s;
}

function highlight(label, query) {
  const i = query ? label.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (i < 0) return [label];
  return [label.slice(0, i), el('b', { text: label.slice(i, i + query.length) }), label.slice(i + query.length)];
}

/**
 * Open the palette. sources() returns the items; it is called once per
 * opening. placeholder sets the input hint; initial pre-fills the query.
 */
export function openPalette(sources, { placeholder = t('Search actions, branches, repositories, commits…'), initial = '' } = {}) {
  $('#palette')?.remove();
  const items = sources();
  const input = el('input', { type: 'text', placeholder, spellcheck: 'false' });
  input.value = initial;
  const list = el('ul', { class: 'pal-list' });
  const panel = el('div', { id: 'palette', onmousedown: (e) => { if (e.target === panel) close(); } },
    el('div', { class: 'pal-card' },
      el('div', { class: 'pal-input' }, iconEl('search'), input),
      list,
      el('div', { class: 'pal-foot' },
        el('span', null, el('kbd', { text: '↑↓' }), ' ' + t('move')),
        el('span', null, el('kbd', { text: 'Enter' }), ' ' + t('run')),
        el('span', null, el('kbd', { text: 'Esc' }), ' ' + t('close')))));
  let shown = [];
  let on = 0;

  function close() { panel.remove(); }
  function iconEl(name) { const s = el('span'); s.innerHTML = icon(name, 16); return s.firstChild; }

  function draw() {
    const q = input.value.trim();
    let matches;
    if (!q) matches = items.filter((it) => !it.searchOnly);
    else {
      matches = items
        .map((it) => ({ it, s: Math.max(score(q, it.label), score(q, it.hint || '') - 50) }))
        .filter((x) => x.s >= 0)
        .sort((a, b) => b.s - a.s)
        .map((x) => x.it);
    }
    shown = matches.slice(0, 60);
    on = Math.min(on, Math.max(0, shown.length - 1));
    list.replaceChildren();
    let group = null;
    shown.forEach((it, i) => {
      if (!q && it.group !== group) { group = it.group; list.append(el('li', { class: 'pal-group', text: group })); }
      list.append(el('li', {
        class: i === on ? 'on' : '',
        onmousemove: () => { if (on !== i) { on = i; mark(); } },
        onclick: () => runItem(it),
      }, iconEl(it.icon || 'commit'), el('span', { class: 'pl' }, ...highlight(it.label, q)), it.hint ? el('span', { class: 'ph', text: it.hint }) : null));
    });
    if (!shown.length) list.append(el('li', { class: 'pal-group', text: t('No matches') }));
  }
  function mark() {
    const rows = [...list.querySelectorAll('li:not(.pal-group)')];
    rows.forEach((r, i) => r.classList.toggle('on', i === on));
    rows[on]?.scrollIntoView({ block: 'nearest' });
  }
  function runItem(it) { close(); it.run(); }

  input.addEventListener('input', () => { on = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); on = Math.min(shown.length - 1, on + 1); mark(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); on = Math.max(0, on - 1); mark(); }
    else if (e.key === 'Enter') { e.preventDefault(); if (shown[on]) runItem(shown[on]); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  document.body.append(panel);
  draw();
  input.focus();
}
