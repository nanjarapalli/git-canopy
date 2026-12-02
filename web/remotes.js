// Remotes: platform links (GitHub, GitLab, …) and the remotes dialog.
import { api, el, run, dialog, confirm, toast, copy, openExternal } from './util.js';

const PLATFORMS = {
  github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket', azure: 'Azure DevOps',
  codeberg: 'Codeberg', other: 'Git server', local: 'Local folder',
};
export const platformName = (p) => PLATFORMS[p] || 'Git server';

const enc = (s) => s.split('/').map(encodeURIComponent).join('/');

/** Web links for a remote, or null when it has no web page. */
export function webLinks(r) {
  if (!r?.web) return null;
  const w = r.web;
  const name = platformName(r.platform);
  switch (r.platform) {
    case 'github': return { name, repo: w, file: (h, p) => `${w}/blob/${h}/${enc(p)}`, commit: (h) => `${w}/commit/${h}`, branch: (b) => `${w}/tree/${enc(b)}`, request: (b, base) => `${w}/compare/${enc(base)}...${enc(b)}?expand=1`, requestName: 'pull request' };
    case 'gitlab': return { name, repo: w, file: (h, p) => `${w}/-/blob/${h}/${enc(p)}`, commit: (h) => `${w}/-/commit/${h}`, branch: (b) => `${w}/-/tree/${enc(b)}`, request: (b, base) => `${w}/-/merge_requests/new?merge_request[source_branch]=${encodeURIComponent(b)}&merge_request[target_branch]=${encodeURIComponent(base)}`, requestName: 'merge request' };
    case 'bitbucket': return { name, repo: w, file: (h, p) => `${w}/src/${h}/${enc(p)}`, commit: (h) => `${w}/commits/${h}`, branch: (b) => `${w}/src/${enc(b)}`, request: (b, base) => `${w}/pull-requests/new?source=${encodeURIComponent(b)}&dest=${encodeURIComponent(base)}`, requestName: 'pull request' };
    case 'azure': return { name, repo: w, file: (h, p) => `${w}?path=/${encodeURIComponent(p)}&version=GC${h}`, commit: (h) => `${w}/commit/${h}`, branch: (b) => `${w}?version=GB${encodeURIComponent(b)}`, request: (b, base) => `${w}/pullrequestcreate?sourceRef=${encodeURIComponent(b)}&targetRef=${encodeURIComponent(base)}`, requestName: 'pull request' };
    case 'codeberg': return { name, repo: w, file: (h, p) => `${w}/src/commit/${h}/${enc(p)}`, commit: (h) => `${w}/commit/${h}`, branch: (b) => `${w}/src/branch/${enc(b)}`, request: (b, base) => `${w}/compare/${enc(base)}...${enc(b)}`, requestName: 'pull request' };
    default: return { name, repo: w };
  }
}

export const openWeb = openExternal;

/** List, add, rename, re-point and remove remotes. */
export async function remotesDialog(app) {
  let list = [];
  try { list = await api('remotes'); } catch (e) { toast(e.message, 'error'); return; }
  const act = async (body, ok) => {
    const res = await run(() => api('remotes/edit', body), { ok });
    if (res) { app.refreshAll(); remotesDialog(app); }
  };
  const rows = list.map((r) => {
    const links = webLinks(r);
    return el('div', { class: 'rm-row' },
      el('div', { class: 'rm-main' },
        el('div', { class: 'rm-name' }, el('strong', { text: r.name }), el('span', { class: `rm-plat ${r.platform}`, text: platformName(r.platform) })),
        el('div', { class: 'rm-url', title: r.url, text: r.url }),
        r.pushUrl ? el('div', { class: 'rm-url muted', text: `push: ${r.pushUrl}` }) : null),
      el('div', { class: 'rm-actions' },
        links ? el('button', { type: 'button', class: 'small', onclick: () => openWeb(links.repo) }, `Open on ${links.name}`) : null,
        el('button', { type: 'button', class: 'small', onclick: () => copy(r.url) }, 'Copy URL'),
        el('button', { type: 'button', class: 'small', onclick: async () => {
          const v = await dialog({ title: `Change URL of ${r.name}`, fields: [{ name: 'url', label: 'URL', value: r.url }], ok: 'Save' });
          if (v) act({ action: 'seturl', name: r.name, url: v.url }, 'URL changed');
          else remotesDialog(app);
        } }, 'Change URL'),
        el('button', { type: 'button', class: 'small', onclick: async () => {
          const v = await dialog({ title: `Rename ${r.name}`, fields: [{ name: 'name', label: 'New name', value: r.name }], ok: 'Rename' });
          if (v) act({ action: 'rename', name: r.name, newName: v.name.trim() }, 'Renamed');
          else remotesDialog(app);
        } }, 'Rename'),
        el('button', { type: 'button', class: 'small danger', onclick: async () => {
          if (await confirm('Remove remote', `Remove ${r.name}? Its remote branches disappear here; nothing changes on the server.`, 'Remove')) act({ action: 'remove', name: r.name }, 'Removed');
          else remotesDialog(app);
        } }, 'Remove')));
  });
  const body = el('div', { class: 'rm-list' }, ...(rows.length ? rows : [el('div', { class: 'cu-none', text: 'No remotes yet.' })]));
  const v = await dialog({
    title: 'Remotes',
    body,
    fields: [
      { name: 'name', label: 'Add remote: name', value: list.length ? '' : 'origin', placeholder: 'origin' },
      { name: 'url', label: 'URL', placeholder: 'https://github.com/owner/repo.git or git@host:owner/repo.git' },
    ],
    ok: 'Add remote', cancel: 'Close',
  });
  if (v && v.name.trim() && v.url.trim()) act({ action: 'add', name: v.name.trim(), url: v.url.trim() }, `Added ${v.name.trim()}`);
}
