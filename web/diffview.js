// Parsing and rendering of unified diffs. Hunk lines are numbered the same
// way as in patch.go, so a selection can be sent back to the server as
// indices.
import { el } from './util.js';
import { isMarkdown, previewDialog } from './markdown.js';
import { maybeSpec, specDialog, isDataFile, lintFile } from './openapi.js';
import { isImage, imageDiff } from './image.js';
import { t, tn } from './i18n.js';

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;
const FIRST_LINES = 2500; // drawn at first; "Show more" adds MORE_LINES each time
const MORE_LINES = 5000;
// lock files and other generated files start folded
const GENERATED = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|go\.sum|Cargo\.lock|composer\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|flake\.lock|packages\.lock\.json)$|\.min\.(js|css)$|\.map$/;
const COMBINED_RE = /^(@{3,}) .* @{3,}/;

// Combined diffs ("diff --cc", shown for conflicted files) have one marker
// column per parent and no line numbers we use; they are view-only.
function parseCombined(lines, i, file, cols) {
  const hunk = { header: lines[i], context: '', lines: [], combined: true };
  const prefix = new RegExp(`^[ +-]{${cols}}`);
  while (i + 1 < lines.length && prefix.test(lines[i + 1]) && !lines[i + 1].startsWith('diff ')) {
    const l = lines[++i];
    const marks = l.slice(0, cols);
    const t = marks.includes('+') ? '+' : marks.includes('-') ? '-' : ' ';
    hunk.lines.push({ t, text: l.slice(cols), marks });
  }
  file.hunks.push(hunk);
  return i;
}

export function parseDiff(text) {
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const files = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff ') || !cur) {
      cur = { header: [], hunks: [], path: '', oldPath: '', binary: false, status: 'M' };
      files.push(cur);
    }
    const cc = COMBINED_RE.exec(line);
    if (cc) {
      i = parseCombined(lines, i, cur, cc[1].length - 1);
      continue;
    }
    const m = HUNK_RE.exec(line);
    if (!m) {
      cur.header.push(line);
      continue;
    }
    let oldN = m[2] === undefined ? 1 : +m[2];
    let newN = m[4] === undefined ? 1 : +m[4];
    let o = +m[1], n = +m[3];
    const hunk = { header: line, context: m[5].trim(), lines: [] };
    while (i + 1 < lines.length) {
      let next = lines[i + 1];
      if (next.startsWith('\\')) {
        hunk.lines.push({ t: '\\', text: next.slice(1).trim() });
        i++;
        continue;
      }
      if (oldN <= 0 && newN <= 0) break;
      if (next === '') next = ' ';
      const t = next[0];
      if (t === ' ') { hunk.lines.push({ t, text: next.slice(1), o: o++, n: n++ }); oldN--; newN--; }
      else if (t === '-') { hunk.lines.push({ t, text: next.slice(1), o: o++ }); oldN--; }
      else if (t === '+') { hunk.lines.push({ t, text: next.slice(1), n: n++ }); newN--; }
      else break;
      i++;
    }
    cur.hunks.push(hunk);
  }
  for (const f of files) describe(f);
  return files;
}

function unquote(p) {
  return p.startsWith('"') ? p.slice(1, -1).replace(/\\(.)/g, '$1') : p;
}

function describe(f) {
  for (const h of f.header) {
    if (h.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.*) b\/(.*)$/.exec(h);
      if (m) { f.oldPath = unquote(m[1]); f.path = unquote(m[2]); }
    } else if (h.startsWith('diff --cc ') || h.startsWith('diff --combined ')) {
      f.path = f.oldPath = h.replace(/^diff --(cc|combined) /, '');
    } else if (h.startsWith('--- a/')) f.oldPath = h.slice(6);
    else if (h.startsWith('+++ b/')) f.path = h.slice(6);
    else if (h.startsWith('rename from ')) { f.oldPath = h.slice(12); f.status = 'R'; }
    else if (h.startsWith('rename to ')) f.path = h.slice(10);
    else if (h.startsWith('copy from ')) { f.oldPath = h.slice(10); f.status = 'C'; }
    else if (h.startsWith('new file mode')) f.status = 'A';
    else if (h.startsWith('deleted file mode')) f.status = 'D';
    else if (h.startsWith('Binary files') || h === 'GIT binary patch') f.binary = true;
  }
  if (!f.path) f.path = f.oldPath;
  f.notes = f.header.filter((h) =>
    /^(old mode|new mode|similarity index|Binary files|File is too large)/.test(h));
}

