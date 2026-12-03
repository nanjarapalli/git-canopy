// The commit box's Message menu: copy an earlier message, use or save a
// template. Templates may use {branch} and {ticket} (e.g. ABC-123 from
// feature/ABC-123-login).
import { api, qs, el, $, menuBelow, dialog, confirm, toast, toastError, embedded } from './util.js';
import { t, tn } from './i18n.js';

const subject = (m) => m.split('\n')[0];

/** The ticket in a branch name: ABC-123, or #123 for 123-fix-login. */
export function ticketOf(branch) {
  const jira = branch.match(/[A-Z][A-Z0-9]+-\d+/);
  if (jira) return jira[0];
  const num = branch.match(/(?:^|\/)(\d+)(?:[-_]|$)/);
  return num ? '#' + num[1] : '';
}

export function fillTemplate(text, branch) {
  return text.replace(/\{branch\}/g, branch).replace(/\{ticket\}/g, ticketOf(branch));
}

export async function messageMenu(button, changes) {
  const box = changes.msg;
  const branch = changes.app.info.branch || '';
  let msgs = { messages: [] };
  let tpl = { saved: [] };
  let ai = null;
  try { [msgs, tpl, ai] = await Promise.all([api('messages'), api('templates'), api('ai').catch(() => null)]); } catch (e) { return toastError(e); }

  const use = async (text) => {
    const cur = box.value.trim();
    if (cur && cur !== text.trim() && !(await confirm(t('Replace message'), t('Replace the message you wrote?'), t('Replace'), false))) return;
    changes.setMessage(text);
  };
  const items = ai ? [...aiItems(ai, changes)] : [];
  items.push({ header: t('Earlier messages') });
  msgs.messages.forEach((m, i) => items.push({
    label: i === 0 ? t('Last commit: {subject}', { subject: subject(m.message) }) : subject(m.message),
    hint: m.hash,
    action: () => use(m.message),
  }));
  if (!msgs.messages.length) items.push({ label: t('No commits yet'), disabled: true, action: () => {} });
  items.push({ header: t('Templates') });
  for (const x of tpl.saved) items.push({ label: x.name, action: () => use(fillTemplate(x.text, branch)) });
  if (tpl.git) items.push({ label: t('{name} (git config)', { name: tpl.git.name }), action: () => use(fillTemplate(tpl.git.text, branch)) });
  if (!tpl.saved.length && !tpl.git) items.push({ label: t('No templates yet'), disabled: true, action: () => {} });
  items.push('-',
    { label: t('Save message as template…'), disabled: !box.value.trim(), action: () => saveTemplate(box.value, tpl.saved) },
    tpl.saved.length ? { label: t('Delete a template…'), action: () => deleteTemplate(tpl.saved) } : null);
  menuBelow(button, items);
}

async function saveTemplate(text, saved) {
  const v = await dialog({
    title: t('Save as template'),
    text: t('Use {branch} and {ticket} to fill in the branch and its ticket, e.g. ABC-123.'),
    fields: [{ name: 'name', label: t('Name'), placeholder: t('e.g. Bug fix') }],
    ok: t('Save'),
  });
  if (!v || !v.name.trim()) return;
  if (saved.some((x) => x.name === v.name.trim()) && !(await confirm(t('Replace template'), t('Replace the template {name}?', { name: v.name.trim() }), t('Replace'), false))) return;
  try {
    await api('templates', { name: v.name, text });
    toast(t('Saved template {name}', { name: v.name.trim() }));
  } catch (e) { toastError(e); }
}

async function deleteTemplate(saved) {
  const sel = el('select', null, ...saved.map((x) => el('option', { value: x.name, text: x.name })));
  const v = await dialog({ title: t('Delete a template'), body: el('label', { class: 'field' }, el('span', { text: t('Template') }), sel), ok: t('Delete'), danger: true });
  if (!v) return;
  try {
    await api('templates', { name: sel.value, delete: true });
    toast(t('Deleted template {name}', { name: sel.value }));
  } catch (e) { toastError(e); }
}

