# canopy

A web UI for git: the history graph of **gitk** and the staging and commit view of **git-cola**, in one browser tab.

canopy is a single portable program. Put it anywhere and double-click it, or run `git canopy` in a terminal. It starts a small server on `127.0.0.1`, opens your browser, and uses the `git` already on your machine. Nothing else to install.

## Get it

With Go installed:

```bash
go install github.com/nanjarapalli/git-canopy@latest   # installs git-canopy
```

Or build it (see [Build](#build)) and take the binary for your system from `dist/`:

| System | File |
|---|---|
| Windows | `git-canopy-windows-amd64.exe` (or `-arm64`) |
| Linux | `git-canopy-linux-amd64` (or `-arm64`) |
| macOS | `git-canopy-darwin-arm64` (or `-amd64`) |

### Windows

1. Copy the `.exe` anywhere, for example your Desktop or a tools folder, and rename it to `git-canopy.exe`.
2. Double-click it. Your browser opens:
   - started inside a repository folder, it shows that repository;
   - started anywhere else, it asks which repository to open (recent ones, a folder browser, or a pasted path).
3. Close the browser tab when you are done; canopy stops by itself.

Windows may warn that the app is not signed ("Windows protected your PC"). Choose **More info → Run anyway**. canopy needs [Git for Windows](https://git-scm.com/download/win).

To also run it as `git canopy` from a terminal, put `git-canopy.exe` in a folder on your `PATH`.

### Linux and macOS

```bash
cp dist/git-canopy-linux-amd64 ~/.local/bin/git-canopy
git canopy
```

Because the name starts with `git-`, git runs it as a subcommand.

## Use

```bash
git canopy                 # repository in the current folder, or the picker
git canopy path/to/repo    # a given repository
git canopy --port 8080     # fixed port (default: any free port)
git canopy --no-browser    # print the URL only
git canopy --keep-running  # don't stop when the last tab closes
git canopy --version       # version and build time
```

### Switch repositories

Click the repository name at the top left (or press **Ctrl+O**) to open another repository: pick a recent one, browse folders, or paste a path. Recent repositories are remembered.

### History (like gitk)

- The classic gitk-style graph: all branches, or the current branch only, with branch, remote and tag labels, author avatars and relative dates.
- Uncommitted and staged changes appear as rows above HEAD.
- Click a commit for its author, parents, children, message and diff. Changed words inside a line are highlighted.
- **Changed / All files**: the files the commit changed, or the commit's whole file tree. Open any file to read it as it was at that commit, or to **blame** it; click a commit in the blame to jump to it.
- Find by message, author or hash; limit the history to a path, or use "Show history of this file".
- Right-click a commit: create a branch or tag, check it out, cherry-pick, revert, or reset the current branch to it.
- Right-click a branch label: check out, merge, rebase or delete.

### Branches and worktrees

A modern, easy-to-read view next to the classic graph:

- **Branch map**: every branch is drawn against a base branch (main by default; pick any). The base is one line with the newest commits on the right. A branch leaves the line where it started, and the length of its line is how many commits it has that the base doesn't. Tags and merged branches are flags on the line.
- **Cards** for each branch show ahead/behind, the upstream status (`origin ↑1`), the worktree it is checked out in, and the last commit, author and age.
- **Filters**: local branches, remote branches, tags, merged branches, only branches in worktrees, in any combination, plus a name filter.
- Click a card or a line for its commits that are not in the base, and its actions: check out, merge, rebase, compare with the base (`git diff base...branch`), push or publish, push or delete a tag, add a worktree, delete, show in History. Right-click for the full list.
- **Worktrees**: each worktree's folder, branch, and whether it is locked or missing. Open a worktree in canopy, add one (for an existing or a new branch), lock or unlock, remove, or prune missing ones.

### Changes (like git-cola)

- Unstaged and staged files, including untracked files and conflicts.
- Stage or unstage a file with its +/− button, a double-click, or Enter.
- In the diff, stage, unstage or discard a whole hunk, or click, drag or Shift+click to pick single lines.
- The commit button says what will happen: "Commit 2 files to main", or "Stage all & commit" when nothing is staged yet. A counter keeps the summary line short.
- Amend and sign-off; the draft message survives a reload.
- Right-click a file to blame the working copy (uncommitted lines are marked).
- During a merge, rebase, cherry-pick or revert, a banner offers Continue, Skip and Abort.

### Top bar

- **Search (Ctrl+K)**: one box for every action, branch, repository and loaded commit.
- Tabs: **History** (Alt+1), **Changes** (Alt+2), **Branches** (Alt+3).
- Branch switcher (**Ctrl+B**) with ahead/behind counts against the upstream.
- Fetch, Pull and Push, with the number of commits to pull or push. Push sets the upstream on the first push.
- Fetch and pull options (the ▾ next to Push): all remotes or one, prune `-p`, prune tags `-P`, all tags `--tags`; pull by merge, rebase or fast-forward only, with autostash. The choice is remembered and the exact command is shown.
- **Clean up**: purge commands, each with a preview and a confirmation:
  - prune remote branches deleted on the server (`git remote prune`);
  - delete local branches already merged, or whose remote branch is gone;
  - delete untracked files, or chosen ignored files (`git clean`);
  - clear all stashes, prune stale worktrees;
  - optimize (`git gc`), or purge unreachable objects (`git reflog expire --expire=now --all` + `git gc --prune=now`).
- Commands that talk to a remote stop after 5 minutes, so a login prompt nobody answers can't block canopy.
- Stashes: stash changes, or open a stash to see its diff and apply, pop or drop it.
- Theme: system, light or dark. The look is neutral and native: system fonts (SF Pro on macOS, Segoe UI on Windows), frosted bars and menus, segmented controls.
- **?** shows all keyboard shortcuts.

## Security

The server listens on `127.0.0.1` only. Every API call needs the random token in the URL canopy opens, and requests with a foreign `Host` header are refused, so other websites open in your browser can't reach your repositories.

## Build

Needs Go 1.22 or newer.

```bash
go test ./...
./build.sh          # all platforms into dist/, version from the VERSION file
./build.sh 1.0.0    # or a given version
```

Every binary carries its version and build time (`git canopy --version`, the tooltip on the logo, and the repository menu). On Windows the build is a GUI program (`-H windowsgui`), so a double-click opens only the browser, not a console window.

The UI is plain HTML, CSS and JavaScript in `web/`, embedded in the binary; there is no build step for it.

| File | What it does |
|---|---|
| `main.go` | Flags, finds git and the repository, starts the server, opens the browser |
| `api.go` | HTTP API; every git command canopy runs is here |
| `browse.go` | File tree, file content and blame |
| `repos.go` | Repository picker: folders, recent list, switching |
| `cleanup.go` | Clean-up previews and purge commands |
| `branchmap.go` | Branch map data (ahead/behind against a base), worktrees, compare, push of single refs |
| `lifetime.go` | Stops the server after the last browser tab closes |
| `git.go` | Runs git with stable output settings |
| `patch.go` | Builds the partial patches used to stage, unstage or discard single lines |
| `console_*.go` | Windows: no console window, message box for errors |
| `version.go` | Version and build time |
| `web/` | The UI: `history.js`, `graph.js`, `changes.js`, `diffview.js`, `browse.js`, `picker.js`, `palette.js`, `cleanup.js`, `branches.js`, `app.js` |