function codeSpan(l) {
  const prefix = l.marks ?? (l.t === '\\' ? '\\ ' : l.t === ' ' ? ' ' : l.t);
  if (!l.words) return el('span', { class: 'code', text: prefix + l.text });
  return el('span', { class: 'code' }, prefix,
    ...l.words.map(([t, changed]) => (changed ? el('span', { class: 'wd', text: t }) : t)));
}

// ---------- word-level highlighting ----------

const TOKEN_RE = /\w+|\s+|[^\w\s]/gu;

/** Longest common subsequence of two token lists, as flags per token. */
function lcsFlags(a, b) {
  const n = a.length, m = b.length;
  const dp = new Int32Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * (m + 1) + j] = a[i] === b[j]
        ? dp[(i + 1) * (m + 1) + j + 1] + 1
        : Math.max(dp[(i + 1) * (m + 1) + j], dp[i * (m + 1) + j + 1]);
    }
  }
  const keepA = new Array(n).fill(false), keepB = new Array(m).fill(false);
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { keepA[i++] = true; keepB[j++] = true; }
    else if (dp[(i + 1) * (m + 1) + j] >= dp[i * (m + 1) + j + 1]) i++;
    else j++;
  }
  return [keepA, keepB];
}

function segments(tokens, keep) {
  const out = [];
  tokens.forEach((t, k) => {
    const changed = !keep[k];
    const last = out[out.length - 1];
    if (last && last[1] === changed) last[0] += t;
    else out.push([t, changed]);
  });
  return out;
}

/**
 * Pair each run of removed lines with the added lines that follow it, line
 * by line, and mark the words that differ. Pairs that share too little are
 * left plain, since highlighting everything says nothing.
 */
function markWords(hunk) {
  const L = hunk.lines;
  for (let i = 0; i < L.length;) {
    if (L[i].t !== '-') { i++; continue; }
    let d = i;
    while (d < L.length && L[d].t === '-') d++;
    let a = d;
    while (a < L.length && L[a].t === '+') a++;
    const dels = L.slice(i, d), adds = L.slice(d, a);
    if (adds.length && dels.length <= 40 && adds.length <= 40) {
      for (let k = 0; k < Math.min(dels.length, adds.length); k++) {
        const x = dels[k], y = adds[k];
        if (x.text.length > 1000 || y.text.length > 1000) continue;
        const tx = x.text.match(TOKEN_RE) || [], ty = y.text.match(TOKEN_RE) || [];
        if (tx.length * ty.length > 60000) continue;
        const [kx, ky] = lcsFlags(tx, ty);
        const same = tx.reduce((s, t, n) => s + (kx[n] ? t.length : 0), 0);
        if (same < 0.35 * Math.max(x.text.length, y.text.length)) continue;
        x.words = segments(tx, kx);
        y.words = segments(ty, ky);
      }
    }
    i = a > d ? a : d;
  }
}

// ---------- view mode: side by side (default) or one column ----------

export function diffMode() {
  try { return localStorage.getItem('canopy-diff-mode') || 'split'; } catch { return 'split'; }
}

/** A small "Side by side | Inline" switch; onChange re-renders the diff. */
export function diffModeToggle(onChange) {
  const wrap = el('span', { class: 'seg-ctl mini', title: t('Diff layout') });
  const set = (m) => {
    try { localStorage.setItem('canopy-diff-mode', m); } catch { /* ignore */ }
    onChange(m);
  };
  for (const [m, label] of [['split', t('Side by side')], ['inline', t('Inline')]]) {
    wrap.append(el('button', { class: diffMode() === m ? 'on' : '', onclick: (e) => { e.stopPropagation(); set(m); } }, label));
  }
  return wrap;
}

/**
 * Render parsed files into container.
 * opts.interactive: { actions(file, hunkIdx, selection) -> [{label, run}] }
 *   selection is {hunk, lines:Set} for the file, managed here.
 * opts.fileHeader(file) -> extra nodes for the file header.
 */
