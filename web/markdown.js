// Markdown to HTML for release notes, README files and previews. Every bit
// of text is escaped; only the tags made here reach the page. Remote images
// are not loaded (canopy contacts no server on its own): they show as links.
import { highlight, langOf, escapeHTML } from './highlight.js';
import { api, qs, el, dialog, toastError, openExternal } from './util.js';
import { t } from './i18n.js';

const attr = (s) => escapeHTML(s).replace(/"/g, '&quot;');
const slug = (s) => s.toLowerCase().replace(/<[^>]*>/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').trim().replace(/\s/g, '-');

/** A safe link target, or '' for javascript: and the like. */
function safeHref(url) {
  const u = url.trim();
  if (/^(https?:|mailto:)/i.test(u)) return u;
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return '';
  return u; // relative or #anchor
}

// ---------- inline ----------

const INLINE = new RegExp([
  /(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/.source,                                   // 1,2 code
  /\\([!-/:-@[-`{-~])/.source,                                                     // 3 escape
  /!\[([^\]]*)\]\(\s*<?([^)\s>]*)>?(?:\s+"([^"]*)")?\s*\)/.source,                  // 4,5,6 image
  /\[((?:[^[\]]|\[[^\]]*\])*)\]\(\s*<?([^)\s>]*)>?(?:\s+"([^"]*)")?\s*\)/.source,   // 7,8,9 link
  /\[((?:[^[\]]|\[[^\]]*\])+)\]\[([^\]]*)\]/.source,                               // 10,11 reference link
  /<((?:https?:\/\/|mailto:)[^>\s]+)>/.source,                                     // 12 autolink
  /(https?:\/\/[^\s<]*[^\s<.,;:!?)\]'"*_])/.source,                                // 13 bare URL
  /(\*\*|__)(?=\S)([\s\S]*?\S)\14/.source,                                         // 14,15 bold
  /(\*|_)(?=[^\s*_])([\s\S]*?[^\s\\])\16(?![\w*])/.source,                         // 16,17 italic
  /~~(?=\S)([\s\S]*?\S)~~/.source,                                                 // 18 strike
  /( {2,}|\\)\n/.source,                                                           // 19 hard break
  /<!--[\s\S]*?-->/.source,                                                        // comment: dropped
  /<br\s*\/?>/.source,                                                             // <br>
].join('|'), 'g');

function inline(s, refs) {
  // a regex of its own: inline() calls itself for bold, links and so on
  const re = new RegExp(INLINE.source, 'g');
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(s))) {
    // _ inside a word is not emphasis (snake_case)
    if ((m[14] === '__' || m[16] === '_') && /\w/.test(s[m.index - 1] || '')) { re.lastIndex = m.index + 1; continue; }
    out += escapeHTML(s.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1]) out += `<code>${escapeHTML(m[2].replace(/^ (.*) $/, '$1'))}</code>`;
    else if (m[3]) out += escapeHTML(m[3]);
    else if (m[5] !== undefined && m[0].startsWith('!')) out += image(m[4], m[5], m[6]);
    else if (m[7] !== undefined && m[8] !== undefined) out += link(m[8], inline(m[7], refs), m[9]);
    else if (m[10]) {
      const ref = refs.get((m[11] || m[10]).toLowerCase());
      out += ref ? link(ref.url, inline(m[10], refs), ref.title) : escapeHTML(m[0]);
    } else if (m[12]) out += link(m[12], escapeHTML(m[12].replace(/^mailto:/, '')));
    else if (m[13]) out += link(m[13], escapeHTML(m[13]));
    else if (m[14]) out += `<strong>${inline(m[15], refs)}</strong>`;
    else if (m[16]) out += `<em>${inline(m[17], refs)}</em>`;
    else if (m[18]) out += `<del>${inline(m[18], refs)}</del>`;
    else if (m[19] || /^<br/i.test(m[0])) out += '<br>';
    // a comment adds nothing
  }
  out += escapeHTML(s.slice(last));
  // [label] alone, when defined
  return out.replace(/\[([^\]<>]+)\](?!\(|<\/a>)/g, (all, label) => {
    const ref = refs.get(label.toLowerCase());
    return ref ? link(ref.url, label, ref.title) : all;
  });
}

function link(url, html, title) {
  const href = safeHref(url);
  if (!href) return html;
  return `<a href="${attr(href)}" data-md-link="${attr(href)}"${title ? ` title="${attr(title)}"` : ''}>${html}</a>`;
}

function image(alt, url, title) {
  const href = safeHref(url);
  const label = escapeHTML(alt || url.split('/').pop() || 'image');
  return `<a class="md-img" href="${attr(href)}" data-md-link="${attr(href)}" title="${attr(title || url)}">${label}</a>`;
}

// ---------- blocks ----------

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}> ?/;
const LIST = /^( *)([-*+]|\d{1,9}[.)])([ \t]+|$)/;
const TABLE_SEP = /^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/;
const HTML_LINE = /^ {0,3}<\/?(?:p|div|br|hr|img|picture|source|details|summary|center|a|h[1-6]|span|table|tr|td|th|tbody|thead)\b[^>]*>\s*$/i;

const startsBlock = (l, next) => FENCE.test(l) || HEADING.test(l) || HR.test(l) || QUOTE.test(l) || LIST.test(l)
  || (l.includes('|') && next !== undefined && TABLE_SEP.test(next) && next.includes('-'));

function cells(row) {
  let r = row.trim();
  if (r.startsWith('|')) r = r.slice(1);
  if (r.endsWith('|') && !r.endsWith('\\|')) r = r.slice(0, -1);
  return r.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

function blocks(lines, refs) {
  let out = '';
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    let m;
    if ((m = l.match(FENCE))) {
      const fence = m[1];
      const code = [];
      i++;
      while (i < lines.length && !new RegExp(`^ {0,3}${fence[0]}{${fence.length},}\\s*$`).test(lines[i])) code.push(lines[i++]);
      i++;
      const lang = m[2] ? langOf('x.' + m[2].toLowerCase()) : 'text';
      out += `<pre class="md-code"><code>${highlight(code.join('\n'), lang)}</code></pre>`;
      continue;
    }
    if ((m = l.match(HEADING))) {
      const n = m[1].length;
      const text = m[2] || '';
      out += `<h${n} id="${attr(slug(text))}">${inline(text, refs)}</h${n}>`;
      i++;
      continue;
    }
    if (HR.test(l)) { out += '<hr>'; i++; continue; }
    if (QUOTE.test(l)) {
      const q = [];
      while (i < lines.length && lines[i].trim() && (QUOTE.test(lines[i]) || !startsBlock(lines[i], lines[i + 1]))) q.push(lines[i++].replace(QUOTE, ''));
      out += `<blockquote>${blocks(q, refs)}</blockquote>`;
      continue;
    }
    if ((m = l.match(LIST))) {
      const res = list(lines, i, refs);
      out += res.html;
      i = res.next;
      continue;
    }
    if (l.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const head = cells(l);
      const align = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : ''));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(cells(lines[i++]));
      const td = (tag, c, k) => `<${tag}${align[k] ? ` style="text-align:${align[k]}"` : ''}>${inline(c, refs)}</${tag}>`;
      out += `<div class="md-table"><table><thead><tr>${head.map((c, k) => td('th', c, k)).join('')}</tr></thead><tbody>${
        rows.map((r) => `<tr>${head.map((_, k) => td('td', r[k] || '', k)).join('')}</tr>`).join('')}</tbody></table></div>`;
      continue;
    }
    if (HTML_LINE.test(l) || /^ {0,3}<!--/.test(l)) {
      // layout HTML in READMEs: drop the tags, keep any text between them
      if (/^ {0,3}<!--/.test(l)) { while (i < lines.length && !lines[i].includes('-->')) i++; }
      i++;
      continue;
    }
    // paragraph, or a setext heading
    const para = [];
    while (i < lines.length && lines[i].trim() && (!para.length || !startsBlock(lines[i], lines[i + 1]))) {
      if (para.length && /^ {0,3}=+\s*$/.test(lines[i])) { i++; out += `<h1 id="${attr(slug(para.join(' ')))}">${inline(para.join('\n'), refs)}</h1>`; para.length = 0; break; }
      if (para.length && /^ {0,3}-+\s*$/.test(lines[i])) { i++; out += `<h2 id="${attr(slug(para.join(' ')))}">${inline(para.join('\n'), refs)}</h2>`; para.length = 0; break; }
      if (HTML_LINE.test(lines[i])) break;
      para.push(lines[i++].replace(/^ {0,3}/, ''));
    }
    if (para.length) out += `<p>${inline(para.join('\n'), refs)}</p>`;
  }
  return out;
}

function list(lines, start, refs) {
  const first = lines[start].match(LIST);
  const indent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items = [];
  let i = start;
  let loose = false;
  while (i < lines.length) {
    const m = lines[i].match(LIST);
    if (!m || m[1].length !== indent || /\d/.test(m[2]) !== ordered) break;
    const content = indent + m[2].length + Math.max(1, Math.min(m[3].length, 4));
    const body = [lines[i].slice(Math.min(lines[i].length, indent + m[2].length + m[3].length))];
    i++;
    while (i < lines.length) {
      const l = lines[i];
      if (!l.trim()) {
        // a blank line continues the item only if indented text follows
        let k = i;
        while (k < lines.length && !lines[k].trim()) k++;
        if (k < lines.length && lines[k].match(/^ */)[0].length >= content) { body.push(''); i++; loose = true; continue; }
        break;
      }
      const lead = l.match(/^ */)[0].length;
      if (lead >= content) { body.push(l.slice(content)); i++; continue; }
      const lm = l.match(LIST);
      if (lm && lm[1].length <= indent) break;
      if (lm) { body.push(l.slice(Math.min(lead, content))); i++; continue; }
      if (startsBlock(l, lines[i + 1])) break;
      body.push(l.trim()); // lazy continuation
      i++;
    }
    items.push(body);
    // a blank line between items makes the list loose
    if (i < lines.length && !lines[i].trim()) {
      let k = i;
      while (k < lines.length && !lines[k].trim()) k++;
      const nm = k < lines.length && lines[k].match(LIST);
      if (nm && nm[1].length === indent) { loose = true; i = k; } else break;
    }
  }
  const lis = items.map((body) => {
    let task = '';
    const tm = body[0].match(/^\[([ xX])\][ \t]+/);
    if (tm) { task = `<input type="checkbox" disabled${tm[1] !== ' ' ? ' checked' : ''}> `; body[0] = body[0].slice(tm[0].length); }
    let html = blocks(body, refs);
    if (!loose) html = html.replace(/^<p>([\s\S]*?)<\/p>/, '$1');
    return `<li${task ? ' class="md-task"' : ''}>${task}${html}</li>`;
  }).join('');
  const startAt = ordered && parseInt(first[2], 10) !== 1 ? ` start="${parseInt(first[2], 10)}"` : '';
  return { html: ordered ? `<ol${startAt}>${lis}</ol>` : `<ul>${lis}</ul>`, next: i };
}

/** Markdown text to HTML; safe to put in innerHTML. */
export function markdownHTML(text) {
  const refs = new Map();
  const lines = [];
  let inFence = false;
  for (const l of String(text || '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n')) {
    if (FENCE.test(l)) inFence = !inFence;
    const d = !inFence && l.match(/^ {0,3}\[([^\]]+)\]:\s*<?(\S+?)>?(?:\s+["'(](.*)["')])?\s*$/);
    if (d) refs.set(d[1].toLowerCase(), { url: d[2], title: d[3] });
    else lines.push(l);
  }
  return blocks(lines, refs);
}

const isMarkdown = (path) => /\.(md|markdown|mdx)$/i.test(path || '');
export { isMarkdown };

/**
 * A rendered Markdown element. Links open in the browser; relative links
 * call onLink(path, anchor) with the path resolved against `base` (the
 * file's own path in the repository).
 */
export function renderMarkdown(text, { base = '', onLink } = {}) {
  const box = document.createElement('div');
  box.className = 'md';
  box.innerHTML = markdownHTML(text);
  box.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-md-link]');
    if (!a) return;
    e.preventDefault();
    const href = a.dataset.mdLink;
    if (!href) return;
    if (/^(https?:|mailto:)/i.test(href)) return openExternal(href);
    const [path, anchor] = href.split('#');
    if (!path) {
      box.querySelector(`[id="${CSS.escape(decodeURIComponent(anchor || ''))}"]`)?.scrollIntoView({ block: 'start' });
      return;
    }
    onLink?.(resolve(base, decodeURIComponent(path)), anchor);
  });
  return box;
}

/** A relative link from the file at base, as a path in the repository. */
function resolve(base, rel) {
  const parts = rel.startsWith('/') ? [] : base.split('/').slice(0, -1);
  for (const p of rel.replace(/^\//, '').split('/')) {
    if (p === '..') parts.pop();
    else if (p && p !== '.') parts.push(p);
  }
  return parts.join('/');
}

/** A Markdown file at rev ('' = the working tree), rendered in a dialog. */
export async function previewDialog(path, rev, onLink) {
  let r;
  try { r = await api(rev ? 'blob?' + qs({ h: rev, path }) : 'file?' + qs({ path })); } catch (e) { return toastError(e); }
  if (r.content === undefined) return toastError(new Error(t('Nothing to preview.')));
  dialog({
    title: path,
    body: el('div', { class: 'md-dlg' }, renderMarkdown(r.content, { base: path, onLink: (p, a) => { document.querySelector('#dlg').close(); onLink?.(p, a); } })),
    ok: t('Close'), cancel: null,
  });
}
