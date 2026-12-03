package main

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// mapItem is one branch, remote branch or tag on the branch map, placed
// relative to the base branch by how far it is ahead and behind.
type mapItem struct {
	Name     string `json:"name"`  // refs/heads/x
	Short    string `json:"short"` // x
	Type     string `json:"type"`  // head, remote, tag
	Hash     string `json:"hash"`  // commit (tags peeled)
	Date     int64  `json:"date"`
	Subject  string `json:"subject"`
	Author   string `json:"author"`
	Email    string `json:"email"`
	Upstream string `json:"upstream,omitempty"`
	Track    string `json:"track,omitempty"`
	Ahead    int    `json:"ahead"`
	Behind   int    `json:"behind"`
	Known    bool   `json:"known"` // ahead/behind were computed
	Worktree string `json:"worktree,omitempty"`
}

type worktree struct {
	Path     string `json:"path"`
	Head     string `json:"head"`
	Branch   string `json:"branch,omitempty"` // short name
	Bare     bool   `json:"bare,omitempty"`
	Detached bool   `json:"detached,omitempty"`
	Locked   string `json:"locked,omitempty"` // reason, or "locked"
	Prunable string `json:"prunable,omitempty"`
	Current  bool   `json:"current,omitempty"`
	Main     bool   `json:"main,omitempty"`
}

func (s *server) worktreeList() []worktree {
	repo := s.cur()
	out, err := repo.read("worktree", "list", "--porcelain")
	if err != nil {
		return nil
	}
	var list []worktree
	var cur *worktree
	for _, l := range strings.Split(text(out), "\n") {
		key, val, _ := strings.Cut(l, " ")
		switch key {
		case "worktree":
			list = append(list, worktree{Path: repo.hostPath(val)})
			cur = &list[len(list)-1]
			cur.Main = len(list) == 1
			cur.Current = sameDir(cur.Path, repo.root)
		case "HEAD":
			if cur != nil {
				cur.Head = val
			}
		case "branch":
			if cur != nil {
				cur.Branch = strings.TrimPrefix(val, "refs/heads/")
			}
		case "bare":
			if cur != nil {
				cur.Bare = true
			}
		case "detached":
			if cur != nil {
				cur.Detached = true
			}
		case "locked":
			if cur != nil {
				cur.Locked = "locked"
				if val != "" {
					cur.Locked = val
				}
			}
		case "prunable":
			if cur != nil {
				cur.Prunable = "prunable"
				if val != "" {
					cur.Prunable = val
				}
			}
		}
	}
	return list
}

func sameDir(a, b string) bool {
	a, b = filepath.Clean(a), filepath.Clean(b)
	if a == b || strings.EqualFold(a, b) && (os.PathSeparator == '\\') {
		return true
	}
	sa, ea := os.Stat(a)
	sb, eb := os.Stat(b)
	return ea == nil && eb == nil && os.SameFile(sa, sb)
}

// defaultBase picks the branch the map is drawn against.
func (s *server) defaultBase() string {
	repo := s.cur()
	for _, b := range []string{"main", "master", "develop", "trunk"} {
		if _, err := repo.read("rev-parse", "-q", "--verify", "refs/heads/"+b); err == nil {
			return b
		}
	}
	if out, err := repo.read("symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"); err == nil {
		return strings.TrimSpace(string(out))
	}
	if out, err := repo.read("symbolic-ref", "-q", "--short", "HEAD"); err == nil {
		return strings.TrimSpace(string(out))
	}
	return "HEAD"
}

