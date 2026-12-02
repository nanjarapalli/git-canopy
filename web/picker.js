// Choose a repository: recent ones, a folder browser, or a typed path.
import { api, qs, el, $, toastError } from './util.js';

export async function showPicker({ cancellable = false, version = '', focusUrl = false } = {}) {
  $('#picker')?.remove();
  const pathInput = el('input', { type: 'text', placeholder: 'Paste a folder path, e.g. C:\\Users\\me\\projects\\app', spellcheck: 'false' });
  let urlForm;
  const urlInput = el('input', { type: 'text', placeholder: 'https://github.com/owner/repo  or  git@gitlab.com:group/repo.git', spellcheck: 'false' });
  const recentBox = el('div', { class: 'pk-recent' });
  const crumbs = el('div', { class: 'pk-crumbs' });
  const list = el('ul', { class: 'flist pk-list' });
  const openHere = el('button', { class: 'primary', disabled: true }, 'Open this folder');
  let current = '';

  const open = async (path) => {
    try {
      await api('open', { path });
      location.reload();
    } catch (e) {
      // a plain folder: show what is inside so a repository can be picked
      try { await api('dirs?' + qs({ path })); } catch { return toastError(e); }
      toastError(e);
      browse(path);
    }
  };

  const browse = async (path) => {
    let d;
    try { d = await api('dirs?' + qs({ path })); } catch (e) { return toastError(e); }
    current = d.path;
    pathInput.value = d.path;
    openHere.disabled = !d.isRepo;
    openHere.textContent = d.isRepo ? 'Open this repository' : 'Not a git repository';
    crumbs.replaceChildren(
      ...d.roots.map((r) => {
        const wsl = /^\\\\wsl(\.localhost|\$)\\([^\\]+)/i.exec(r);
        return el('button', { class: 'small', title: r, onclick: () => browse(r) }, wsl ? `WSL: ${wsl[2]}` : r);
      }),
      el('button', { class: 'small', onclick: () => browse(d.home) }, 'Home'),
      el('button', { class: 'small', disabled: !d.parent, onclick: () => browse(d.parent) }, '↑ Up'),
      el('span', { class: 'pk-cur', title: d.path, text: d.path }));
    list.replaceChildren();
    if (!d.dirs.length) list.append(el('li', { class: 'muted', style: 'cursor:default', text: 'No folders here' }));
    for (const x of d.dirs) {
      list.append(el('li', {
        class: x.repo ? 'pk-repo' : '',
        title: x.repo ? 'Double-click to open' : x.path,
        onclick: () => browse(x.path),
        ondblclick: () => x.repo && open(x.path),
      },
      el('span', { class: 'twisty', text: x.repo ? '◆' : '▸' }),
      el('span', { class: 'fname', text: x.name }),
      x.repo ? el('button', { class: 'small primary', onclick: (e) => { e.stopPropagation(); open(x.path); } }, 'Open') : null));
    }
  };

  const panel = el('div', { id: 'picker' },
    el('div', { class: 'pk-card' },
      el('div', { class: 'pk-title' },
        el('h2', { text: 'Open a git repository' }),
        cancellable ? el('button', { class: 'small', onclick: () => panel.remove() }, 'Cancel') : null),
      el('form', { class: 'pk-path', onsubmit: (e) => { e.preventDefault(); open(pathInput.value); } },
        pathInput, el('button', { type: 'submit' }, 'Open')),
      el('h3', { text: 'From a URL' }),
      urlForm = el('form', { class: 'pk-path', onsubmit: async (e) => {
        e.preventDefault();
        const btn = urlForm.querySelector('button');
        btn.disabled = true;
        btn.textContent = 'Cloning…';
        try {
          await api('clone', { url: urlInput.value });
          location.reload();
        } catch (err) {
          toastError(err);
          btn.disabled = false;
          btn.textContent = 'Clone & open';
        }
      } }, urlInput, el('button', { type: 'submit' }, 'Clone & open')),
      el('p', { class: 'muted pk-note', text: 'GitHub, GitLab or any git URL. A local copy is kept in canopy\'s cache; file contents load on demand.' }),
      recentBox,
      el('h3', { text: 'Browse' }),
      crumbs,
      list,
      el('div', { class: 'pk-foot' },
        el('span', { class: 'muted', text: 'Folders marked ◆ are git repositories.' }),
        el('span', { class: 'muted pk-ver', text: version }),
        el('div', { class: 'spacer' }),
        openHere)));
  openHere.onclick = () => open(current);
  document.body.append(panel);

  try {
    const recent = await api('recent');
    if (recent.length) {
      recentBox.append(el('h3', { text: 'Recent' }), el('ul', { class: 'flist' },
        ...recent.map((r) => el('li', { title: r.path, onclick: () => open(r.path) },
          el('span', { class: 'twisty', text: '◆' }),
          el('span', { class: 'fname' }, el('bdi', null, el('strong', { text: r.name }), el('span', { class: 'muted', text: '  ' + r.path })))))));
    }
  } catch { /* no recent list */ }
  browse('');
  (focusUrl ? urlInput : pathInput).focus();
}