// ---------- AI ----------

let reqId = 0;
/** Ask the editor (VS Code) to run its language model; null when not embedded. */
function editorAI(msg, timeout) {
  if (!embedded || window.parent === window) return Promise.resolve(null);
  const id = ++reqId;
  return new Promise((resolve) => {
    const done = (v) => { removeEventListener('message', on); clearTimeout(timer); resolve(v); };
    const on = (e) => { if (e.source === window.parent && e.data?.type === 'canopy-ai-result' && e.data.id === id) done(e.data); };
    const timer = setTimeout(() => done(null), timeout);
    addEventListener('message', on);
    window.parent.postMessage({ type: 'canopy-ai', id, ...msg }, '*');
  });
}

const editorModels = async () => (await editorAI({ list: true }, 3000))?.models || [];

/** Where AI help comes from: { kind: 'editor'|'canopy', name } or null. */
export async function aiSource(status) {
  if (status.source === '' || status.source === 'editor') {
    const models = await editorModels();
    if (models.length) return { kind: 'editor', id: 'editor', name: t('{model} in VS Code', { model: models[0] }) };
    if (status.source === 'editor') return null;
  }
  if (status.use === 'ollama') {
    return { kind: 'canopy', id: status.useId, name: status.ollamaLocal ? t('{model} in Ollama on this computer', { model: status.ollamaModel }) : t('{model} in Ollama at {host}', { model: status.ollamaModel, host: status.ollamaHost }) };
  }
  if (status.use === 'claude') return { kind: 'canopy', id: 'claude', name: `Claude (${status.model})` };
  return null;
}

/** Choose where AI help comes from, and the Ollama model. */
export async function aiSettings() {
  let status;
  try { status = await api('ai'); } catch (e) { return toastError(e); }
  const editor = embedded ? await editorModels() : [];
  const opt = (value, text, ok) => el('option', { value, text: ok ? text : t('{name} (not available)', { name: text }) });
  const ollamaOpt = opt('ollama', 'Ollama', status.ollamaModels.length);
  const source = el('select', null,
    opt('', t('Automatic'), true),
    embedded ? opt('editor', t('VS Code language model'), editor.length) : null,
    ollamaOpt,
    opt('claude', 'Claude', status.claude));
  source.value = status.source || '';
  const host = el('input', { type: 'text', spellcheck: 'false', placeholder: t('This computer (127.0.0.1:11434)') });
  host.value = status.ollamaSet || '';
  const model = el('select');
  const note = el('p', { class: 'muted' });
  const showModels = (models, chosen, where) => {
    model.replaceChildren(...models.map((m) => el('option', { value: m, text: m })));
    model.value = models.includes(chosen) ? chosen : models[0] || '';
    model.disabled = !models.length;
    ollamaOpt.text = models.length ? 'Ollama' : t('{name} (not available)', { name: 'Ollama' });
    note.textContent = !models.length ? t('Install Ollama from ollama.com and pull a model, e.g.: ollama pull llama3.2')
      : where.local ? t('Automatic uses VS Code\'s model in VS Code, then Ollama, then Claude.')
      : t('Ollama at {host} is on another computer: your changes go over the network, unencrypted unless the address starts with https.', { host: where.host });
  };
  showModels(status.ollamaModels, status.ollamaModel, { local: status.ollamaLocal, host: status.ollamaHost });
  const check = el('button', { type: 'button', class: 'small' }, t('Check'));
  check.onclick = async () => {
    check.disabled = true;
    try {
      const r = await api('ai/ollama?' + qs({ host: host.value }));
      showModels(r.models, model.value, r);
      toast(tn(r.models.length, 'Ollama at {host}: {n} model', 'Ollama at {host}: {n} models', { host: r.host }));
    } catch (e) {
      showModels([], '', {});
      note.textContent = e.message;
    }
    check.disabled = false;
  };
  const v = await dialog({
    title: t('AI settings'),
    body: el('div', { class: 'opts' },
      el('label', { class: 'field' }, el('span', { text: t('Use') }), source),
      el('label', { class: 'field' }, el('span', { text: t('Ollama address') }), el('span', { class: 'ai-host' }, host, check)),
      el('label', { class: 'field' }, el('span', { text: t('Ollama model') }), model),
      note),
    ok: t('Save'),
  });
  if (!v) return;
  try {
    await api('ai/settings', { source: source.value, ollamaHost: host.value, ollama: model.value || '' });
    toast(t('AI settings saved'));
  } catch (e) { toastError(e); }
}

