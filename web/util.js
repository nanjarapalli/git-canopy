// Shared helpers: API calls, DOM building, menus, dialogs, toasts.
import { t, lang } from './i18n.js';

const params = new URLSearchParams(location.search);
let token = params.get('t');
try {
  if (token) sessionStorage.setItem('canopy-token', token);
  else token = sessionStorage.getItem('canopy-token');
} catch { /* storage blocked: keep the token in memory */ }
// Inside an editor (?embed=vscode) links go to the editor, which opens
// them in the browser; ?theme= carries the editor's light or dark theme.
const remember = (k) => {
  const v = params.get(k);
  try {
    if (v) sessionStorage.setItem('canopy-' + k, v);
    return v || sessionStorage.getItem('canopy-' + k) || '';
  } catch { return v || ''; }
};
export const embedded = remember('embed');
export const hostTheme = remember('theme');
// 'editor' when the editor's extension store updates canopy
export const hostUpdates = remember('updates');
if (params.has('t')) history.replaceState(null, '', location.pathname);

/** Open a web page: in a new tab, or through the editor when embedded. */
export function openExternal(url) {
  if (embedded && window.parent !== window) window.parent.postMessage({ type: 'canopy-open', url }, '*');
  else window.open(url, '_blank', 'noopener');
}

export const isHTML = (p) => /\.html?$/i.test(p || '');

/** An HTML file of the work tree in the default browser, from disk. */
export function openInBrowser(path) {
  return run(() => api('openfile', { path }), { quiet: true });
}

/** URL of the event stream that keeps the server alive while the page is open. */
export const eventsURL = () => '/api/events?t=' + encodeURIComponent(token || '');

export async function api(path, body) {
  const opts = { headers: { 'X-Canopy-Token': token || '' } };
  if (body !== undefined) {
    opts.method = 'POST';
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch('/api/' + path, opts);
  } catch {
    throw new Error(t('Cannot reach canopy. Is it still running in the terminal?'));
  }
  const data = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

export const qs = (params) =>
  Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

export const $ = (sel, root = document) => root.querySelector(sel);

/** el('div', {class: 'x', onclick: fn, title: 't'}, child, 'text', ...) */
export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k === 'style') node.style.cssText = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const pad = (n) => String(n).padStart(2, '0');
export function fmtDate(sec) {
  const d = new Date(sec * 1000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
let rtf;
/** "5 minutes ago", "3 hours ago", "yesterday", then the date, in the UI language. */
export function fmtRelative(sec) {
  const d = Date.now() / 1000 - sec;
  rtf ||= new Intl.RelativeTimeFormat(lang, { numeric: 'auto' });
  if (d < 60) return t('just now');
  if (d < 3600) return rtf.format(-Math.floor(d / 60), 'minute');
  if (d < 86400) return rtf.format(-Math.floor(d / 3600), 'hour');
  if (d < 7 * 86400) return rtf.format(-Math.max(1, Math.floor(d / 86400)), 'day'); // 1 day: "yesterday"
  return fmtDate(sec).slice(0, 10);
}

/** A round avatar with the author's initials, coloured from the email. */
export function avatar(name, email) {
  const words = (name || '?').trim().split(/\s+/);
  const initials = ((words[0]?.[0] || '') + (words.length > 1 ? words[words.length - 1][0] : '')).toUpperCase();
  let h = 0;
  for (const ch of (email || name || '')) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return el('span', { class: 'avatar', style: `background:hsl(${h % 360} 55% 45%)`, text: initials });
}

/** "canopy 0.2.0, built 2026-12-02 15:40" from /api/info. */
export function versionText(info) {
  const built = Date.parse(info?.built || '');
  const version = info?.version || '?';
  return built ? t('canopy {version}, built {date}', { version, date: fmtDate(built / 1000) }) : `canopy ${version}`;
}

export function fmtDateLong(sec) {
  const d = new Date(sec * 1000);
  return d.toLocaleString(lang, { dateStyle: 'full', timeStyle: 'medium' });
}

// ---------- toasts ----------

export function toast(msg, kind = 'info', ms) {
  if (!msg) return;
  const box = $('#toasts');
  const n = el('div', { class: 'toast ' + kind },
    el('button', { class: 'close', title: t('Close'), onclick: () => n.remove() }, '✕'), msg);
  box.append(n);
  const life = ms ?? (kind === 'error' ? 12000 : 3500);
  if (life > 0) setTimeout(() => n.remove(), life);
}
export const toastError = (e) => toast(e?.message || String(e), 'error');

/** Run an async action, show its output or error, and disable the UI while busy. */
export async function run(fn, { ok, quiet } = {}) {
  document.body.classList.add('busy');
  try {
    const res = await fn();
    const out = res && typeof res === 'object' && res.output;
    if (ok) toast(ok + (out && !quiet ? '\n\n' + out : ''));
    else if (out && !quiet) toast(out);
    return res;
  } catch (e) {
    toastError(e);
    return undefined;
  } finally {
    document.body.classList.remove('busy');
  }
}

// ---------- context menu ----------

const menu = () => $('#menu');
export function hideMenu() { menu().hidden = true; }

/**
 * items: {label, action, hint, disabled, danger} | '-' | {header: 'Title'}
 */
export function showMenu(x, y, items) {
  const m = menu();
  m.replaceChildren();
  for (const it of items) {
    if (!it) continue;
    if (it === '-') { m.append(el('div', { class: 'sep' })); continue; }
    if (it.header) { m.append(el('div', { class: 'mh', text: it.header })); continue; }
    m.append(el('div', {
      class: 'mi' + (it.disabled ? ' disabled' : '') + (it.danger ? ' danger' : ''),
      onclick: () => { hideMenu(); it.action(); },
    }, el('span', { text: it.label }), it.hint ? el('span', { class: 'hint', text: it.hint }) : null));
  }
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.max(4, Math.min(x, innerWidth - r.width - 4)) + 'px';
  m.style.top = Math.max(4, Math.min(y, innerHeight - r.height - 4)) + 'px';
}
document.addEventListener('mousedown', (e) => { if (!menu().contains(e.target)) hideMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideMenu(); });
addEventListener('blur', hideMenu);
addEventListener('resize', hideMenu);

/** The menu box below a button, with any content (a list with a find box). */
export function popoverBelow(button, content) {
  const m = menu();
  m.replaceChildren(content);
  m.hidden = false;
  const r = button.getBoundingClientRect();
  const w = m.getBoundingClientRect().width;
  m.style.left = Math.max(4, Math.min(r.left, innerWidth - w - 4)) + 'px';
  m.style.top = r.bottom + 4 + 'px';
}

export function menuBelow(button, items) {
  const r = button.getBoundingClientRect();
  showMenu(r.left, r.bottom + 4, items);
}

// ---------- dialogs ----------

/**
 * Show a form dialog. fields: [{name, label, type: 'text'|'textarea'|'checkbox', value, placeholder}]
 * Resolves to an object of values, or null when cancelled.
 */
export function dialog({ title, text, fields = [], body, ok = t('OK'), danger = false, cancel = t('Cancel'), extra = [] }) {
  const dlg = $('#dlg');
  return new Promise((resolve) => {
    const inputs = {};
    const form = el('form', { method: 'dialog' });
    form.append(el('h3', { text: title }));
    if (text) form.append(el('p', { text }));
    if (body) form.append(el('div', { class: 'dlg-body' }, body));
    for (const f of fields) {
      let input;
      if (f.type === 'checkbox') {
        input = el('input', { type: 'checkbox', checked: !!f.value });
        form.append(el('label', { class: 'check' }, input, f.label));
      } else {
        input = f.type === 'textarea'
          ? el('textarea', { rows: 4, placeholder: f.placeholder || '' })
          : el('input', { type: 'text', placeholder: f.placeholder || '', spellcheck: 'false' });
        input.value = f.value || '';
        form.append(el('label', { class: 'field' }, el('span', { text: f.label }), input));
      }
      inputs[f.name] = input;
    }
    let result = null;
    const finish = (val) => { result = val; dlg.close(); };
    const values = () => Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.type === 'checkbox' ? i.checked : i.value]));
    const buttons = el('div', { class: 'buttons' });
    for (const x of extra) {
      buttons.append(el('button', { type: 'button', class: x.danger ? 'danger' : '', onclick: () => finish({ ...values(), _action: x.action }) }, x.label));
    }
    if (cancel) buttons.append(el('button', { type: 'button', onclick: () => finish(null) }, cancel));
    if (ok) buttons.append(el('button', { type: 'submit', class: danger ? 'primary danger-bg' : 'primary', value: 'ok' }, ok));
    form.append(buttons);
    form.addEventListener('submit', (e) => { e.preventDefault(); finish({ ...values(), _action: 'ok' }); });
    form.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finish({ ...values(), _action: 'ok' }); }
    });
    dlg.replaceChildren(form);
    dlg.onclose = () => resolve(result);
    dlg.showModal();
    const first = form.querySelector('input[type=text], textarea');
    if (first) { first.focus(); first.select?.(); }
  });
}