export function renderDiff(container, files, opts = {}) {
  container.replaceChildren();
  const root = el('div', { class: 'diff' + (opts.interactive ? ' interactive' : '') });
  container.append(root);
  if (!files.length) {
    root.append(el('div', { class: 'empty', text: opts.emptyText || t('No changes.') }));
    return root;
  }
  const limit = opts.limit || FIRST_LINES;
  const unfolded = opts.unfolded || new Set();
  const again = (more) => {
    const top = container.scrollTop;
    renderDiff(container, files, { ...opts, ...more });
    container.scrollTop = top;
  };
  let budget = limit;
  let hidden = 0; // lines not drawn
  files.forEach((f, fi) => {
    const fileEl = el('div', { class: 'dfile', dataset: { path: f.path } });
    const label = f.oldPath && f.oldPath !== f.path && f.status !== 'A' && f.status !== 'D'
      ? `${f.oldPath} → ${f.path}` : f.path;
    const revs = opts.revs ? opts.revs(f) : null;
    if (revs && f.status !== 'D' && isDataFile(f.path)) setTimeout(() => lintFile(fileEl, f.path, revs.new));
    if (!opts.hideFileHeader) {
      fileEl.append(el('div', { class: 'dfile-head' },
        el('span', { class: 'st st-' + f.status, text: f.status }),
        el('span', { class: 'path', title: label, text: label }),
        opts.preview !== undefined && isMarkdown(f.path) && f.status !== 'D'
          ? el('button', { class: 'small', title: t('Show the file rendered'), onclick: () => previewDialog(f.path, opts.preview, opts.onLink) }, t('Preview')) : null,
        revs && f.status !== 'D' && maybeSpec(f)
          ? el('button', { class: 'small', title: t('Endpoints and API changes of this spec'), onclick: () => specDialog({ path: f.path, oldPath: f.oldPath, oldRev: f.status === 'A' ? null : revs.old, newRev: revs.new }) }, t('API')) : null,
        ...(opts.fileHeader ? opts.fileHeader(f, fi) : [])));
    }
    if (revs && isImage(f.path)) {
      fileEl.append(imageDiff(f, revs));
      if (f.binary || !f.hunks.length) { root.append(fileEl); return; }
    }
    for (const n of f.notes) fileEl.append(el('div', { class: 'dfile-meta', text: n }));
    if (!f.hunks.length && !f.notes.length) {
      fileEl.append(el('div', { class: 'dfile-meta', text: f.status === 'A' ? t('Empty file') : t('No content changes') }));
    }
    const size = f.hunks.reduce((n, h) => n + h.lines.length, 0);
    if (GENERATED.test(f.path) && size > 40 && !unfolded.has(f.path)) {
      fileEl.append(el('div', { class: 'dfile-meta fold' },
        el('span', { text: tn(size, 'Generated file, {n} changed line folded.', 'Generated file, {n} changed lines folded.') + ' ' }),
        el('button', { class: 'small', onclick: () => again({ unfolded: new Set([...unfolded, f.path]) }) }, t('Show changes'))));
      root.append(fileEl);
      return;
    }
    if (budget <= 0) {
      hidden += size;
      fileEl.append(el('div', { class: 'dfile-meta', text: tn(size, '{n} changed line not shown yet.', '{n} changed lines not shown yet.') }));
      root.append(fileEl);
      return;
    }
    const sel = { hunk: -1, lines: new Set() };
    root.addEventListener('selend', () => { sel.dragging = false; });
    const hunkEls = [];

    const refreshHunkButtons = () => {
      if (!opts.interactive) return;
      hunkEls.forEach(({ bar }, hi) => {
        bar.querySelectorAll('button').forEach((b) => b.remove());
        const picked = sel.hunk === hi ? [...sel.lines].sort((a, b) => a - b) : null;
        for (const a of opts.interactive.actions(f, hi, picked && picked.length ? picked : null)) {
          bar.append(el('button', { class: 'small' + (a.danger ? ' danger' : ''), title: a.title || '', onclick: a.run }, a.label));
        }
      });
    };
    const paint = () => {
      hunkEls.forEach(({ rows }, hi) => rows.forEach((r, li) => {
        if (r) r.classList.toggle('picked', sel.hunk === hi && sel.lines.has(li));
      }));
      refreshHunkButtons();
    };

    const split = (opts.mode || diffMode()) === 'split';
    f.hunks.forEach((h, hi) => {
      if (budget <= 0) { hidden += h.lines.length; return; }
      if (!h.combined) markWords(h);
      const bar = el('div', { class: 'hunk-head' }, el('span', { class: 'htext', title: h.header, text: h.header }));
      fileEl.append(bar);
      const rows = [];
      // a changed line (or its half of a side-by-side row) can be picked
      const pickable = (node, li) => {
        rows[li] = node;
        if (!opts.interactive) return;
        node.addEventListener('mousedown', (e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          if (sel.hunk !== hi) { sel.hunk = hi; sel.lines.clear(); }
          if (e.shiftKey && sel.anchor !== undefined) {
            const [a, b] = [Math.min(sel.anchor, li), Math.max(sel.anchor, li)];
            for (let k = a; k <= b; k++) if (rows[k]) sel.lines.add(k);
          } else {
            sel.dragAdd = !sel.lines.has(li);
            sel.anchor = li;
            sel.dragging = true;
            sel.dragAdd ? sel.lines.add(li) : sel.lines.delete(li);
          }
          paint();
        });
        node.addEventListener('mouseenter', () => {
          if (!sel.dragging || sel.hunk !== hi) return;
          const [a, b] = [Math.min(sel.anchor, li), Math.max(sel.anchor, li)];
          for (let k = a; k <= b; k++) if (rows[k]) sel.dragAdd ? sel.lines.add(k) : sel.lines.delete(k);
          paint();
        });
      };
      if (!split || h.combined) {
        for (const [li, l] of h.lines.entries()) {
          if (budget-- <= 0) { hidden += h.lines.length - li; break; }
          const cls = l.t === '+' ? 'add' : l.t === '-' ? 'del' : l.t === '\\' ? 'nonl' : 'ctx';
          const row = el('div', { class: 'dl ' + cls },
            el('span', { class: 'ln', text: l.o ?? '' }),
            el('span', { class: 'ln', text: l.n ?? '' }),
            codeSpan(l));
          if (l.t === '+' || l.t === '-') pickable(row, li);
          fileEl.append(row);
        }
      } else {
        // side by side: old on the left, new on the right; a run of removed
        // lines is paired with the added lines that follow it
        const L = h.lines;
        const half = (l, li, side) => {
          if (!l) return el('div', { class: 'sh blank' }, el('span', { class: 'ln' }), el('span', { class: 'code' }));
          const cls = l.t === '+' ? 'add' : l.t === '-' ? 'del' : 'ctx';
          const node = el('div', { class: 'sh ' + cls },
            el('span', { class: 'ln', text: side === 'l' ? (l.o ?? '') : (l.n ?? '') }),
            codeSpan({ ...l, marks: '' }));
          if (l.t === '+' || l.t === '-') pickable(node, li);
          return node;
        };
        for (let i = 0; i < L.length;) {
          if (budget-- <= 0) { hidden += L.length - i; break; }
          const l = L[i];
          if (l.t === '\\') { fileEl.append(el('div', { class: 'dl nonl' }, el('span', { class: 'code', text: '\\ ' + l.text }))); i++; continue; }
          if (l.t === ' ') { fileEl.append(el('div', { class: 'srow' }, half(l, i, 'l'), half(l, i, 'r'))); i++; continue; }
          const dels = [], adds = [];
          while (i < L.length && L[i].t === '-') { dels.push(i); i++; if (L[i]?.t === '\\') i++; }
          while (i < L.length && L[i].t === '+') { adds.push(i); i++; if (L[i]?.t === '\\') i++; }
          // each row counts against the budget, not the whole run
          const n = Math.max(dels.length, adds.length);
          const shown = Math.min(n, budget + 1);
          for (let k = 0; k < shown; k++) {
            const d = dels[k], a = adds[k];
            fileEl.append(el('div', { class: 'srow' },
              d !== undefined ? half(L[d], d, 'l') : half(null),
              a !== undefined ? half(L[a], a, 'r') : half(null)));
          }
          budget -= shown - 1;
          if (shown < n) { hidden += Math.max(0, dels.length - shown) + Math.max(0, adds.length - shown) + (L.length - i); budget = 0; break; }
        }
      }
      hunkEls.push({ bar, rows });
    });
    refreshHunkButtons();
    root.append(fileEl);
  });
  if (hidden > 0) {
    root.append(el('div', { class: 'diff-more' },
      el('span', { class: 'muted', text: tn(hidden, '{n} more changed line.', '{n} more changed lines.') + ' ' }),
      el('button', { class: 'small', onclick: () => again({ limit: limit + MORE_LINES }) }, tn(Math.min(hidden, MORE_LINES), 'Show {n} more', 'Show {n} more')),
      hidden > MORE_LINES ? el('button', { class: 'small', onclick: () => again({ limit: Infinity }) }, t('Show all')) : null));
  }
  return root;
}

// A drag selection ends wherever the mouse button is released.
document.addEventListener('mouseup', () => {
  document.querySelectorAll('.diff.interactive').forEach((d) => d.dispatchEvent(new Event('selend')));
});