func (s *server) branchMap(r *http.Request) (any, error) {
	repo := s.cur()
	if !repo.hasHead() {
		return map[string]any{"base": "", "items": []mapItem{}, "worktrees": s.worktreeList()}, nil
	}
	base := r.URL.Query().Get("base")
	if base == "" {
		base = s.defaultBase()
	}
	if _, err := rev(base); err != nil {
		return nil, err
	}
	baseHash, err := repo.read("rev-parse", "-q", "--verify", base+"^{commit}")
	if err != nil {
		return nil, fmt.Errorf("unknown base branch %q", base)
	}

	fields := "%(refname)%1f%(refname:short)%1f%(objectname)%1f%(*objectname)%1f" +
		"%(committerdate:unix)%1f%(*committerdate:unix)%1f%(contents:subject)%1f%(*subject)%1f" +
		"%(authorname)%1f%(*authorname)%1f%(authoremail:trim)%1f%(*authoremail:trim)%1f" +
		"%(upstream:short)%1f%(upstream:track)"
	refs := []string{"refs/heads", "refs/remotes", "refs/tags"}
	known := true
	out, err := repo.read(append([]string{"for-each-ref", "--format=" + fields + "%1f%(ahead-behind:" + base + ")"}, refs...)...)
	if err != nil { // git older than 2.41 has no ahead-behind
		known = false
		if out, err = repo.read(append([]string{"for-each-ref", "--format=" + fields + "%1f"}, refs...)...); err != nil {
			return nil, err
		}
	}
	wts := s.worktreeList()
	byBranch := map[string]string{}
	for _, w := range wts {
		if w.Branch != "" {
			byBranch[w.Branch] = w.Path
		}
	}
	pick := func(peeled, plain string) string {
		if peeled != "" {
			return peeled
		}
		return plain
	}
	items := []mapItem{}
	for _, line := range strings.Split(strings.TrimSpace(text(out)), "\n") {
		f := strings.Split(line, "\x1f")
		if len(f) < 15 {
			continue
		}
		it := mapItem{Name: f[0], Short: f[1], Hash: pick(f[3], f[2]), Subject: pick(f[7], f[6]),
			Author: pick(f[9], f[8]), Email: pick(f[11], f[10]), Upstream: f[12], Track: f[13], Known: known}
		it.Date, _ = strconv.ParseInt(pick(f[5], f[4]), 10, 64)
		switch {
		case strings.HasPrefix(f[0], "refs/heads/"):
			it.Type = "head"
			it.Worktree = byBranch[it.Short]
		case strings.HasPrefix(f[0], "refs/remotes/"):
			if strings.HasSuffix(f[0], "/HEAD") {
				continue
			}
			it.Type = "remote"
		default:
			it.Type = "tag"
		}
		if ab := strings.Fields(f[14]); len(ab) == 2 {
			it.Ahead, _ = strconv.Atoi(ab[0])
			it.Behind, _ = strconv.Atoi(ab[1])
		}
		items = append(items, it)
	}
	if !known { // count the most recent refs one by one
		slices.SortFunc(items, func(a, b mapItem) int { return int(b.Date - a.Date) })
		for i := range items[:min(len(items), 150)] {
			o, err := repo.read("rev-list", "--left-right", "--count", items[i].Hash+"..."+base, "--")
			if ab := strings.Fields(string(o)); err == nil && len(ab) == 2 {
				items[i].Ahead, _ = strconv.Atoi(ab[0])
				items[i].Behind, _ = strconv.Atoi(ab[1])
				items[i].Known = true
			}
		}
	}
	return map[string]any{
		"base": base, "baseHash": strings.TrimSpace(string(baseHash)),
		"items": items, "worktrees": wts,
	}, nil
}

// rangeLog lists the commits on ref that are not on base.
func (s *server) rangeLog(r *http.Request) (any, error) {
	q := r.URL.Query()
	base, err := rev(q.Get("base"))
	if err != nil {
		return nil, err
	}
	ref, err := rev(q.Get("ref"))
	if err != nil {
		return nil, err
	}
	out, err := s.cur().read("log", "-z", "--format=%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%s",
		"--max-count="+strconv.Itoa(atoi(q.Get("limit"), 200, 1, 2000)), base+".."+ref, "--")
	if err != nil {
		return nil, err
	}
	rows := []logRow{}
	for _, rec := range strings.Split(text(out), "\x00") {
		f := strings.SplitN(strings.TrimLeft(rec, "\n"), "\x1f", 6)
		if len(f) < 6 {
			continue
		}
		at, _ := strconv.ParseInt(f[4], 10, 64)
		rows = append(rows, logRow{H: f[0], P: strings.Fields(f[1]), AN: f[2], AE: f[3], AT: at, S: f[5]})
	}
	return rows, nil
}

