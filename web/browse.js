// File tree of a commit, file content view and blame view.
import { el, api, fmtDate } from './util.js';
import { isMarkdown, renderMarkdown } from './markdown.js';
import { looksLikeSpec, isDataFile, renderSpec } from './openapi.js';
import { isImage, isSVG, imageView } from './image.js';
import { t } from './i18n.js';

const ZERO = /^0+$/;
const MAX_ROWS = 50000;

/**
 * Collapsible tree of paths. Folders start collapsed except the ones on the
 * way to `selected`. onFile(path) is called when a file is clicked.
 */
export function renderTree(container, paths, { onFile, selected, open = new Set() } = {}) {
  const root = { dirs: new Map(), files: [] };
  for (const p of paths) {
    const parts = p.split('/');
    const name = parts.pop();
    let node = root;
    for (const d of parts) {
      if (!node.dirs.has(d)) node.dirs.set(d, { dirs: new Map(), files: [] });
      node = node.dirs.get(d);
    }
    node.files.push({ name, path: p });
  }
  if (selected) {
    const parts = selected.split('/');
    parts.pop();
    for (let i = 1; i <= parts.length; i++) open.add(parts.slice(0, i).join('/'));
  }
  const ul = el('ul', { class: 'flist tree' });
  const draw = () => {
    ul.replaceChildren();
    const walk = (node, prefix, depth) => {
      for (const name of [...node.dirs.keys()].sort((a, b) => a.localeCompare(b))) {
        const dir = prefix ? `${prefix}/${name}` : name;
        const isOpen = open.has(dir);
        ul.append(el('li', {
          class: 'dir',
          style: `padding-left:${10 + depth * 14}px`,
          onclick: () => { isOpen ? open.delete(dir) : open.add(dir); draw(); },
        }, el('span', { class: 'twisty', text: isOpen ? '▾' : '▸' }), el('span', { class: 'fname', text: name + '/' })));
        if (isOpen) walk(node.dirs.get(name), dir, depth + 1);
      }
      for (const f of [...node.files].sort((a, b) => a.name.localeCompare(b.name))) {
        ul.append(el('li', {
          class: f.path === selected ? 'selected' : '',
          style: `padding-left:${24 + depth * 14}px`,
          title: f.path,
          onclick: () => { selected = f.path; draw(); onFile(f.path); },
        }, el('span', { class: 'fname', text: f.name })));
      }
    };
    walk(root, '', 0);
  };
  draw();
  container.append(ul);
  return { open };
}

const mdView = () => { try { return localStorage.getItem('canopy-md-view') || 'preview'; } catch { return 'preview'; } };

