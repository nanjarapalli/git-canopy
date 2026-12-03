// OpenAPI 2 and 3 documents: their operations, and what changed between two
// versions as a client of the API sees it. No DOM and no texts here; the
// view translates the change kinds.

export const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

export function pointer(doc, ref) {
  let cur = doc;
  for (const raw of ref.slice(2).split('/')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[raw.replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  return cur;
}

export const refName = (n) => (n && typeof n.$ref === 'string' ? n.$ref.split('/').pop() : '');

/** Follow $ref inside the document; other refs are kept as they are. */
export function deref(doc, node) {
  let n = node;
  for (let hops = 0; n && typeof n === 'object' && typeof n.$ref === 'string' && hops < 20; hops++) {
    if (!n.$ref.startsWith('#/')) return n;
    const next = pointer(doc, n.$ref);
    if (next === undefined) return n;
    n = next;
  }
  return n;
}

/** A schema with allOf parts merged in (properties and required). */
export function flat(doc, s, depth = 0) {
  s = deref(doc, s);
  if (!s || typeof s !== 'object' || !Array.isArray(s.allOf) || depth > 8) return s || {};
  const out = { ...s, properties: { ...(s.properties || {}) }, required: [...(s.required || [])] };
  delete out.allOf;
  for (const part of s.allOf) {
    const p = flat(doc, part, depth + 1);
    Object.assign(out.properties, p.properties || {});
    out.required.push(...(p.required || []));
    if (!out.type && p.type) out.type = p.type;
  }
  return out;
}

export function typeOf(s) {
  if (!s || typeof s !== 'object') return '';
  if (Array.isArray(s.type)) return s.type.filter((x) => x !== 'null').join('|');
  return s.type || (s.properties ? 'object' : s.items ? 'array' : '');
}

const firstType = (list, fallback) => (Array.isArray(list) && list[0]) || fallback;

/** Every operation: method, path, parameters, request body and responses. */
export function operations(doc) {
  if (!doc || typeof doc !== 'object') return [];
  const v2 = !!doc.swagger;
  const ops = [];
  for (const [path, item0] of Object.entries(doc.paths || {})) {
    const item = deref(doc, item0) || {};
    for (const method of METHODS) {
      const op = item[method];
      if (!op || typeof op !== 'object') continue;
      const byKey = new Map();
      for (const p0 of [...(item.parameters || []), ...(op.parameters || [])]) {
        const p = deref(doc, p0);
        if (p && p.name) byKey.set(p.in + ':' + p.name, p);
      }
      let body = null;
      const params = [];
      for (const p of byKey.values()) {
        if (v2 && p.in === 'body') {
          body = { required: !!p.required, description: p.description || '', content: { [firstType(op.consumes || doc.consumes, 'application/json')]: { schema: p.schema } } };
        } else if (v2 && p.in === 'formData') {
          body ||= { required: false, description: '', content: { 'multipart/form-data': { schema: { type: 'object', properties: {}, required: [] } } } };
          const s = Object.values(body.content)[0].schema;
          s.properties[p.name] = { type: p.type, format: p.format, description: p.description };
          if (p.required) { s.required.push(p.name); body.required = true; }
        } else {
          params.push({
            name: p.name, in: p.in, required: !!p.required || p.in === 'path', deprecated: !!p.deprecated,
            description: p.description || '',
            schema: v2 ? { type: p.type, format: p.format, items: p.items, enum: p.enum, default: p.default } : p.schema || {},
          });
        }
      }
      if (!v2 && op.requestBody) {
        const rb = deref(doc, op.requestBody) || {};
        body = { required: !!rb.required, description: rb.description || '', content: rb.content || {} };
      }
      const responses = [];
      for (const [code, r0] of Object.entries(op.responses || {})) {
        const r = deref(doc, r0) || {};
        const content = v2
          ? (r.schema ? { [firstType(op.produces || doc.produces, 'application/json')]: { schema: r.schema } } : {})
          : r.content || {};
        responses.push({ code: String(code), description: r.description || '', content });
      }
      ops.push({
        method, path,
        key: method.toUpperCase() + ' ' + path.replace(/\{[^}]*\}/g, '{}'),
        tags: Array.isArray(op.tags) && op.tags.length ? op.tags : [''],
        summary: op.summary || '', description: op.description || '', operationId: op.operationId || '',
        deprecated: !!op.deprecated, params, body, responses,
      });
    }
  }
  return ops;
}

const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);

// The media type to compare: JSON when both have it, else the first shared.
function sharedMedia(a, b) {
  const shared = Object.keys(a).filter((k) => k in b);
  return shared.find((k) => /json/.test(k)) || shared[0];
}

/**
 * What changed for a client between two schemas. dir is 'req' (the client
 * sends it) or 'res' (the client receives it). Each change is
 * {level: 'breaking'|'warning'|'info', what, field, ...}.
 */
