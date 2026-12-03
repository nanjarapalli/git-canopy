// Merge dialog, rebase planner and the merge prediction chip.
import { api, qs, el, $, dialog, toast, toastError, fmtRelative, avatar } from './util.js';
import { t, tn } from './i18n.js';

const fmtN = (n) => (n || 0).toLocaleString('en-US');

/** What merging target into the current branch would do. */
export async function predict(target) {
  try { return await api('mergecheck?' + qs({ target })); } catch { return { state: 'unknown' }; }
}

/** A short status chip for a prediction. */
export function predictionChip(p, { long = false } = {}) {
  const n = p.behind || 0;
  const map = {
    uptodate: ['ok-muted', t('Up to date'), t('Nothing to merge')],
    fastforward: ['ok', t('Fast-forward'), tn(n, 'Moves forward {count} commit, no merge commit', 'Moves forward {count} commits, no merge commit', { count: fmtN(n) })],
    clean: ['ok', t('Merges cleanly'), tn(n, '{count} commit comes in, no conflicts', '{count} commits come in, no conflicts', { count: fmtN(n) })],
    conflicts: ['warn', tn(p.conflicts?.length || 0, '{n} conflict', '{n} conflicts'), t('Conflicts in {files}', { files: (p.conflicts || []).join(', ') })],
    unknown: ['muted', t('Unknown'), t("Can't predict with this git version")],
  };
  const [cls, label, detail] = map[p.state] || map.unknown;
  return el('span', { class: `pred ${cls}`, title: detail }, el('span', { class: 'pred-dot' }), long ? t('{label}: {detail}', { label, detail }) : label);
}

// ---------- merge ----------

export async function mergeDialog(app, ref) {
  const into = app.info.branch || 'HEAD';
  const p = await predict(ref);
  if (p.state === 'uptodate') { toast(t('{into} already contains {ref}.', { into, ref })); return; }
  const how = el('select', null,
    el('option', { value: '', text: p.state === 'fastforward' ? t('Fast-forward (default)') : t('Merge commit (default)') }),
    el('option', { value: '--no-ff', text: t('Always create a merge commit') }),
    el('option', { value: '--ff-only', text: t('Only if it can fast-forward') }),
    el('option', { value: '--squash', text: t('Squash: stage all changes, commit yourself') }));
  const body = el('div', { class: 'opts' },
    el('div', { class: 'pred-row' }, predictionChip(p, { long: true })),
    p.state === 'conflicts' ? el('ul', { class: 'pred-files' }, ...p.conflicts.slice(0, 12).map((f) => el('li', { text: f }))) : null,
    el('label', { class: 'field' }, el('span', { text: t('How') }), how));
  const v = await dialog({ title: t('Merge {ref} into {into}', { ref, into }), body, ok: t('Merge') });
  if (!v) return;
  try {
    await api('commitop', { op: 'merge', rev: ref, flag: how.value });
    toast(how.value === '--squash' ? t('Changes from {ref} are staged. Commit them in Changes.', { ref }) : t('Merged {ref}', { ref }));
  } catch (e) {
    if (/conflict/i.test(e.message)) {
      toast(t('The merge has conflicts. Resolve them in Changes.'), 'error');
      app.showTab('changes');
    } else toastError(e);
  }
  app.refreshAll();
}

// ---------- rebase planner ----------

