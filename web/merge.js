// Merge dialog, rebase planner and the merge prediction chip.
import { api, qs, el, $, dialog, toast, toastError, fmtRelative, avatar } from './util.js';

const fmtN = (n) => (n || 0).toLocaleString('en-US');

/** What merging target into the current branch would do. */
export async function predict(target) {
  try { return await api('mergecheck?' + qs({ target })); } catch { return { state: 'unknown' }; }
}

/** A short status chip for a prediction. */
export function predictionChip(p, { long = false } = {}) {
  const n = p.behind || 0;
  const map = {
    uptodate: ['ok-muted', 'Up to date', 'Nothing to merge'],
    fastforward: ['ok', 'Fast-forward', `Moves forward ${fmtN(n)} commit${n === 1 ? '' : 's'}, no merge commit`],
    clean: ['ok', 'Merges cleanly', `${fmtN(n)} commit${n === 1 ? '' : 's'} come in, no conflicts`],
    conflicts: ['warn', `${p.conflicts?.length || 0} conflict${p.conflicts?.length === 1 ? '' : 's'}`, `Conflicts in ${(p.conflicts || []).join(', ')}`],
    unknown: ['muted', 'Unknown', 'Can\'t predict with this git version'],
  };
  const [cls, label, detail] = map[p.state] || map.unknown;
  return el('span', { class: `pred ${cls}`, title: detail }, el('span', { class: 'pred-dot' }), long ? `${label}: ${detail}` : label);
}

// ---------- merge ----------

export async function mergeDialog(app, ref) {
  const into = app.info.branch || 'HEAD';
  const p = await predict(ref);
  if (p.state === 'uptodate') { toast(`${into} already contains ${ref}.`); return; }
  const how = el('select', null,
    el('option', { value: '', text: p.state === 'fastforward' ? 'Fast-forward (default)' : 'Merge commit (default)' }),
    el('option', { value: '--no-ff', text: 'Always create a merge commit' }),
    el('option', { value: '--ff-only', text: 'Only if it can fast-forward' }),
    el('option', { value: '--squash', text: 'Squash: stage all changes, commit yourself' }));
  const body = el('div', { class: 'opts' },
    el('div', { class: 'pred-row' }, predictionChip(p, { long: true })),
    p.state === 'conflicts' ? el('ul', { class: 'pred-files' }, ...p.conflicts.slice(0, 12).map((f) => el('li', { text: f }))) : null,
    el('label', { class: 'field' }, el('span', { text: 'How' }), how));
  const v = await dialog({ title: `Merge ${ref} into ${into}`, body, ok: 'Merge' });
  if (!v) return;
  try {
    await api('commitop', { op: 'merge', rev: ref, flag: how.value });
    toast(how.value === '--squash' ? `Changes from ${ref} are staged. Commit them in Changes.` : `Merged ${ref}`);
  } catch (e) {
    if (/conflict/i.test(e.message)) {
      toast('The merge has conflicts. Resolve them in Changes.', 'error');
      app.showTab('changes');
    } else toastError(e);
  }
  app.refreshAll();
}

// ---------- rebase planner ----------

const ACTIONS = [
  ['pick', 'Keep'],
  ['reword', 'Reword'],
  ['squash', 'Squash into previous'],
  ['fixup', 'Fold into previous'],
  ['drop', 'Drop'],
];

/**
 * Rebase the current branch onto another, with an editable plan: keep,
 * reword, squash, fold or drop each commit, and reorder them.
 */
