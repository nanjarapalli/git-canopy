// canopy for VS Code: starts the canopy program for a folder and shows its
// UI in an editor tab. The program ships in bin/ (one per platform).
const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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
    const args = ['--no-browser', ...extra];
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
  const pick = await vscode.window.showQuickPick(folders.map((f) => ({ label: f.name, description: f.uri.fsPath, f })), { placeHolder: 'Open canopy for…' });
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
  if (e.source === f.contentWindow && d.type === 'canopy-open') vscode.postMessage(d);
  else if (e.source !== f.contentWindow && d.type === 'canopy-theme') f.contentWindow.postMessage(d, '*');
});
</script></body></html>`;
}

async function openPanel(ctx, arg) {
  const folder = await pickFolder(arg);
  const key = folder || '';
  if (open.has(key)) { open.get(key).panel.reveal(); return; }
  const bin = binary(ctx);
  if (!bin) {
    vscode.window.showErrorMessage(`canopy has no program for ${process.platform}-${process.arch} in this package.`);
    return;
  }
  let s;
  try {
    s = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Starting canopy' }, () => serve(bin, folder));
  } catch (e) {
    vscode.window.showErrorMessage(`canopy: ${e.message}`);
    return;
  }
  const panel = vscode.window.createWebviewPanel('canopy', `canopy${folder ? ': ' + path.basename(folder) : ''}`,
    vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
  panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'icon.png');
  const src = `${s.url}${s.url.includes('?') ? '&' : '?'}embed=vscode&theme=${themeKind()}`;
  panel.webview.html = html(panel.webview, src);
  const subs = [
    panel.webview.onDidReceiveMessage((m) => {
      if (m?.type === 'canopy-open' && /^https?:\/\//i.test(m.url)) vscode.env.openExternal(vscode.Uri.parse(m.url));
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

async function openInBrowser(ctx, arg) {
  const folder = await pickFolder(arg);
  const bin = binary(ctx);
  if (!bin) return vscode.window.showErrorMessage(`canopy has no program for ${process.platform}-${process.arch}.`);
  try {
    const s = await serve(bin, folder); // stops when the browser tab closes
    browserProcs.push(s.proc);
    vscode.env.openExternal(vscode.Uri.parse(s.url));
  } catch (e) {
    vscode.window.showErrorMessage(`canopy: ${e.message}`);
  }
}

function activate(ctx) {
  ctx.subscriptions.push(
    vscode.commands.registerCommand('canopy.open', (arg) => openPanel(ctx, arg)),
    vscode.commands.registerCommand('canopy.openInBrowser', (arg) => openInBrowser(ctx, arg)));
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  item.text = '$(git-branch) canopy';
  item.tooltip = 'Open canopy for this folder';
  item.command = 'canopy.open';
  if (vscode.workspace.workspaceFolders?.length) item.show();
  ctx.subscriptions.push(item);
  return { panels: () => [...open.entries()].map(([folder, v]) => ({ folder, pid: v.proc.pid })) }; // used by tests
}

function deactivate() {
  for (const { proc } of open.values()) proc.kill();
  for (const p of browserProcs) p.kill();
  open.clear();
  browserProcs = [];
}

module.exports = { activate, deactivate };