const ACTIONS = [
  ['pick', t('Keep')],
  ['reword', t('Reword')],
  ['squash', t('Squash into previous')],
  ['fixup', t('Fold into previous')],
  ['drop', t('Drop')],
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

  const ontoSel = el('select', null, ...targets.map((x) => el('option', { value: x, text: x })));
  ontoSel.value = targets.includes(onto) ? onto : targets[0];
  const autostash = el('input', { type: 'checkbox', checked: app.status.length > 0 });
  const predBox = el('span', { class: 'muted', text: t('Checking…') });
  const list = el('div', { class: 'rb-list' });
  const summary = el('span', { class: 'muted' });
  const goBtn = el('button', { class: 'primary' }, t('Rebase'));

  const panel = el('div', { id: 'rebase', onmousedown: (e) => { if (e.target === panel) panel.remove(); } },
    el('div', { class: 'pk-card cu-card rb-card' },
      el('div', { class: 'pk-title' },
        el('h2', null, t('Rebase {branch}', { branch })),
        el('div', { class: 'spacer' }),
        el('button', { class: 'small', onclick: () => panel.remove() }, t('Close'))),
      el('div', { class: 'rb-top' },
        el('label', { class: 'field' }, el('span', { text: t('Onto') }), ontoSel),
        predBox,
        el('div', { class: 'spacer' }),
        el('label', { class: 'check', title: t('Stash local changes around the rebase') }, autostash, t('Autostash'))),
      el('p', { class: 'muted rb-hint', text: t('Top runs first. Reorder with the arrows; pick what happens to each commit.') }),
      list,
      el('div', { class: 'pk-foot' }, summary, el('div', { class: 'spacer' }),
        el('button', { onclick: () => panel.remove() }, t('Cancel')), goBtn)));
  document.body.append(panel);

  const changed = () => rows.some((r, i) => r.action !== 'pick' || r.c.h !== original[i]);

  const draw = () => {
    list.replaceChildren();
    if (!rows.length) list.append(el('div', { class: 'cu-none', text: t("{branch} has no commits that {onto} doesn't have.", { branch, onto: ontoSel.value }) }));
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
          el('button', { class: 'small icon', disabled: i === 0, title: t('Move up'), onclick: () => { [rows[i - 1], rows[i]] = [rows[i], rows[i - 1]]; draw(); } }, '↑'),
          el('button', { class: 'small icon', disabled: i === rows.length - 1, title: t('Move down'), onclick: () => { [rows[i + 1], rows[i]] = [rows[i], rows[i + 1]]; draw(); } }, '↓')),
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
          bad ? el('div', { class: 'rb-warn', text: t('The first commit has nothing to squash into.') }) : null));
      list.append(row);
    });
    const count = (a) => rows.filter((r) => r.action === a).length;
    const parts = [tn(rows.length, '{n} commit', '{n} commits')];
    const done = { reword: (n) => tn(n, '{n} reworded', '{n} reworded'), squash: (n) => tn(n, '{n} squashed', '{n} squashed'),
      fixup: (n) => tn(n, '{n} folded', '{n} folded'), drop: (n) => tn(n, '{n} dropped', '{n} dropped') };
    for (const a of ['reword', 'squash', 'fixup', 'drop']) if (count(a)) parts.push(done[a](count(a)));
    if (rows.some((r, i) => r.c.h !== original[i])) parts.push(t('reordered'));
    if (merges) parts.push(tn(merges, '{n} merge commit flattened', '{n} merge commits flattened'));
    summary.textContent = parts.join(' · ');
    goBtn.disabled = !rows.length || rows.some((r, i) => {
      const firstKept = rows.findIndex((x) => x.action !== 'drop') === i;
      return firstKept && (r.action === 'squash' || r.action === 'fixup');
    });
  };

  const load = async () => {
    list.replaceChildren(el('div', { class: 'cu-none', text: t('Loading commits…') }));
    predBox.replaceChildren(el('span', { class: 'muted', text: t('Checking…') }));
    const [plan, p] = await Promise.all([api('rebase/plan?' + qs({ onto: ontoSel.value })).catch((e) => ({ error: e })), predict(ontoSel.value)]);
    if (plan.error) { list.replaceChildren(el('div', { class: 'cu-none', text: plan.error.message })); return; }
    rows = plan.commits.map((c) => ({ c, action: 'pick' }));
    original = rows.map((r) => r.c.h);
    merges = plan.merges;
    const chip = p.state === 'conflicts'
      ? el('span', { class: 'pred warn', title: t('Likely conflicts in {files}', { files: p.conflicts.join(', ') }) }, el('span', { class: 'pred-dot' }), tn(p.conflicts.length, 'Likely conflicts in {n} file', 'Likely conflicts in {n} files'))
      : p.state === 'uptodate' || p.state === 'fastforward' || p.state === 'clean'
        ? el('span', { class: 'pred ok', title: t('No conflicts expected') }, el('span', { class: 'pred-dot' }), p.behind ? tn(p.behind, 'Clean · {count} new commit below yours', 'Clean · {count} new commits below yours', { count: fmtN(p.behind) }) : t('Clean · already on top'))
        : predictionChip(p);
    predBox.replaceChildren(chip);
    draw();
  };
  ontoSel.onchange = load;

  goBtn.onclick = async () => {
    const todo = changed() ? rows.map((r) => ({ action: r.action, hash: r.c.h, message: r.action === 'reword' ? (r.message || r.c.s) : '' })) : [];
    goBtn.disabled = true;
    goBtn.textContent = t('Rebasing…');
    try {
      await api('rebase', { onto: ontoSel.value, autostash: autostash.checked, todo });
      toast(t('Rebased {branch} onto {onto}', { branch, onto: ontoSel.value }));
      panel.remove();
    } catch (e) {
      panel.remove();
      if (/conflict|could not apply/i.test(e.message)) toast(t('The rebase stopped on a conflict. Resolve it in Changes, then Continue.'), 'error');
      else toastError(e);
      app.showTab('changes');
    }
    app.refreshAll();
  };
  load();
}

