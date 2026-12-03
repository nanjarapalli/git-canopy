// A small syntax highlighter for the editor: comments, strings, numbers,
// keywords, types and markup. One regular expression per language; good
// enough to read code, not a parser.

const words = (s) => new Set(s.split(' '));

const STR_D = String.raw`"(?:\\[\s\S]|[^"\\\n])*"?`;
const STR_S = String.raw`'(?:\\[\s\S]|[^'\\\n])*'?`;
const STR_B = String.raw`\`(?:\\[\s\S]|[^\`\\])*\`?`;
const NUM = String.raw`\b(?:0[xX][\da-fA-F_]+|0[bBoO][\d_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?)[a-zA-Z]*\b`;
const SLASH = String.raw`\/\/[^\n]*`;
const BLOCK = String.raw`\/\*[\s\S]*?(?:\*\/|$)`;
const HASH = String.raw`#[^\n]*`;
const ID = String.raw`[A-Za-z_$][\w$]*`;

const JS_KW = words('as async await break case catch class const continue debugger default delete do else enum export extends false finally for from function get if implements import in instanceof interface let new null of package private protected public readonly return set static super switch this throw true try type typeof undefined var void while with yield keyof declare namespace abstract satisfies');
const C_KW = words('abstract as auto bool boolean break byte case catch char class const constexpr continue default delete do double else enum explicit extends extern false final finally float for fn friend fun goto if impl implements import in include inline instanceof int interface internal let long loop match mod move mut namespace new nil null object open operator override package private protected pub public readonly ref return sealed self Self short signed sizeof static struct super switch template this throw throws trait true try typedef typename union unsafe unsigned use using val var virtual void volatile when where while yield define ifdef ifndef endif pragma func guard extension protocol lazy weak string echo function foreach elseif');
const GO_KW = words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil iota any error string int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 uintptr float32 float64 bool byte rune complex64 complex128 append cap close copy delete len make new panic print println recover min max clear');
const PY_KW = words('and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield match case self cls print len range int str float list dict set tuple bool type super isinstance');
const SH_KW = words('if then else elif fi for while until do done case esac in function return local export declare readonly unset shift exit echo set source alias cd test true false');
const RB_KW = words('alias and begin break case class def defined do else elsif end ensure false for if in module next nil not or redo rescue retry return self super then true undef unless until when while yield require attr_accessor attr_reader private protected public puts');
const SQL_KW = words('select from where and or not insert into values update set delete create table drop alter add index primary key foreign references join left right inner outer full on group by order having limit offset as distinct union all null is in like between case when then else end exists default unique view with returning begin commit rollback count sum avg min max asc desc if replace');
const CSS_KW = words('important inherit initial unset none auto');
const JSON_KW = words('true false null');
const YAML_KW = words('true false null yes no on off');

/**
 * Languages: rules is a list of [regex source, class]; class 'id' means an
 * identifier, checked against kw (keywords) and types.
 */