export async function confirm(title, text, ok = t('OK'), danger = true) {
  return (await dialog({ title, text, ok, danger })) !== null;
}

export function copy(textValue) {
  navigator.clipboard?.writeText(textValue).then(
    () => toast(t('Copied {text}', { text: textValue })),
    () => toast(t('Could not copy to the clipboard'), 'error'),
  );
}

// ---------- splitters ----------

export function initSplitters() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('canopy-layout') || '{}'); } catch { /* ignore */ }
  for (const [k, v] of Object.entries(saved)) document.documentElement.style.setProperty(k, v);

  for (const sp of document.querySelectorAll('.splitter')) {
    sp.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      sp.setPointerCapture(e.pointerId);
      sp.classList.add('dragging');
      const vertical = sp.dataset.dir === 'v';
      const parent = sp.parentElement.getBoundingClientRect();
      const min = Number(sp.dataset.min || 100);
      const reverse = !!sp.dataset.reverse;
      const move = (ev) => {
        let size = vertical ? ev.clientY - parent.top : ev.clientX - parent.left;
        const total = vertical ? parent.height : parent.width;
        if (reverse) size = total - size;
        size = Math.max(min, Math.min(total - min, size));
        document.documentElement.style.setProperty(sp.dataset.var, size + 'px');
      };
      const up = () => {
        sp.classList.remove('dragging');
        sp.removeEventListener('pointermove', move);
        sp.removeEventListener('pointerup', up);
        saved[sp.dataset.var] = getComputedStyle(document.documentElement).getPropertyValue(sp.dataset.var).trim();
        try { localStorage.setItem('canopy-layout', JSON.stringify(saved)); } catch { /* ignore */ }
      };
      sp.addEventListener('pointermove', move);
      sp.addEventListener('pointerup', up);
    });
  }
}
