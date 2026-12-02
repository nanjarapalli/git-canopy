// Conflict resolver: each conflicting block side by side, one choice per
// block, an editable result, then save and mark resolved.
import { api, qs, el, run, toast, confirm } from './util.js';
import { t, tn } from './i18n.js';

const START = /^<{7}(\s.*)?$/, BASE = /^\|{7}(\s.*)?$/, MID = /^={7}$/, END = /^>{7}(\s.*)?$/;
const strip = (l) => l.replace(/\r$/, '');

/** Split a file with conflict markers into common parts and conflicts. */
export function parseConflicts(textValue) {
  const lines = textValue.split('\n');
  const segs = [];
  let common = [];
  for (let i = 0; i < lines.length; i++) {
    if (!START.test(strip(lines[i]))) { common.push(lines[i]); continue; }
    const c = { type: 'conflict', ours: [], base: null, theirs: [], choice: null, edited: null };
    let part = 'ours', j = i + 1;
    for (; j < lines.length; j++) {
      const l = strip(lines[j]);
      if (BASE.test(l) && part === 'ours') { part = 'base'; c.base = []; continue; }
      if (MID.test(l) && part !== 'theirs') { part = 'theirs'; continue; }
      if (END.test(l) && part === 'theirs') break;
      c[part].push(lines[j]);
    }
    if (j >= lines.length) { common.push(...lines.slice(i)); break; } // unterminated: leave as text
    if (common.length) segs.push({ type: 'common', lines: common });
    common = [];
    segs.push(c);
    i = j;
  }
  if (common.length) segs.push({ type: 'common', lines: common });
  return segs;
}

function blockResult(c) {
  if (c.edited !== null) return c.edited.split('\n');
  switch (c.choice) {
    case 'ours': return c.ours;
    case 'theirs': return c.theirs;
    case 'ours-theirs': return [...c.ours, ...c.theirs];
    case 'theirs-ours': return [...c.theirs, ...c.ours];
    case 'none': return [];
    default: return ['<<<<<<< ours', ...c.ours, '=======', ...c.theirs, '>>>>>>> theirs'];
  }
}

export function assemble(segs) {
  return segs.flatMap((s) => (s.type === 'common' ? s.lines : blockResult(s))).join('\n');
}

function codeLines(lines, cls) {
  const box = el('div', { class: 'rv-code ' + (cls || '') });
  if (!lines.length) box.append(el('div', { class: 'rv-line empty', text: t('(nothing)') }));
  for (const l of lines) box.append(el('div', { class: 'rv-line', text: l.replace(/\r$/, '') || ' ' }));
  return box;
}

/**
 * Show the resolver for one conflicted file in container. onDone runs
 * after the file was saved and marked resolved.
 */