export async function rebasePlanner(app, onto) {
  $('#rebase')?.remove();
  const branch = app.info.branch || 'HEAD';
  const targets = app.refs.filter((r) => r.short !== branch).map((r) => r.short);
  let rows = [];
  let original = [];
  let merges = 0;

  const ontoSel = el('select', null, ...targets.map((t) => el('option', { value: t, text: t })));
  ontoSel.value = targets.includes(onto) ? onto : targets[0];
  const autostash = el('input', { type: 'checkbox', checked: app.status.length > 0 });
  const predBox = el('span', { class: 'muted', text: 'Checking…' });
  const list = el('div', { class: 'rb-list' });
  const summary = el('span', { class: 'muted' });
  const goBtn = el('button', { class: 'primary' }, 'Rebase');

  const panel = el('div', { id: 'rebase', onmousedown: (e) => { if (e.target === panel) panel.remove(); } },
    el('div', { class: 'pk-card cu-card rb-card' },
      el('div', { class: 'pk-title' },
        el('h2', null, `Rebase ${branch}`),
        el('div', { class: 'spacer' }),
        el('button', { class: 'small', onclick: () => panel.remove() }, 'Close')),
      el('div', { class: 'rb-top' },
        el('label', { class: 'field' }, el('span', { text: 'Onto' }), ontoSel),
        predBox,
        el('div', { class: 'spacer' }),
        el('label', { class: 'check', title: 'Stash local changes around the rebase' }, autostash, 'Autostash')),
      el('p', { class: 'muted rb-hint', text: 'Top runs first. Reorder with the arrows; pick what happens to each commit.' }),
      list,
      el('div', { class: 'pk-foot' }, summary, el('div', { class: 'spacer' }),
        el('button', { onclick: () => panel.remove() }, 'Cancel'), goBtn)));
  document.body.append(panel);

  const changed = () => rows.some((r, i) => r.action !== 'pick' || r.c.h !== original[i]);

  const draw = () => {
    list.replaceChildren();
    if (!rows.length) list.append(el('div', { class: 'cu-none', text: `${branch} has no commits that ${ontoSel.value} doesn't have.` }));
    rows.forEach((r, i) => {
      const act = el('select', { class: 'rb-act' }, ...ACTIONS.map(([v, l]) => el('option', { value: v, text: l })));
      act.value = r.action;
      act.onchange = async () => {
        r.action = act.value;
        if (r.action === 'reword' && r.message === undefined) {
          try { r.message = (await api('commit?' + qs({ h: r.c.h }))).message; } catch { r.message = r.c.s; }
        }
        draw();
      };
      const firstKept = rows.findIndex((x) => x.action !== 'drop') === i;
      const bad = firstKept && (r.action === 'squash' || r.action === 'fixup');
      const row = el('div', { class: `rb-row ${r.action}${bad ? ' bad' : ''}` },
        el('div', { class: 'rb-move' },
          el('button', { class: 'small icon', disabled: i === 0, title: 'Move up', onclick: () => { [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]]; draw(); } }, '↑'),
          el('button', { class: 'small icon', disabled: i === rows.length - 1, title: 'Move down', onclick: () => { [rows[i + 1], rows[i]] = [rows[i], rows[i + 1]]; draw(); } }, '↓')),
        act,
        el('div', { class: 'rb-main' },
          el('div', { class: 'rb-subj' }, el('span', { class: 'sha', text: r.c.h.slice(0, 7) }), el('span', { text: r.c.s })),
          el('div', { class: 'rb-meta muted' }, avatar(r.c.an, r.c.ae), `${r.c.an} · ${fmtRelative(r.c.at)}`),
          r.action === 'reword' ? (() => {
            const ta = el('textarea', { rows: 3, class: 'rb-msg' });
            ta.value = r.message ?? r.c.s;
            ta.oninput = () => { r.message = ta.value; };
            return ta;
          })() : null,
          bad ? el('div', { class: 'rb-warn', text: 'The first commit has nothing to squash into.' }) : null));
      list.append(row);
    });
    const count = (a) => rows.filter((r) => r.action === a).length;
    const parts = [`${rows.length} commit${rows.length === 1 ? '' : 's'}`];
    for (const [a, w] of [['reword', 'reworded'], ['squash', 'squashed'], ['fixup', 'folded'], ['drop', 'dropped']]) if (count(a)) parts.push(`${count(a)} ${w}`);
    if (rows.some((r, i) => r.c.h !== original[i])) parts.push('reordered');
    if (merges) parts.push(`${merges} merge commit${merges === 1 ? '' : 's'} flattened`);
    summary.textContent = parts.join(' · ');
    goBtn.disabled = !rows.length || rows.some((r, i) => {
      const firstKept = rows.findIndex((x) => x.action !== 'drop') === i;
      return firstKept && (r.action === 'squash' || r.action === 'fixup');
    });
  };

  const load = async () => {
    list.replaceChildren(el('div', { class: 'cu-none', text: 'Loading commits…' }));
    predBox.replaceChildren(el('span', { class: 'muted', text: 'Checking…' }));
    const [plan, p] = await Promise.all([api('rebase/plan?' + qs({ onto: ontoSel.value })).catch((e) => ({ error: e })), predict(ontoSel.value)]);
    if (plan.error) { list.replaceChildren(el('div', { class: 'cu-none', text: plan.error.message })); return; }
    rows = plan.commits.map((c) => ({ c, action: 'pick' }));
    original = rows.map((r) => r.c.h);
    merges = plan.merges;
    const chip = p.state === 'conflicts'
      ? el('span', { class: 'pred warn', title: `Likely conflicts in ${p.conflicts.join(', ')}` }, el('span', { class: 'pred-dot' }), `Likely conflicts in ${p.conflicts.length} file${p.conflicts.length === 1 ? '' : 's'}`)
      : p.state === 'uptodate' || p.state === 'fastforward' || p.state === 'clean'
        ? el('span', { class: 'pred ok', title: 'No conflicts expected' }, el('span', { class: 'pred-dot' }), p.behind ? `Clean · ${fmtN(p.behind)} new commit${p.behind === 1 ? '' : 's'} below yours` : 'Clean · already on top')
        : predictionChip(p);
    predBox.replaceChildren(chip);
    draw();
  };
  ontoSel.onchange = load;

  goBtn.onclick = async () => {
    const todo = changed() ? rows.map((r) => ({ action: r.action, hash: r.c.h, message: r.action === 'reword' ? (r.message || r.c.s) : '' })) : [];
    goBtn.disabled = true;
    goBtn.textContent = 'Rebasing…';
    try {
      await api('rebase', { onto: ontoSel.value, autostash: autostash.checked, todo });
      toast(`Rebased ${branch} onto ${ontoSel.value}`);
      panel.remove();
    } catch (e) {
      panel.remove();
      if (/conflict|could not apply/i.test(e.message)) toast('The rebase stopped on a conflict. Resolve it in Changes, then Continue.', 'error');
      else toastError(e);
      app.showTab('changes');
    }
    app.refreshAll();
  };
  load();
}