function schemaChanges(A, B, a0, b0, dir, field, out, depth, seen) {
  if (depth > 10 || a0 === undefined || b0 === undefined) return;
  const pair = refName(a0) + '|' + refName(b0);
  if (pair !== '|') {
    if (seen.has(pair)) return;
    seen = new Set(seen).add(pair);
  }
  const a = flat(A, a0), b = flat(B, b0);
  const ta = typeOf(a), tb = typeOf(b);
  if (ta && tb && ta !== tb) {
    // integer → number widens what a client may send; the reverse what it gets
    const wider = (dir === 'req' && ta === 'integer' && tb === 'number') || (dir === 'res' && ta === 'number' && tb === 'integer');
    out.push({ level: wider ? 'info' : 'breaking', what: 'type', field, from: ta, to: tb });
    return;
  }
  if (Array.isArray(a.enum) && Array.isArray(b.enum)) {
    const gone = a.enum.filter((x) => !b.enum.some((y) => same(x, y)));
    const added = b.enum.filter((x) => !a.enum.some((y) => same(x, y)));
    if (gone.length) out.push({ level: dir === 'req' ? 'breaking' : 'info', what: 'enumRemoved', field, values: gone });
    if (added.length) out.push({ level: dir === 'res' ? 'warning' : 'info', what: 'enumAdded', field, values: added });
  } else if (!Array.isArray(a.enum) && Array.isArray(b.enum) && dir === 'req') {
    out.push({ level: 'breaking', what: 'enumNew', field, values: b.enum });
  }
  const pa = a.properties || {}, pb = b.properties || {};
  const ra = new Set(a.required || []), rb = new Set(b.required || []);
  const sub = (k) => (field ? field + '.' : '') + k;
  for (const k of Object.keys(pa)) {
    if (!(k in pb)) { out.push({ level: dir === 'res' ? 'breaking' : 'warning', what: 'propRemoved', field: sub(k) }); continue; }
    if (dir === 'req' && !ra.has(k) && rb.has(k)) out.push({ level: 'breaking', what: 'propRequired', field: sub(k) });
    if (dir === 'res' && ra.has(k) && !rb.has(k)) out.push({ level: 'breaking', what: 'propOptional', field: sub(k) });
    schemaChanges(A, B, pa[k], pb[k], dir, sub(k), out, depth + 1, seen);
  }
  for (const k of Object.keys(pb)) {
    if (k in pa) continue;
    const required = dir === 'req' && rb.has(k);
    out.push({ level: required ? 'breaking' : 'info', what: required ? 'propAddedRequired' : 'propAdded', field: sub(k) });
  }
  if (a.items || b.items) schemaChanges(A, B, a.items, b.items, dir, (field || '') + '[]', out, depth + 1, seen);
}

/**
 * The changes between two documents (either may be null), one entry per
 * change: {op (method, path, key), level, what, where, field, ...}.
 */
export function apiChanges(A, B) {
  const before = new Map(operations(A).map((o) => [o.key, o]));
  const after = new Map(operations(B).map((o) => [o.key, o]));
  const out = [];
  for (const [k, o] of before) if (!after.has(k)) out.push({ op: o, level: 'breaking', what: 'opRemoved' });
  for (const [k, n] of after) {
    const o = before.get(k);
    if (!o) { out.push({ op: n, level: 'info', what: 'opAdded' }); continue; }
    const c = [];
    if (!o.deprecated && n.deprecated) c.push({ level: 'warning', what: 'deprecated' });

    const pOld = new Map(o.params.map((p) => [p.in + ':' + p.name, p]));
    const pNew = new Map(n.params.map((p) => [p.in + ':' + p.name, p]));
    for (const [pk, p] of pOld) {
      const q = pNew.get(pk);
      const where = { w: 'param', name: p.name, in: p.in };
      if (!q) {
        // path parameters are matched by position, so a rename is not a removal
        if (p.in !== 'path') c.push({ level: 'warning', what: 'paramRemoved', where });
        continue;
      }
      if (!p.required && q.required) c.push({ level: 'breaking', what: 'paramRequired', where });
      const sc = [];
      schemaChanges(A, B, p.schema, q.schema, 'req', '', sc, 0, new Set());
      c.push(...sc.map((x) => ({ ...x, where })));
    }
    for (const [pk, q] of pNew) {
      if (pOld.has(pk) || q.in === 'path') continue;
      const where = { w: 'param', name: q.name, in: q.in };
      c.push(q.required ? { level: 'breaking', what: 'paramAddedRequired', where } : { level: 'info', what: 'paramAdded', where });
    }

    const where = { w: 'body' };
    if (o.body && !n.body) c.push({ level: 'warning', what: 'bodyRemoved', where });
    else if (!o.body && n.body) c.push(n.body.required ? { level: 'breaking', what: 'bodyAddedRequired', where } : { level: 'info', what: 'bodyAdded', where });
    else if (o.body && n.body) {
      if (!o.body.required && n.body.required) c.push({ level: 'breaking', what: 'bodyRequired', where });
      for (const mt of Object.keys(o.body.content)) if (!(mt in n.body.content)) c.push({ level: 'breaking', what: 'mediaRemovedReq', where, media: mt });
      const mt = sharedMedia(o.body.content, n.body.content);
      if (mt) {
        const sc = [];
        schemaChanges(A, B, o.body.content[mt]?.schema, n.body.content[mt]?.schema, 'req', '', sc, 0, new Set());
        c.push(...sc.map((x) => ({ ...x, where })));
      }
    }

    const rOld = new Map(o.responses.map((r) => [r.code, r]));
    const rNew = new Map(n.responses.map((r) => [r.code, r]));
    for (const [code, r] of rOld) {
      const s = rNew.get(code);
      const where = { w: 'res', code };
      if (!s) { c.push({ level: /^2/.test(code) ? 'breaking' : 'info', what: 'responseRemoved', where }); continue; }
      for (const mt of Object.keys(r.content)) if (!(mt in s.content)) c.push({ level: 'breaking', what: 'mediaRemovedRes', where, media: mt });
      const mt = sharedMedia(r.content, s.content);
      if (mt) {
        const sc = [];
        schemaChanges(A, B, r.content[mt]?.schema, s.content[mt]?.schema, 'res', '', sc, 0, new Set());
        c.push(...sc.map((x) => ({ ...x, where })));
      }
    }
    for (const code of rNew.keys()) if (!rOld.has(code)) c.push({ level: 'info', what: 'responseAdded', where: { w: 'res', code } });
    out.push(...c.map((x) => ({ op: n, ...x })));
  }
  return out;
}