const LANGS = {
  js: { name: 'JavaScript', line: '//', kw: JS_KW, types: true, rules: [[SLASH, 'c'], [BLOCK, 'c'], [STR_B, 's'], [STR_D, 's'], [STR_S, 's'], [NUM, 'n'], [ID, 'id']] },
  ts: { name: 'TypeScript', line: '//', kw: JS_KW, types: true, rules: [[SLASH, 'c'], [BLOCK, 'c'], [STR_B, 's'], [STR_D, 's'], [STR_S, 's'], [NUM, 'n'], [ID, 'id']] },
  go: { name: 'Go', line: '//', kw: GO_KW, types: true, rules: [[SLASH, 'c'], [BLOCK, 'c'], [STR_B, 's'], [STR_D, 's'], [STR_S, 's'], [NUM, 'n'], [ID, 'id']] },
  c: { name: 'C-like', line: '//', kw: C_KW, types: true, rules: [[SLASH, 'c'], [BLOCK, 'c'], [String.raw`^\s*#\s*\w+`, 'k'], [STR_D, 's'], [STR_S, 's'], [NUM, 'n'], [String.raw`@\w+`, 'a'], [ID, 'id']] },
  py: { name: 'Python', line: '#', kw: PY_KW, types: true, rules: [[HASH, 'c'], [String.raw`[rRbBfFuU]{0,2}"""[\s\S]*?(?:"""|$)`, 's'], [String.raw`[rRbBfFuU]{0,2}'''[\s\S]*?(?:'''|$)`, 's'], [String.raw`[rRbBfFuU]{0,2}` + STR_D, 's'], [String.raw`[rRbBfFuU]{0,2}` + STR_S, 's'], [String.raw`@[\w.]+`, 'a'], [NUM, 'n'], [ID, 'id']] },
  rb: { name: 'Ruby', line: '#', kw: RB_KW, types: true, rules: [[HASH, 'c'], [STR_D, 's'], [STR_S, 's'], [String.raw`:\w+`, 'a'], [NUM, 'n'], [ID, 'id']] },
  sh: { name: 'Shell', line: '#', kw: SH_KW, rules: [[HASH, 'c'], [STR_D, 's'], [STR_S, 's'], [String.raw`\$\{?[\w@#?*!-]+\}?`, 'a'], [NUM, 'n'], [ID, 'id']] },
  yaml: { name: 'YAML', line: '#', kw: YAML_KW, rules: [[String.raw`(?:^|\s)#[^\n]*`, 'c'], [String.raw`^[ \t-]*[\w.\/-]+(?=[ \t]*:(?:\s|$))`, 'a'], [STR_D, 's'], [STR_S, 's'], [NUM, 'n'], [String.raw`[&*][\w-]+`, 't'], [ID, 'id']] },
  toml: { name: 'TOML', line: '#', kw: JSON_KW, rules: [[HASH, 'c'], [String.raw`^\s*\[[^\]\n]*\]`, 't'], [String.raw`^\s*[\w.-]+(?=\s*=)`, 'a'], [String.raw`"""[\s\S]*?(?:"""|$)`, 's'], [STR_D, 's'], [STR_S, 's'], [NUM, 'n'], [ID, 'id']] },
  ini: { name: 'Config', line: '#', kw: JSON_KW, rules: [[String.raw`^\s*[#;][^\n]*`, 'c'], [String.raw`^\s*\[[^\]\n]*\]`, 't'], [String.raw`^\s*[\w.-]+(?=\s*[=:])`, 'a'], [STR_D, 's'], [NUM, 'n']] },
  json: { name: 'JSON', kw: JSON_KW, rules: [[SLASH, 'c'], [BLOCK, 'c'], [STR_D + String.raw`(?=\s*:)`, 'a'], [STR_D, 's'], [NUM, 'n'], [ID, 'id']] },
  css: { name: 'CSS', kw: CSS_KW, rules: [[BLOCK, 'c'], [SLASH, 'c'], [STR_D, 's'], [STR_S, 's'], [String.raw`@[\w-]+`, 'k'], [String.raw`#[\da-fA-F]{3,8}\b`, 'n'], [String.raw`-?\b\d+(?:\.\d+)?(?:px|em|rem|%|vh|vw|s|ms|deg|fr|ch)?\b`, 'n'], [String.raw`[\w-]+(?=\s*:[^:{;]*[;}\n])`, 'a'], [String.raw`[.#][\w-]+`, 't'], [String.raw`\$[\w-]+|--[\w-]+`, 'a'], [ID, 'id']] },
  html: { name: 'HTML', block: ['<!--', '-->'], kw: new Set(), rules: [[String.raw`<!--[\s\S]*?(?:-->|$)`, 'c'], [String.raw`<\/?[\w:.-]+|\/?>`, 't'], [String.raw`[\w:@.-]+(?==)`, 'a'], [String.raw`"[^"\n]*"`, 's'], [String.raw`&\w+;`, 'n']] },
  md: { name: 'Markdown', kw: new Set(), rules: [[String.raw`^\`\`\`[\s\S]*?(?:^\`\`\`|$(?![\s\S]))`, 's'], [String.raw`^#{1,6}[ \t][^\n]*`, 'k'], [String.raw`\`[^\`\n]+\``, 's'], [String.raw`\*\*[^*\n]+\*\*|__[^_\n]+__`, 'b'], [String.raw`!?\[[^\]\n]*\]\([^)\n]*\)`, 'a'], [String.raw`^\s*(?:[-*+]|\d+\.)(?=\s)`, 't'], [String.raw`^>[^\n]*`, 'c'], [String.raw`<!--[\s\S]*?(?:-->|$)`, 'c']] },
  sql: { name: 'SQL', line: '--', kw: SQL_KW, nocase: true, rules: [[String.raw`--[^\n]*`, 'c'], [BLOCK, 'c'], [STR_S, 's'], [STR_D, 's'], [NUM, 'n'], [ID, 'id']] },
  docker: { name: 'Dockerfile', line: '#', kw: words('FROM RUN CMD LABEL EXPOSE ENV ADD COPY ENTRYPOINT VOLUME USER WORKDIR ARG ONBUILD STOPSIGNAL HEALTHCHECK SHELL AS'), rules: [[HASH, 'c'], [STR_D, 's'], [STR_S, 's'], [String.raw`\$\{?\w+\}?`, 'a'], [NUM, 'n'], [ID, 'id']] },
  make: { name: 'Makefile', line: '#', kw: words('ifeq ifneq ifdef ifndef else endif include define endef export'), rules: [[HASH, 'c'], [String.raw`^[\w.%/ -]+(?=:(?!=))`, 't'], [String.raw`\$[({][^)}\n]*[)}]|\$[@<^*?]`, 'a'], [STR_D, 's'], [STR_S, 's'], [ID, 'id']] },
  text: { name: 'Plain text', kw: new Set(), rules: [] },
};