export async function renderResolver(container, path, onDone) {
  container.replaceChildren(el('div', { class: 'empty', text: t('Loading conflict…') }));
  let c;
  try { c = await api('conflict?' + qs({ path })); } catch (e) { container.replaceChildren(el('div', { class: 'empty', text: e.message })); return; }
  const left = c.oursLabel, right = c.theirsLabel;

  const finish = async (body, label) => {
    const res = await run(() => api('resolve', { path, ...body }), { quiet: true });
    if (res) { toast(t('{label}: {path}', { label, path })); onDone(); }
  };

  const segs = c.working != null ? parseConflicts(c.working) : [];
  const blocks = segs.filter((s) => s.type === 'conflict');
  const head = el('div', { class: 'dfile-head rv-head' });
  const body = el('div', { class: 'rv-body' });
  container.replaceChildren(head, body);

  // whole-file conflicts: one side deleted it, or no text markers (binary)
  if (!blocks.length) {
    const keep = (name, side) => (c[side] == null ? t('Keep {name} (deleted there)', { name }) : t('Keep {name}', { name }));
    head.append(el('span', { class: 'path', text: path }));
    body.append(el('div', { class: 'rv-whole' },
      el('p', { text: t('This conflict covers the whole file. Keep one side:') }),
      el('div', { class: 'rv-whole-btns' },
        el('button', { class: 'primary', onclick: () => finish({ take: 'ours' }, t('Kept {name}', { name: left })) }, keep(left, 'ours')),
        el('button', { class: 'primary', onclick: () => finish({ take: 'theirs' }, t('Kept {name}', { name: right })) }, keep(right, 'theirs')))));
    return;
  }

  let editing = false;
  const saveBtn = el('button', { class: 'small primary' }, t('Save & mark resolved'));
  const progress = el('span', { class: 'muted rv-progress' });
  const editBtn = el('button', { class: 'small' }, t('Edit result'));
  head.append(
    el('span', { class: 'path', title: path, text: path }),
    progress,
    el('button', { class: 'small', title: t('Take {name} for the whole file', { name: left }), onclick: async () => {
      if (await confirm(t('Use one side'), t('Use {name} for all of {path}?', { name: left, path }), t('Use it'), false)) finish({ take: 'ours' }, t('Kept {name}', { name: left }));
    } }, t('All left')),
    el('button', { class: 'small', title: t('Take {name} for the whole file', { name: right }), onclick: async () => {
      if (await confirm(t('Use one side'), t('Use {name} for all of {path}?', { name: right, path }), t('Use it'), false)) finish({ take: 'theirs' }, t('Kept {name}', { name: right }));
    } }, t('All right')),
    editBtn, saveBtn);

  const resultArea = el('textarea', { class: 'rv-result', spellcheck: 'false' });

  const update = () => {
    const done = blocks.filter((b) => b.choice || b.edited !== null).length;
    progress.textContent = t('{done} of {total} resolved', { done, total: blocks.length });
    saveBtn.disabled = !editing && done < blocks.length;
  };

  const draw = () => {
    body.replaceChildren();
    if (editing) {
      resultArea.value = assemble(segs);
      body.append(el('div', { class: 'rv-note muted', text: t('Edit the final file. Save writes it as is.') }), resultArea);
      update();
      saveBtn.disabled = false;
      return;
    }
    body.append(el('div', { class: 'rv-cols' }, el('div', { text: '◀ ' + left }), el('div', { text: right + ' ▶' })));
    let n = 0;
    for (const s of segs) {
      if (s.type === 'common') {
        const lines = s.lines;
        if (lines.length > 8 && !s.open) {
          body.append(codeLines(lines.slice(0, 3), 'common'),
            el('button', { class: 'rv-more', onclick: () => { s.open = true; draw(); } }, tn(lines.length - 6, '⋯ {n} unchanged line', '⋯ {n} unchanged lines')),
            codeLines(lines.slice(-3), 'common'));
        } else body.append(codeLines(lines, 'common'));
        continue;
      }
      n++;
      const b = s;
      const choose = (v) => { b.choice = b.choice === v ? null : v; b.edited = null; draw(); };
      const btn = (v, label, title) => el('button', { class: 'small' + (b.choice === v ? ' on' : ''), title, onclick: () => choose(v) }, label);
      const resolved = b.choice || b.edited !== null;
      const card = el('div', { class: 'rv-block' + (resolved ? ' done' : '') },
        el('div', { class: 'rv-block-head' },
          el('strong', { text: t('Conflict {n}', { n }) }),
          resolved ? el('span', { class: 'pred ok' }, el('span', { class: 'pred-dot' }), t('resolved')) : el('span', { class: 'pred warn' }, el('span', { class: 'pred-dot' }), t('open')),
          el('div', { class: 'spacer' }),
          b.base ? el('button', { class: 'small', onclick: () => { b.showBase = !b.showBase; draw(); } }, b.showBase ? t('Hide base') : t('Show base')) : null),
        el('div', { class: 'rv-sides' },
          el('div', { class: 'rv-side left' + (b.choice === 'ours' ? ' picked' : '') }, codeLines(b.ours, 'ours')),
          el('div', { class: 'rv-side right' + (b.choice === 'theirs' ? ' picked' : '') }, codeLines(b.theirs, 'theirs'))),
        b.showBase ? el('div', { class: 'rv-base' }, el('div', { class: 'muted', text: t('Base (before both changes)') }), codeLines(b.base, 'base')) : null,
        el('div', { class: 'rv-actions' },
          btn('ours', t('◀ Use left'), left), btn('theirs', t('Use right ▶'), right),
          btn('ours-theirs', t('Both, left first')), btn('theirs-ours', t('Both, right first')), btn('none', t('Neither')),
          el('button', { class: 'small' + (b.edited !== null ? ' on' : ''), onclick: () => {
            b.edited = b.edited === null ? blockResult({ ...b, edited: null, choice: b.choice || 'ours' }).join('\n') : null;
            if (b.edited !== null) b.choice = null;
            draw();
          } }, t('Edit'))),
        b.edited !== null ? (() => {
          const ta = el('textarea', { class: 'rv-edit', spellcheck: 'false', rows: Math.min(12, Math.max(3, b.edited.split('\n').length + 1)) });
          ta.value = b.edited;
          ta.oninput = () => { b.edited = ta.value; };
          return ta;
        })() : resolved ? el('div', { class: 'rv-preview' }, el('div', { class: 'muted', text: t('Result') }), codeLines(blockResult(b), 'result')) : null);
      body.append(card);
    }
    update();
  };

  editBtn.onclick = () => { editing = !editing; editBtn.classList.toggle('on', editing); draw(); };
  saveBtn.onclick = async () => {
    const content = editing ? resultArea.value : assemble(segs);
    if (/^<{7}/m.test(content) && !(await confirm(t('Markers left'), t('The result still has conflict markers. Save anyway?'), t('Save'), false))) return;
    finish({ content }, t('Resolved'));
  };
  draw();
}
