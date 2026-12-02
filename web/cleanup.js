// Clean up: purge commands, each with a preview of what it removes.
import { api, el, $, confirm, toast, toastError } from './util.js';
import { icon } from './icons.js';
import { t, tn } from './i18n.js';

export function fmtSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
}

/** A list of checkboxes; returns {node, picked()}. */
function checklist(items, checked, mono = true) {
  const boxes = items.map((it) => el('input', { type: 'checkbox', checked: checked(it) }));
  const all = el('input', { type: 'checkbox', checked: boxes.every((b) => b.checked) });
  all.onchange = () => boxes.forEach((b) => (b.checked = all.checked));
  const ul = el('ul', { class: 'cu-list' + (mono ? ' mono' : '') },
    items.length > 1 ? el('li', { class: 'cu-all' }, el('label', { class: 'check' }, all, t('All ({n})', { n: items.length }))) : null,
    ...items.map((it, i) => el('li', null, el('label', { class: 'check', title: it }, boxes[i], it))));
  return { node: ul, picked: () => items.filter((_, i) => boxes[i].checked) };
}

export async function openCleanup(app) {
  $('#cleanup')?.remove();
  const body = el('div', { class: 'cu-body' }, el('div', { class: 'empty', text: t('Looking for things to clean up…') }));
  const sizeEl = el('span', { class: 'muted' });
  const panel = el('div', { id: 'cleanup', onmousedown: (e) => { if (e.target === panel) panel.remove(); } },
    el('div', { class: 'pk-card cu-card' },
      el('div', { class: 'pk-title' },
        el('h2', null, t('Clean up') + ' ', el('span', { class: 'muted', text: app.info.name })),
        el('div', { class: 'spacer' }), sizeEl,
        el('button', { class: 'small', onclick: () => panel.remove() }, t('Close'))),
      body));
  document.body.append(panel);
  const onKey = (e) => { if (e.key === 'Escape' && !$('#dlg').open) { panel.remove(); removeEventListener('keydown', onKey); } };
  addEventListener('keydown', onKey);

  const act = async (action, items, opts = {}) => {
    try {
      const res = await api('cleanup', { action, items, ...opts });
      const saved = res.before - res.after;
      toast((opts.done || t('Done')) + (saved > 0 ? ' ' + t('(freed {size})', { size: fmtSize(saved) }) : '') + (res.output ? '\n\n' + res.output : ''));
    } catch (e) {
      toastError(e);
    }
    app.refreshAll();
    load();
  };

  async function load() {
    let p;
    try { p = await api('cleanup'); } catch (e) { body.replaceChildren(el('div', { class: 'empty', text: e.message })); return; }
    sizeEl.textContent = t('Repository size {size}', { size: fmtSize(p.size) });
    const cur = p.current || 'HEAD';
    const sections = [];
    const section = (title, text, content, button, danger = false) => {
      sections.push(el('section', { class: 'cu-sec' + (danger ? ' danger' : '') },
        el('div', { class: 'cu-head' },
          el('div', null, el('h3', { text: title }), el('p', { class: 'muted', text })),
          button),
        content));
    };
    const btn = (label, fn, { danger = false, disabled = false } = {}) =>
      el('button', { class: 'small' + (danger ? ' danger' : ''), disabled, onclick: fn }, label);
    const none = (text) => el('div', { class: 'cu-none', text });

    // remote-tracking branches deleted on the server
    if (p.remotes.length) {
      const list = checklist(p.remotes, () => true, false);
      section(t('Remote branches deleted on the server'),
        t('Removes origin/… copies of branches deleted on the server. Your branches stay.'),
        p.remotes.length > 1 ? list.node : null,
        btn(t('Prune'), () => act('prune-remotes', list.picked(), { done: t('Pruned remote branches') })));
    }

    // merged branches
    {
      const list = checklist(p.merged, () => true);
      section(t('Branches already merged into {branch}', { branch: cur }),
        t('All their commits are in {branch}. main, master, develop and trunk are never listed.', { branch: cur }),
        p.merged.length ? list.node : none(t('No merged branches.')),
        btn(p.merged.length ? t('Delete selected') : t('Delete'), async () => {
          const names = list.picked();
          if (names.length && await confirm(t('Delete merged branches'), tn(names.length, 'Delete {n} local branch?', 'Delete {n} local branches?') + '\n\n' + names.join('\n'), t('Delete'))) {
            act('delete-branches', names, { done: tn(names.length, 'Deleted {n} branch', 'Deleted {n} branches') });
          }
        }, { disabled: !p.merged.length }));
    }

    // upstream gone
    {
      const list = checklist(p.gone, () => true);
      const force = el('input', { type: 'checkbox' });
      section(t('Branches whose remote branch is gone'),
        t('Their remote branch was deleted, usually after a merge. Fetch with prune first.'),
        p.gone.length ? el('div', null, list.node, el('label', { class: 'check cu-force' }, force, t('Delete even if not merged (their commits may be lost)'))) : none(t('None.')),
        btn(t('Delete selected'), async () => {
          const names = list.picked();
          if (names.length && await confirm(t('Delete branches'), tn(names.length, 'Delete {n} branch whose upstream is gone?', 'Delete {n} branches whose upstream is gone?') + '\n\n' + names.join('\n'), t('Delete'))) {
            act('delete-branches', names, { force: force.checked, done: tn(names.length, 'Deleted {n} branch', 'Deleted {n} branches') });
          }
        }, { disabled: !p.gone.length }));
    }

    // untracked files
    {
      const list = checklist(p.untracked, () => true);
      section(t('Untracked files'),
        t("Files git doesn't track. They are deleted from disk."),
        p.untracked.length ? list.node : none(t('No untracked files.')),
        btn(t('Delete selected'), async () => {
          const paths = list.picked();
          if (paths.length && await confirm(t('Delete untracked files'), tn(paths.length, "Delete {n} untracked item from disk? This can't be undone.", "Delete {n} untracked items from disk? This can't be undone."), t('Delete'))) {
            act('clean', paths, { done: tn(paths.length, 'Deleted {n} item', 'Deleted {n} items') });
          }
        }, { danger: true, disabled: !p.untracked.length }));
    }

    // ignored files
    {
      const list = checklist(p.ignored, () => false);
      section(t('Ignored files'),
        t('Build output, caches and other ignored files. None selected by default: .env files may be here.'),
        p.ignored.length ? list.node : none(t('No ignored files.')),
        btn(t('Delete selected'), async () => {
          const paths = list.picked();
          if (paths.length && await confirm(t('Delete ignored files'), tn(paths.length, "Delete {n} ignored item from disk? This can't be undone.", "Delete {n} ignored items from disk? This can't be undone."), t('Delete'))) {
            act('clean', paths, { done: tn(paths.length, 'Deleted {n} item', 'Deleted {n} items') });
          }
        }, { danger: true, disabled: !p.ignored.length }));
    }

    // stashes
    section(t('Stashes'), p.stashes ? tn(p.stashes, '{n} stash saved.', '{n} stashes saved.') : t('No stashes.'),
      null,
      btn(t('Clear all'), async () => {
        if (await confirm(t('Clear stashes'), tn(p.stashes, "Delete {n} stash? This can't be undone.", "Delete all {n} stashes? This can't be undone."), t('Clear'))) act('stash-clear', [], { done: t('Cleared stashes') });
      }, { danger: true, disabled: !p.stashes }));

    // worktrees
    section(t('Stale worktrees'), p.worktrees.length ? t('Worktrees whose folder no longer exists: git worktree prune.') : t('No stale worktrees.'),
      p.worktrees.length ? el('ul', { class: 'cu-list mono' }, ...p.worktrees.map((w) => el('li', { text: w }))) : null,
      btn(t('Prune'), () => act('worktree-prune', [], { done: t('Pruned worktrees') }), { disabled: !p.worktrees.length }));

    // gc
    section(t('Optimize repository'), t('Packs objects and removes garbage (git gc). Safe.'),
      null, btn(t('Optimize'), (e) => { e.target.disabled = true; e.target.textContent = t('Optimizing…'); act('gc', [], { done: t('Optimized') }); }));

    // purge
    section(t('Purge unreachable objects'),
      t("Drops the reflog and every commit no branch, tag or stash points to. They can't be recovered afterwards."),
      null,
      btn(t('Purge'), async (e) => {
        if (await confirm(t('Purge unreachable objects'), t('Permanently delete commits not on any branch, tag or stash?'), t('Purge'))) {
          e.target.disabled = true;
          act('purge', [], { done: t('Purged') });
        }
      }, { danger: true }), true);

    body.replaceChildren(...sections);
  }
  load();
}

export const broomIcon = () => icon('broom', 16);
