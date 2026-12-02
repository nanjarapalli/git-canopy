# canopy

Git in an editor tab: commit history, a branch map with worktrees, staging down to single lines, merge preview, a rebase planner and side-by-side conflict resolution.

## Use

- Click the **canopy** button in the Source Control view, or the **canopy** item in the status bar.
- Or run **canopy: Open** from the Command Palette. **canopy: Open in Browser** opens it in your browser instead.

Works in local, WSL, SSH and container windows. It runs next to your repository and uses its `git`.

Updates: installed from the extension store, VS Code updates canopy. Installed from a `.vsix`, canopy checks GitHub once a day and offers **Update** (turn off with `canopy.checkForUpdates`); the package is checked against its SHA256 checksum first.

## Security

canopy listens only on `127.0.0.1` and every request needs a secret key made at start. Nothing is sent anywhere; your `git` only contacts a server when you fetch, pull, push or open a URL.

More: [github.com/nanjarapalli/git-canopy](https://github.com/nanjarapalli/git-canopy)