const EXT = {
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'ts', tsx: 'ts', mts: 'ts', cts: 'ts', go: 'go',
  c: 'c', h: 'c', cc: 'c', cpp: 'c', hpp: 'c', cxx: 'c', java: 'c', cs: 'c', rs: 'c', kt: 'c', kts: 'c', swift: 'c', php: 'c', scala: 'c', dart: 'c', groovy: 'c', gradle: 'c', m: 'c', zig: 'c',
  py: 'py', pyi: 'py', rb: 'rb', rake: 'rb', gemspec: 'rb', sh: 'sh', bash: 'sh', zsh: 'sh', fish: 'sh', ps1: 'sh', env: 'sh',
  yml: 'yaml', yaml: 'yaml', toml: 'toml', ini: 'ini', cfg: 'ini', conf: 'ini', properties: 'ini', editorconfig: 'ini', gitconfig: 'ini',
  json: 'json', jsonc: 'json', json5: 'json', lock: 'json', webmanifest: 'json', css: 'css', scss: 'css', sass: 'css', less: 'css',
  html: 'html', htm: 'html', xml: 'html', svg: 'html', vue: 'html', svelte: 'html', xhtml: 'html', plist: 'html', csproj: 'html',
  md: 'md', markdown: 'md', mdx: 'md', sql: 'sql', mk: 'make',
};
const NAMES = { dockerfile: 'docker', containerfile: 'docker', makefile: 'make', gnumakefile: 'make', gemfile: 'rb', rakefile: 'rb', '.gitignore': 'sh', '.gitattributes': 'sh', '.dockerignore': 'sh', '.npmrc': 'ini', 'go.mod': 'go', 'go.sum': 'text' };

export function langOf(path) {
  const base = path.split('/').pop().toLowerCase();
  if (NAMES[base]) return NAMES[base];
  if (base.startsWith('dockerfile') || base.endsWith('.dockerfile')) return 'docker';
  if (base.startsWith('.env')) return 'sh';
  const ext = base.includes('.') ? base.split('.').pop() : '';
  return EXT[ext] || 'text';
}

export const langName = (id) => LANGS[id]?.name || id;
/** What starts a line comment, for Ctrl+/; html uses a block. */
export const commentOf = (id) => (LANGS[id]?.line ? [LANGS[id].line, ''] : LANGS[id]?.block || (id === 'css' ? ['/*', '*/'] : null));

const compiled = {};
function regexOf(id) {
  if (!compiled[id]) {
    const l = LANGS[id];
    compiled[id] = l.rules.length ? new RegExp(l.rules.map(([r]) => `(${r})`).join('|'), 'gm') : null;
  }
  return compiled[id];
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };
export const escapeHTML = (s) => s.replace(/[&<>]/g, (c) => ESC[c]);

/** Highlighted HTML for text in language id. */
export function highlight(text, id) {
  const l = LANGS[id] || LANGS.text;
  const re = regexOf(id);
  if (!re) return escapeHTML(text);
  let out = '';
  let last = 0;
  re.lastIndex = 0;
  let m;
  while ((m = re.exec(text))) {
    if (!m[0]) { re.lastIndex++; continue; }
    const g = m.findIndex((v, i) => i > 0 && v !== undefined);
    let cls = l.rules[g - 1][1];
    const tok = m[0];
    if (cls === 'id') {
      const w = l.nocase ? tok.toLowerCase() : tok;
      if (l.kw.has(w)) cls = 'k';
      else if (text[m.index + tok.length] === '(') cls = 'f';
      else if (l.types && /^[A-Z][a-z]/.test(tok)) cls = 't';
      else cls = '';
    }
    out += escapeHTML(text.slice(last, m.index));
    out += cls ? `<span class="h${cls}">${escapeHTML(tok)}</span>` : escapeHTML(tok);
    last = m.index + tok.length;
  }
  return out + escapeHTML(text.slice(last));
}