/** File content with line numbers; Markdown can also be shown rendered. */
export function renderFile(container, blob, { path, onLink, rev } = {}) {
  if (rev !== undefined && isImage(path)) {
    if (!isSVG(path)) { container.append(imageView(rev, path)); return; }
    const wrap = el('div');
    const draw = (mode) => {
      const btn = (m, label) => el('button', { class: 'small' + (mode === m ? ' on' : ''), onclick: () => draw(m) }, label);
      wrap.replaceChildren(el('div', { class: 'md-switch' }, el('span', { class: 'seg' }, btn('picture', t('Picture')), btn('source', t('Source')))));
      if (mode === 'picture') wrap.append(imageView(rev, path));
      else renderFile(wrap, blob);
    };
    draw('picture');
    container.append(wrap);
    return;
  }
  if (isMarkdown(path) && blob.content !== undefined) {
    const wrap = el('div');
    const draw = (mode) => {
      try { localStorage.setItem('canopy-md-view', mode); } catch { /* ignore */ }
      const btn = (m, label) => el('button', { class: 'small' + (mode === m ? ' on' : ''), onclick: () => draw(m) }, label);
      wrap.replaceChildren(el('div', { class: 'md-switch' }, el('span', { class: 'seg' }, btn('preview', t('Preview')), btn('source', t('Source')))));
      if (mode === 'preview') wrap.append(el('div', { class: 'md-page' }, renderMarkdown(blob.content, { base: path, onLink })));
      else renderFile(wrap, blob);
    };
    draw(mdView());
    container.append(wrap);
    return;
  }
  if (isDataFile(path) && blob.content !== undefined && looksLikeSpec(blob.content)) {
    const wrap = el('div');
    const draw = (mode) => {
      try { localStorage.setItem('canopy-spec-view', mode); } catch { /* ignore */ }
      const btn = (m, label) => el('button', { class: 'small' + (mode === m ? ' on' : ''), onclick: () => draw(m) }, label);
      wrap.replaceChildren(el('div', { class: 'md-switch' }, el('span', { class: 'seg' }, btn('api', t('API')), btn('source', t('Source')))));
      if (mode === 'source') return renderFile(wrap, blob);
      const page = el('div', { class: 'md-page' }, el('div', { class: 'muted', text: t('Reading the spec…') }));
      wrap.append(page);
      api('spec', { text: blob.content }).then((r) => {
        if (r.doc) renderSpec(page, r.doc, r.kind);
        else page.replaceChildren(el('div', { class: 'empty', text: r.error ? t("The spec can't be read: {error}", { error: r.error }) : t('This file is not an OpenAPI or Swagger spec.') }));
      }).catch((e) => page.replaceChildren(el('div', { class: 'empty', text: e.message })));
    };
    let mode = 'api';
    try { mode = localStorage.getItem('canopy-spec-view') || 'api'; } catch { /* ignore */ }
    draw(mode);
    container.append(wrap);
    return;
  }
  const box = el('div', { class: 'diff filev' });
  if (blob.tooLarge) box.append(el('div', { class: 'empty', text: t('File is too large to show ({size} bytes).', { size: blob.size }) }));
  else if (blob.binary) box.append(el('div', { class: 'empty', text: t('Binary file ({size} bytes).', { size: blob.size }) }));
  else {
    const lines = blob.content.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.slice(0, MAX_ROWS).forEach((line, i) => box.append(
      el('div', { class: 'dl ctx' }, el('span', { class: 'ln', text: i + 1 }), el('span', { class: 'code', text: line }))));
    if (!lines.length) box.append(el('div', { class: 'empty', text: t('Empty file.') }));
    if (lines.length > MAX_ROWS) box.append(el('div', { class: 'diff-note', text: t('File too long; the rest is not shown.') }));
  }
  container.append(box);
}

/**
 * Blame: each block of lines from the same commit shows the commit, author
 * and date once. onCommit(hash) is called when a commit is clicked.
 */
export function renderBlame(container, data, { onCommit } = {}) {
  const box = el('div', { class: 'diff blame' });
  let prev = null;
  let alt = false;
  const times = Object.values(data.commits).map((c) => c.time).filter(Boolean);
  const oldest = Math.min(...times), newest = Math.max(...times);
  data.lines.slice(0, MAX_ROWS).forEach((l, i) => {
    const c = data.commits[l.c] || {};
    const start = l.c !== prev;
    if (start) alt = !alt;
    prev = l.c;
    const uncommitted = ZERO.test(l.c);
    // newer commits get a stronger age bar
    const age = newest > oldest && c.time ? (c.time - oldest) / (newest - oldest) : 1;
    const gutter = el('span', { class: 'bgut', title: uncommitted ? t('Not committed yet') : `${l.c.slice(0, 10)} ${c.author}\n${fmtDate(c.time)}\n${c.summary}` });
    gutter.style.setProperty('--age', (0.15 + 0.85 * age).toFixed(2));
    if (start) {
      if (uncommitted) gutter.append(el('span', { class: 'muted', text: t('not committed') }));
      else {
        gutter.append(
          el('a', { class: 'bsha', onclick: () => onCommit?.(l.c), text: l.c.slice(0, 8) }),
          el('span', { class: 'bauthor', text: c.author }),
          el('span', { class: 'bdate', text: fmtDate(c.time).slice(0, 10) }));
      }
    }
    box.append(el('div', { class: 'dl ctx bl' + (alt ? ' alt' : '') + (start ? ' bstart' : '') },
      gutter, el('span', { class: 'ln', text: i + 1 }), el('span', { class: 'code', text: l.t })));
  });
  if (!data.lines.length) box.append(el('div', { class: 'empty', text: t('Empty file.') }));
  container.append(box);
}
