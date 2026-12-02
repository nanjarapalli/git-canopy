package main

import (
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
)

// Branches that are never offered for deletion as "merged".
var keepBranches = []string{"main", "master", "develop", "trunk"}

// cleanupPreview lists what each clean-up command would remove, so the UI
// can show it before anything is deleted.
func (s *server) cleanupPreview(r *http.Request) (any, error) {
	repo := s.cur()
	current := ""
	if out, err := repo.read("symbolic-ref", "-q", "--short", "HEAD"); err == nil {
		current = strings.TrimSpace(string(out))
	}

	merged := []string{}
	if repo.hasHead() {
		out, err := repo.read("for-each-ref", "--merged", "HEAD", "--format=%(refname:short)", "refs/heads")
		if err != nil {
			return nil, err
		}
		for _, b := range strings.Fields(string(out)) {
			if b != current && !slices.Contains(keepBranches, b) {
				merged = append(merged, b)
			}
		}
	}

	gone := []string{}
	out, err := repo.read("for-each-ref", "--format=%(refname:short)%1f%(upstream:track)", "refs/heads")
	if err != nil {
		return nil, err
	}
	for _, line := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		name, track, _ := strings.Cut(line, "\x1f")
		if track == "[gone]" && name != current {
			gone = append(gone, name)
		}
	}

	untracked, err := cleanList(repo, "-d")
	if err != nil {
		return nil, err
	}
	ignored, err := cleanList(repo, "-d", "-X")
	if err != nil {
		return nil, err
	}

	stashes := 0
	if out, err := repo.read("stash", "list", "--format=%gd"); err == nil {
		stashes = len(strings.Fields(string(out)))
	}

	worktrees := []string{}
	if out, err := repo.read("worktree", "prune", "--dry-run", "--verbose"); err == nil {
		for _, l := range strings.Split(strings.TrimSpace(text(out)), "\n") {
			if l != "" {
				worktrees = append(worktrees, l)
			}
		}
	}

	remotes := []string{}
	if out, err := repo.read("remote"); err == nil {
		remotes = strings.Fields(string(out))
	}

	return map[string]any{
		"current": current, "merged": merged, "gone": gone,
		"untracked": untracked, "ignored": ignored,
		"stashes": stashes, "worktrees": worktrees, "remotes": remotes,
		"size": repoSize(repo),
	}, nil
}

// cleanList returns what "git clean -n" would remove with the given flags.
func cleanList(repo *Repo, flags ...string) ([]string, error) {
	out, err := repo.read(append([]string{"clean", "-n"}, flags...)...)
	if err != nil {
		return nil, err
	}
	list := []string{}
	for _, l := range strings.Split(text(out), "\n") {
		if p, ok := strings.CutPrefix(l, "Would remove "); ok {
			list = append(list, p)
		}
	}
	return list, nil
}

// repoSize is the disk size of the object database in bytes.
func repoSize(repo *Repo) int64 {
	out, err := repo.read("count-objects", "-v")
	if err != nil {
		return 0
	}
	var kib int64
	for _, l := range strings.Split(string(out), "\n") {
		k, v, _ := strings.Cut(l, ": ")
		if k == "size" || k == "size-pack" || k == "size-garbage" {
			n, _ := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
			kib += n
		}
	}
	return kib * 1024
}

// cleanup runs one clean-up command on the items picked in the preview.
func (s *server) cleanup(r *http.Request) (any, error) {
	var req struct {
		Action string   `json:"action"`
		Items  []string `json:"items"`
		Force  bool     `json:"force"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	repo := s.cur()
	before := repoSize(repo)
	var outs []string
	do := func(args ...string) error {
		out, err := repo.write(nil, args...)
		if out != "" {
			outs = append(outs, out)
		}
		return err
	}
	var err error
	switch req.Action {
	case "prune-remotes": // remote-tracking branches deleted on the server
		for _, rm := range req.Items {
			if _, e := rev(rm); e != nil {
				return nil, e
			}
			out, e := repo.writeSlow(remoteTimeout, "remote", "prune", rm)
			if out != "" {
				outs = append(outs, out)
			}
			if e != nil {
				err = e
				break
			}
		}
	case "delete-branches":
		flag := "-d"
		if req.Force {
			flag = "-D"
		}
		for _, b := range req.Items {
			if _, e := rev(b); e != nil {
				return nil, e
			}
		}
		if len(req.Items) > 0 {
			err = do(append([]string{"branch", flag}, req.Items...)...)
		}
	case "clean": // untracked and/or ignored files and folders
		paths, e := cleanPaths(req.Items)
		if e != nil {
			return nil, e
		}
		err = do(append([]string{"clean", "-f", "-d", "-x", "--"}, paths...)...)
	case "stash-clear":
		err = do("stash", "clear")
	case "worktree-prune":
		err = do("worktree", "prune", "--verbose")
	case "gc":
		err = do("gc", "--quiet")
	case "purge": // forget the reflog, then drop every unreachable object
		if err = do("reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"); err == nil {
			err = do("gc", "--prune=now", "--quiet")
		}
	default:
		return nil, fmt.Errorf("unknown clean-up action %q", req.Action)
	}
	if err != nil {
		var ge *GitError
		if errors.As(err, &ge) && req.Action == "delete-branches" && strings.Contains(ge.Msg, "not fully merged") {
			return nil, errors.New(ge.Msg + "\n\nTick “Delete even if not merged” to delete it anyway.")
		}
		return nil, err
	}
	return map[string]any{"output": strings.Join(outs, "\n"), "before": before, "after": repoSize(repo)}, nil
}
