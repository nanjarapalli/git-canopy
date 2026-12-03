// OpenAPI and Swagger: a viewer of the endpoints and the API changes between
// two versions, and the YAML / JSON syntax check shown on diffs.
import { api, qs, el, dialog, toastError } from './util.js';
import { markdownHTML } from './markdown.js';
import { t, tn } from './i18n.js';
import { operations, apiChanges, deref, flat, refName, typeOf } from './openapi-model.js';

export const isDataFile = (p) => /\.(ya?ml|json)$/i.test(p || '');
const SPEC_NAME = /(^|[/_.-])(openapi|swagger|api)([/_.-]|$)|openapi|swagger/i;
const SPEC_TEXT = /^\s*["']?(openapi|swagger)["']?\s*:/m;

/** Whether a diffed file looks like a spec: by name or by its changed lines. */
export function maybeSpec(f) {
  if (!isDataFile(f.path)) return false;
  if (SPEC_NAME.test(f.path.split('/').pop())) return true;
  return f.hunks.some((h) => h.lines.some((l) => SPEC_TEXT.test(l.text)));
}

export const looksLikeSpec = (text) => SPEC_TEXT.test((text || '').slice(0, 4000));

const md = (text) => {
  const box = el('div', { class: 'md oa-md' });
  box.innerHTML = markdownHTML(text);
  return box;
};

const methodBadge = (m) => el('span', { class: 'oa-m oa-' + m, text: m.toUpperCase() });

// ---------- viewer ----------

/** The endpoints of a spec, grouped by tag; details open on click. */
export function renderSpec(container, doc, kind) {
  const info = doc.info || {};
  const ops = operations(doc);
  const filter = el('input', { type: 'search', placeholder: t('Filter endpoints…'), spellcheck: 'false' });
  const list = el('div', { class: 'oa-list' });
  const servers = (doc.servers || []).map((s) => s.url).concat(doc.host ? [(doc.schemes?.[0] || 'https') + '://' + doc.host + (doc.basePath || '')] : []);
  container.replaceChildren(el('div', { class: 'oa' },
    el('div', { class: 'oa-head' },
      el('h3', null, info.title || t('API'), info.version ? el('span', { class: 'muted', text: '  ' + info.version }) : null),
      el('span', { class: 'chip-s', text: kind || '' }),
      el('span', { class: 'muted', text: tn(ops.length, '{n} endpoint', '{n} endpoints') })),
    info.description ? md(info.description) : null,
    servers.length ? el('div', { class: 'oa-servers muted' }, t('Servers:') + ' ', ...servers.map((u) => el('code', { text: u }))) : null,
    filter, list));
  const draw = () => {
    const q = filter.value.trim().toLowerCase();
    const groups = new Map();
    for (const o of ops) {
      if (q && !`${o.method} ${o.path} ${o.summary} ${o.operationId} ${o.tags.join(' ')}`.toLowerCase().includes(q)) continue;
      const tag = o.tags[0];
      if (!groups.has(tag)) groups.set(tag, []);
      groups.get(tag).push(o);
    }
    list.replaceChildren();
    for (const [tag, items] of groups) {
      const tagInfo = (doc.tags || []).find((x) => x.name === tag);
      list.append(el('div', { class: 'oa-tag' }, el('b', { text: tag || t('Other') }), tagInfo?.description ? el('span', { class: 'muted', text: '  ' + tagInfo.description.split('\n')[0] }) : null));
      for (const o of items) list.append(opEl(doc, o));
    }
    if (!groups.size) list.append(el('div', { class: 'muted', style: 'padding:10px', text: ops.length ? t('No endpoint matches.') : t('This spec has no endpoints.') }));
  };
  filter.addEventListener('input', draw);
  draw();
}

function opEl(doc, o) {
  const det = el('details', { class: 'oa-op' + (o.deprecated ? ' deprecated' : '') },
    el('summary', null, methodBadge(o.method), el('code', { class: 'oa-path', text: o.path }), el('span', { class: 'muted oa-sum', text: o.summary })));
  det.addEventListener('toggle', () => {
    if (!det.open || det.dataset.built) return;
    det.dataset.built = '1';
    const body = el('div', { class: 'oa-body' });
    if (o.deprecated) body.append(el('div', { class: 'oa-warn', text: t('Deprecated') }));
    if (o.description) body.append(md(o.description));
    if (o.operationId) body.append(el('div', { class: 'muted' }, 'operationId ', el('code', { text: o.operationId })));
    if (o.params.length) {
      body.append(el('h4', { text: t('Parameters') }));
      body.append(el('table', { class: 'oa-params' }, ...o.params.map((p) => el('tr', null,
        el('td', null, el('code', { text: p.name }), p.required ? el('span', { class: 'oa-req', title: t('required'), text: '*' }) : null),
        el('td', { class: 'muted', text: p.in }),
        el('td', null, schemaType(doc, p.schema)),
        el('td', null, p.description ? md(p.description) : null)))));
    }
    if (o.body) {
      body.append(el('h4', null, t('Request body'), o.body.required ? el('span', { class: 'oa-req', title: t('required'), text: ' *' }) : null));
      if (o.body.description) body.append(md(o.body.description));
      for (const [mt, m] of Object.entries(o.body.content)) body.append(el('div', { class: 'oa-media muted', text: mt }), schemaEl(doc, m?.schema, 0, new Set()));
    }
    if (o.responses.length) {
      body.append(el('h4', { text: t('Responses') }));
      for (const r of o.responses) {
        body.append(el('div', { class: 'oa-resp' }, el('span', { class: 'oa-code c' + r.code[0], text: r.code }), el('span', { text: ' ' + (r.description || '').split('\n')[0] })));
        for (const [mt, m] of Object.entries(r.content)) if (m?.schema) body.append(el('div', { class: 'oa-media muted', text: mt }), schemaEl(doc, m.schema, 0, new Set()));
      }
    }
    det.append(body);
  });
  return det;
}

function schemaType(doc, s0) {
  const name = refName(s0);
  const s = flat(doc, s0);
  let ty = typeOf(s) || (s.oneOf ? 'oneOf' : s.anyOf ? 'anyOf' : '');
  if (ty === 'array') {
    const it = s.items || {};
    ty = (refName(it) || typeOf(flat(doc, it)) || 'any') + '[]';
  }
  const parts = [el('span', { class: 'oa-type', text: name || ty || 'any' })];
  if (s.format) parts.push(el('span', { class: 'muted', text: ' ' + s.format }));
  if (Array.isArray(s.enum)) parts.push(el('span', { class: 'muted', text: ' ' + t('one of: {values}', { values: s.enum.map((x) => JSON.stringify(x)).join(', ') }) }));
  if (s.default !== undefined) parts.push(el('span', { class: 'muted', text: ' = ' + JSON.stringify(s.default) }));
  return el('span', null, ...parts);
}

/** A schema as a tree: objects list their properties, nested ones open on click. */
function schemaEl(doc, s0, depth, seen) {
  const name = refName(s0);
  if (name && seen.has(name)) return el('div', { class: 'oa-schema muted', text: '↻ ' + name });
  if (name) seen = new Set(seen).add(name);
  let s = flat(doc, s0);
  if (typeOf(s) === 'array' && s.items) {
    const inner = schemaEl(doc, s.items, depth, seen);
    return el('div', { class: 'oa-schema' }, el('div', { class: 'muted', text: t('array of') }), inner);
  }
  const alts = s.oneOf || s.anyOf;
  if (Array.isArray(alts)) {
    return el('div', { class: 'oa-schema' }, el('div', { class: 'muted', text: s.oneOf ? t('one of these:') : t('any of these:') }),
      ...alts.map((a) => schemaEl(doc, a, depth + 1, seen)));
  }
  const props = s.properties || {};
  if (!Object.keys(props).length) return el('div', { class: 'oa-schema' }, schemaType(doc, s0), s.description ? el('span', { class: 'muted', text: '  ' + s.description.split('\n')[0] }) : null);
  const req = new Set(s.required || []);
  const rows = el('div', { class: 'oa-props' });
  for (const [k, p0] of Object.entries(props)) {
    const p = flat(doc, p0);
    const nested = depth < 12 && (Object.keys(p.properties || {}).length || (typeOf(p) === 'array' && Object.keys(flat(doc, p.items).properties || {}).length) || p.oneOf || p.anyOf);
    const line = el('div', { class: 'oa-prop' },
      el('code', { text: k }), req.has(k) ? el('span', { class: 'oa-req', title: t('required'), text: '*' }) : null, ' ',
      schemaType(doc, p0), p.description ? el('span', { class: 'muted', text: '  ' + p.description.split('\n')[0] }) : null,
      p.deprecated ? el('span', { class: 'oa-warn', text: ' ' + t('deprecated') }) : null);
    if (!nested) { rows.append(line); continue; }
    const det = el('details', null, el('summary', null, line));
    det.addEventListener('toggle', () => { if (det.open && det.children.length === 1) det.append(schemaEl(doc, p0, depth + 1, seen)); });
    rows.append(det);
  }
  return el('div', { class: 'oa-schema' }, name ? el('div', { class: 'oa-type', text: name }) : null, rows);
}

// ---------- changes ----------

function whereText(c) {
  const w = c.where;
  const at = !w ? '' : w.w === 'param' ? t('parameter {name} ({in})', { name: w.name, in: w.in })
    : w.w === 'body' ? t('request body') : t('response {code}', { code: w.code });
  const field = (c.field || '').replace(/\[\]\.?/g, () => t('items') + ' › ').replace(/ › $/, '');
  return [at, field].filter(Boolean).join(' › ');
}

function changeText(c) {
  const v = (c.values || []).map((x) => JSON.stringify(x)).join(', ');
  const msg = {
    opRemoved: t('Endpoint removed'),
    opAdded: t('Endpoint added'),
    deprecated: t('Marked as deprecated'),
    paramRemoved: t('Removed'),
    paramAdded: t('Added, optional'),
    paramAddedRequired: t('Added, required'),
    paramRequired: t('Now required'),
    bodyRemoved: t('Removed'),
    bodyAdded: t('Added, optional'),
    bodyAddedRequired: t('Added, required'),
    bodyRequired: t('Now required'),
    mediaRemovedReq: t('{type} no longer accepted', { type: c.media }),
    mediaRemovedRes: t('{type} no longer returned', { type: c.media }),
    responseRemoved: t('Removed'),
    responseAdded: t('Added'),
    type: t('Type changed from {from} to {to}', { from: c.from, to: c.to }),
    enumRemoved: t('Values removed: {values}', { values: v }),
    enumAdded: t('Values added: {values}', { values: v }),
    enumNew: t('Now limited to: {values}', { values: v }),
    propRemoved: t('Removed'),
    propAdded: t('Added, optional'),
    propAddedRequired: t('Added, required'),
    propRequired: t('Now required'),
    propOptional: t('May now be missing'),
  }[c.what] || c.what;
  const where = whereText(c);
  return where ? `${where}: ${msg}` : msg;
}

const LEVEL = { breaking: 0, warning: 1, info: 2 };

/** The API changes, grouped by endpoint, breaking ones first. */
export function renderChanges(container, changes) {
  const n = { breaking: 0, warning: 0, info: 0 };
  for (const c of changes) n[c.level]++;
  const only = el('input', { type: 'checkbox' });
  const list = el('div', { class: 'oa-changes' });
  const draw = () => {
    const shown = changes.filter((c) => !only.checked || c.level === 'breaking');
    const byOp = new Map();
    for (const c of shown) {
      if (!byOp.has(c.op.key)) byOp.set(c.op.key, { op: c.op, items: [] });
      byOp.get(c.op.key).items.push(c);
    }
    const groups = [...byOp.values()].sort((a, b) => Math.min(...a.items.map((c) => LEVEL[c.level])) - Math.min(...b.items.map((c) => LEVEL[c.level])) || a.op.path.localeCompare(b.op.path));
    list.replaceChildren(...groups.map(({ op, items }) => el('div', { class: 'oa-chg' },
      el('div', { class: 'oa-chg-op' }, methodBadge(op.method), el('code', { class: 'oa-path', text: op.path })),
      ...items.sort((a, b) => LEVEL[a.level] - LEVEL[b.level]).map((c) => el('div', { class: 'oa-item ' + c.level },
        el('span', { class: 'oa-dot', title: { breaking: t('Breaking'), warning: t('Check'), info: t('Safe') }[c.level] }),
        el('span', { text: changeText(c) }))))));
    if (!groups.length) list.append(el('div', { class: 'muted', style: 'padding:10px', text: changes.length ? t('No breaking changes.') : t('No API changes.') }));
  };
  only.addEventListener('change', draw);
  container.replaceChildren(el('div', { class: 'oa' },
    el('div', { class: 'oa-head' },
      el('span', { class: 'oa-count breaking', text: tn(n.breaking, '{n} breaking', '{n} breaking') }),
      el('span', { class: 'oa-count warning', text: tn(n.warning, '{n} to check', '{n} to check') }),
      el('span', { class: 'oa-count info', text: tn(n.info, '{n} safe', '{n} safe') }),
      el('label', { class: 'check' }, only, ' ' + t('Only breaking'))),
    list));
  draw();
}

/**
 * A spec in a dialog: its API changes between old and new (revisions as
 * /api/spec takes them; old null for a new file) and its endpoints.
 */
export async function specDialog({ path, oldPath, oldRev, newRev }) {
  const load = (rev, p) => api('spec?' + qs({ rev, path: p }));
  let a, b;
  try {
    [a, b] = await Promise.all([oldRev === null || oldRev === undefined ? null : load(oldRev, oldPath || path).catch(() => null), load(newRev, path)]);
  } catch (e) { return toastError(e); }
  if (b.error) return toastError(new Error(t('The spec can\'t be read: {error}', { error: b.error })));
  if (!b.doc) return toastError(new Error(t('This file is not an OpenAPI or Swagger spec.')));
  const both = a?.doc;
  const body = el('div', { class: 'oa-dlg' });
  const seg = el('span', { class: 'seg-ctl mini' });
  const show = (which) => {
    seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.v === which));
    if (which === 'changes') renderChanges(body, apiChanges(a.doc, b.doc));
    else renderSpec(body, b.doc, b.kind);
  };
  for (const [v, label] of [...(both ? [['changes', t('API changes')]] : []), ['spec', t('Endpoints')]]) {
    seg.append(el('button', { type: 'button', dataset: { v }, onclick: () => show(v) }, label));
  }
  show(both ? 'changes' : 'spec');
  dialog({ title: path, body: el('div', null, seg, body), ok: t('Close'), cancel: null });
}

// ---------- syntax check ----------

/**
 * Check a YAML or JSON file at rev and, on a problem, show it above the
 * diff and mark the line when it is in view.
 */
export async function lintFile(fileEl, path, rev) {
  let r;
  try { r = await api('lint?' + qs({ rev, path })); } catch { return; }
  if (!r.error || !fileEl.isConnected) return;
  const kind = /\.json$/i.test(path) ? 'JSON' : 'YAML';
  const note = el('div', { class: 'lint-err' }, el('b', { text: r.line ? t('{kind} problem on line {line}:', { kind, line: r.line }) : t('{kind} problem:', { kind }) }), ' ' + r.error);
  fileEl.querySelector('.dfile-head')?.after(note);
  if (!r.line) return;
  for (const n of fileEl.querySelectorAll('.dl, .sh')) {
    const nums = n.querySelectorAll('.ln');
    const ln = n.classList.contains('sh') ? (n.nextElementSibling ? null : nums[0]) : nums[1];
    if (ln && ln.textContent === String(r.line)) { n.classList.add('lint-line'); n.title = r.error; }
  }
}