// compare is the diff of ref against the point where it left base
// (base...ref), which is what a merge would bring in.
// compare shows what ref would bring into base (base...ref): with files=1
// the changed files and commit counts, with path one file's diff, else the
// whole diff.
func (s *server) compare(r *http.Request) (any, error) {
	q := r.URL.Query()
	base, err := rev(q.Get("base"))
	if err != nil {
		return nil, err
	}
	ref, err := rev(q.Get("ref"))
	if err != nil {
		return nil, err
	}
	repo := s.cur()
	if q.Get("files") == "1" {
		return compareFiles(repo, base, ref)
	}
	args := append(append([]string{"diff"}, diffFlags...), base+"..."+ref, "--")
	if p := q.Get("path"); p != "" {
		args = append(args, p)
		if old := q.Get("old"); old != "" {
			args = append(args, old)
		}
	}
	out, err := repo.read(args...)
	if err != nil {
		return nil, err
	}
	return diffResult(out), nil
}

type compareFile struct {
	Path    string `json:"path"`
	OldPath string `json:"oldPath,omitempty"`
	Status  string `json:"status"`
	Add     int    `json:"add"` // -1 for binary files
	Del     int    `json:"del"`
}

func compareFiles(repo *Repo, base, ref string) (any, error) {
	out, err := repo.read("diff", "--no-ext-diff", "--no-textconv", "-M", "--name-status", "-z", base+"..."+ref, "--")
	if err != nil {
		return nil, err
	}
	files := []compareFile{}
	tok := strings.Split(text(out), "\x00")
	for i := 0; i+1 < len(tok); i += 2 {
		if tok[i] == "" {
			break
		}
		f := compareFile{Status: tok[i][:1], Path: tok[i+1]}
		if (f.Status == "R" || f.Status == "C") && i+2 < len(tok) {
			f.OldPath, f.Path = tok[i+1], tok[i+2]
			i++
		}
		files = append(files, f)
	}
	// line counts; renames print "add del \0old\0new"
	if out, err := repo.read("diff", "--no-ext-diff", "--no-textconv", "-M", "--numstat", "-z", base+"..."+ref, "--"); err == nil {
		counts := map[string][2]int{}
		tok := strings.Split(text(out), "\x00")
		for i := 0; i < len(tok); i++ {
			f := strings.SplitN(tok[i], "\t", 3)
			if len(f) < 3 {
				continue
			}
			path := f[2]
			if path == "" && i+2 < len(tok) {
				path = tok[i+2]
				i += 2
			}
			a, errA := strconv.Atoi(f[0])
			d, _ := strconv.Atoi(f[1])
			if errA != nil {
				a, d = -1, 0
			}
			counts[path] = [2]int{a, d}
		}
		for i, f := range files {
			if c, ok := counts[f.Path]; ok {
				files[i].Add, files[i].Del = c[0], c[1]
			}
		}
	}
	res := map[string]any{"files": files}
	if out, err := repo.read("merge-base", base, ref); err == nil {
		res["mergeBase"] = strings.TrimSpace(string(out))
	}
	if out, err := repo.read("rev-list", "--left-right", "--count", base+"..."+ref, "--"); err == nil {
		if f := strings.Fields(string(out)); len(f) == 2 {
			res["behind"], _ = strconv.Atoi(f[0])
			res["ahead"], _ = strconv.Atoi(f[1])
		}
	}
	return res, nil
}

var unsafePathChars = regexp.MustCompile(`[^A-Za-z0-9._-]+`)

