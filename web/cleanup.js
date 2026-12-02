// Clean up: purge commands, each with a preview of what it removes.
import { api, el, $, confirm, toast, toastError } from './util.js';
import { icon } from './icons.js';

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
    items.length > 1 ? el('li', { class: 'cu-all' }, el('label', { class: 'check' }, all, `All (${items.length})`)) : null,
    ...items.map((it, i) => el('li', null, el('label', { class: 'check', title: it }, boxes[i], it))));
  return { node: ul, picked: () => items.filter((_, i) => boxes[i].checked) };
}

export async function openCleanup(app) {
  $('#cleanup')?.remove();
  const body = el('div', { class: 'cu-body' }, el('div', { class: 'empty', text: 'Looking for things to clean up…' }));
  const sizeEl = el('span', { class: 'muted' });
  const panel = el('div', { id: 'cleanup', onmousedown: (e) => { if (e.target === panel) panel.remove(); } },
    el('div', { class: 'pk-card cu-card' },
      el('div', { class: 'pk-title' },
        el('h2', null, 'Clean up ', el('span', { class: 'muted', text: app.info.name })),
        el('div', { class: 'spacer' }), sizeEl,
        el('button', { class: 'small', onclick: () => panel.remove() }, 'Close')),
      body));
  document.body.append(panel);
  const onKey = (e) => { if (e.key === 'Escape' && !$('#dlg').open) { panel.remove(); removeEventListener('keydown', onKey); } };
  addEventListener('keydown', onKey);

  const act = async (action, items, opts = {}) => {
    try {
      const res = await api('cleanup', { action, items, ...opts });
      const saved = res.before - res.after;
      toast((opts.done || 'Done') + (saved > 0 ? ` (freed ${fmtSize(saved)})` : '') + (res.output ? '\n\n' + res.output : ''));
    } catch (e) {
      toastError(e);
    }
    app.refreshAll();
    load();
  };

  async function load() {
    let p;
    try { p = await api('cleanup'); } catch (e) { body.replaceChildren(el('div', { class: 'empty', text: e.message })); return; }
    sizeEl.textContent = `Repository size ${fmtSize(p.size)}`;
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
    const none = (t) => el('div', { class: 'cu-none', text: t });

    // remote-tracking branches deleted on the server
    if (p.remotes.length) {
      const list = checklist(p.remotes, () => true, false);
      section('Remote branches deleted on the server',
        'Removes the local copies (origin/…) of branches that no longer exist on the remote: git remote prune. Your own branches are not touched.',
        p.remotes.length > 1 ? list.node : null,
        btn('Prune', () => act('prune-remotes', list.picked(), { done: 'Pruned remote branches' })));
    }

    // merged branches
    {
      const list = checklist(p.merged, () => true);
      section(`Branches already merged into ${cur}`,
        `Their commits are all in ${cur}, so deleting them loses nothing. main, master, develop and trunk are never listed.`,
        p.merged.length ? list.node : none('No merged branches.'),
        btn(p.merged.length ? 'Delete selected' : 'Delete', async () => {
          const names = list.picked();
          if (names.length && await confirm('Delete merged branches', `Delete ${names.length} local branch${names.length > 1 ? 'es' : ''}?\n\n${names.join('\n')}`, 'Delete')) {
            act('delete-branches', names, { done: `Deleted ${names.length} branch${names.length > 1 ? 'es' : ''}` });
          }
        }, { disabled: !p.merged.length }));
    }

    // upstream gone
    {
      const list = checklist(p.gone, () => true);
      const force = el('input', { type: 'checkbox' });
      section('Branches whose remote branch is gone',
        'Their upstream was deleted on the server, usually after a merge request was merged. Fetch with prune first so this list is up to date.',
        p.gone.length ? el('div', null, list.node, el('label', { class: 'check cu-force' }, force, 'Delete even if not merged (their commits may be lost)')) : none('None.'),
        btn('Delete selected', async () => {
          const names = list.picked();
          if (names.length && await confirm('Delete branches', `Delete ${names.length} branch${names.length > 1 ? 'es' : ''} whose upstream is gone?\n\n${names.join('\n')}`, 'Delete')) {
            act('delete-branches', names, { force: force.checked, done: `Deleted ${names.length} branch${names.length > 1 ? 'es' : ''}` });
          }
        }, { disabled: !p.gone.length }));
    }

    // untracked files
    {
      const list = checklist(p.untracked, () => true);
      section('Untracked files',
        'Files and folders git does not track and that are not ignored: git clean -d. They are deleted from disk.',
        p.untracked.length ? list.node : none('No untracked files.'),
        btn('Delete selected', async () => {
          const paths = list.picked();
          if (paths.length && await confirm('Delete untracked files', `Delete ${paths.length} untracked item${paths.length > 1 ? 's' : ''} from disk? This can't be undone.`, 'Delete')) {
            act('clean', paths, { done: `Deleted ${paths.length} item${paths.length > 1 ? 's' : ''}` });
          }
        }, { danger: true, disabled: !p.untracked.length }));
    }

    // ignored files
    {
      const list = checklist(p.ignored, () => false);
      section('Ignored files',
        'Build output, caches, dependencies and other files matched by .gitignore: git clean -X. Nothing is selected by default; local settings such as .env files can be in this list.',
        p.ignored.length ? list.node : none('No ignored files.'),
        btn('Delete selected', async () => {
          const paths = list.picked();
          if (paths.length && await confirm('Delete ignored files', `Delete ${paths.length} ignored item${paths.length > 1 ? 's' : ''} from disk? This can't be undone.`, 'Delete')) {
            act('clean', paths, { done: `Deleted ${paths.length} item${paths.length > 1 ? 's' : ''}` });
          }
        }, { danger: true, disabled: !p.ignored.length }));
    }

    // stashes
    section('Stashes', p.stashes ? `${p.stashes} stash${p.stashes > 1 ? 'es' : ''} saved. Clearing removes all of them: git stash clear.` : 'No stashes.',
      null,
      btn('Clear all', async () => {
        if (await confirm('Clear stashes', `Delete all ${p.stashes} stashes? This can't be undone.`, 'Clear')) act('stash-clear', [], { done: 'Cleared stashes' });
      }, { danger: true, disabled: !p.stashes }));

    // worktrees
    section('Stale worktrees', p.worktrees.length ? 'Worktrees whose folder no longer exists: git worktree prune.' : 'No stale worktrees.',
      p.worktrees.length ? el('ul', { class: 'cu-list mono' }, ...p.worktrees.map((w) => el('li', { text: w }))) : null,
      btn('Prune', () => act('worktree-prune', [], { done: 'Pruned worktrees' }), { disabled: !p.worktrees.length }));

    // gc
    section('Optimize repository', 'Packs loose objects and removes old garbage: git gc. Safe; can take a while on big repositories.',
      null, btn('Optimize', (e) => { e.target.disabled = true; e.target.textContent = 'Optimizing…'; act('gc', [], { done: 'Optimized' }); }));

    // purge
    section('Purge unreachable objects',
      'Forgets the reflog and deletes every commit no branch, tag or stash points to: git reflog expire --expire=now --all, then git gc --prune=now. Afterwards, commits lost by a reset or rebase can no longer be recovered.',
      null,
      btn('Purge', async (e) => {
        if (await confirm('Purge unreachable objects', 'This permanently deletes commits that are not on any branch, tag or stash, including ones you could still recover through the reflog. Continue?', 'Purge')) {
          e.target.disabled = true;
          act('purge', [], { done: 'Purged' });
        }
      }, { danger: true }), true);

    body.replaceChildren(...sections);
  }
  load();
}

export const broomIcon = () => icon('broom', 16);
