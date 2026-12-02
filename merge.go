package main

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func (r *Repo) isAncestor(a, b string) bool {
	_, err := r.read("merge-base", "--is-ancestor", a, b)
	return err == nil
}

// mergeCheck predicts what merging target into HEAD would do, without
// touching the work tree: up to date, fast-forward, clean, or conflicts.
func (s *server) mergeCheck(r *http.Request) (any, error) {
	target, err := rev(r.URL.Query().Get("target"))
	if err != nil {
		return nil, err
	}
	repo := s.cur()
	if !repo.hasHead() {
		return nil, errors.New("no commits yet")
	}
	res := map[string]any{"target": target}
	if o, err := repo.read("rev-list", "--left-right", "--count", "HEAD..."+target, "--"); err == nil {
		if f := strings.Fields(string(o)); len(f) == 2 {
			res["ahead"], _ = strconv.Atoi(f[0])  // only in HEAD
			res["behind"], _ = strconv.Atoi(f[1]) // would come in
		}
	}
	switch {
	case repo.isAncestor(target, "HEAD"):
		res["state"] = "uptodate"
	case repo.isAncestor("HEAD", target):
		res["state"] = "fastforward"
	default:
		out, err := repo.read("merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", "HEAD", target)
		var ge *GitError
		switch {
		case err == nil:
			res["state"] = "clean"
		case errors.As(err, &ge) && len(out) > 0: // exit 1: conflicts, files listed after the tree
			parts := strings.Split(strings.TrimRight(text(out), "\x00"), "\x00")
			files := []string{}
			seen := map[string]bool{}
			for _, p := range parts[1:] {
				if p != "" && !seen[p] {
					seen[p] = true
					files = append(files, p)
				}
			}
			res["state"] = "conflicts"
			res["conflicts"] = files
		default:
			res["state"] = "unknown" // git older than 2.38
		}
	}
	return res, nil
}

// rebasePlan lists the commits a rebase onto onto would replay.
func (s *server) rebasePlan(r *http.Request) (any, error) {
	onto, err := rev(r.URL.Query().Get("onto"))
	if err != nil {
		return nil, err
	}
	repo := s.cur()
	out, err := repo.read("log", "--reverse", "-z", "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s", onto+"..HEAD", "--")
	if err != nil {
		return nil, err
	}
	rows := []logRow{}
	merges := 0
	for _, rec := range strings.Split(text(out), "\x00") {
		f := strings.SplitN(strings.TrimLeft(rec, "\n"), "\x1f", 6)
		if len(f) < 6 {
			continue
		}
		at, _ := strconv.ParseInt(f[4], 10, 64)
		p := strings.Fields(f[1])
		if len(p) > 1 {
			merges++
			continue // a plain interactive rebase drops merge commits
		}
		rows = append(rows, logRow{H: f[0], P: p, AN: f[2], AE: f[3], AT: at, S: f[5]})
	}
	return map[string]any{"commits": rows, "merges": merges}, nil
}

type todoItem struct {
	Action  string `json:"action"` // pick, reword, squash, fixup, drop
	Hash    string `json:"hash"`
	Message string `json:"message"` // for reword
}

