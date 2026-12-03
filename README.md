# canopy

A simple git app in your browser: explore your history, see your branches at a glance, and stage and commit with care.

One small program, nothing to install. You only need [git](https://git-scm.com/downloads).

**[Website](https://nanjarapalli.github.io/gitcanopy/)** · **[Download](https://github.com/nanjarapalli/gitcanopy/releases/latest)** · **[VS Code](https://marketplace.visualstudio.com/items?itemName=nanjarapalli.gitcanopy)**

![canopy tour](docs/images/demo.gif)

## Start

Download from [Releases](https://github.com/nanjarapalli/gitcanopy/releases/latest).

**Windows:** download `git-canopy-windows-amd64.exe`, put it anywhere, and double-click it.
If Windows warns about an unknown app, click **More info → Run anyway**.
Repositories inside WSL work too: pick them under **WSL** in the folder list.

**Linux / macOS:**

```bash
chmod +x git-canopy-linux-amd64
./git-canopy-linux-amd64
```

**Homebrew** (macOS, Linux) or **Scoop** (Windows):

```bash
brew install nanjarapalli/tap/git-canopy
```

```powershell
scoop bucket add canopy https://github.com/nanjarapalli/scoop-bucket
scoop install canopy/git-canopy
```

Then run `git-canopy`. These update with `brew upgrade` or `scoop update`.

**VS Code:** install **gitcanopy** from the Extensions view (VS Code Marketplace or Open VSX), or the `.vsix` for your system via Extensions → `…` → **Install from VSIX**. Open it from the **canopy** icon in the Activity Bar on the left.
Cursor, Windsurf, VSCodium and other editors built on VS Code get it from Open VSX.

**With Go:**

```bash
go install github.com/nanjarapalli/gitcanopy@latest
gitcanopy
```

Your browser opens. Pick a repository, or start canopy inside one.
Close the tab when you're done; canopy stops by itself.

## What you can do

- **History**: the commit graph, details and diffs of every commit.
- **Branches**: an easy map of all branches and tags, plus your worktrees.
- **Changes**: stage files, parts of files or single lines, then commit.
- **Commit messages**: reuse an earlier message, save templates with `{branch}` and `{ticket}`, or let AI suggest one (see [AI](#ai)).
- **Inspect** a file: who changed it, when, in which commit, branch and tag. Blame any version, compare versions, find when a text was added, trace chosen lines.
- **Insights**: charts of commits over time, contributors, busy hours and the most changed files.
- **Merge and rebase** with a preview: fast-forward, clean or conflicts. Plan a rebase commit by commit.
- **Packages**: newer versions for npm, Go and Python packages, with the command to update each one. The badge turns red when a major version is behind.
- **Editor**: open, edit and save any file in the repository, with colours for common languages, find and replace, and a warning when the file changed on disk.
- **Markdown** shows rendered: in the Editor beside the text, in file views (**Preview** / **Source**), from a diff with **Preview**, and in update notes. Images from the web are not loaded; they show as links.
- **Resolve conflicts** side by side, block by block.
- **Remotes**: open any GitHub, GitLab or git URL, manage remotes, open commits and branches online.
- **Compare** two branches in their own tab: the files first, each diff when you pick it.
- **OpenAPI / Swagger:** the endpoints of a spec, and its API changes in any diff, with breaking ones marked.
- **YAML and JSON problems** show on the diff and in the editor, with the line.
- **Pictures:** before and after in diffs, and shown in file views and the editor.
- **Fetch, Pull, Push**, stash, merge, rebase, cherry-pick and more. Push asks for the remote and branch.
- **Clean up** old branches and files.
- **Ctrl+K** finds any action, branch or commit. Press **?** for all shortcuts.
- **Languages**: English, Deutsch, Italiano, Español, Français, Português, 日本語, 한국어, 简体中文. canopy follows your browser or VS Code; change it under the repository menu → **Language**.
- **Updates** with one click: an *Update* button appears when a new version is out.

## AI

**Message ▾ → Suggest a message** writes a commit message from your changes. It is off until you agree, and can be turned off per repository.

- **In VS Code** canopy uses the editor's language model, e.g. GitHub Copilot.
- **Ollama** runs a model on your computer, so the code stays there: install it from [ollama.com](https://ollama.com) and pull a model, e.g. `ollama pull llama3.2`. An Ollama elsewhere in your network works too: enter its address in **AI settings…** (or set `OLLAMA_HOST`). canopy asks again before sending to another computer.
- **Claude** uses your own login: set `ANTHROPIC_API_KEY` or run `ant auth login`. `CANOPY_AI_MODEL` picks the model (default `claude-opus-5-5`).
- **AI settings…** in the same menu chooses which one, and the Ollama model. Automatic tries them in this order.
- canopy never stores a key. Only when you ask, it sends the diff to commit, the branch name and the last 10 commit summaries.

## Security

- canopy runs only on your computer. It listens on `127.0.0.1`, so other machines can't connect.
- Each start creates a secret key in the link it opens. Other websites in your browser can't use canopy without it.
- Nothing is sent anywhere unless you ask for an AI suggestion (see [AI](#ai)) or turn on **Packages**, which sends only package names to npm, the Go module proxy and PyPI. Private and local packages are never looked up. canopy runs your own `git`, which only contacts a server when you fetch, pull, push or open a URL.
- A repository opened from a URL is cloned into canopy's cache on your computer. Delete it from the repository menu.
- Actions that throw work away (discard, delete, reset, clean up) always ask first.
- When the browser tab closes, canopy stops.
- canopy asks GitHub for a newer version when it starts. Turn it off in the repository menu. An update is checked against its SHA256 checksum before it replaces the program.

Found a security problem? Please open an issue on GitHub.

## Build

```bash
./build.sh
```

The programs for Windows, Linux and macOS are in `dist/`.

Translations are in `web/locales/` and `vscode/l10n/`. `node tools/i18n.mjs` lists texts that are missing in a language.

## License

[Apache 2.0](LICENSE). The bundled Geist fonts use the [SIL Open Font License](web/fonts/OFL.txt).
