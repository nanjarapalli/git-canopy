# canopy

A simple git app in your browser: explore your history, see your branches at a glance, and stage and commit with care.

One small program, nothing to install. You only need [git](https://git-scm.com/downloads).

## Start

**Windows:** download `git-canopy-windows-amd64.exe`, put it anywhere, and double-click it.
If Windows warns about an unknown app, click **More info → Run anyway**.
Repositories inside WSL work too: pick them under **WSL** in the folder list.

**Linux / macOS:**

```bash
chmod +x git-canopy-linux-amd64
./git-canopy-linux-amd64
```

**With Go:**

```bash
go install github.com/nanjarapalli/git-canopy@latest
git canopy
```

Your browser opens. Pick a repository, or start canopy inside one.
Close the tab when you're done; canopy stops by itself.

## What you can do

- **History**: the commit graph, details and diffs of every commit.
- **Branches**: an easy map of all branches and tags, plus your worktrees.
- **Changes**: stage files, parts of files or single lines, then commit.
- **Insights**: charts of commits over time, contributors, busy hours and the most changed files.
- **Fetch, Pull, Push**, stash, merge, rebase, cherry-pick and more.
- **Clean up** old branches and files.
- **Ctrl+K** finds any action, branch or commit. Press **?** for all shortcuts.

## Security

- canopy runs only on your computer. It listens on `127.0.0.1`, so other machines can't connect.
- Each start creates a secret key in the link it opens. Other websites in your browser can't use canopy without it.
- Nothing is sent anywhere. canopy only runs your own `git`; Fetch, Pull and Push go to your remotes as usual.
- Actions that throw work away (discard, delete, reset, clean up) always ask first.
- When the browser tab closes, canopy stops.

Found a security problem? Please open an issue on GitHub.

## Build

```bash
./build.sh
```

The programs for Windows, Linux and macOS are in `dist/`.