/** Menu items for AI help in the Message menu. */
export function aiItems(status, changes) {
  if (status.off) {
    return [{ header: t('AI') }, { label: t('Turn AI on for this repository'), action: () => api('ai/settings', { off: false }).then(() => toast(t('AI is on for this repository'))) }];
  }
  return [{ header: t('AI') },
    { label: t('Suggest a message'), action: () => suggestMessage(changes) },
    { label: t('AI settings…'), action: () => aiSettings() },
    status.agreed?.length ? { label: t('Turn AI off for this repository'), action: () => api('ai/settings', { off: true }).then(() => toast(t('AI is off for this repository'))) } : null];
}

let busy = false;
export async function suggestMessage(changes) {
  if (busy) return;
  let status;
  try { status = await api('ai'); } catch (e) { return toastError(e); }
  if (status.off) return toast(t('AI is off for this repository'), 'error');
  const src = await aiSource(status);
  if (!src) {
    return dialog({
      title: t('Set up AI help'),
      body: el('div', { class: 'ai-setup' },
        el('p', { text: t('canopy uses an AI you already have and never stores a key. Any one of these works:') }),
        el('ul', null,
          el('li', { text: t('In VS Code: a language model such as GitHub Copilot.') }),
          el('li', { text: t('Ollama: install it from ollama.com and pull a model, e.g. llama3.2.') }),
          el('li', { text: t('Claude: set ANTHROPIC_API_KEY, or run "ant auth login", then start canopy again.') }))),
      ok: t('Close'), cancel: null,
    });
  }
  if (!(status.agreed || []).includes(src.id)) {
    const ok = await dialog({
      title: t('Turn on AI help?'),
      text: t('Only when you ask, canopy sends the diff to commit, the branch name and the last 10 commit summaries to {source}. You can turn it off per repository.', { source: src.name }),
      ok: t('Turn on'),
    });
    if (!ok) return;
    try { await api('ai/settings', { consent: src.id }); } catch (e) { return toastError(e); }
  }
  const btn = $('#msg-btn');
  const label = btn.firstChild.textContent;
  busy = true;
  btn.disabled = true;
  btn.firstChild.textContent = t('Writing…');
  try {
    const req = { draft: fillTemplate(changes.msg.value, changes.app.info.branch || ''), amend: $('#amend').checked };
    let message;
    let cut = false;
    if (src.kind === 'editor') {
      const p = await api('ai/prompt', req);
      cut = p.cut;
      const r = await editorAI({ system: p.system, user: p.user }, 120000);
      if (!r) throw new Error(t('VS Code did not answer.'));
      if (r.error) throw new Error(r.error);
      message = r.text;
    } else {
      const r = await api('ai/commit', req);
      message = r.message;
      cut = r.cut;
    }
    if (!message) throw new Error(t('The AI returned no message.'));
    changes.setMessage(message);
    toast(cut ? t('Suggested by {source}. The change is very large: it saw only the first part.', { source: src.name })
      : t('Suggested by {source}. Check it before you commit.', { source: src.name }));
  } catch (e) {
    toastError(e);
  } finally {
    busy = false;
    btn.disabled = false;
    btn.firstChild.textContent = label;
  }
}
