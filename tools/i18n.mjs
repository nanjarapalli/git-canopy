// Collects the texts to translate and checks the translation files.
//   node tools/i18n.mjs                 summary: missing and unused per language
//   node tools/i18n.mjs keys web        all web texts as JSON (plurals as "one|other")
//   node tools/i18n.mjs keys vscode     all VS Code extension texts as JSON
//   node tools/i18n.mjs missing de web  the web texts web/locales/de.json lacks
import fs from 'fs';
import path from 'path';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const LANGS = ['de', 'es', 'fr', 'it', 'pt-BR', 'ja', 'ko', 'zh-CN'];
const str = `(['"])((?:\\\\.|(?!\\1)[^\\\\])*)\\1`;
const unescape = (s) => s.replace(/\\(.)/g, (m, c) => ({ n: '\n', t: '\t' }[c] ?? c));
const html = (s) => s.replace(/&#10;/g, '\n').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function jsKeys(file, fn) {
  const src = fs.readFileSync(file, 'utf8');
  const keys = [];
  for (const m of src.matchAll(new RegExp(`(?<![\\w.$])${fn}\\(\\s*${str}`, 'g'))) keys.push(unescape(m[2]));
  if (fn === 't') {
    for (const m of src.matchAll(new RegExp(`(?<![\\w.$])tn\\([^'"]*?${str}\\s*,\\s*${str.replace(/\\1/g, '\\3')}`, 'g'))) {
      keys.push(unescape(m[2]) + '|' + unescape(m[4]));
    }
  }
  return keys;
}

function webKeys() {
  const dir = path.join(root, 'web');
  const keys = [];
  for (const f of fs.readdirSync(dir).filter((f) => f.endsWith('.js') && f !== 'i18n.js')) keys.push(...jsKeys(path.join(dir, f), 't'));
  const page = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
  for (const m of page.matchAll(/<\w+[^>]*\sdata-t(?:="([^"]*)")?[^>]*>([^<]*)</g)) keys.push(html(m[1] || m[2].trim()));
  for (const m of page.matchAll(/\s(?:title|placeholder|aria-label)="([^"]*)"/g)) keys.push(html(m[1]));
  keys.push('Ctrl', 'Shift'); // key names, see keys() in i18n.js
  return [...new Set(keys.filter(Boolean))].sort();
}

const vscodeKeys = () => [...new Set(jsKeys(path.join(root, 'vscode/extension.js'), 'L'))].sort();

const file = (lang, part) => (part === 'web'
  ? path.join(root, 'web/locales', lang + '.json')
  : path.join(root, 'vscode/l10n', `bundle.l10n.${lang.toLowerCase()}.json`));
const load = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {});

const [cmd, a, b] = process.argv.slice(2);
const keysOf = (part) => (part === 'vscode' ? vscodeKeys() : webKeys());
if (cmd === 'keys') {
  console.log(JSON.stringify(keysOf(a || 'web'), null, 1));
} else if (cmd === 'missing') {
  const have = load(file(a, b || 'web'));
  console.log(JSON.stringify(keysOf(b || 'web').filter((k) => !have[k]), null, 1));
} else {
  let bad = 0;
  for (const part of ['web', 'vscode']) {
    const keys = keysOf(part);
    console.log(`${part}: ${keys.length} texts`);
    for (const lang of LANGS) {
      const have = load(file(lang, part));
      const missing = keys.filter((k) => !have[k]);
      const unused = Object.keys(have).filter((k) => !keys.includes(k));
      // placeholders must survive translation
      const broken = keys.filter((k) => have[k]).filter((k) => {
        const want = (k.match(/\{\w+\}/g) || []).sort().join();
        const vals = typeof have[k] === 'string' ? [have[k]] : Object.values(have[k]);
        return vals.some((v) => !k.includes('|') && (v.match(/\{\w+\}/g) || []).sort().join() !== want);
      });
      bad += missing.length + broken.length;
      console.log(`  ${lang.padEnd(6)} missing ${missing.length}, unused ${unused.length}, broken placeholders ${broken.length}${broken.length ? ': ' + broken.slice(0, 3).join(' · ') : ''}`);
    }
  }
  process.exit(bad ? 1 : 0);
}
