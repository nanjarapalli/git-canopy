// canopy for VS Code: starts the canopy program for a folder and shows its
// UI in an editor tab. The program ships in bin/ (one per platform).
const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

// Texts in VS Code's language (l10n/bundle.l10n.<lang>.json); {0}, {1} are filled in.
const L = (text, ...args) => vscode.l10n.t(text, ...args);
const RELEASES = process.env.CANOPY_UPDATE_URL || 'https://api.github.com/repos/nanjarapalli/gitcanopy/releases/latest';
const DAY = 24 * 60 * 60 * 1000;

const open = new Map(); // folder -> { panel, proc }
let browserProcs = [];

function binary(ctx) {
  const name = process.platform === 'win32' ? 'git-canopy.exe' : 'git-canopy';
  const p = path.join(ctx.extensionPath, 'bin', name);
  if (!fs.existsSync(p)) return null;
  if (process.platform !== 'win32') {
    try { fs.chmodSync(p, 0o755); } catch { /* read-only install */ }
  }
  return p;
}

/** Start canopy and wait for the URL it prints. */
function start(bin, folder, extra = []) {
  return new Promise((resolve, reject) => {
    const args = ['--no-browser', '--managed', ...extra];
    if (folder) args.push(folder);
    const proc = cp.spawn(bin, args, { cwd: folder || undefined, windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => { proc.kill(); reject(new Error('canopy did not start in time')); }, 30000);
    proc.stdout.on('data', (d) => {
      out += d;
      const m = /Open: (http\S+)/.exec(out);
      if (m) { clearTimeout(timer); resolve({ proc, url: m[1] }); }
    });
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('exit', () => { clearTimeout(timer); reject(new Error(err.trim() || 'canopy stopped')); });
    proc.on('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

const isLocal = (uri) => ['localhost', '127.0.0.1', '[::1]'].includes(uri.authority.split(':')[0].toLowerCase()) ||
  /^\[?::1\]?$/.test(uri.authority.replace(/:\d+$/, ''));

/**
 * Start canopy and get an address the editor can reach (port forwarded).
 * canopy stops by itself once its page is gone, even if the editor crashes.
 */
async function serve(bin, folder) {
  const extra = [];
  let s = await start(bin, folder, extra);
  let ext = await vscode.env.asExternalUri(vscode.Uri.parse(s.url));
  if (!isLocal(ext)) {
    // forwarded to another host name (e.g. a browser-based editor): restart
    // on the same port and accept that host; the token still guards the API
    const port = new URL(s.url).port;
    s.proc.kill();
    s = await start(bin, folder, [...extra, '--port', port, '--any-host']);
    ext = await vscode.env.asExternalUri(vscode.Uri.parse(s.url));
  }
  return { proc: s.proc, url: ext.toString(true) };
}

function themeKind() {
  const k = vscode.window.activeColorTheme.kind;
  return k === vscode.ColorThemeKind.Light || k === vscode.ColorThemeKind.HighContrastLight ? 'light' : 'dark';
}

/** The folder to open: from the Source Control view, the active editor, or a pick. */
async function pickFolder(arg) {
  if (arg?.rootUri?.fsPath) return arg.rootUri.fsPath;
  if (arg instanceof vscode.Uri) return arg.fsPath;
  const folders = vscode.workspace.workspaceFolders || [];
  const active = vscode.window.activeTextEditor?.document.uri;
  const inActive = active && vscode.workspace.getWorkspaceFolder(active);
  if (inActive) return inActive.uri.fsPath;
  if (folders.length <= 1) return folders[0]?.uri.fsPath;
  const pick = await vscode.window.showQuickPick(folders.map((f) => ({ label: f.name, description: f.uri.fsPath, f })), { placeHolder: L('Open canopy for…') });
  return pick?.f.uri.fsPath;
}

function html(webview, src) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const origin = new URL(src).origin;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${origin}; script-src 'nonce-${nonce}'; style-src 'unsafe-inline';">
<style>html,body{margin:0;padding:0;height:100%;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style>
</head><body><iframe id="f" src="${src}" allow="clipboard-read; clipboard-write"></iframe>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const f = document.getElementById('f');
window.addEventListener('message', (e) => {
  const d = e.data || {};
  if (e.source === f.contentWindow && /^canopy-(open|update|ai)$/.test(d.type)) vscode.postMessage(d);
  else if (e.source !== f.contentWindow && /^canopy-(theme|ai-result)$/.test(d.type)) f.contentWindow.postMessage(d, '*');
});
</script></body></html>`;
}

async function openPanel(ctx, arg) {
  const folder = await pickFolder(arg);
  const key = folder || '';
  if (open.has(key)) { open.get(key).panel.reveal(); return; }
  const bin = binary(ctx);
  if (!bin) {
    vscode.window.showErrorMessage(L('canopy has no program for {0} in this package.', `${process.platform}-${process.arch}`));
    return;
  }
  let s;
  try {
    s = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: L('Starting canopy') }, () => serve(bin, folder));
  } catch (e) {
    vscode.window.showErrorMessage(`canopy: ${e.message}`);
    return;
  }
  const panel = vscode.window.createWebviewPanel('canopy', `canopy${folder ? ': ' + path.basename(folder) : ''}`,
    vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
  panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'icon.png');
  const updates = fromGallery(ctx) ? 'editor' : 'extension'; // who updates canopy
  const src = `${s.url}${s.url.includes('?') ? '&' : '?'}embed=vscode&theme=${themeKind()}&updates=${updates}&lang=${encodeURIComponent(vscode.env.language)}`;
  panel.webview.html = html(panel.webview, src);
  const subs = [
    panel.webview.onDidReceiveMessage((m) => {
      if (m?.type === 'canopy-open' && /^https?:\/\//i.test(m.url)) vscode.env.openExternal(vscode.Uri.parse(m.url));
      if (m?.type === 'canopy-update') checkUpdate(ctx, { interactive: true, direct: true });
      if (m?.type === 'canopy-ai') askModel(m).then((r) => panel.webview.postMessage({ type: 'canopy-ai-result', id: m.id, ...r }));
    }),
    vscode.window.onDidChangeActiveColorTheme(() => panel.webview.postMessage({ type: 'canopy-theme', theme: themeKind() })),
  ];
  open.set(key, { panel, proc: s.proc });
  s.proc.on('exit', () => { if (open.get(key)?.proc === s.proc) panel.dispose(); });
  panel.onDidDispose(() => {
    subs.forEach((d) => d.dispose());
    s.proc.kill();
    open.delete(key);
  });
}

/** Ask the editor's language model (e.g. Copilot). m.list: only name the
 * available models. canopy never sees a key. */
async function askModel(m) {
  try {
    const models = vscode.lm?.selectChatModels ? await vscode.lm.selectChatModels() : [];
    if (m.list) return { models: models.map((x) => x.name) };
    if (!models.length) return { error: L('No AI model is available in VS Code.') };
    const model = models[0];
    const res = await model.sendRequest([vscode.LanguageModelChatMessage.User(`${m.system}\n\n${m.user}`)],
      { justification: L('canopy writes a commit message for your changes.') });
    let text = '';
    for await (const part of res.text) text += part;
    return { text: text.trim(), model: model.name };
  } catch (e) {
    return { error: e.message || String(e) };
  }
}

async function openInBrowser(ctx, arg) {
  const folder = await pickFolder(arg);
  const bin = binary(ctx);
  if (!bin) return vscode.window.showErrorMessage(L('canopy has no program for {0} in this package.', `${process.platform}-${process.arch}`));
  try {
    const s = await serve(bin, folder); // stops when the browser tab closes
    browserProcs.push(s.proc);
    vscode.env.openExternal(vscode.Uri.parse(s.url));
  } catch (e) {
    vscode.window.showErrorMessage(`canopy: ${e.message}`);
  }
}

// ---------- updates ----------

function get(url, { file, limit = 300 * 1024 * 1024 } = {}, hops = 0) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'User-Agent': 'canopy-vscode', Accept: 'application/vnd.github+json, */*' } }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && hops < 5) {
        res.resume();
        return resolve(get(new URL(res.headers.location, url).toString(), { file, limit }, hops + 1));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`update server answered ${res.statusCode}`)); }
      const hash = crypto.createHash('sha256');
      const chunks = [];
      let size = 0;
      const out = file ? fs.createWriteStream(file) : null;
      res.on('data', (c) => {
        size += c.length;
        if (size > limit) { req.destroy(new Error('download is larger than expected')); return; }
        hash.update(c);
        if (out) out.write(c); else chunks.push(c);
      });
      res.on('end', () => {
        const sha = hash.digest('hex');
        if (out) out.end(() => resolve({ sha }));
        else resolve({ sha, text: Buffer.concat(chunks).toString('utf8') });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(10 * 60 * 1000, () => req.destroy(new Error('download timed out')));
  });
}

function newer(latest, current) {
  const p = (v) => v.replace(/^v/, '').split(/[-+]/)[0].split('.').map(Number);
  const a = p(latest), b = p(current);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return false;
}

const vsixTarget = () => `${process.platform}-${process.arch}`; // win32-x64, linux-arm64, darwin-arm64…

/**
 * True when VS Code installed this extension from a gallery (Marketplace or
 * Open VSX); VS Code then updates it, so our own check stays quiet. VS Code
 * records the source in extensions.json next to the installed extensions.
 */
function fromGallery(ctx) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(path.dirname(ctx.extensionPath), 'extensions.json'), 'utf8'));
    const me = list.find((e) => e.identifier?.id?.toLowerCase() === ctx.extension.id.toLowerCase() &&
      (!e.location?.path || path.resolve(e.location.fsPath || e.location.path) === path.resolve(ctx.extensionPath) || e.version === ctx.extension.packageJSON.version));
    return me?.metadata?.source === 'gallery';
  } catch {
    return false; // unknown: keep our own updates
  }
}

/**
 * Look for a newer release; offer it, or (direct) install it right away:
 * download the matching .vsix, check its SHA256, install, offer a reload.
 */
async function checkUpdate(ctx, { interactive = false, direct = false } = {}) {
  const current = ctx.extension.packageJSON.version;
  if (fromGallery(ctx)) {
    if (interactive) {
      const pick = await vscode.window.showInformationMessage(L('VS Code keeps canopy up to date from the extension store.'), L('Check now'));
      if (pick) vscode.commands.executeCommand('workbench.extensions.action.checkForUpdates');
    }
    return;
  }
  let rel;
  try { rel = JSON.parse((await get(RELEASES)).text); } catch (e) {
    if (interactive) vscode.window.showErrorMessage(L("canopy: can't check for updates ({0})", e.message));
    return;
  }
  const latest = String(rel.tag_name || '').replace(/^v/, '');
  if (!latest || !newer(latest, current)) {
    if (interactive) vscode.window.showInformationMessage(L('canopy {0} is the newest version.', current));
    return;
  }
  if (!direct) {
    const [update, notes] = [L('Update'), L('Release notes')];
    const pick = await vscode.window.showInformationMessage(L('canopy {0} is available (you have {1}).', latest, current), update, notes, L('Later'));
    if (pick === notes && rel.html_url) return vscode.env.openExternal(vscode.Uri.parse(rel.html_url));
    if (pick !== update) return;
  }
  const name = `canopy-${vsixTarget()}-${latest}.vsix`;
  const asset = (n) => (rel.assets || []).find((a) => a.name === n);
  if (!asset(name) || !asset('SHA256SUMS')) {
    vscode.window.showErrorMessage(L('canopy {0} has no package for {1}.', latest, vsixTarget()));
    return;
  }
  try {
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: L('Updating canopy to {0}', latest) }, async (progress) => {
      progress.report({ message: L('downloading…') });
      const sums = (await get(asset('SHA256SUMS').browser_download_url, { limit: 1024 * 1024 })).text;
      const want = (sums.split('\n').map((l) => l.trim().split(/\s+/)).find((f) => f[1]?.replace(/^\*/, '') === name) || [])[0];
      if (!want) throw new Error(L('no checksum for this package'));
      const dir = ctx.globalStorageUri.fsPath;
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, name);
      const { sha } = await get(asset(name).browser_download_url, { file });
      if (sha !== want.toLowerCase()) { fs.rmSync(file, { force: true }); throw new Error(L("the download doesn't match its checksum")); }
      progress.report({ message: L('installing…') });
      await vscode.commands.executeCommand('workbench.extensions.installExtension', vscode.Uri.file(file));
    });
  } catch (e) {
    vscode.window.showErrorMessage(L('canopy update failed: {0}', e.message));
    return;
  }
  const again = await vscode.window.showInformationMessage(L('canopy {0} is installed. Reload the window to use it.', latest), L('Reload'));
  if (again) vscode.commands.executeCommand('workbench.action.reloadWindow');
}

// The extension was published as nanjarapalli.git-canopy before; that ID
// is retired. If it is still installed, remove it so canopy isn't there twice.
const OLD_IDS = ['nanjarapalli.git-canopy'];

async function retireOldIds(ctx) {
  for (const id of OLD_IDS) {
    if (id === ctx.extension.id.toLowerCase() || !vscode.extensions.getExtension(id)) continue;
    try {
      await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', id);
      const pick = await vscode.window.showInformationMessage(L('canopy now installs as "gitcanopy"; the old copy was removed. Reload to finish.'), L('Reload'));
      if (pick) vscode.commands.executeCommand('workbench.action.reloadWindow');
    } catch { /* keep going; the user can remove it by hand */ }
  }
}

function activate(ctx) {
  retireOldIds(ctx);
  // the old copy may still hold these command names until the reload
  const command = (id, fn) => {
    try { ctx.subscriptions.push(vscode.commands.registerCommand(id, fn)); } catch { /* registered by the old copy */ }
  };
  command('canopy.checkForUpdates', () => checkUpdate(ctx, { interactive: true }));
  command('canopy.open', (arg) => openPanel(ctx, arg));
  command('canopy.openInBrowser', (arg) => openInBrowser(ctx, arg));
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  item.text = '$(git-branch) canopy';
  item.tooltip = L('Open canopy for this folder');
  item.command = 'canopy.open';
  if (vscode.workspace.workspaceFolders?.length) item.show();
  ctx.subscriptions.push(item);
  // Activity Bar icon: clicking it opens canopy; the view itself only
  // shows buttons (package.json viewsWelcome)
  try {
    const view = vscode.window.createTreeView('canopy.start', { treeDataProvider: { getChildren: () => [], getTreeItem: (x) => x } });
    ctx.subscriptions.push(view, view.onDidChangeVisibility((e) => {
      if (e.visible && vscode.workspace.workspaceFolders?.length) openPanel(ctx);
    }));
  } catch { /* registered by the old copy */ }
  // once a day, unless turned off in settings
  const last = ctx.globalState.get('canopy.lastUpdateCheck', 0);
  if (!fromGallery(ctx) && vscode.workspace.getConfiguration('canopy').get('checkForUpdates', true) && Date.now() - last > DAY) {
    ctx.globalState.update('canopy.lastUpdateCheck', Date.now());
    setTimeout(() => checkUpdate(ctx), 5000);
  }
  return { panels: () => [...open.entries()].map(([folder, v]) => ({ folder, pid: v.proc.pid })) }; // used by tests
}

function deactivate() {
  for (const { proc } of open.values()) proc.kill();
  for (const p of browserProcs) p.kill();
  open.clear();
  browserProcs = [];
}

module.exports = { activate, deactivate };
