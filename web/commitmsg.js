// The commit box's Message menu: copy an earlier message, use or save a
// template. Templates may use {branch} and {ticket} (e.g. ABC-123 from
// feature/ABC-123-login).
import { api, el, menuBelow, dialog, confirm, toast, toastError } from './util.js';
import { t } from './i18n.js';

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
  try { [msgs, tpl] = await Promise.all([api('messages'), api('templates')]); } catch (e) { return toastError(e); }

  const use = async (text) => {
    const cur = box.value.trim();
    if (cur && cur !== text.trim() && !(await confirm(t('Replace message'), t('Replace the message you wrote?'), t('Replace'), false))) return;
    changes.setMessage(text);
  };
  const items = [{ header: t('Earlier messages') }];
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