// ---------- rebase a branch (only when nothing conflicts) ----------

/** What a check from rebase/check says, as a chip and details. */
function rebaseVerdict(c) {
  const chip = (cls, label) => el('span', { class: `pred ${cls}` }, el('span', { class: 'pred-dot' }), label);
  switch (c.state) {
    case 'clean':
      return [chip('ok', t('No conflicts')),
        el('p', { class: 'muted', text: tn(c.commits, '{n} commit is replayed on top of {onto}.', '{n} commits are replayed on top of {onto}.', { onto: c.onto }) })];
    case 'uptodate':
      return [chip('ok-muted', t('Up to date')), el('p', { class: 'muted', text: t('{branch} is already on top of {onto}.', { branch: c.branch, onto: c.onto }) })];
    case 'merges':
      return [chip('warn', t("Can't rebase here")), el('p', { class: 'muted', text: t('{branch} has merge commits. Check it out and use the rebase planner.', { branch: c.branch }) })];
    default:
      return [chip('warn', tn(c.files.length, 'Conflict in {n} file', 'Conflicts in {n} files')),
        el('p', { class: 'muted', text: t('Commit {sha} "{subject}" conflicts with {onto}. Nothing is changed.', { sha: c.commit.slice(0, 7), subject: c.subject, onto: c.onto }) }),
        el('ul', { class: 'pred-files' }, ...c.files.slice(0, 12).map((f) => el('li', { text: f })))];
  }
}

/**
 * Rebase a branch onto another, checked or not, the way a review site does:
 * every commit is replayed first and the branch only moves when none of
 * them conflicts.
 */
export async function rebaseBranchDialog(app, branch, onto) {
  const targets = app.refs.filter((r) => r.short !== branch && r.type !== 'tag').map((r) => r.short);
  const ontoSel = el('select', null, ...targets.map((x) => el('option', { value: x, text: x })));
  ontoSel.value = targets.includes(onto) ? onto : targets[0];
  const verdict = el('div', { class: 'rbb-verdict' }, el('span', { class: 'muted', text: t('Checking…') }));
  const push = el('input', { type: 'checkbox' });
  const pushRow = el('label', { class: 'check', style: 'display:none' }, push, el('span'));
  const body = el('div', { class: 'opts' }, el('label', { class: 'field' }, el('span', { text: t('Onto') }), ontoSel), verdict, pushRow);
  let check = null;
  const okBtn = () => document.querySelector('#dlg button[type=submit]');
  const run = async () => {
    check = null;
    if (okBtn()) okBtn().disabled = true;
    verdict.replaceChildren(el('span', { class: 'muted', text: t('Checking…') }));
    const want = ontoSel.value;
    let c;
    try { c = await api('rebase/check?' + qs({ branch, onto: want })); } catch (e) { verdict.replaceChildren(el('span', { class: 'muted', text: e.message })); return; }
    if (ontoSel.value !== want) return;
    check = c;
    verdict.replaceChildren(...rebaseVerdict(c));
    pushRow.style.display = c.upstream && c.state === 'clean' ? '' : 'none';
    pushRow.lastChild.textContent = t('Then force-push to {upstream} (with lease)', { upstream: c.upstream });
    if (okBtn()) okBtn().disabled = c.state !== 'clean';
  };
  ontoSel.onchange = run;
  const shown = dialog({ title: t('Rebase {branch}', { branch }), body, ok: t('Rebase') });
  okBtn().disabled = true;
  run();
  const v = await shown;
  if (!v || check?.state !== 'clean') return;
  try {
    await api('rebase/branch', { branch, onto: ontoSel.value });
    toast(t('Rebased {branch} onto {onto}', { branch, onto: ontoSel.value }));
    if (push.checked && check.upstream) {
      const res = await api('pushref', { ref: branch, kind: 'force-branch' });
      toast(`${res.command}${res.output ? '\n\n' + res.output : ''}`);
    }
  } catch (e) { toastError(e); }
  app.refreshAll();
}
