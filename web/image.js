// Pictures: shown in diffs (before and after), file views and the editor.
import { api, qs, el, dialog, toastError } from './util.js';
import { t } from './i18n.js';

export const isImage = (p) => /\.(png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i.test(p || '');
export const isSVG = (p) => /\.svg$/i.test(p || '');

const kb = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

/** One picture on a checkerboard, with its size once it has loaded. */
function figure(label, load) {
  const img = el('img', { alt: label });
  const cap = el('figcaption', null, el('b', { text: label }));
  const fig = el('figure', { class: 'img-fig' }, el('div', { class: 'img-box' }, img), cap);
  load().then((r) => {
    if (!r || r.missing) { fig.classList.add('none'); img.replaceWith(el('span', { class: 'muted', text: t('No file') })); return; }
    if (r.tooLarge) { img.replaceWith(el('span', { class: 'muted', text: t('Too large to show') })); return; }
    img.onload = () => cap.append(` ${img.naturalWidth} × ${img.naturalHeight}`, r.size ? el('span', { class: 'muted', text: ' · ' + kb(r.size) }) : '');
    img.onerror = () => img.replaceWith(el('span', { class: 'muted', text: t("Can't show this picture") }));
    img.src = r.url;
  }).catch((e) => img.replaceWith(el('span', { class: 'muted', text: e.message })));
  return fig;
}

const load = (rev, path) => () => api('image?' + qs({ rev, path }));

/** Before and after of a changed picture in a diff. */
export function imageDiff(f, revs) {
  const figs = [];
  if (f.status !== 'A' && revs.old !== null) figs.push(figure(t('Before'), load(revs.old, f.oldPath || f.path)));
  if (f.status !== 'D') figs.push(figure(figs.length ? t('After') : t('Added'), load(revs.new, f.path)));
  return el('div', { class: 'img-cmp' }, ...figs);
}

/** A picture at rev ('' the work tree). */
export function imageView(rev, path) {
  return el('div', { class: 'img-cmp single' }, figure(path.split('/').pop(), load(rev, path)));
}

/** SVG text that is being edited, drawn as a picture. */
export function svgFromText(text) {
  return el('div', { class: 'img-cmp single' }, figure(t('Picture'), async () => ({ url: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(text), size: new Blob([text]).size })));
}

export function imageDialog(rev, path) {
  try {
    dialog({ title: path, body: imageView(rev, path), ok: t('Close'), cancel: null });
  } catch (e) { toastError(e); }
}
