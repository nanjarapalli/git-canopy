# canopy

A simple git app in your browser: explore your history, see your branches at a glance, and stage and commit with care.

One small program, nothing to install. You only need [git](https://git-scm.com/downloads).

## Start

**Windows:** download `git-canopy-windows-amd64.exe`, put it anywhere, and double-click it.
If Windows warns about an unknown app, click **More info → Run anyway**.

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
- **Fetch, Pull, Push**, stash, merge, rebase, cherry-pick and more.
- **Clean up** old branches and files.
- **Ctrl+K** finds any action, branch or commit. Press **?** for all shortcuts.

## Build

```bash
./build.sh
```

The programs for Windows, Linux and macOS are in `dist/`.