// worktreeOp adds, removes, locks, unlocks or prunes worktrees.
func (s *server) worktreeOp(r *http.Request) (any, error) {
	var req struct {
		Action    string `json:"action"`
		Path      string `json:"path"`
		Branch    string `json:"branch"`    // existing branch to check out
		NewBranch string `json:"newBranch"` // or create this branch
		Start     string `json:"start"`     // start point for newBranch
		Force     bool   `json:"force"`
		Reason    string `json:"reason"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	repo := s.cur()
	path := strings.TrimSpace(req.Path)
	var args []string
	switch req.Action {
	case "add":
		name := req.Branch
		if req.NewBranch != "" {
			name = req.NewBranch
		}
		if name == "" {
			return nil, errors.New("choose a branch for the new worktree")
		}
		if path == "" { // next to the main worktree: <repo>-<branch>
			path = filepath.Join(filepath.Dir(repo.root), filepath.Base(repo.root)+"-"+unsafePathChars.ReplaceAllString(name, "-"))
		}
		args = []string{"worktree", "add"}
		if req.NewBranch != "" {
			if _, err := rev(req.NewBranch); err != nil {
				return nil, err
			}
			args = append(args, "-b", req.NewBranch, "--", path)
			if req.Start != "" {
				if _, err := rev(req.Start); err != nil {
					return nil, err
				}
				args = append(args, req.Start)
			}
		} else {
			if _, err := rev(req.Branch); err != nil {
				return nil, err
			}
			args = append(args, "--", path, req.Branch)
		}
	case "remove":
		args = []string{"worktree", "remove"}
		if req.Force {
			args = append(args, "--force")
		}
		args = append(args, "--", path)
	case "lock":
		args = []string{"worktree", "lock"}
		if strings.TrimSpace(req.Reason) != "" {
			args = append(args, "--reason", req.Reason)
		}
		args = append(args, "--", path)
	case "unlock":
		args = []string{"worktree", "unlock", "--", path}
	case "prune":
		args = []string{"worktree", "prune", "--verbose"}
	default:
		return nil, fmt.Errorf("unknown worktree action %q", req.Action)
	}
	if req.Action != "prune" && path == "" {
		return nil, errors.New("path is required")
	}
	for i, a := range args { // the UI shows host paths; git may run inside WSL
		if a == path {
			args[i] = repo.gitPath(path)
		}
	}
	out, err := repo.write(nil, args...)
	return map[string]string{"output": out, "path": path}, err
}

// pushRef pushes one branch (setting its upstream) or one tag.
func (s *server) pushRef(r *http.Request) (any, error) {
	var req struct {
		Ref    string `json:"ref"`  // short name
		Kind   string `json:"kind"` // branch, force-branch, tag, delete-tag
		Remote string `json:"remote"`
	}
	if err := decode(r, &req); err != nil {
		return nil, err
	}
	repo := s.cur()
	ref, err := rev(req.Ref)
	if err != nil {
		return nil, err
	}
	out, _ := repo.read("remote")
	remotes := strings.Fields(string(out))
	remote := req.Remote
	if remote == "" {
		if slices.Contains(remotes, "origin") {
			remote = "origin"
		} else if len(remotes) > 0 {
			remote = remotes[0]
		}
	}
	if !slices.Contains(remotes, remote) {
		return nil, errors.New("this repository has no remote to push to")
	}
	var args []string
	switch req.Kind {
	case "branch":
		args = []string{"push", "-u", remote, "refs/heads/" + ref + ":refs/heads/" + ref}
	case "force-branch": // after a rebase; refuses if the remote moved since the last fetch
		args = []string{"push", "--force-with-lease", "-u", remote, "refs/heads/" + ref + ":refs/heads/" + ref}
	case "tag":
		args = []string{"push", remote, "refs/tags/" + ref}
	case "delete-tag":
		args = []string{"push", remote, "--delete", "refs/tags/" + ref}
	default:
		return nil, fmt.Errorf("unknown push kind %q", req.Kind)
	}
	res, err := repo.writeSlow(remoteTimeout, args...)
	return map[string]string{"output": res, "command": "git " + strings.Join(args, " ")}, err
}
