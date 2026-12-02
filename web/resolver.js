// Conflict resolver: each conflicting block side by side, one choice per
// block, an editable result, then save and mark resolved.
import { api, qs, el, run, toast, confirm } from './util.js';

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
  if (!lines.length) box.append(el('div', { class: 'rv-line empty', text: '(nothing)' }));
  for (const l of lines) box.append(el('div', { class: 'rv-line', text: l.replace(/\r$/, '') || ' ' }));
  return box;
}

/**
 * Show the resolver for one conflicted file in container. onDone runs
 * after the file was saved and marked resolved.
 */
export async function renderResolver(container, path, onDone) {
  container.replaceChildren(el('div', { class: 'empty', text: 'Loading conflict…' }));
  let c;
  try { c = await api('conflict?' + qs({ path })); } catch (e) { container.replaceChildren(el('div', { class: 'empty', text: e.message })); return; }
  const left = c.oursLabel, right = c.theirsLabel;

  const finish = async (body, label) => {
    const res = await run(() => api('resolve', { path, ...body }), { quiet: true });
    if (res) { toast(`${label}: ${path}`); onDone(); }
  };

  const segs = c.working != null ? parseConflicts(c.working) : [];
  const blocks = segs.filter((s) => s.type === 'conflict');
  const head = el('div', { class: 'dfile-head rv-head' });
  const body = el('div', { class: 'rv-body' });
  container.replaceChildren(head, body);

  // whole-file conflicts: one side deleted it, or no text markers (binary)
  if (!blocks.length) {
    const gone = (side) => (c[side] == null ? ' (deleted there)' : '');
    head.append(el('span', { class: 'path', text: path }));
    body.append(el('div', { class: 'rv-whole' },
      el('p', { text: 'This conflict covers the whole file. Keep one side:' }),
      el('div', { class: 'rv-whole-btns' },
        el('button', { class: 'primary', onclick: () => finish({ take: 'ours' }, 'Kept ' + left) }, `Keep ${left}${gone('ours')}`),
        el('button', { class: 'primary', onclick: () => finish({ take: 'theirs' }, 'Kept ' + right) }, `Keep ${right}${gone('theirs')}`))));
    return;
  }

  let editing = false;
  const saveBtn = el('button', { class: 'small primary' }, 'Save & mark resolved');
  const progress = el('span', { class: 'muted rv-progress' });
  const editBtn = el('button', { class: 'small' }, 'Edit result');
  head.append(
    el('span', { class: 'path', title: path, text: path }),
    progress,
    el('button', { class: 'small', title: `Take ${left} for the whole file`, onclick: async () => {
      if (await confirm('Use one side', `Use ${left} for all of ${path}?`, 'Use it', false)) finish({ take: 'ours' }, 'Kept ' + left);
    } }, 'All left'),
    el('button', { class: 'small', title: `Take ${right} for the whole file`, onclick: async () => {
      if (await confirm('Use one side', `Use ${right} for all of ${path}?`, 'Use it', false)) finish({ take: 'theirs' }, 'Kept ' + right);
    } }, 'All right'),
    editBtn, saveBtn);

  const resultArea = el('textarea', { class: 'rv-result', spellcheck: 'false' });

  const update = () => {
    const done = blocks.filter((b) => b.choice || b.edited !== null).length;
    progress.textContent = `${done} of ${blocks.length} resolved`;
    saveBtn.disabled = !editing && done < blocks.length;
  };

  const draw = () => {
    body.replaceChildren();
    if (editing) {
      resultArea.value = assemble(segs);
      body.append(el('div', { class: 'rv-note muted', text: 'Edit the final file. Save writes it as is.' }), resultArea);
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
            el('button', { class: 'rv-more', onclick: () => { s.open = true; draw(); } }, `⋯ ${lines.length - 6} unchanged lines`),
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
          el('strong', { text: `Conflict ${n}` }),
          resolved ? el('span', { class: 'pred ok' }, el('span', { class: 'pred-dot' }), 'resolved') : el('span', { class: 'pred warn' }, el('span', { class: 'pred-dot' }), 'open'),
          el('div', { class: 'spacer' }),
          b.base ? el('button', { class: 'small', onclick: () => { b.showBase = !b.showBase; draw(); } }, b.showBase ? 'Hide base' : 'Show base') : null),
        el('div', { class: 'rv-sides' },
          el('div', { class: 'rv-side left' + (b.choice === 'ours' ? ' picked' : '') }, codeLines(b.ours, 'ours')),
          el('div', { class: 'rv-side right' + (b.choice === 'theirs' ? ' picked' : '') }, codeLines(b.theirs, 'theirs'))),
        b.showBase ? el('div', { class: 'rv-base' }, el('div', { class: 'muted', text: 'Base (before both changes)' }), codeLines(b.base, 'base')) : null,
        el('div', { class: 'rv-actions' },
          btn('ours', '◀ Use left', left), btn('theirs', 'Use right ▶', right),
          btn('ours-theirs', 'Both, left first'), btn('theirs-ours', 'Both, right first'), btn('none', 'Neither'),
          el('button', { class: 'small' + (b.edited !== null ? ' on' : ''), onclick: () => {
            b.edited = b.edited === null ? blockResult({ ...b, edited: null, choice: b.choice || 'ours' }).join('\n') : null;
            if (b.edited !== null) b.choice = null;
            draw();
          } }, 'Edit')),
        b.edited !== null ? (() => {
          const ta = el('textarea', { class: 'rv-edit', spellcheck: 'false', rows: Math.min(12, Math.max(3, b.edited.split('\n').length + 1)) });
          ta.value = b.edited;
          ta.oninput = () => { b.edited = ta.value; };
          return ta;
        })() : resolved ? el('div', { class: 'rv-preview' }, el('div', { class: 'muted', text: 'Result' }), codeLines(blockResult(b), 'result')) : null);
      body.append(card);
    }
    update();
  };

  editBtn.onclick = () => { editing = !editing; editBtn.classList.toggle('on', editing); draw(); };
  saveBtn.onclick = async () => {
    const content = editing ? resultArea.value : assemble(segs);
    if (/^<{7}/m.test(content) && !(await confirm('Markers left', 'The result still has conflict markers. Save anyway?', 'Save', false))) return;
    finish({ content }, 'Resolved');
  };
  draw();
}
