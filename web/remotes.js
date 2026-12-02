// Remotes: platform links (GitHub, GitLab, …) and the remotes dialog.
import { api, el, run, dialog, confirm, toast, copy, openExternal } from './util.js';
import { t } from './i18n.js';

const PLATFORMS = {
  github: 'GitHub', gitlab: 'GitLab', bitbucket: 'Bitbucket', azure: 'Azure DevOps',
  codeberg: 'Codeberg', other: t('Git server'), local: t('Local folder'),
};
export const platformName = (p) => PLATFORMS[p] || t('Git server');

const enc = (s) => s.split('/').map(encodeURIComponent).join('/');

/** Web links for a remote, or null when it has no web page. */
export function webLinks(r) {
  if (!r?.web) return null;
  const w = r.web;
  const name = platformName(r.platform);
  switch (r.platform) {
    case 'github': return { name, repo: w, file: (h, p) => `${w}/blob/${h}/${enc(p)}`, commit: (h) => `${w}/commit/${h}`, branch: (b) => `${w}/tree/${enc(b)}`, request: (b, base) => `${w}/compare/${enc(base)}...${enc(b)}?expand=1`, requestName: t('pull request') };
    case 'gitlab': return { name, repo: w, file: (h, p) => `${w}/-/blob/${h}/${enc(p)}`, commit: (h) => `${w}/-/commit/${h}`, branch: (b) => `${w}/-/tree/${enc(b)}`, request: (b, base) => `${w}/-/merge_requests/new?merge_request[source_branch]=${encodeURIComponent(b)}&merge_request[target_branch]=${encodeURIComponent(base)}`, requestName: t('merge request') };
    case 'bitbucket': return { name, repo: w, file: (h, p) => `${w}/src/${h}/${enc(p)}`, commit: (h) => `${w}/commits/${h}`, branch: (b) => `${w}/src/${enc(b)}`, request: (b, base) => `${w}/pull-requests/new?source=${encodeURIComponent(b)}&dest=${encodeURIComponent(base)}`, requestName: t('pull request') };
    case 'azure': return { name, repo: w, file: (h, p) => `${w}?path=/${encodeURIComponent(p)}&version=GC${h}`, commit: (h) => `${w}/commit/${h}`, branch: (b) => `${w}?version=GB${encodeURIComponent(b)}`, request: (b, base) => `${w}/pullrequestcreate?sourceRef=${encodeURIComponent(b)}&targetRef=${encodeURIComponent(base)}`, requestName: t('pull request') };
    case 'codeberg': return { name, repo: w, file: (h, p) => `${w}/src/commit/${h}/${enc(p)}`, commit: (h) => `${w}/commit/${h}`, branch: (b) => `${w}/src/branch/${enc(b)}`, request: (b, base) => `${w}/compare/${enc(base)}...${enc(b)}`, requestName: t('pull request') };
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
        r.pushUrl ? el('div', { class: 'rm-url muted', text: t('push: {url}', { url: r.pushUrl }) }) : null),
      el('div', { class: 'rm-actions' },
        links ? el('button', { type: 'button', class: 'small', onclick: () => openWeb(links.repo) }, t('Open on {site}', { site: links.name })) : null,
        el('button', { type: 'button', class: 'small', onclick: () => copy(r.url) }, t('Copy URL')),
        el('button', { type: 'button', class: 'small', onclick: async () => {
          const v = await dialog({ title: t('Change URL of {remote}', { remote: r.name }), fields: [{ name: 'url', label: t('URL'), value: r.url }], ok: t('Save') });
          if (v) act({ action: 'seturl', name: r.name, url: v.url }, t('URL changed'));
          else remotesDialog(app);
        } }, t('Change URL')),
        el('button', { type: 'button', class: 'small', onclick: async () => {
          const v = await dialog({ title: t('Rename {remote}', { remote: r.name }), fields: [{ name: 'name', label: t('New name'), value: r.name }], ok: t('Rename') });
          if (v) act({ action: 'rename', name: r.name, newName: v.name.trim() }, t('Renamed'));
          else remotesDialog(app);
        } }, t('Rename')),
        el('button', { type: 'button', class: 'small danger', onclick: async () => {
          if (await confirm(t('Remove remote'), t('Remove {remote}? Its remote branches disappear here; nothing changes on the server.', { remote: r.name }), t('Remove'))) act({ action: 'remove', name: r.name }, t('Removed'));
          else remotesDialog(app);
        } }, t('Remove'))));
  });
  const body = el('div', { class: 'rm-list' }, ...(rows.length ? rows : [el('div', { class: 'cu-none', text: t('No remotes yet.') })]));
  const v = await dialog({
    title: t('Remotes'),
    body,
    fields: [
      { name: 'name', label: t('Add remote: name'), value: list.length ? '' : 'origin', placeholder: 'origin' },
      { name: 'url', label: t('URL'), placeholder: t('{url} or {ssh}', { url: 'https://github.com/owner/repo.git', ssh: 'git@host:owner/repo.git' }) },
    ],
    ok: t('Add remote'), cancel: t('Close'),
  });
  if (v && v.name.trim() && v.url.trim()) act({ action: 'add', name: v.name.trim(), url: v.url.trim() }, t('Added {remote}', { remote: v.name.trim() }));
}
