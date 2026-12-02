// Translations. The English text is the key: t('Push') looks it up in
// locales/<lang>.json and falls back to English. Keys must be plain string
// literals so tools/i18n.mjs can collect them.
//   t('Commit {n} files to {branch}', { n, branch })
//   tn(n, '{n} file', '{n} files')   plural: the JSON value is
//   { "one": "…", "other": "…" } (or few/many for languages that need them)

export const LANGUAGES = {
  en: 'English',
  de: 'Deutsch',
  es: 'Español',
  fr: 'Français',
  it: 'Italiano',
  'pt-BR': 'Português (Brasil)',
  ja: '日本語',
  ko: '한국어',
  'zh-CN': '简体中文',
};
const KEY = 'canopy-lang';

export let lang = 'en';
let dict = {};
let plural = new Intl.PluralRules('en');

/** The language to use: chosen in canopy, from the editor, or the browser's. */
function wanted() {
  const pick = (code) => {
    if (!code) return '';
    if (LANGUAGES[code]) return code;
    const c = code.toLowerCase();
    if (c.startsWith('pt')) return 'pt-BR';
    if (c.startsWith('zh')) return 'zh-CN';
    const base = c.split(/[-_]/)[0];
    return LANGUAGES[base] ? base : '';
  };
  let saved = '';
  try { saved = localStorage.getItem(KEY) || ''; } catch { /* ignore */ }
  if (saved) return pick(saved) || 'en';
  let host = new URLSearchParams(location.search).get('lang') || '';
  try {
    if (host) sessionStorage.setItem(KEY, host);
    else host = sessionStorage.getItem(KEY) || '';
  } catch { /* ignore */ }
  for (const c of [host, ...(navigator.languages || [navigator.language])]) {
    const p = pick(c);
    if (p) return p;
  }
  return 'en';
}

/** Load the language before the app's modules run. */
export async function loadLanguage() {
  lang = wanted();
  document.documentElement.lang = lang;
  plural = new Intl.PluralRules(lang);
  if (lang === 'en') return;
  try {
    const res = await fetch(`locales/${lang}.json`);
    if (res.ok) dict = await res.json();
  } catch { /* stay in English */ }
}

/** Choose a language ('' = automatic) and reload. */
export function setLanguage(code) {
  try {
    if (code) localStorage.setItem(KEY, code);
    else localStorage.removeItem(KEY);
  } catch { /* ignore */ }
  location.reload();
}

/** The language chosen in canopy, or '' when automatic. */
export function chosenLanguage() {
  try { return localStorage.getItem(KEY) || ''; } catch { return ''; }
}

const fill = (s, p) => (p ? s.replace(/\{(\w+)\}/g, (m, k) => (p[k] ?? m)) : s);

/** Translate a text; {name} parts are filled from params. */
export function t(text, params) {
  const v = dict[text];
  return fill(typeof v === 'string' && v ? v : text, params);
}

/** Translate a count: tn(3, '{n} file', '{n} files'). */
export function tn(n, one, other, params) {
  const v = dict[one + '|' + other];
  let s;
  if (v && typeof v === 'object') s = v[plural.select(n)] || v.other;
  if (!s) s = n === 1 ? one : other;
  return fill(s, { n, ...params });
}

/** Key names in a shortcut, e.g. 'Ctrl+O' → 'Strg+O' in German. */
export const keys = (s) => s.replace(/\b(Ctrl|Shift)\b/g, (k) => t(k));

/** Translate the static page: text of [data-t] elements, and every title,
 * placeholder and aria-label. */
export function translatePage(root = document) {
  if (lang === 'en') return;
  for (const e of root.querySelectorAll('[data-t]')) e.textContent = t(e.dataset.t || e.textContent.trim());
  for (const e of root.querySelectorAll('kbd')) e.textContent = keys(e.textContent);
  for (const a of ['title', 'placeholder', 'aria-label']) {
    for (const e of root.querySelectorAll(`[${a}]`)) e.setAttribute(a, t(e.getAttribute(a)));
  }
}