// rebase rebases HEAD onto onto. With a todo list it runs an interactive
// rebase that follows the list exactly: git's todo file is replaced with
// ours, and rewording uses "exec git commit --amend -F <file>".
func (s *server) rebase(r *http.Request) (any, error) {
	var req struct {
		Onto      string     `json:"onto"`
		Autostash bool       `json:"autostash"`
		Todo      []todoItem `json:"todo"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	onto, err := rev(req.Onto)
	if err != nil {
		return nil, err
	}
	repo := s.cur()
	args := []string{"rebase"}
	if req.Autostash {
		args = append(args, "--autostash")
	}
	if len(req.Todo) == 0 {
		out, err := repo.write(nil, append(args, onto)...)
		return map[string]string{"output": out}, err
	}

	dir := filepath.Join(repo.gitDir, "canopy-rebase")
	_ = os.RemoveAll(dir)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, err
	}
	shellPath := func(p string) string { // a path the rebase's shell can read
		return `"` + filepath.ToSlash(repo.gitPath(p)) + `"`
	}
	var lines []string
	kept := 0
	for i, t := range req.Todo {
		if !isHash(t.Hash) {
			return nil, fmt.Errorf("invalid commit %q", t.Hash)
		}
		switch t.Action {
		case "pick", "drop":
			lines = append(lines, t.Action+" "+t.Hash)
		case "squash", "fixup":
			if kept == 0 {
				return nil, errors.New("the first kept commit can't be squashed or folded into an earlier one")
			}
			lines = append(lines, t.Action+" "+t.Hash)
		case "reword":
			msg := filepath.Join(dir, "msg-"+strconv.Itoa(i))
			if strings.TrimSpace(t.Message) == "" {
				return nil, errors.New("a reworded commit needs a message")
			}
			if err := os.WriteFile(msg, []byte(t.Message), 0o644); err != nil {
				return nil, err
			}
			lines = append(lines, "pick "+t.Hash, "exec git commit --amend --no-verify --allow-empty -F "+shellPath(msg))
		default:
			return nil, fmt.Errorf("unknown action %q", t.Action)
		}
		if t.Action != "drop" {
			kept++
		}
	}
	todo := filepath.Join(dir, "todo")
	if err := os.WriteFile(todo, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		return nil, err
	}
	env := []string{"GIT_SEQUENCE_EDITOR=cp " + shellPath(todo)}
	out, errb, err := runGitCtxEnv(context.Background(), repo.run, nil, false, env, append(append(args, "-i"), onto)...)
	if err != nil {
		return nil, err
	}
	return map[string]string{"output": strings.TrimSpace(string(out) + "\n" + string(errb))}, nil
}

// conflict returns the versions of a conflicted file: base, ours, theirs
// and the work tree copy with conflict markers, plus labels for each side.
func (s *server) conflict(r *http.Request) (any, error) {
	path := r.URL.Query().Get("path")
	repo := s.cur()
	full, err := repo.inRepo(path)
	if err != nil {
		return nil, err
	}
	stage := func(n int) any {
		out, err := repo.read("show", ":"+strconv.Itoa(n)+":"+path)
		if err != nil {
			return nil // missing: added or deleted on that side
		}
		return text(out)
	}
	res := map[string]any{"path": path, "base": stage(1), "ours": stage(2), "theirs": stage(3)}
	if b, err := os.ReadFile(full); err == nil {
		res["working"] = text(b)
	}
	ours, theirs := "Ours", "Theirs"
	name := func(ref string) string {
		if o, err := repo.read("name-rev", "--name-only", "--no-undefined", "--exclude=refs/stash", ref); err == nil {
			return strings.TrimSpace(string(o))
		}
		if o, err := repo.read("log", "-1", "--format=%h %s", ref, "--"); err == nil {
			return strings.TrimSpace(text(o))
		}
		return ref
	}
	branch := ""
	if o, err := repo.read("symbolic-ref", "-q", "--short", "HEAD"); err == nil {
		branch = strings.TrimSpace(string(o))
	}
	switch {
	case repo.exists("rebase-merge") || repo.exists("rebase-apply"):
		// in a rebase "ours" is the branch being rebased onto
		ours = "Base you rebase onto"
		if o, err := repo.read("log", "-1", "--format=%h %s", "REBASE_HEAD", "--"); err == nil {
			theirs = "Your commit " + strings.TrimSpace(text(o))
		} else {
			theirs = "Your commit"
		}
	case repo.exists("MERGE_HEAD"):
		ours = "Current " + branch
		theirs = "Incoming " + name("MERGE_HEAD")
	case repo.exists("CHERRY_PICK_HEAD"):
		ours = "Current " + branch
		theirs = "Picked " + name("CHERRY_PICK_HEAD")
	case repo.exists("REVERT_HEAD"):
		ours = "Current " + branch
		theirs = "Revert of " + name("REVERT_HEAD")
	default:
		if branch != "" {
			ours = "Current " + branch
		}
		theirs = "Incoming (stash or patch)"
	}
	res["oursLabel"], res["theirsLabel"] = strings.TrimSpace(ours), strings.TrimSpace(theirs)
	return res, nil
}

// resolve saves the resolved content of a conflicted file, or takes one
// side as a whole, and marks the file resolved.
func (s *server) resolve(r *http.Request) (any, error) {
	var req struct {
		Path    string  `json:"path"`
		Content *string `json:"content"`
		Take    string  `json:"take"` // ours, theirs
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	repo := s.cur()
	full, err := repo.inRepo(req.Path)
	if err != nil {
		return nil, err
	}
	switch {
	case req.Content != nil:
		if err := os.WriteFile(full, []byte(*req.Content), 0o644); err != nil {
			return nil, err
		}
	case req.Take == "ours" || req.Take == "theirs":
		n := map[string]string{"ours": "2", "theirs": "3"}[req.Take]
		if _, err := repo.read("cat-file", "-e", ":"+n+":"+req.Path); err != nil {
			// that side deleted the file
			_, err := repo.write(nil, "rm", "-q", "--", req.Path)
			return nil, err
		}
		if _, err := repo.write(nil, "checkout", "--"+req.Take, "--", req.Path); err != nil {
			return nil, err
		}
	default:
		return nil, errors.New("nothing to save")
	}
	_, err = repo.write(nil, "add", "--", req.Path)
	return nil, err
}

// inRepo maps a repository-relative path to a file on disk and refuses
// anything outside the work tree.
func (r *Repo) inRepo(p string) (string, error) {
	if p == "" || strings.ContainsRune(p, 0) {
		return "", errors.New("path is required")
	}
	full := filepath.Clean(filepath.Join(r.root, filepath.FromSlash(p)))
	rel, err := filepath.Rel(r.root, full)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("path outside the repository: %s", p)
	}
	return full, nil
}
